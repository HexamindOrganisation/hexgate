import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { type CombinedVerdict, combineRoleVerdicts } from "./combine.js";
import { DEFAULT_ROLE_NAME } from "./constants.js";
import type { Verdict } from "./decision.js";
import { decodeUtf8 } from "./encoding.js";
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
import { type UsageInputs, WasmPolicy } from "./wasm.js";

const MANIFEST_SUFFIX = ".bundle.json";

/** The parts the platform serves for a bundle: no source yaml or rego. */
export interface BundleParts {
  wasmBytes: Uint8Array;
  /** Exact manifest bytes: what the signature covers. */
  manifestBytes: Uint8Array;
  /** Detached raw 64-byte Ed25519 signature, or null for unsigned bundles. */
  signature?: Uint8Array | null;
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

function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/**
 * A loaded policy bundle: the compiled wasm, its manifest and an optional
 * detached signature. Port of `hexgate.security.bundle.PolicyBundle`.
 *
 * Loading does not verify anything. Run both checks before trusting it:
 * `verifySignature` proves the manifest comes from the trusted signer, and
 * `verifyIntegrity` proves the files match the manifest.
 */
export class PolicyBundle {
  /** Path of the source yaml, or null for platform-served bundles. */
  readonly sourcePath: string | null;
  /** Rego text, or "" for platform-served bundles. */
  readonly regoText: string;
  readonly wasmBytes: Uint8Array;
  readonly manifest: BundleManifest;
  /** Exact manifest bytes, never a re-serialization of `manifest`. */
  readonly manifestBytes: Uint8Array;
  readonly signature: Uint8Array | null;
  readonly #sourceBytes: Uint8Array | null;
  #wasmPolicy: WasmPolicy | null = null;

  private constructor(fields: BundleFields) {
    this.sourcePath = fields.sourcePath;
    this.#sourceBytes = fields.sourceBytes;
    this.regoText = fields.regoText;
    this.wasmBytes = fields.wasmBytes;
    this.manifest = fields.manifest;
    this.manifestBytes = fields.manifestBytes;
    this.signature = fields.signature;
  }

  /**
   * Load a `hexgate policy build` directory: `{stem}.yaml`, `{stem}.rego`,
   * `{stem}.wasm`, `{stem}.bundle.json` and, if signed,
   * `{stem}.bundle.json.sig`. A directory with several manifests is refused
   * rather than guessed.
   *
   * Unlike the Python SDK, which re-reads the yaml when verifying, the yaml
   * bytes are read here, so what is verified is what was loaded.
   */
  static async fromDisk(directory: string): Promise<PolicyBundle> {
    let entries: string[];
    try {
      if (!(await stat(directory)).isDirectory()) {
        throw new Error("not a directory");
      }
      entries = await readdir(directory);
    } catch {
      throw new BundleLoadError(`not a directory: ${directory}`);
    }

    const manifests = entries.filter((name) => name.endsWith(MANIFEST_SUFFIX)).sort();
    if (manifests.length === 0) {
      throw new BundleLoadError(
        `no *${MANIFEST_SUFFIX} found in ${directory}; build with \`hexgate policy build\` first.`,
      );
    }
    if (manifests.length > 1) {
      throw new BundleLoadError(
        `multiple bundle manifests in ${directory}: ${JSON.stringify(manifests)} — pass an explicit path.`,
      );
    }
    const manifestName = manifests[0] as string;
    const stem = manifestName.slice(0, -MANIFEST_SUFFIX.length);
    const manifestPath = join(directory, manifestName);

    let manifestBytes: Uint8Array;
    let manifest: BundleManifest;
    try {
      manifestBytes = new Uint8Array(await readFile(manifestPath));
      manifest = parseManifest(manifestBytes);
    } catch (error) {
      throw new BundleLoadError(`cannot read ${manifestPath}: ${(error as Error).message}`, {
        cause: error,
      });
    }

    const sourcePath = join(directory, `${stem}.yaml`);
    const regoPath = join(directory, `${stem}.rego`);
    const wasmPath = join(directory, `${stem}.wasm`);
    for (const [path, name] of [
      [sourcePath, `${stem}.yaml`],
      [regoPath, `${stem}.rego`],
      [wasmPath, `${stem}.wasm`],
    ] as const) {
      if (!(await isFile(path))) {
        throw new BundleLoadError(`bundle at ${directory} is missing ${name}`);
      }
    }

    const sigPath = join(directory, `${stem}.bundle.json.sig`);
    const signature = (await isFile(sigPath)) ? new Uint8Array(await readFile(sigPath)) : null;

    let regoText: string;
    try {
      // Python reads the rego in text mode, which turns \r\n and \r into \n.
      regoText = decodeUtf8(await readFile(regoPath)).replace(/\r\n?/g, "\n");
    } catch (error) {
      throw new BundleLoadError(`cannot read ${regoPath}: ${(error as Error).message}`, {
        cause: error,
      });
    }

    return new PolicyBundle({
      sourcePath,
      sourceBytes: new Uint8Array(await readFile(sourcePath)),
      regoText,
      wasmBytes: new Uint8Array(await readFile(wasmPath)),
      manifest,
      manifestBytes,
      signature,
    });
  }

  /**
   * Build an in-memory bundle from the parts the platform serves. Only the
   * wasm hash can be checked against the manifest: there are no local source
   * or rego files.
   */
  static fromParts(parts: BundleParts): PolicyBundle {
    let manifest: BundleManifest;
    try {
      manifest = parseManifest(parts.manifestBytes);
    } catch (error) {
      const message = (error as Error).message;
      throw new BundleLoadError(
        message === "bundle manifest is not a JSON object"
          ? message
          : `bundle manifest is not valid JSON: ${message}`,
        { cause: error },
      );
    }
    return new PolicyBundle({
      sourcePath: null,
      sourceBytes: null,
      regoText: "",
      wasmBytes: parts.wasmBytes,
      manifest,
      manifestBytes: parts.manifestBytes,
      signature: parts.signature ?? null,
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
   * checked only when held (disk bundles); the wasm hash is always required,
   * since it ties the module to the signed manifest.
   * Throws `BundleIntegrityError`.
   */
  verifyIntegrity(): void {
    const sourceHash = this.manifest.source_hash;
    if (sourceHash && this.#sourceBytes !== null) {
      const actual = sha256Hex(this.#sourceBytes);
      if (actual !== sourceHash) {
        throw new BundleIntegrityError(
          `source.yaml hash mismatch: manifest says ${sourceHash}, got ${actual}`,
        );
      }
    }

    const regoHash = this.manifest.rego_hash;
    if (regoHash && this.regoText) {
      const actual = sha256Hex(this.regoText);
      if (actual !== regoHash) {
        throw new BundleIntegrityError(
          `rego hash mismatch: manifest says ${regoHash}, got ${actual}`,
        );
      }
    }

    const wasmHash = this.manifest.wasm_hash;
    if (wasmHash === undefined || wasmHash === null) {
      throw new BundleIntegrityError(
        "manifest has no wasm_hash — this bundle was built without the WASM step (--no-wasm); rebuild with opa available.",
      );
    }
    const actual = sha256Hex(this.wasmBytes);
    if (actual !== wasmHash) {
      throw new BundleIntegrityError(
        `wasm hash mismatch: manifest says ${wasmHash}, got ${actual}`,
      );
    }
  }

  /**
   * Verify the detached signature over the exact manifest bytes with a raw
   * 32-byte Ed25519 public key. Throws `BundleSignatureError`.
   */
  verifySignature(publicKeyRaw: Uint8Array): void {
    if (this.signature === null) {
      throw new BundleSignatureError(
        "bundle has no signature (no *.bundle.json.sig alongside the manifest); cannot verify authenticity.",
      );
    }
    try {
      verifyBytes(this.manifestBytes, this.signature, publicKeyRaw);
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
    this.#wasmPolicy ??= WasmPolicy.fromBytesCached(this.wasmBytes);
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
