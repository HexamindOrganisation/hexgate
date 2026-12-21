// Minimal typings for the Web Crypto calls src/webcrypto.ts makes. Every
// runtime the SDK targets exposes `globalThis.crypto.subtle`, but neither
// lib ES2022 nor @types/node 20 declares these globals, and the DOM lib
// would add browser globals the SDK must not use.
interface CryptoKey {
  readonly type: string;
  readonly algorithm: { readonly name: string };
}

interface SubtleCrypto {
  digest(algorithm: "SHA-256", data: Uint8Array): Promise<ArrayBuffer>;
  importKey(
    format: "raw",
    keyData: Uint8Array,
    algorithm: { name: "Ed25519" },
    extractable: boolean,
    keyUsages: readonly "verify"[],
  ): Promise<CryptoKey>;
  verify(
    algorithm: { name: "Ed25519" },
    key: CryptoKey,
    signature: Uint8Array,
    data: Uint8Array,
  ): Promise<boolean>;
}
