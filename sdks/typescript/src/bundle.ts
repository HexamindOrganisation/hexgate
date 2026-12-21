import { type CombinedVerdict, combineRoleVerdicts } from "./combine.js";
import { DEFAULT_ROLE_NAME } from "./constants.js";
import type { Verdict } from "./decision.js";
import {
  BundleIntegrityError,
  BundleLoadError,
  BundleSignatureError,
  SignatureError,
} from "./errors.js";
import { type BundleManifest, parseManifest } from "./manifest.js";
import { verdictFromRego } from "./policy.js";
import { type ResolveRoleSetOptions, resolveRoleSet } from "./roles.js";
import { verifyBytes } from "./signing.js";
import { cachedWasmPolicy, type UsageInputs, type WasmPolicy } from "./wasm.js";
import { sha256Hex } from "./webcrypto.js";

/** The parts the platform serves for a bundle: no source yaml or rego. */
export interface BundleParts {
  wasmBytes: Uint8Array;
  /** Exact manifest bytes: what the signature covers. */
  manifestBytes: Uint8Array;
  /** Detached raw 64-byte Ed25519 signature, or null for unsigned bundles. */
  signature?: Uint8Array | null;
}

/**
 * Every file of a `hexgate policy build` output, already in memory. The
 * `@hexgate/sdk/node` loader reads them from disk; other runtimes can fetch
 * them however they like.
 */
export interface BundleFiles extends BundleParts {
  /** The source yaml bytes, checked against `source_hash`. */
  sourceBytes: Uint8Array;
  /** The rego text, checked against `rego_hash`. */
  regoText: string;
  /** Where the source yaml came from, for messages. Defaults to null. */
  sourcePath?: string | null;
}

interface BundleFields {
  sourcePath: string | null;
  sourceBytes: Uint8Array | null;
  regoText: string;
  wasmBytes: Uint8Array;
  manifest: BundleManifest;
  manifestBytes: Uint8Array;
  signature: Uint8Array | null;
}

interface BundleDigests {
  source: string | null;
  rego: string | null;
  wasm: string;
}

/** One tool call to evaluate against a bundle, for one role. */
export interface EvaluateInput {
  /** Role to evaluate as; null or undefined means the default policy. */
  role?: string | null;
  tool: string;
  args: Readonly<Record<string, unknown>>;
  /** Caller ABAC attributes, read by `ctx.*` constraints. */
  attributes?: Readonly<Record<string, unknown>> | null;
  /** Run facts, read by `run.*` constraints. */
  run?: Readonly<Record<string, unknown>> | null;
  usage?: UsageInputs;
}

/** One tool call to evaluate for a caller's whole role set. */
export interface EvaluateRolesInput extends Omit<EvaluateInput, "role"> {
  /** The caller's roles. Empty means no role: the default policy applies. */
  roles: Iterable<string>;
  /** Called with (total, kept) when more than the role cap were given. */
  onTruncate?: ResolveRoleSetOptions["onTruncate"];
}

/** Combined decision for a role set, with the roles actually evaluated. */
export interface RolesDecision extends CombinedVerdict {
  evaluatedRoles: (string | null)[];
}

function parseManifestOrThrow(manifestBytes: Uint8Array): BundleManifest {
  try {
    return parseManifest(manifestBytes);
  } catch (error) {
    const message = (error as Error).message;
    throw new BundleLoadError(
      message === "bundle manifest is not a JSON object"
        ? message
        : `bundle manifest is not valid JSON: ${message}`,
      { cause: error },
    );
  }
}

/**
 * A loaded policy bundle: the compiled wasm, its manifest and an optional
 * detached signature. Port of `hexgate.security.bundle.PolicyBundle`.
 *
 * Loading does not verify anything. Run both checks before trusting it:
 * `verifySignature` proves the manifest comes from the trusted signer, and
 * `verifyIntegrity` proves the files match the manifest.
 *
 * The bytes are copied and hashed once, at load time, so what is verified
 * and what is evaluated are the same bytes even if the caller's buffers
 * change afterwards.
 */
export class PolicyBundle {
  /** Path of the source yaml, or null for bundles not read from disk. */
  readonly sourcePath: string | null;
  /** Rego text, or "" for platform-served bundles. */
  readonly regoText: string;
  readonly wasmBytes: Uint8Array;
  readonly manifest: BundleManifest;
  /** Exact manifest bytes, never a re-serialization of `manifest`. */
  readonly manifestBytes: Uint8Array;
  readonly signature: Uint8Array | null;
  readonly #sourceBytes: Uint8Array | null;
  readonly #digests: BundleDigests;
  #wasmPolicy: WasmPolicy | null = null;

  private constructor(fields: BundleFields, digests: BundleDigests) {
    this.sourcePath = fields.sourcePath;
    this.#sourceBytes = fields.sourceBytes;
    this.regoText = fields.regoText;
    this.wasmBytes = fields.wasmBytes;
    this.manifest = fields.manifest;
    this.manifestBytes = fields.manifestBytes;
    this.signature = fields.signature;
    this.#digests = digests;
  }

  static async #create(fields: BundleFields): Promise<PolicyBundle> {
    const [source, rego, wasm] = await Promise.all([
      fields.sourceBytes === null ? null : sha256Hex(fields.sourceBytes),
      fields.regoText ? sha256Hex(fields.regoText) : null,
      sha256Hex(fields.wasmBytes),
    ]);
    return new PolicyBundle(fields, { source, rego, wasm });
  }

  /**
   * Build an in-memory bundle from the parts the platform serves. Only the
   * wasm hash can be checked against the manifest: there are no local source
   * or rego files.
   */
  static async fromParts(parts: BundleParts): Promise<PolicyBundle> {
    const manifestBytes = new Uint8Array(parts.manifestBytes);
    return PolicyBundle.#create({
      sourcePath: null,
      sourceBytes: null,
      regoText: "",
      wasmBytes: new Uint8Array(parts.wasmBytes),
      manifest: parseManifestOrThrow(manifestBytes),
      manifestBytes,
      signature: parts.signature ? new Uint8Array(parts.signature) : null,
    });
  }

  /**
   * Build a bundle from every file of a `hexgate policy build` output, so the
   * source and rego hashes are checked too. The rego is normalized as
   * Python's text mode reads it: `\r\n` and `\r` become `\n`.
   */
  static async fromFiles(files: BundleFiles): Promise<PolicyBundle> {
    const manifestBytes = new Uint8Array(files.manifestBytes);
    return PolicyBundle.#create({
      sourcePath: files.sourcePath ?? null,
      sourceBytes: new Uint8Array(files.sourceBytes),
      regoText: files.regoText.replace(/\r\n?/g, "\n"),
      wasmBytes: new Uint8Array(files.wasmBytes),
      manifest: parseManifestOrThrow(manifestBytes),
      manifestBytes,
      signature: files.signature ? new Uint8Array(files.signature) : null,
    });
  }

  /** Whether a detached signature was loaded with this bundle. */
  get isSigned(): boolean {
    return this.signature !== null;
  }

  get wasmHash(): string | null {
    return this.manifest.wasm_hash ?? null;
  }

  /**
   * Check the artifacts against the manifest hashes. Source and rego are
   * checked only when held (bundles built from files); the wasm hash is
   * always required, since it ties the module to the signed manifest.
   * Throws `BundleIntegrityError`.
   */
  verifyIntegrity(): void {
    const sourceHash = this.manifest.source_hash;
    const actualSource = this.#digests.source;
    if (sourceHash && this.#sourceBytes !== null && actualSource !== sourceHash) {
      throw new BundleIntegrityError(
        `source.yaml hash mismatch: manifest says ${sourceHash}, got ${actualSource}`,
      );
    }

    const regoHash = this.manifest.rego_hash;
    const actualRego = this.#digests.rego;
    if (regoHash && actualRego !== null && actualRego !== regoHash) {
      throw new BundleIntegrityError(
        `rego hash mismatch: manifest says ${regoHash}, got ${actualRego}`,
      );
    }

    const wasmHash = this.manifest.wasm_hash;
    if (wasmHash === undefined || wasmHash === null) {
      throw new BundleIntegrityError(
        "manifest has no wasm_hash — this bundle was built without the WASM step (--no-wasm); rebuild with opa available.",
      );
    }
    if (this.#digests.wasm !== wasmHash) {
      throw new BundleIntegrityError(
        `wasm hash mismatch: manifest says ${wasmHash}, got ${this.#digests.wasm}`,
      );
    }
  }

  /**
   * Verify the detached signature over the exact manifest bytes with a raw
   * 32-byte Ed25519 public key. Rejects with `BundleSignatureError`.
   */
  async verifySignature(publicKeyRaw: Uint8Array): Promise<void> {
    if (this.signature === null) {
      throw new BundleSignatureError(
        "bundle has no signature (no *.bundle.json.sig alongside the manifest); cannot verify authenticity.",
      );
    }
    try {
      await verifyBytes(this.manifestBytes, this.signature, publicKeyRaw);
    } catch (error) {
      if (error instanceof SignatureError) {
        throw new BundleSignatureError(`bundle signature verification failed: ${error.message}`, {
          cause: error,
        });
      }
      throw error;
    }
  }

  /**
   * The compiled policy, instantiated on first use and shared between
   * bundles with identical wasm bytes. Does not verify the bundle: run
   * `verifySignature` and `verifyIntegrity` first.
   */
  policy(): WasmPolicy {
    this.#wasmPolicy ??= cachedWasmPolicy(this.wasmBytes, this.#digests.wasm);
    return this.#wasmPolicy;
  }

  /**
   * Evaluate one tool call for one role through the WASM engine. A missing
   * role evaluates the `default` policy, as in the Python SDK.
   */
  evaluate(input: EvaluateInput): Verdict {
    const role = input.role || DEFAULT_ROLE_NAME;
    const rego = this.policy().decide({
      role,
      tool: input.tool,
      args: input.args,
      ctx: input.attributes ?? null,
      run: input.run ?? null,
      ...(input.usage === undefined ? {} : { usage: input.usage }),
    });
    return verdictFromRego(rego, input.tool, role);
  }

  /**
   * Evaluate one tool call for a caller's role set, as the Python enforcer
   * and `hexgate policy test --roles` do: roles are deduplicated and capped
   * (`resolveRoleSet`), then combined with ALLOW > NEEDS_APPROVAL > DENY
   * (`combineRoleVerdicts`).
   */
  evaluateRoles(input: EvaluateRolesInput): RolesDecision {
    const { roles, onTruncate, ...call } = input;
    const evaluatedRoles = resolveRoleSet(roles, onTruncate ? { onTruncate } : {});
    const combined = combineRoleVerdicts(evaluatedRoles, (role) =>
      this.evaluate({ ...call, role }),
    );
    return { ...combined, evaluatedRoles };
  }
}
