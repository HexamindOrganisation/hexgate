// The whole product behind one origin, routed as nginx does on the box: its
// allowlisted paths to the auth service, the rest of /api/auth/ a 404, and platform-api
// (which serves the built dashboard) for everything else. Postgres and the two companies' Keycloak realms come
// from compose.yml.
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request, type RequestListener, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { createAuth } from "../src/auth.ts";
import { loadConfig } from "../src/config.ts";
import { createHandler, migrate } from "../src/server.ts";

const APP_PORT = 39200;
const API_PORT = 39201;
const AUTH_PORT = 39202;
const CLIENT_PORT = 39203;

export const APP = `http://localhost:${APP_PORT}`;
/** The auth service itself, for what the proxy would refuse before it. */
export const AUTH = `http://localhost:${AUTH_PORT}`;
export const KEYCLOAK = "http://localhost:38081";
/** The MCP client's own server: its metadata document and its redirect. */
export const CLIENT = `http://127.0.0.1:${CLIENT_PORT}`;
export const MCP_RESOURCE = `${APP}/mcp`;

const AUTH_ISSUER = `${APP}/api/auth`;
const INTERNAL_TOKEN = "e2e-internal-token";
const POSTGRES = "postgresql://hexgate_auth:local-test-password@127.0.0.1:35433";
const API_PROJECT = join(import.meta.dirname, "../../api");

export interface Stack {
  /** Publishes a TXT record, as the domain's owner does at their DNS provider. */
  publishTxt(name: string, value: string): void;
  close(): Promise<void>;
}

export async function startStack(): Promise<Stack> {
  const tmp = mkdtempSync(join(tmpdir(), "hexgate-sso-e2e-"));
  const txtFile = join(tmp, "txt.json");
  const logFile = join(tmp, "api.log");
  const txt: Record<string, string[]> = {};
  writeFileSync(txtFile, "{}");
  await createApiDatabase();
  const auth = await startAuth();
  const servers = [auth.server, await listen(proxy, APP_PORT), await listen(mcpClient, CLIENT_PORT)];
  const api = startApi(tmp, txtFile, logFile);
  const close = async () => {
    await stopApi(api);
    for (const server of servers) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    await auth.pool.end();
  };
  try {
    await apiReady(api, logFile);
  } catch (e) {
    await close();
    throw e;
  }
  return {
    publishTxt(name, value) {
      txt[name] = [value];
      writeFileSync(txtFile, JSON.stringify(txt));
    },
    close,
  };
}

async function listen(handler: RequestListener, port: number): Promise<Server> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(port, "127.0.0.1", resolve));
  return server;
}

async function createApiDatabase() {
  const client = new pg.Client({ connectionString: `${POSTGRES}/hexgate_auth` });
  await client.connect();
  await client.query("create database hexgate");
  await client.end();
}

async function startAuth() {
  const config = loadConfig({
    HEXGATE_AUTH_ISSUER: AUTH_ISSUER,
    HEXGATE_AUTH_SECRET: "e2e-secret-e2e-secret-e2e-secret-e2e",
    HEXGATE_AUTH_INTERNAL_TOKEN: INTERNAL_TOKEN,
    HEXGATE_AUTH_DATABASE_URL: `${POSTGRES}/hexgate_auth`,
    HEXGATE_AUTH_DEV_TRUSTED_ORIGINS: KEYCLOAK,
  });
  const pool = new pg.Pool({ connectionString: config.databaseUrl });
  const auth = createAuth({ ...config, pool });
  await migrate(auth);
  return { pool, server: await listen(createHandler(auth, config), AUTH_PORT) };
}

function startApi(tmp: string, txtFile: string, logFile: string): ChildProcess {
  // None of the shell's own HEXGATE_* settings but the opa binary.
  const inherited = Object.entries(process.env).filter(([k]) => !k.startsWith("HEXGATE_") || k === "HEXGATE_OPA_BIN");
  const log = openSync(logFile, "w");
  const child = spawn(join(API_PROJECT, ".venv/bin/python"), [join(import.meta.dirname, "api.py")], {
    cwd: tmp,
    stdio: ["ignore", log, log],
    env: {
      ...Object.fromEntries(inherited),
      PYTHONPATH: API_PROJECT,
      E2E_API_PORT: String(API_PORT),
      E2E_TXT_RECORDS: txtFile,
      DATABASE_URL: `${POSTGRES}/hexgate`,
      // Not the developer's platform/api/.env, which the API loads by itself.
      PYTHON_DOTENV_DISABLED: "1",
      // Nor a key in their shell: no real mail.
      RESEND_API_KEY: "",
      HEXGATE_KEYSTORE_PATH: join(tmp, "keys"),
      HEXGATE_SEED: "skip",
      HEXGATE_COOKIE_SECURE: "0",
      HEXGATE_PUBLIC_URL: APP,
      HEXGATE_DASHBOARD_URL: APP,
      HEXGATE_DASHBOARD_DIST: join(API_PROJECT, "../dashboard/dist"),
      HEXGATE_MCP_RESOURCE_URL: MCP_RESOURCE,
      HEXGATE_OAUTH_ALLOW_INSECURE_CLIENT_IDS: "1",
      HEXGATE_SSO_ENABLED: "1",
      HEXGATE_SSO_ALLOW_HTTP_ISSUER: "1",
      HEXGATE_AUTH_INTERNAL_URL: `http://127.0.0.1:${AUTH_PORT}`,
      HEXGATE_AUTH_INTERNAL_TOKEN: INTERNAL_TOKEN,
      HEXGATE_AUTH_ISSUER: AUTH_ISSUER,
      // Nothing listens there: no scenario reads the audit store.
      HEXGATE_CLICKHOUSE_HOST: "127.0.0.1",
      HEXGATE_CLICKHOUSE_PORT: "1",
    },
  });
  closeSync(log);
  return child;
}

async function apiReady(api: ChildProcess, logFile: string) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline && api.exitCode === null) {
    const res = await fetch(`http://127.0.0.1:${API_PORT}/health`).catch(() => null);
    if (res?.ok) return;
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  throw new Error(`platform-api did not start:\n${readFileSync(logFile, "utf8")}`);
}

async function stopApi(api: ChildProcess) {
  if (api.exitCode !== null) return;
  const exited = new Promise(resolve => api.once("exit", resolve));
  api.kill();
  await exited;
}

/** The paths platform/nginx sends to the auth service. */
const AUTH_PATHS = /^\/api\/auth\/(sign-in\/sso|sign-out|hexgate\/handoff-token|sso\/callback\/.*|sso\/saml2\/sp\/acs\/.*)$/;

const proxy: RequestListener = (req, res) => {
  const path = req.url!.split("?")[0];
  const toAuth = AUTH_PATHS.test(path);
  if (path.startsWith("/api/auth/") && !toAuth) return void res.writeHead(404).end();
  const port = toAuth ? AUTH_PORT : API_PORT;
  const upstream = request({ host: "127.0.0.1", port, path: req.url, method: req.method, headers: req.headers }, answer => {
    res.writeHead(answer.statusCode!, answer.headers);
    answer.pipe(res);
  });
  upstream.on("error", () => res.writeHead(502).end());
  req.pipe(upstream);
};

const mcpClient: RequestListener = (req, res) => {
  if (req.url !== "/client.json") return void res.end("back in the MCP client");
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({
    client_id: `${CLIENT}/client.json`,
    client_name: "Hexgate e2e",
    redirect_uris: [`${CLIENT}/callback`],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  }));
};
