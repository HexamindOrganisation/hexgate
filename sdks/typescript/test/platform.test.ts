import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { HexgateClient, PlatformPolicySource, PolicySourceError } from "../src/index.js";
import { testPublicKey } from "./helpers/fixtures.js";
import { API_KEY, agentPayload, BASE_URL, fakePlatform, testJwks } from "./helpers/server.js";

const AGENT = "GET /v1/agents/support-bot";

async function setup(routes: Parameters<typeof fakePlatform>[0], publicKey?: Uint8Array) {
  const platform = fakePlatform(routes);
  const client = new HexgateClient({
    apiKey: API_KEY,
    baseUrl: BASE_URL,
    fetch: platform.fetch,
    publicKey: publicKey ?? (await testPublicKey()),
  });
  return { platform, client };
}

describe("PlatformPolicySource.fetch", () => {
  it("returns a verified bundle, then reuses it on a 304", async () => {
    const payload = await agentPayload("refund_order");
    const { platform, client } = await setup({
      [AGENT]: (request) =>
        request.headers["if-none-match"] === '"v1"'
          ? { status: 304, etag: '"v1"' }
          : { status: 200, body: payload, etag: '"v1"' },
    });
    const source = await PlatformPolicySource.load(client, "support-bot");
    const first = source.bundle;
    expect(first?.isSigned).toBe(true);
    expect(source.etag).toBe('"v1"');
    expect(platform.requests[0]?.headers["if-none-match"]).toBeUndefined();

    const second = await source.fetch();
    expect(second).toBe(first);
    expect(platform.requests[1]?.headers["if-none-match"]).toBe('"v1"');
    expect(
      second.evaluateRoles({
        roles: ["support", "billing"],
        tool: "refund_order",
        args: { amount: 400, currency: "USD" },
      }).decidingRole,
    ).toBe("billing");
  });

  it("swaps in a new bundle when the policy changed", async () => {
    let version = 1;
    const v1 = await agentPayload("refund_order");
    const v2 = await agentPayload("multi_role");
    const { client } = await setup({
      [AGENT]: () =>
        version === 1
          ? { status: 200, body: v1, etag: '"v1"' }
          : { status: 200, body: v2, etag: '"v2"' },
    });
    const source = await PlatformPolicySource.load(client, "support-bot");
    const first = source.bundle;
    version = 2;
    const second = await source.fetch();
    expect(second).not.toBe(first);
    expect(source.etag).toBe('"v2"');
  });

  it("refuses an agent served without a compiled bundle", async () => {
    const {
      bundle_wasm_b64: _w,
      bundle_manifest: _m,
      ...rest
    } = await agentPayload("refund_order");
    const { client } = await setup({
      [AGENT]: () => ({ status: 200, body: { ...rest, bundle_wasm_b64: null } }),
    });
    await expect(PlatformPolicySource.load(client, "support-bot")).rejects.toThrow(
      /served no compiled policy bundle for agent "support-bot"/,
    );
  });

  it("refuses a bundle signed by another key", async () => {
    const payload = await agentPayload("refund_order");
    const { client } = await setup(
      { [AGENT]: () => ({ status: 200, body: payload, etag: '"v1"' }) },
      new Uint8Array(32).fill(7),
    );
    await expect(PlatformPolicySource.load(client, "support-bot")).rejects.toThrow(
      PolicySourceError,
    );
  });

  it("verifies with the JWKS key when none is configured", async () => {
    const payload = await agentPayload("refund_order");
    const jwks = await testJwks();
    const platform = fakePlatform({
      [AGENT]: () => ({ status: 200, body: payload, etag: '"v1"' }),
      "GET /v1/.well-known/keys": () => ({ status: 200, body: jwks }),
    });
    const client = new HexgateClient({ apiKey: API_KEY, baseUrl: BASE_URL, fetch: platform.fetch });
    const source = await PlatformPolicySource.load(client, "support-bot");
    expect(source.bundle).not.toBeNull();
  });

  it("derives the ETag from the manifest when the platform sends none", async () => {
    const payload = await agentPayload("refund_order");
    const { client } = await setup({ [AGENT]: () => ({ status: 200, body: payload }) });
    const source = await PlatformPolicySource.load(client, "support-bot");
    const hash = createHash("sha256")
      .update(payload.bundle_manifest as string)
      .digest("hex");
    expect(source.etag).toBe(`"${hash}"`);
  });

  it("starts from a pre-seeded bundle without a first full fetch", async () => {
    const payload = await agentPayload("refund_order");
    const seed = await setup({ [AGENT]: () => ({ status: 200, body: payload, etag: '"v1"' }) });
    const loaded = await PlatformPolicySource.load(seed.client, "support-bot");

    const { platform, client } = await setup({ [AGENT]: () => ({ status: 304, etag: '"v1"' }) });
    const source = new PlatformPolicySource(client, "support-bot", {
      initialBundle: loaded.bundle,
      initialEtag: '"v1"',
    });
    await expect(source.fetch()).resolves.toBe(loaded.bundle);
    expect(platform.requests[0]?.headers["if-none-match"]).toBe('"v1"');
  });

  it("runs concurrent fetches one after the other", async () => {
    const payload = await agentPayload("refund_order");
    const { platform, client } = await setup({
      [AGENT]: async (request) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return request.headers["if-none-match"] === '"v1"'
          ? { status: 304, etag: '"v1"' }
          : { status: 200, body: payload, etag: '"v1"' };
      },
    });
    const source = new PlatformPolicySource(client, "support-bot");
    const [a, b] = await Promise.all([source.fetch(), source.fetch()]);
    expect(b).toBe(a);
    expect(platform.requests.map((r) => r.headers["if-none-match"])).toEqual([undefined, '"v1"']);
  });
});

describe("PlatformPolicySource.refresh", () => {
  it("keeps the verified bundle when a refresh fails, and reports it", async () => {
    let down = false;
    const payload = await agentPayload("refund_order");
    const { client } = await setup({
      [AGENT]: () =>
        down ? new TypeError("socket hang up") : { status: 200, body: payload, etag: '"v1"' },
    });
    const onRefreshError = vi.fn();
    const source = await PlatformPolicySource.load(client, "support-bot", { onRefreshError });
    const before = source.bundle;
    down = true;
    await expect(source.refresh()).resolves.toBe(before);
    expect(onRefreshError).toHaveBeenCalledOnce();
    expect(onRefreshError.mock.calls[0]?.[1]).toBe("support-bot");
  });

  it("keeps the verified bundle when the platform starts serving a tampered one", async () => {
    let tampered = false;
    const payload = await agentPayload("refund_order");
    const { client } = await setup({
      [AGENT]: () =>
        tampered
          ? {
              status: 200,
              body: { ...payload, bundle_manifest: `${payload.bundle_manifest} ` },
              etag: '"v2"',
            }
          : { status: 200, body: payload, etag: '"v1"' },
    });
    const source = await PlatformPolicySource.load(client, "support-bot", {
      onRefreshError: () => {},
    });
    const before = source.bundle;
    tampered = true;
    await expect(source.refresh()).resolves.toBe(before);
    expect(source.etag).toBe('"v1"');
  });

  it("rejects when nothing verified is held yet", async () => {
    const { client } = await setup({ [AGENT]: () => ({ status: 500, body: {} }) });
    const source = new PlatformPolicySource(client, "support-bot");
    await expect(source.refresh()).rejects.toMatchObject({ status: 500 });
  });

  it("warns on the console by default", async () => {
    let down = false;
    const payload = await agentPayload("refund_order");
    const { client } = await setup({
      [AGENT]: () => (down ? { status: 503, body: {} } : { status: 200, body: payload }),
    });
    const source = await PlatformPolicySource.load(client, "support-bot");
    down = true;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await source.refresh();
    expect(warn.mock.calls[0]?.[0]).toMatch(
      /^hexgate: policy refresh for agent "support-bot" failed: Hexgate API error 503 .* keeping previously loaded policy$/,
    );
    warn.mockRestore();
  });
});
