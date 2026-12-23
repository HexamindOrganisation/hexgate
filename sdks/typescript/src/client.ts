import { decodeBase64Url } from "./encoding.js";
import { HexgateApiError } from "./errors.js";
import type { PlatformBundlePayload } from "./source.js";

/**
 * HTTP client for the Hexgate platform. Port of `hexgate.cloud.client`, on
 * the standard `fetch`, so it runs wherever the core does.
 *
 * One difference with the Python SDK: it does not verify the Biscuit
 * signature of the API key before sending it. The platform verifies the key
 * on every call, and the policy bundles it serves are still verified here
 * against the platform's public key. Client-side Biscuit verification comes
 * with the enforcer, which needs the token's facts.
 */

export const DEFAULT_API_URL = "https://app.hexgate.ai";
/** Timeout of an ordinary call. */
export const DEFAULT_TIMEOUT_MS = 10_000;
/**
 * Timeout of the calls on the per-run path (conditional policy refresh,
 * usage reads): they fall back to cached state when they fail, so a slow
 * platform should not stall every run.
 */
export const DEFAULT_REFRESH_TIMEOUT_MS = 2_000;

const TOKEN_PREFIX = "fty";
const API_KEY_ENV = "HEXGATE_API_KEY";
const API_URL_ENV = "HEXGATE_API_URL";
const PROJECT_ID_ENV = "HEXGATE_PROJECT_ID";
const PUBLIC_KEY_ENV = "HEXGATE_PUBLIC_KEY";
const JWKS_PATH = "/v1/.well-known/keys";
const USER_AGENT = "hexgate-sdk-ts/0.1";

/** An agent as the platform serves it (`GET /v1/agents/{name}`). */
export interface AgentPayload extends PlatformBundlePayload {
  id: string;
  name: string;
  agent_yaml: string;
  policy_yaml: string;
  system_md: string;
  updated_at: string;
}

/** A response body and its ETag. `payload` is null on `304 Not Modified`. */
export interface ConditionalResponse<T> {
  payload: T | null;
  etag: string | null;
}

/** Environment variables, as `process.env` or `Deno.env.toObject()` give them. */
export type Env = Readonly<Record<string, string | undefined>>;

export interface HexgateClientOptions {
  /** The project's API key (`fty_<env>_<project>_<biscuit>`). */
  apiKey: string;
  /** Platform URL. Defaults to `https://app.hexgate.ai`. */
  baseUrl?: string;
  /**
   * The platform's raw 32-byte Ed25519 public key, which verifies the policy
   * bundles. When absent, it is fetched once from `/v1/.well-known/keys`
   * (trust on first use, as the Python SDK does).
   */
  publicKey?: Uint8Array | null;
  /** Display-only project id; derived from the key when absent. */
  projectId?: string | null;
  timeoutMs?: number;
  refreshTimeoutMs?: number;
  /** The `fetch` to use; defaults to `globalThis.fetch`. */
  fetch?: typeof fetch;
}

/** The parts of an API key envelope `fty_<env>_<project>_<biscuit>`. */
export interface ApiKeyEnvelope {
  env: string;
  project: string;
  biscuit: string;
}

/**
 * Split an API key into its envelope parts. The Biscuit itself is URL-safe
 * base64 and may hold underscores, so only the first three separate parts.
 * Port of `hexgate.cloud.biscuit.parse_envelope`; throws `HexgateApiError`.
 */
export function parseApiKey(apiKey: string): ApiKeyEnvelope {
  const first = apiKey.indexOf("_");
  const second = first === -1 ? -1 : apiKey.indexOf("_", first + 1);
  const third = second === -1 ? -1 : apiKey.indexOf("_", second + 1);
  if (third === -1 || apiKey.slice(0, first) !== TOKEN_PREFIX) {
    throw new HexgateApiError(
      `HEXGATE_API_KEY is malformed: malformed Hexgate token envelope (expected '${TOKEN_PREFIX}_<env>_<project>_<biscuit>')`,
    );
  }
  return {
    env: apiKey.slice(first + 1, second),
    project: apiKey.slice(second + 1, third),
    biscuit: apiKey.slice(third + 1),
  };
}

function decodePublicKey(text: string, what: string): Uint8Array {
  try {
    return decodeBase64Url(text);
  } catch (error) {
    throw new HexgateApiError(`${what} is not valid base64: ${(error as Error).message}`, {
      cause: error,
    });
  }
}

/** Python's `urllib.parse.quote(name, safe="")`: only unreserved characters stay. */
function quotePathSegment(segment: string): string {
  return encodeURIComponent(segment).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function defaultEnv(): Env {
  const env = (globalThis as { process?: { env?: Env } }).process?.env;
  return env ?? {};
}

export class HexgateClient {
  readonly baseUrl: string;
  readonly apiKey: string;
  /** Display only: URLs never carry it, the key does. */
  readonly projectId: string | null;
  readonly timeoutMs: number;
  readonly refreshTimeoutMs: number;
  readonly #fetch: typeof fetch;
  #publicKey: Uint8Array | null;
  #publicKeyRequest: Promise<Uint8Array> | null = null;
  #keyChecked = false;

  constructor(options: HexgateClientOptions) {
    if (!options.apiKey) {
      throw new HexgateApiError(`${API_KEY_ENV} not set — export it or pass apiKey explicitly`);
    }
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl || DEFAULT_API_URL).replace(/\/+$/, "");
    this.projectId = options.projectId || HexgateClient.#projectFromKey(options.apiKey);
    this.#publicKey = options.publicKey ?? null;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.refreshTimeoutMs = options.refreshTimeoutMs ?? DEFAULT_REFRESH_TIMEOUT_MS;
    const fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== "function") {
      throw new HexgateApiError("no fetch implementation available; pass options.fetch");
    }
    this.#fetch = fetchImpl;
  }

  /**
   * Build a client from `HEXGATE_API_KEY`, `HEXGATE_API_URL`,
   * `HEXGATE_PROJECT_ID` and `HEXGATE_PUBLIC_KEY`; explicit options win.
   * `env` defaults to `process.env` where it exists.
   */
  static fromEnv(
    options: Partial<HexgateClientOptions> = {},
    env: Env = defaultEnv(),
  ): HexgateClient {
    const publicKeyText = env[PUBLIC_KEY_ENV];
    return new HexgateClient({
      ...options,
      apiKey: options.apiKey || env[API_KEY_ENV] || "",
      baseUrl: options.baseUrl || env[API_URL_ENV] || DEFAULT_API_URL,
      projectId: options.projectId || env[PROJECT_ID_ENV] || null,
      publicKey:
        options.publicKey ??
        (publicKeyText ? decodePublicKey(publicKeyText, PUBLIC_KEY_ENV) : null),
    });
  }

  static #projectFromKey(apiKey: string): string | null {
    try {
      return parseApiKey(apiKey).project || null;
    } catch {
      return null;
    }
  }

  /**
   * The platform's signing key, as raw bytes: the configured one, or the
   * first key of `/v1/.well-known/keys`, fetched once.
   */
  publicKey(options: { timeoutMs?: number } = {}): Promise<Uint8Array> {
    if (this.#publicKey !== null) return Promise.resolve(this.#publicKey);
    this.#publicKeyRequest ??= this.#fetchPublicKey(options.timeoutMs).then(
      (key) => {
        this.#publicKey = key;
        return key;
      },
      (error: unknown) => {
        this.#publicKeyRequest = null;
        throw error;
      },
    );
    return this.#publicKeyRequest;
  }

  /**
   * Fetch an agent: its yaml, system prompt and signed policy bundle. With
   * `ifNoneMatch`, an unchanged agent answers `304` and `payload` is null.
   */
  async getAgent(
    name: string,
    options: { ifNoneMatch?: string | null } = {},
  ): Promise<ConditionalResponse<AgentPayload>> {
    this.#checkKey();
    return this.#get<AgentPayload>(`/v1/agents/${quotePathSegment(name)}`, {
      ifNoneMatch: options.ifNoneMatch ?? null,
    });
  }

  /** Fetch the project's active bans. `payload` is null on `304`. */
  async getBans(
    options: { ifNoneMatch?: string | null } = {},
  ): Promise<ConditionalResponse<Record<string, unknown>[]>> {
    this.#checkKey();
    return this.#get<Record<string, unknown>[]>("/v1/bans", {
      ifNoneMatch: options.ifNoneMatch ?? null,
    });
  }

  /** Read `agent_usage.*` values for an agent, bounded by the refresh timeout. */
  async getAgentUsage(name: string, paths: readonly string[]): Promise<Record<string, unknown>> {
    this.#checkKey();
    const query = new URLSearchParams({ paths: paths.join(",") }).toString();
    const { payload } = await this.#get<Record<string, unknown>>(
      `/v1/agents/${quotePathSegment(name)}/usage?${query}`,
      { timeoutMs: this.refreshTimeoutMs },
    );
    return payload as Record<string, unknown>;
  }

  /**
   * Read `user_usage.*` values for one end user, bounded by the refresh
   * timeout. The user id goes in the body, never the URL: it is often an
   * email, and URLs reach access logs.
   */
  async readUserUsage(userId: string, paths: readonly string[]): Promise<Record<string, unknown>> {
    this.#checkKey();
    const { payload } = await this.#send<Record<string, unknown>>("/v1/usage/users:read", {
      method: "POST",
      body: JSON.stringify({ user_id: userId, paths: [...paths] }),
      contentType: "application/json",
      authorize: true,
      timeoutMs: this.refreshTimeoutMs,
      ifNoneMatch: null,
    });
    return payload as Record<string, unknown>;
  }

  // The envelope is checked before the key leaves the process, as in Python.
  #checkKey(): void {
    if (this.#keyChecked) return;
    parseApiKey(this.apiKey);
    this.#keyChecked = true;
  }

  async #fetchPublicKey(timeoutMs?: number): Promise<Uint8Array> {
    const url = `${this.baseUrl}${JWKS_PATH}`;
    const { payload } = await this.#send<{ keys?: { x?: unknown }[] }>(JWKS_PATH, {
      method: "GET",
      authorize: false,
      timeoutMs: timeoutMs ?? this.timeoutMs,
      ifNoneMatch: null,
    });
    const x = payload?.keys?.[0]?.x;
    if (typeof x !== "string") {
      throw new HexgateApiError(`unexpected JWKS shape from ${url}: ${JSON.stringify(payload)}`);
    }
    return decodePublicKey(x, "JWKS 'x' field");
  }

  #get<T>(
    path: string,
    options: { ifNoneMatch?: string | null; timeoutMs?: number },
  ): Promise<ConditionalResponse<T>> {
    const ifNoneMatch = options.ifNoneMatch ?? null;
    return this.#send<T>(path, {
      method: "GET",
      authorize: true,
      ifNoneMatch,
      // Conditional GETs run on the per-run path and fall back to the cached
      // bundle when they fail: use the tight refresh timeout for them.
      timeoutMs:
        options.timeoutMs ?? (ifNoneMatch !== null ? this.refreshTimeoutMs : this.timeoutMs),
    });
  }

  async #send<T>(
    path: string,
    request: {
      method: "GET" | "POST";
      authorize: boolean;
      timeoutMs: number;
      ifNoneMatch: string | null;
      body?: string;
      contentType?: string;
    },
  ): Promise<ConditionalResponse<T>> {
    const url = `${this.baseUrl}${path}`;
    const headers: Record<string, string> = {
      Accept: "application/json",
      "User-Agent": USER_AGENT,
    };
    if (request.authorize) headers.Authorization = `Bearer ${this.apiKey}`;
    if (request.ifNoneMatch !== null) headers["If-None-Match"] = request.ifNoneMatch;
    if (request.contentType) headers["Content-Type"] = request.contentType;

    let response: Response;
    try {
      response = await this.#fetch(url, {
        method: request.method,
        headers,
        ...(request.body === undefined ? {} : { body: request.body }),
        signal: AbortSignal.timeout(request.timeoutMs),
      });
    } catch (error) {
      throw new HexgateApiError(`Hexgate API unreachable at ${url}: ${(error as Error).message}`, {
        cause: error,
      });
    }

    const etag = response.headers.get("ETag");
    if (response.status === 304) {
      return { payload: null, etag: etag ?? request.ifNoneMatch };
    }
    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      throw new HexgateApiError(`Hexgate API unreachable at ${url}: ${(error as Error).message}`, {
        cause: error,
      });
    }
    if (!response.ok) {
      throw new HexgateApiError(
        `Hexgate API error ${response.status} calling ${url}: ${text.slice(0, 200)}`,
        { status: response.status },
      );
    }
    try {
      return { payload: JSON.parse(text) as T, etag };
    } catch (error) {
      throw new HexgateApiError(`Hexgate API returned non-JSON from ${url}`, { cause: error });
    }
  }
}
