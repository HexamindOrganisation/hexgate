// Settings from the environment. Everything is same-origin on the app host, so
// the public issuer URL also gives Better Auth's base URL and the one origin
// that callback URLs may point to.

export interface AuthConfig {
  databaseUrl: string;
  secret: string;
  internalToken: string;
  /** Public base URL + /api/auth, e.g. https://app.hexgate.ai/api/auth. The hand-off token's `iss`. */
  issuer: string;
  /** Local dev only: origins Better Auth may fetch from although they are not public (a loopback IdP). */
  extraTrustedOrigins: string[];
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AuthConfig {
  // platform-api pins this exact string as the hand-off's `iss`: refuse a
  // variant rather than normalise it here and not there.
  const issuer = required(env, "HEXGATE_AUTH_ISSUER");
  if (issuer !== `${new URL(issuer).origin}/api/auth`) {
    throw new Error("HEXGATE_AUTH_ISSUER must be the public origin + /api/auth, with no other path and no trailing slash");
  }
  return {
    extraTrustedOrigins: devTrustedOrigins(env, issuer),
    databaseUrl: required(env, "HEXGATE_AUTH_DATABASE_URL"),
    secret: required(env, "HEXGATE_AUTH_SECRET"),
    internalToken: required(env, "HEXGATE_AUTH_INTERNAL_TOKEN"),
    issuer,
  };
}

function isLoopback(url: URL): boolean {
  // URL normalises IPv4 spellings (2130706433, 0x7f.1) to dotted decimal.
  return url.hostname === "localhost" || url.hostname === "[::1]" || /^127(\.\d{1,3}){3}$/.test(url.hostname);
}

/**
 * HEXGATE_AUTH_DEV_TRUSTED_ORIGINS, comma-separated: a trusted origin skips
 * Better Auth's SSRF guard on its endpoints and passes callbackURL checks, so
 * it is accepted only on a machine whose own issuer is loopback, never on a
 * deployed stage.
 */
function devTrustedOrigins(env: NodeJS.ProcessEnv, issuer: string): string[] {
  const raw = env.HEXGATE_AUTH_DEV_TRUSTED_ORIGINS;
  if (!raw) return [];
  if (!isLoopback(new URL(issuer))) {
    throw new Error("HEXGATE_AUTH_DEV_TRUSTED_ORIGINS is for local development only: HEXGATE_AUTH_ISSUER must be on a loopback host");
  }
  return raw.split(",").map(entry => {
    const origin = entry.trim();
    if (!URL.canParse(origin) || new URL(origin).origin !== origin) {
      throw new Error(`HEXGATE_AUTH_DEV_TRUSTED_ORIGINS: '${origin}' is not an origin (scheme://host[:port], no path)`);
    }
    return origin;
  });
}
