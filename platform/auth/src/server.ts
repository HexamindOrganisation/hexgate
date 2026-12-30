// HTTP entry: Better Auth under /api/auth, the hand-off route, the internal
// provider routes and a health check. Anything else is a 404.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { getMigrations } from "better-auth/db/migration";
import { fromNodeHeaders, toNodeHandler } from "better-auth/node";
import pg from "pg";
import { createAuth, type Auth } from "./auth.ts";
import { loadConfig, type AuthConfig } from "./config.ts";
import { mintHandoffToken } from "./handoff.ts";
import { bearerMatches, deleteProvider, ensureOwnerUser, parseProviderInput, providerExists, upsertProvider } from "./internal.ts";
import { withSamlRequest } from "./saml.ts";

type RouteConfig = Pick<AuthConfig, "issuer" | "internalToken">;

function send(res: ServerResponse, status: number, body?: unknown) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(body === undefined ? undefined : JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return null;
  }
}

async function handoff(auth: Auth, issuer: string, req: IncomingMessage, res: ServerResponse) {
  const result = await mintHandoffToken(auth, issuer, fromNodeHeaders(req.headers));
  if (result.status === 500) console.error("hand-off refused:", result.reason);
  send(res, result.status, result.status === 200 ? { token: result.token } : undefined);
}

async function internal(auth: Auth, issuer: string, providerId: string, req: IncomingMessage, res: ServerResponse) {
  const { adapter } = await auth.$context;
  if (req.method === "GET") return send(res, (await providerExists(adapter, providerId)) ? 200 : 404);
  if (req.method === "DELETE") return send(res, (await deleteProvider(adapter, providerId)) ? 204 : 404);
  if (req.method !== "PUT") return send(res, 405);
  const input = parseProviderInput(await readJson(req));
  if (!input) return send(res, 400, { code: "invalid_provider" });
  const result = await upsertProvider(adapter, issuer, providerId, input);
  if (result === "ok") send(res, 204);
  else send(res, 400, { code: result });
}

export function createHandler(auth: Auth, config: RouteConfig) {
  const authHandler = toNodeHandler(auth);
  return async (req: IncomingMessage, res: ServerResponse) => {
    // Route on the path as sent. A path the URL parser would rewrite (`\`,
    // `..`, `%2e`) is refused, so a proxy prefix such as /api/auth/ can never
    // be walked out of into /internal/.
    const path = (req.url ?? "/").split("?")[0];
    try {
      // Inside the try: a path such as //x:99999/ makes the parser throw.
      if (!URL.canParse(path, "http://auth") || new URL(path, "http://auth").pathname !== path) return send(res, 404);
      if (path === "/healthz" && req.method === "GET") return send(res, 200, { ok: true });
      if (path === "/api/auth/hexgate/handoff-token" && req.method === "GET") return await handoff(auth, config.issuer, req, res);
      if (path === "/api/auth" || path.startsWith("/api/auth/")) return await withSamlRequest(() => authHandler(req, res));
      const provider = path.match(/^\/internal\/providers\/([A-Za-z0-9_-]+)$/);
      if (provider) {
        if (!bearerMatches(req.headers.authorization, config.internalToken)) return send(res, 401);
        return await internal(auth, config.issuer, provider[1], req, res);
      }
      send(res, 404);
    } catch (e) {
      console.error(e);
      if (!res.headersSent) send(res, 500);
    }
  };
}

/**
 * Creates or updates Better Auth's tables, then the providers' owner user.
 * In-process: `npx` at boot would fetch whatever CLI version is latest.
 */
export async function migrate(auth: Auth) {
  const { runMigrations } = await getMigrations(auth.options);
  await runMigrations();
  await ensureOwnerUser((await auth.$context).adapter);
}

async function main() {
  const config = loadConfig();
  const pool = new pg.Pool({ connectionString: config.databaseUrl });
  // An idle connection dropped by a Postgres restart must not crash the process.
  pool.on("error", e => console.error("postgres pool:", e.message));
  const auth = createAuth({ ...config, pool });
  await migrate(auth);
  // Fixed: the image's HEALTHCHECK and platform-api (http://auth:3000) name it.
  const server = createServer(createHandler(auth, config));
  server.listen(3000, "0.0.0.0", () => console.log("auth listening on :3000"));
  // PID 1 in the container: without this, `docker stop` waits out its timeout.
  process.on("SIGTERM", () => server.close(() => pool.end().then(() => process.exit(0))));
}

if (import.meta.main) await main();
