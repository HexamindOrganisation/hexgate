/**
 * @hexgate/sdk/node — the loaders that read a policy bundle from disk.
 *
 * Everything else lives in `@hexgate/sdk`, which imports no Node module and
 * runs wherever Web Crypto and WebAssembly do. Only this entry point needs
 * `node:fs` (Node, Bun and Deno provide it).
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { PolicyBundle } from "./bundle.js";
import { decodeUtf8 } from "./encoding.js";
import {
  BundleIntegrityError,
  BundleLoadError,
  BundleSignatureError,
  PolicySourceError,
} from "./errors.js";
import { parseManifest } from "./manifest.js";

const MANIFEST_SUFFIX = ".bundle.json";

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/**
 * Load a `hexgate policy build` directory: `{stem}.yaml`, `{stem}.rego`,
 * `{stem}.wasm`, `{stem}.bundle.json` and, if signed,
 * `{stem}.bundle.json.sig`. A directory with several manifests is refused
 * rather than guessed. Verifies nothing: see `loadLocalBundle`.
 *
 * Unlike the Python SDK, which re-reads the yaml when verifying, the yaml
 * bytes are read here, so what is verified is what was loaded.
 */
export async function loadBundleFromDisk(directory: string): Promise<PolicyBundle> {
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
  try {
    manifestBytes = new Uint8Array(await readFile(manifestPath));
    // Parsed here too, so a bad manifest names its path as in Python.
    parseManifest(manifestBytes);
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
    regoText = decodeUtf8(await readFile(regoPath));
  } catch (error) {
    throw new BundleLoadError(`cannot read ${regoPath}: ${(error as Error).message}`, {
      cause: error,
    });
  }

  return PolicyBundle.fromFiles({
    sourcePath,
    sourceBytes: new Uint8Array(await readFile(sourcePath)),
    regoText,
    wasmBytes: new Uint8Array(await readFile(wasmPath)),
    manifestBytes,
    signature,
  });
}

export interface LocalBundleOptions {
  /**
   * Raw 32-byte Ed25519 public key. When set, the bundle must carry a valid
   * signature. When absent, only integrity is checked (dev loop).
   */
  publicKey?: Uint8Array;
}

/**
 * Load and verify a `hexgate policy build` directory, as the Python SDK does
 * for `HEXGATE_LOCAL_POLICY`: integrity first, then the signature when a
 * public key is given. Rejects with `PolicySourceError`.
 */
export async function loadLocalBundle(
  directory: string,
  options: LocalBundleOptions = {},
): Promise<PolicyBundle> {
  let bundle: PolicyBundle;
  try {
    bundle = await loadBundleFromDisk(directory);
    bundle.verifyIntegrity();
  } catch (error) {
    if (error instanceof BundleLoadError || error instanceof BundleIntegrityError) {
      throw new PolicySourceError(
        `local policy bundle at ${directory} failed to load: ${error.message}`,
        { cause: error },
      );
    }
    throw error;
  }

  if (options.publicKey !== undefined) {
    try {
      await bundle.verifySignature(options.publicKey);
    } catch (error) {
      if (error instanceof BundleSignatureError) {
        throw new PolicySourceError(
          `local policy bundle at ${directory} failed signature verification: ${error.message}`,
          { cause: error },
        );
      }
      throw error;
    }
  }
  return bundle;
}
