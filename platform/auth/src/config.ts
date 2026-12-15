// Settings from the environment. Everything is same-origin on the app host, so
// the public issuer URL also gives Better Auth's base URL and the one origin
// that callback URLs may point to.

export interface AuthConfig {
  databaseUrl: string;
  secret: string;
  internalToken: string;
  /** Public base URL + /api/auth, e.g. https://app.hexgate.ai/api/auth. The hand-off token's `iss`. */
  issuer: string;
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
    databaseUrl: required(env, "HEXGATE_AUTH_DATABASE_URL"),
    secret: required(env, "HEXGATE_AUTH_SECRET"),
    internalToken: required(env, "HEXGATE_AUTH_INTERNAL_TOKEN"),
    issuer,
  };
}
