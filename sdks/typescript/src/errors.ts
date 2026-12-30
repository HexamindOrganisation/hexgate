/** Base class for every error thrown by the SDK. */
export class HexgateError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** A signature did not verify against the given public key and payload. */
export class SignatureError extends HexgateError {}

/** A bundle directory is missing required files or is malformed. */
export class BundleLoadError extends HexgateError {}

/**
 * A bundle's content does not match the hashes in its manifest: a hand-edited
 * rego, a wasm truncated in transit, or a manifest from another build.
 */
export class BundleIntegrityError extends HexgateError {}

/**
 * A bundle's signature is missing, malformed, or fails verification.
 * Integrity is the local hash chain; the signature is authenticity.
 */
export class BundleSignatureError extends HexgateError {}

/**
 * A call to the Hexgate platform failed. `status` is the HTTP status code, or
 * null for a transport error (unreachable host, timeout) or a bad response.
 */
export class HexgateApiError extends HexgateError {
  readonly status: number | null;

  constructor(message: string, options?: ErrorOptions & { status?: number | null }) {
    super(message, options);
    this.status = options?.status ?? null;
  }
}

/**
 * A policy source (platform payload or local bundle directory) could not be
 * turned into a verified bundle. The SDK refuses to run on it rather than
 * falling back to a weaker engine.
 */
export class PolicySourceError extends HexgateError {}
