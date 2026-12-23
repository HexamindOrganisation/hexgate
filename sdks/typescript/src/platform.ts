import type { PolicyBundle } from "./bundle.js";
import type { HexgateClient } from "./client.js";
import { PolicySourceError } from "./errors.js";
import { decodeAndVerifyPlatformBundle } from "./source.js";
import { sha256Hex } from "./webcrypto.js";

export interface PlatformPolicySourceOptions {
  /** A bundle already fetched and verified, to skip the first round trip. */
  initialBundle?: PolicyBundle | null;
  /** The ETag that came with `initialBundle`. */
  initialEtag?: string | null;
  /**
   * Told about a refresh that failed while an older verified bundle stays in
   * use. Defaults to `console.warn`, as the Python SDK logs a warning.
   */
  onRefreshError?: (error: unknown, agentName: string) => void;
}

function warnRefreshError(error: unknown, agentName: string): void {
  console.warn(
    `hexgate: policy refresh for agent ${JSON.stringify(agentName)} failed: ${
      (error as Error).message ?? String(error)
    } — keeping previously loaded policy`,
  );
}

/**
 * The verified policy of one platform agent, kept current with conditional
 * GETs. Port of `hexgate.security.source.PlatformPolicySource` and of the
 * fail-soft refresh in `hexgate.security.binding.PolicyBinding`.
 *
 * - `fetch()` asks the platform for the agent with the last ETag. A `304`
 *   returns the cached bundle (same object); a new body is decoded and
 *   verified (signature, then wasm hash) before it replaces the cache. Any
 *   failure rejects.
 * - `refresh()` is the per-run entry point: like `fetch()`, but once a
 *   verified bundle is held, a failure (network, 5xx, bad signature) keeps
 *   that bundle and reports the error to `onRefreshError`.
 *
 * Unlike the Python SDK, a response without a compiled bundle is refused:
 * this SDK has no pydantic engine to evaluate `policy_yaml` with, so it
 * behaves as Python does under `HEXGATE_BUNDLE_REQUIRE_SIGNATURE`.
 */
export class PlatformPolicySource {
  readonly client: HexgateClient;
  readonly agentName: string;
  #bundle: PolicyBundle | null;
  #etag: string | null;
  #pending: Promise<unknown> = Promise.resolve();
  readonly #onRefreshError: (error: unknown, agentName: string) => void;

  constructor(client: HexgateClient, agentName: string, options: PlatformPolicySourceOptions = {}) {
    this.client = client;
    this.agentName = agentName;
    this.#bundle = options.initialBundle ?? null;
    this.#etag = this.#bundle === null ? null : (options.initialEtag ?? null);
    this.#onRefreshError = options.onRefreshError ?? warnRefreshError;
  }

  /** Create a source and fetch its first verified bundle. Rejects on failure. */
  static async load(
    client: HexgateClient,
    agentName: string,
    options: Omit<PlatformPolicySourceOptions, "initialBundle" | "initialEtag"> = {},
  ): Promise<PlatformPolicySource> {
    const source = new PlatformPolicySource(client, agentName, options);
    await source.fetch();
    return source;
  }

  /** The current verified bundle, or null before the first successful fetch. */
  get bundle(): PolicyBundle | null {
    return this.#bundle;
  }

  /** The ETag of the current bundle, sent as `If-None-Match` on the next fetch. */
  get etag(): string | null {
    return this.#etag;
  }

  /**
   * Fetch the agent and return its verified bundle. Concurrent calls run one
   * after the other, so a response's bundle is never paired with another
   * response's ETag.
   */
  fetch(): Promise<PolicyBundle> {
    const run = this.#pending.then(() => this.#fetchOnce());
    this.#pending = run.catch(() => undefined);
    return run;
  }

  /**
   * Like `fetch()`, but never rejects once a verified bundle is held: a
   * failed refresh keeps the previous bundle and calls `onRefreshError`.
   */
  async refresh(): Promise<PolicyBundle> {
    try {
      return await this.fetch();
    } catch (error) {
      const previous = this.#bundle;
      if (previous === null) throw error;
      this.#onRefreshError(error, this.agentName);
      return previous;
    }
  }

  async #fetchOnce(): Promise<PolicyBundle> {
    const { payload, etag } = await this.client.getAgent(this.agentName, {
      ifNoneMatch: this.#bundle === null ? null : this.#etag,
    });
    if (payload === null) {
      if (this.#bundle === null) {
        // Unreachable: no If-None-Match is sent without a cached bundle.
        throw new PolicySourceError(
          `platform answered 304 for agent ${JSON.stringify(this.agentName)} with nothing cached`,
        );
      }
      return this.#bundle;
    }

    const bundle = await decodeAndVerifyPlatformBundle(payload, await this.client.publicKey());
    if (bundle === null) {
      throw new PolicySourceError(
        `the platform served no compiled policy bundle for agent ${JSON.stringify(this.agentName)} (is opa available on the control plane?). The TypeScript SDK only evaluates signed WASM bundles, so it refuses to run rather than evaluate an unverified policy.`,
      );
    }
    this.#bundle = bundle;
    // The platform always sends an ETag; mirror its manifest hash if it ever
    // does not, so the 304 fast path still engages.
    this.#etag = etag ?? `"${await sha256Hex(bundle.manifestBytes)}"`;
    return bundle;
  }
}
