/**
 * Single sign-on hooks: React Query reads and mutations for
 * /v1/orgs/{org_id}/sso. Every route answers 404 until the platform turns SSO
 * on, so a 404 without a ``code`` means "feature off", not "no connection".
 */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { ApiError, send } from "./api";

/** Mirror of platform/api schemas.py:SsoDomainRead. */
export interface SsoDomain {
  domain: string;
  txt_name: string;
  txt_value: string;
  verified_at: string | null;
}

/** Mirror of platform/api schemas.py:SsoConnectionRead. Never carries the
 * client secret. */
export interface SsoConnection {
  protocol: string;
  issuer: string;
  client_id: string;
  redirect_uri: string;
  scopes: string[];
  enforced: boolean;
  break_glass_user_id: string | null;
  needs_secret: boolean;
  domains: SsoDomain[];
}

/** Mirror of platform/api schemas.py:SsoConnectionPut. */
export interface SsoConnectionPut {
  issuer: string;
  client_id: string;
  /** Omit to keep the secret the auth service holds. */
  client_secret?: string;
  domains: string[];
}

function ssoKey(orgId: string) {
  return ["org-sso", orgId] as const;
}

/** The ``code`` of an SSO error body, or null for any other failure. */
export function ssoErrorCode(err: unknown): string | null {
  if (!(err instanceof ApiError)) return null;
  const body = err.detail;
  if (typeof body !== "object" || body === null || !("detail" in body)) {
    return null;
  }
  const d = (body as { detail: unknown }).detail;
  if (typeof d !== "object" || d === null || !("code" in d)) return null;
  const code = (d as { code: unknown }).code;
  return typeof code === "string" ? code : null;
}

/** SSO is switched off on the platform: the 404 carries no ``code``. */
export function isSsoOff(err: unknown): boolean {
  return (
    err instanceof ApiError && err.status === 404 && ssoErrorCode(err) === null
  );
}

const MESSAGES: Record<string, string> = {
  sso_not_configured:
    "This organization has no SSO connection yet. Save one first.",
  sso_domain_not_claimed:
    "That domain is not part of this connection. Save it with the form, then verify.",
  sso_too_many_domains: "Too many domains: a connection holds at most 50.",
  sso_auth_unavailable:
    "The sign-in service is unreachable right now. Nothing was changed; try again shortly.",
  sso_secret_required:
    "Enter the client secret: it is required for a new connection or when the issuer or client ID changes.",
  sso_discovery_failed:
    "Could not read the identity provider's discovery document at that issuer.",
  sso_issuer_not_public: "The issuer must be a public https address.",
  sso_txt_not_found:
    "The TXT record was not found yet. DNS changes can take a while; try again.",
};

/** One sentence for the owner, from an SSO error's code. */
export function ssoErrorMessage(err: unknown): string {
  const code = ssoErrorCode(err);
  if (code === "sso_domain_not_allowed") {
    const domain = domainOf(err);
    return domain
      ? `${domain} cannot be claimed (public suffixes and hexgate.ai are refused).`
      : "That domain cannot be claimed (public suffixes and hexgate.ai are refused).";
  }
  if (code === "sso_domain_taken") {
    const domain = domainOf(err);
    return domain
      ? `Another organization has already verified ${domain}, a parent or a child of it.`
      : "Another organization has already verified that domain, a parent or a child of it.";
  }
  return (code && MESSAGES[code]) || "Something went wrong. Try again.";
}

function domainOf(err: unknown): string | null {
  const d = (err as ApiError).detail as { detail?: { domain?: unknown } };
  const domain = d?.detail?.domain;
  return typeof domain === "string" ? domain : null;
}

/** The org's connection, ``null`` when it has none. A feature-off 404 and a
 * 503 stay errors: see ``isSsoOff``. */
export function useSsoConnection(orgId: string) {
  return useQuery({
    queryKey: ssoKey(orgId),
    queryFn: async (): Promise<SsoConnection | null> => {
      try {
        const res = await send(`/v1/orgs/${orgId}/sso`);
        return (await res.json()) as SsoConnection;
      } catch (err) {
        if (
          err instanceof ApiError &&
          ssoErrorCode(err) === "sso_not_configured"
        ) {
          return null;
        }
        throw err;
      }
    },
    retry: false,
  });
}

export function usePutSso(orgId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (body: SsoConnectionPut): Promise<SsoConnection> => {
      const res = await send(`/v1/orgs/${orgId}/sso`, {
        method: "PUT",
        body: JSON.stringify(body),
      });
      return (await res.json()) as SsoConnection;
    },
    onSuccess: (conn) => qc.setQueryData(ssoKey(orgId), conn),
  });
}

export function useDeleteSso(orgId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (): Promise<void> => {
      await send(`/v1/orgs/${orgId}/sso`, { method: "DELETE" });
    },
    onSuccess: () => qc.setQueryData(ssoKey(orgId), null),
  });
}

export function useVerifySsoDomain(orgId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (domain: string): Promise<{ verified_at: string }> => {
      const res = await send(
        `/v1/orgs/${orgId}/sso/domains/${encodeURIComponent(domain)}/verify`,
        { method: "POST" },
      );
      return (await res.json()) as { verified_at: string };
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ssoKey(orgId) }),
  });
}

/** Never a real domain: the placeholder the sign-in service keeps for its own
 * bookkeeping. */
export function isRealDomain(domain: string): boolean {
  return !domain.endsWith(".sso.invalid");
}

/** One domain per line or comma; blanks dropped, repeats kept once. */
export function parseDomains(text: string): string[] {
  const all = text
    .split(/[\s,]+/)
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);
  return [...new Set(all)];
}

/** The PUT body, or the sentence that says what is missing. The secret is
 * required for a new connection, after the auth service lost it, or when the
 * issuer or client ID changes; otherwise blank keeps the stored one. */
export function buildPut(
  conn: SsoConnection | null,
  v: { issuer: string; clientId: string; secret: string; domains: string },
): SsoConnectionPut | string {
  const issuer = v.issuer.trim();
  const client_id = v.clientId.trim();
  if (!issuer || !client_id) return "Issuer and client ID are required.";
  const domains = parseDomains(v.domains);
  if (domains.length === 0) return "Add at least one domain.";
  const secretNeeded =
    !conn ||
    conn.needs_secret ||
    issuer !== conn.issuer ||
    client_id !== conn.client_id;
  if (secretNeeded && !v.secret) {
    return "Enter the client secret: it is required for a new connection or when the issuer or client ID changes.";
  }
  return {
    issuer,
    client_id,
    domains,
    ...(v.secret ? { client_secret: v.secret } : {}),
  };
}
