import { describe, expect, it } from "vitest";

import { ApiError } from "./api";
import {
  buildPut,
  isRealDomain,
  isSsoOff,
  parseDomains,
  ssoErrorCode,
  ssoErrorMessage,
  ssoWriteErrorMessage,
  type SsoConnection,
} from "./sso";

function err(status: number, detail: unknown) {
  return new ApiError(status, { detail }, `${status}`);
}

const CONN: SsoConnection = {
  protocol: "oidc",
  issuer: "https://idp.example.com",
  client_id: "cid",
  redirect_uri: "https://app.hexgate.ai/api/auth/sso/callback/sso_abc",
  scopes: ["openid", "email", "profile"],
  enforced: false,
  break_glass_user_id: null,
  needs_secret: false,
  domains: [],
};

describe("ssoErrorCode", () => {
  it("test_ssoErrorCode_happy_path", () => {
    expect(ssoErrorCode(err(404, { code: "sso_not_configured" }))).toBe(
      "sso_not_configured",
    );
  });

  it("test_when_body_has_no_code_then_null_and_feature_off", () => {
    const off = err(404, "Not Found");
    expect(ssoErrorCode(off)).toBeNull();
    expect(isSsoOff(off)).toBe(true);
    expect(isSsoOff(err(404, { code: "sso_not_configured" }))).toBe(false);
    expect(isSsoOff(err(503, { code: "sso_auth_unavailable" }))).toBe(false);
  });
});

describe("ssoErrorMessage", () => {
  it.each([
    ["sso_not_configured", /no SSO connection/],
    ["sso_domain_not_claimed", /not part of this connection/],
    ["sso_too_many_domains", /at most 50/],
    ["sso_auth_unavailable", /unreachable/],
    ["sso_txt_not_found", /TXT record was not found/],
    ["sso_secret_required", /client secret/],
  ])("test_when_%s_then_specific_message", (code, re) => {
    expect(ssoErrorMessage(err(400, { code }))).toMatch(re);
  });

  it("test_when_domain_error_then_names_the_domain", () => {
    expect(
      ssoErrorMessage(
        err(409, { code: "sso_domain_taken", domain: "acme.com" }),
      ),
    ).toContain("acme.com");
  });

  it.each(["sso_discovery_failed", "sso_issuer_not_public"])(
    "test_when_%s_then_shows_the_api_reason",
    (code) => {
      const message = "discovery document names a different issuer";
      expect(ssoErrorMessage(err(422, { code, message }))).toContain(message);
    },
  );

  it("test_when_unknown_then_generic", () => {
    expect(ssoErrorMessage(new Error("x"))).toBe(
      "Something went wrong. Try again.",
    );
  });
});

describe("ssoWriteErrorMessage", () => {
  it("test_ssoWriteErrorMessage_happy_path", () => {
    const e = err(422, { code: "sso_too_many_domains" });
    expect(ssoWriteErrorMessage(e)).toBe(ssoErrorMessage(e));
  });

  it("test_when_auth_unavailable_then_may_not_have_been_applied", () => {
    expect(
      ssoWriteErrorMessage(err(503, { code: "sso_auth_unavailable" })),
    ).toMatch(/may not have been applied/);
  });
});

describe("domains", () => {
  it("test_parseDomains_happy_path", () => {
    expect(parseDomains("A.com, b.com\n\na.com ")).toEqual(["a.com", "b.com"]);
  });

  it("test_when_placeholder_then_not_real", () => {
    expect(isRealDomain("sso_abc.sso.invalid")).toBe(false);
    expect(isRealDomain("acme.com")).toBe(true);
  });
});

describe("buildPut", () => {
  const v = {
    issuer: "https://idp.example.com",
    clientId: "cid",
    secret: "",
    domains: "acme.com",
  };

  it("test_buildPut_happy_path", () => {
    expect(buildPut(CONN, v)).toEqual({
      issuer: v.issuer,
      client_id: "cid",
      domains: ["acme.com"],
    });
  });

  it("test_when_create_without_secret_then_message", () => {
    expect(buildPut(null, v)).toMatch(/client secret/);
  });

  it("test_when_issuer_changes_without_secret_then_message", () => {
    expect(
      buildPut(CONN, { ...v, issuer: "https://other.example.com" }),
    ).toMatch(/client secret/);
  });

  it("test_when_needs_secret_then_secret_required", () => {
    expect(buildPut({ ...CONN, needs_secret: true }, v)).toMatch(/secret/);
  });

  it("test_when_secret_given_then_sent", () => {
    expect(buildPut(null, { ...v, secret: "s" })).toMatchObject({
      client_secret: "s",
    });
  });

  it("test_when_no_domains_then_message", () => {
    expect(buildPut(CONN, { ...v, domains: " " })).toMatch(/domain/);
  });
});
