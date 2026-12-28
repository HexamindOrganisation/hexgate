/**
 * Single sign-on hooks: React Query reads and mutations for
 * /v1/orgs/{org_id}/sso. Every route answers 404 until the platform turns SSO
 * on, so a 404 without a ``code`` means "feature off", not "no connection".
 */

import {
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";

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

/** Mirror of platform/api schemas.py:SsoConnectionPatch. An absent field is
 * kept. */
export interface SsoConnectionPatch {
  enforced: boolean;
  break_glass_user_id?: string | null;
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

/** The provider to start SSO with, when a login was refused because this user
 * must use it; null for any other failure. */
export function ssoRequiredProvider(err: unknown): string | null {
  return ssoErrorCode(err) === "sso_required"
    ? detailField(err, "provider_id")
    : null;
}

/** The auth service is down, so the connection cannot be read; the platform
 * still takes a change to who must use SSO. */
export function isSsoAuthDown(err: unknown): boolean {
  return ssoErrorCode(err) === "sso_auth_unavailable";
}

/** SSO is switched off on the platform: the 404 carries no ``code``. */
export function isSsoOff(err: unknown): boolean {
  return (
    err instanceof ApiError && err.status === 404 && ssoErrorCode(err) === null
  );
}

/** Also shown by the form, before the server is asked. */
export const BREAK_GLASS_REQUIRED =
  "Choose the owner who can still sign in without SSO first.";

const MESSAGES: Record<string, string> = {
  sso_not_configured:
    "This organization has no SSO connection yet. Save one first.",
  sso_domain_not_claimed:
    "That domain is not part of this connection. Save it with the form, then verify.",
  sso_too_many_domains: "Too many domains: a connection holds at most 50.",
  sso_auth_unavailable:
    "The sign-in service is unreachable right now. Try again shortly.",
  sso_secret_required:
    "Enter the client secret: it is required for a new connection or when the issuer or client ID changes.",
  sso_discovery_failed:
    "The issuer was refused. It must match the one in your IdP's discovery document exactly, including any trailing slash.",
  sso_issuer_not_public:
    "The issuer and its endpoints must be public https addresses.",
  sso_break_glass_required: BREAK_GLASS_REQUIRED,
  sso_break_glass_not_owner:
    "That person is no longer an owner. Choose another one.",
  sso_break_glass_in_use:
    "This owner can still sign in without SSO. Choose another one in the organization's single sign-on settings first.",
  sso_txt_not_found:
    "The TXT record was not found yet. DNS changes can take a while; try again.",
};

/** One sentence for the owner, from an SSO error's code. */
export function ssoErrorMessage(err: unknown): string {
  const code = ssoErrorCode(err);
  if (code === "sso_domain_not_allowed") {
    const domain = detailField(err, "domain");
    return domain
      ? `${domain} cannot be claimed (public suffixes and hexgate.ai are refused).`
      : "That domain cannot be claimed (public suffixes and hexgate.ai are refused).";
  }
  if (code === "sso_domain_taken") {
    const domain = detailField(err, "domain");
    return domain
      ? `Another organization has already verified ${domain}, a parent or a child of it.`
      : "Another organization has already verified that domain, a parent or a child of it.";
  }
  const message =
    (code && MESSAGES[code]) || "Something went wrong. Try again.";
  // The API's own reason: which check failed. It is written to be shown.
  if (code === "sso_discovery_failed" || code === "sso_issuer_not_public") {
    const reason = detailField(err, "message");
    if (reason) return `${message} Reason: ${reason}.`;
  }
  return message;
}

/** ``ssoErrorMessage`` for a failed save or delete. The 503 also covers a
 * request the auth service got but whose answer was lost, so the change may
 * have gone through there. */
export function ssoWriteErrorMessage(err: unknown): string {
  if (isSsoAuthDown(err)) {
    return "The sign-in service did not confirm the change, so it may not have been applied. Try again shortly.";
  }
  return ssoErrorMessage(err);
}

function detailField(
  err: unknown,
  key: "domain" | "message" | "provider_id",
): string | null {
  const d = (err as ApiError).detail as { detail?: Record<string, unknown> };
  const value = d?.detail?.[key];
  return typeof value === "string" ? value : null;
}

/** The provider a password login names when this user must use SSO. */
export function ssoRequiredProvider(err: unknown): string | null {
  if (ssoErrorCode(err) !== "sso_required") return null;
  return detailField(err, "provider_id");
}

const SIGN_IN_MESSAGES: Record<string, string> = {
  sso_invalid_token: "This sign-in expired or was already used. Try again.",
  sso_domain_not_allowed:
    "Your email domain is not allowed to sign in here. Ask your organization owner to verify it in Hexgate.",
  sso_user_inactive:
    "Your Hexgate account is deactivated. Contact your organization owner.",
  sso_link_needs_verified_email:
    "A Hexgate account already uses this email, and your identity provider did not mark it as verified. Ask your IT administrator to verify it.",
  sso_auth_unavailable: MESSAGES.sso_auth_unavailable,
};

/** One sentence for someone signing in, from a failed SSO request. */
export function ssoSignInErrorMessage(err: unknown): string {
  const code = ssoErrorCode(err);
  if (code && SIGN_IN_MESSAGES[code]) return SIGN_IN_MESSAGES[code];
  const status = err instanceof ApiError ? err.status : null;
  if (status === 429) return "Too many attempts. Wait a minute and try again.";
  // The auth service is down: nginx answers for it, with no code.
  if (status === 502 || status === 503 || status === 504) {
    return SIGN_IN_MESSAGES.sso_auth_unavailable;
  }
  return "Single sign-on failed. Try again, or ask your organization owner.";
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

/** After a failed write that may have gone through, read what is stored. A 4xx
 * changed nothing, and a refetch there could re-key the form and drop its
 * error. Not awaited, so the error shows without waiting for the read. */
function refetchIfUnsure(qc: QueryClient, orgId: string, err: unknown): void {
  if (err instanceof ApiError && err.status < 500) return;
  void qc.invalidateQueries({ queryKey: ssoKey(orgId) });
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
    onError: (err) => refetchIfUnsure(qc, orgId, err),
  });
}

/** Who must use SSO, and the owner exempt from it. The 204 has no body, and
 * reading the connection back needs the auth service, which this must not. */
export function usePatchSso(orgId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (body: SsoConnectionPatch): Promise<void> => {
      await send(`/v1/orgs/${orgId}/sso`, {
        method: "PATCH",
        body: JSON.stringify(body),
      });
    },
    onSuccess: (_, body) =>
      qc.setQueryData<SsoConnection | null>(
        ssoKey(orgId),
        (conn) => conn && { ...conn, ...body },
      ),
    onError: (err) => refetchIfUnsure(qc, orgId, err),
  });
}

export function useDeleteSso(orgId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (): Promise<void> => {
      await send(`/v1/orgs/${orgId}/sso`, { method: "DELETE" });
    },
    onSuccess: () => qc.setQueryData(ssoKey(orgId), null),
    onError: (err) => refetchIfUnsure(qc, orgId, err),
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
