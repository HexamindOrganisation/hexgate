// The environment the service boots from: the local-only trusted origins knob.
import { expect, test } from "vitest";
import { loadConfig } from "../src/config.ts";

const BASE = { HEXGATE_AUTH_DATABASE_URL: "x", HEXGATE_AUTH_SECRET: "s", HEXGATE_AUTH_INTERNAL_TOKEN: "t" };

function load(issuer: string, devOrigins?: string) {
  return loadConfig({ ...BASE, HEXGATE_AUTH_ISSUER: issuer, HEXGATE_AUTH_DEV_TRUSTED_ORIGINS: devOrigins });
}

test("test_load_config_happy_path", () => {
  expect(load("https://app.hexgate.example/api/auth").extraTrustedOrigins).toEqual([]);
});

test("test_when_dev_origins_empty_then_none_trusted", () => {
  expect(load("https://app.hexgate.example/api/auth", "").extraTrustedOrigins).toEqual([]);
});

test.each([
  "http://localhost:3000/api/auth",
  "http://127.0.0.1:3000/api/auth",
  "http://127.10.0.1/api/auth",
  "http://[::1]:3000/api/auth",
])("test_when_issuer_is_loopback_then_dev_origins_trusted %s", issuer => {
  expect(load(issuer, "http://localhost:38080, http://127.0.0.1:38081").extraTrustedOrigins).toEqual([
    "http://localhost:38080",
    "http://127.0.0.1:38081",
  ]);
});

test.each([
  "https://app.hexgate.ai/api/auth",
  "http://localhost.hexgate.ai/api/auth",
  "http://127.0.0.1.nip.io/api/auth",
  "http://10.0.0.1/api/auth",
  "http://[::2]/api/auth",
])("test_when_issuer_not_loopback_then_dev_origins_refused %s", issuer => {
  expect(() => load(issuer, "http://localhost:38080")).toThrow(/HEXGATE_AUTH_DEV_TRUSTED_ORIGINS.*loopback/);
});

test.each(["http://localhost:38080/realms/acme", "localhost:38080", "http://localhost:38080/", ""])(
  "test_when_dev_origin_is_not_an_origin_then_refused '%s'",
  entry => {
    expect(() => load("http://localhost:3000/api/auth", `http://localhost:38081,${entry}`)).toThrow(/is not an origin/);
  },
);
