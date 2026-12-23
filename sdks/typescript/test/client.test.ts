import { describe, expect, it } from "vitest";
import {
  DEFAULT_API_URL,
  encodeKey,
  HexgateApiError,
  HexgateClient,
  parseApiKey,
} from "../src/index.js";
import { testPublicKey } from "./helpers/fixtures.js";
import { API_KEY, agentPayload, BASE_URL, fakePlatform, testJwks } from "./helpers/server.js";

function client(fetch: typeof globalThis.fetch, options = {}) {
  return new HexgateClient({ apiKey: API_KEY, baseUrl: BASE_URL, fetch, ...options });
}

describe("parseApiKey", () => {
  it("splits on the first three underscores only", () => {
    expect(parseApiKey(API_KEY)).toEqual({
      env: "test",
      project: "support-bot",
      biscuit: "RW4tYmlzY3VpdC1wYXlsb2Fk_with_underscores",
    });
  });

  it.each(["", "fty_test_proj", "abc_test_proj_biscuit", "nope"])("refuses %j", (key) => {
    expect(() => parseApiKey(key)).toThrow(/^HEXGATE_API_KEY is malformed/);
  });
});

describe("HexgateClient configuration", () => {
  it("requires an API key", () => {
    expect(() => new HexgateClient({ apiKey: "" })).toThrow(/HEXGATE_API_KEY not set/);
    expect(() => HexgateClient.fromEnv({}, {})).toThrow(HexgateApiError);
  });

  it("reads the environment, explicit options first", async () => {
    const key = await testPublicKey();
    const fromEnv = HexgateClient.fromEnv(
      {},
      {
        HEXGATE_API_KEY: API_KEY,
        HEXGATE_API_URL: "https://env.example/",
        HEXGATE_PUBLIC_KEY: encodeKey(key),
      },
    );
    expect(fromEnv.baseUrl).toBe("https://env.example");
    expect(fromEnv.projectId).toBe("support-bot");
    await expect(fromEnv.publicKey()).resolves.toEqual(key);

    const explicit = HexgateClient.fromEnv(
      { apiKey: API_KEY, baseUrl: "https://explicit.example", projectId: "p" },
      { HEXGATE_API_KEY: "fty_a_b_c", HEXGATE_API_URL: "https://env.example" },
    );
    expect(explicit.baseUrl).toBe("https://explicit.example");
    expect(explicit.projectId).toBe("p");
  });

  it("defaults to Hexgate Cloud and strips trailing slashes", () => {
    expect(new HexgateClient({ apiKey: API_KEY }).baseUrl).toBe(DEFAULT_API_URL);
    expect(new HexgateClient({ apiKey: API_KEY, baseUrl: "https://x.test//" }).baseUrl).toBe(
      "https://x.test",
    );
  });

  it("leaves the project unknown when the key has no envelope", () => {
    expect(new HexgateClient({ apiKey: "opaque" }).projectId).toBeNull();
  });

  it("refuses a HEXGATE_PUBLIC_KEY that is not base64", () => {
    expect(() =>
      HexgateClient.fromEnv({}, { HEXGATE_API_KEY: API_KEY, HEXGATE_PUBLIC_KEY: "abcde" }),
    ).toThrow(/^HEXGATE_PUBLIC_KEY is not valid base64/);
  });
});

describe("HexgateClient.getAgent", () => {
  it("sends the bearer to the quoted, token-implicit URL", async () => {
    const payload = await agentPayload("refund_order");
    const platform = fakePlatform({
      "GET /v1/agents/a%20b%2Fc%21": () => ({ status: 200, body: payload, etag: '"e1"' }),
    });
    const result = await client(platform.fetch).getAgent("a b/c!");
    expect(result).toEqual({ payload, etag: '"e1"' });
    const [request] = platform.requests;
    expect(request?.headers.authorization).toBe(`Bearer ${API_KEY}`);
    expect(request?.headers.accept).toBe("application/json");
    expect(request?.headers["if-none-match"]).toBeUndefined();
  });

  it("sends If-None-Match and reads a 304 as no payload", async () => {
    const platform = fakePlatform({
      "GET /v1/agents/bot": () => ({ status: 304, etag: '"e1"' }),
    });
    const result = await client(platform.fetch).getAgent("bot", { ifNoneMatch: '"e1"' });
    expect(result).toEqual({ payload: null, etag: '"e1"' });
    expect(platform.requests[0]?.headers["if-none-match"]).toBe('"e1"');
  });

  it("echoes the sent ETag on a 304 without one", async () => {
    const platform = fakePlatform({ "GET /v1/agents/bot": () => ({ status: 304 }) });
    const result = await client(platform.fetch).getAgent("bot", { ifNoneMatch: '"e1"' });
    expect(result.etag).toBe('"e1"');
  });

  it("refuses a malformed key before any request", async () => {
    const platform = fakePlatform({});
    const bad = new HexgateClient({
      apiKey: "not-a-key",
      baseUrl: BASE_URL,
      fetch: platform.fetch,
    });
    await expect(bad.getAgent("bot")).rejects.toThrow(/^HEXGATE_API_KEY is malformed/);
    expect(platform.requests).toHaveLength(0);
  });

  it("reports an HTTP error with its status", async () => {
    const platform = fakePlatform({
      "GET /v1/agents/bot": () => ({ status: 403, raw: "x".repeat(500) }),
    });
    const error = await client(platform.fetch)
      .getAgent("bot")
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HexgateApiError);
    expect((error as HexgateApiError).status).toBe(403);
    expect((error as Error).message).toBe(
      `Hexgate API error 403 calling ${BASE_URL}/v1/agents/bot: ${"x".repeat(200)}`,
    );
  });

  it("reports a missing agent, a body that is not JSON, and a network failure", async () => {
    const platform = fakePlatform({
      "GET /v1/agents/text": () => ({ status: 200, raw: "<html>" }),
      "GET /v1/agents/down": () => new TypeError("connect ECONNREFUSED"),
    });
    const c = client(platform.fetch);
    await expect(c.getAgent("missing")).rejects.toMatchObject({ status: 404 });
    await expect(c.getAgent("text")).rejects.toThrow(/^Hexgate API returned non-JSON from/);
    await expect(c.getAgent("down")).rejects.toThrow(
      `Hexgate API unreachable at ${BASE_URL}/v1/agents/down: connect ECONNREFUSED`,
    );
  });

  it("bounds a conditional GET by the refresh timeout", async () => {
    const hang = (_: Parameters<typeof fetch>[0], init: RequestInit = {}) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    const c = client(hang as typeof fetch, { refreshTimeoutMs: 20, timeoutMs: 60_000 });
    const started = Date.now();
    await expect(c.getAgent("bot", { ifNoneMatch: '"e1"' })).rejects.toThrow(/unreachable/);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe("HexgateClient.publicKey", () => {
  it("fetches the JWKS once, without the bearer", async () => {
    const jwks = await testJwks();
    const platform = fakePlatform({
      "GET /v1/.well-known/keys": () => ({ status: 200, body: jwks }),
    });
    const c = client(platform.fetch);
    const [a, b] = await Promise.all([c.publicKey(), c.publicKey()]);
    expect(a).toEqual(await testPublicKey());
    expect(b).toBe(a);
    await c.publicKey();
    expect(platform.requests).toHaveLength(1);
    expect(platform.requests[0]?.headers.authorization).toBeUndefined();
  });

  it("uses a configured key without any request", async () => {
    const platform = fakePlatform({});
    const key = await testPublicKey();
    await expect(client(platform.fetch, { publicKey: key }).publicKey()).resolves.toBe(key);
    expect(platform.requests).toHaveLength(0);
  });

  it("refuses an unexpected JWKS shape, and retries after a failure", async () => {
    let calls = 0;
    const jwks = await testJwks();
    const platform = fakePlatform({
      "GET /v1/.well-known/keys": () => {
        calls += 1;
        return calls === 1 ? { status: 200, body: { keys: [] } } : { status: 200, body: jwks };
      },
    });
    const c = client(platform.fetch);
    await expect(c.publicKey()).rejects.toThrow(/^unexpected JWKS shape from/);
    await expect(c.publicKey()).resolves.toEqual(await testPublicKey());
  });
});

describe("HexgateClient bans and usage", () => {
  it("fetches bans with a conditional GET", async () => {
    const platform = fakePlatform({
      "GET /v1/bans": (request) =>
        request.headers["if-none-match"] === '"b1"'
          ? { status: 304, etag: '"b1"' }
          : { status: 200, body: [{ user_id: "u1" }], etag: '"b1"' },
    });
    const c = client(platform.fetch);
    await expect(c.getBans()).resolves.toEqual({ payload: [{ user_id: "u1" }], etag: '"b1"' });
    await expect(c.getBans({ ifNoneMatch: '"b1"' })).resolves.toEqual({
      payload: null,
      etag: '"b1"',
    });
  });

  it("reads agent usage with the paths in the query", async () => {
    const platform = fakePlatform({
      "GET /v1/agents/my%20bot/usage?paths=calls.day%2Ccost.month": () => ({
        status: 200,
        body: { "calls.day": 3 },
      }),
    });
    await expect(
      client(platform.fetch).getAgentUsage("my bot", ["calls.day", "cost.month"]),
    ).resolves.toEqual({ "calls.day": 3 });
  });

  it("posts the user id in the body, never the URL", async () => {
    const platform = fakePlatform({
      "POST /v1/usage/users:read": () => ({ status: 200, body: { "calls.day": 1 } }),
    });
    await client(platform.fetch).readUserUsage("alice@example.com", ["calls.day"]);
    const [request] = platform.requests;
    expect(request?.url).not.toContain("alice");
    expect(JSON.parse(request?.body ?? "")).toEqual({
      user_id: "alice@example.com",
      paths: ["calls.day"],
    });
    expect(request?.headers["content-type"]).toBe("application/json");
  });

  it("raises with the status on a usage error", async () => {
    const platform = fakePlatform({
      "POST /v1/usage/users:read": () => ({ status: 422, body: { detail: "bad" } }),
    });
    await expect(client(platform.fetch).readUserUsage("u", [])).rejects.toMatchObject({
      status: 422,
    });
  });
});
