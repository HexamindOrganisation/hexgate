import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentPayload } from "../../src/index.js";
import { FIXTURES, platformPayload } from "./fixtures.js";

export const API_KEY = "fty_test_support-bot_RW4tYmlzY3VpdC1wYXlsb2Fk_with_underscores";
export const BASE_URL = "https://hexgate.test";

/** A request as the fake platform saw it. */
export interface SeenRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string | null;
}

type Reply = { status: number; body?: unknown; etag?: string | null; raw?: string } | Error;
type Handler = (request: SeenRequest) => Reply | Promise<Reply>;

/**
 * A fake platform behind a `fetch` function: routes match `METHOD /path`
 * (query string included) and every request is recorded.
 */
export function fakePlatform(routes: Record<string, Handler>) {
  const requests: SeenRequest[] = [];
  const fetch = async (
    input: Parameters<typeof globalThis.fetch>[0],
    init: RequestInit = {},
  ): Promise<Response> => {
    const url = String(input);
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    const request: SeenRequest = {
      method: init.method ?? "GET",
      url,
      headers,
      body: typeof init.body === "string" ? init.body : null,
    };
    requests.push(request);
    const path = url.slice(BASE_URL.length);
    const handler = routes[`${request.method} ${path}`];
    if (handler === undefined) {
      return new Response(JSON.stringify({ detail: "not found" }), { status: 404 });
    }
    const reply = await handler(request);
    if (reply instanceof Error) throw reply;
    const responseHeaders = new Headers();
    if (reply.etag) responseHeaders.set("ETag", reply.etag);
    if (reply.status === 304) return new Response(null, { status: 304, headers: responseHeaders });
    const text = reply.raw ?? JSON.stringify(reply.body ?? null);
    return new Response(text, { status: reply.status, headers: responseHeaders });
  };
  return { fetch: fetch as typeof globalThis.fetch, requests };
}

/** An agent response carrying the signed bundle of a parity fixture. */
export async function agentPayload(fixture: string): Promise<AgentPayload> {
  return {
    id: "agent_1",
    name: "support-bot",
    agent_yaml: "name: support-bot\n",
    policy_yaml: await readFile(join(FIXTURES, fixture, "policy.yaml"), "utf8"),
    system_md: "",
    updated_at: "2026-12-21T10:00:00Z",
    ...(await platformPayload(fixture)),
  };
}

/** The JWKS the platform serves for the test key. */
export async function testJwks() {
  const x = (await readFile(join(FIXTURES, "keys/test.public"), "utf8")).trim();
  return { keys: [{ kty: "OKP", crv: "Ed25519", x }] };
}
