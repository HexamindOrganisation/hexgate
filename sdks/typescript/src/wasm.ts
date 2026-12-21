import { AGENT_USAGE_ROOT, DEFAULT_ENTRYPOINT, USER_USAGE_ROOT } from "./constants.js";
import { decodeUtf8 } from "./encoding.js";
import { HexgateError } from "./errors.js";
import { sha256Hex } from "./webcrypto.js";

/**
 * Evaluate a compiled Hexgate policy (`policy.wasm`) with the runtime's
 * native WebAssembly, through OPA's WASM ABI v1. Port of
 * `hexgate.security.wasm_engine`.
 *
 * Each call resets the heap to its base, writes the input JSON with
 * `opa_malloc`, runs `opa_eval` and reads the result string, so decisions
 * are independent and the heap does not grow. JavaScript runs this
 * synchronously on one thread, so no lock is needed where Python takes one.
 */

const SUPPORTED_ABI_MAJOR = 1;
const WASM_MAGIC = [0x00, 0x61, 0x73, 0x6d];
const INITIAL_MEMORY_PAGES = 2;

/**
 * The wasm policy cannot be loaded or its evaluation failed: ABI mismatch,
 * missing entrypoint, `opa_abort`, unsupported builtin, malformed result.
 */
export class WasmEvalError extends HexgateError {}

/** Raw `{allow, requires_approval, violations}` the compiled policy emits. */
export interface RegoVerdict {
  readonly allow: boolean;
  readonly requiresApproval: boolean;
  readonly violations: readonly string[];
}

/** Usage counters exposed to `agent_usage.*` and `user_usage.*` constraints. */
export interface UsageInputs {
  agentUsage?: Readonly<Record<string, unknown>> | null;
  userUsage?: Readonly<Record<string, unknown>> | null;
}

export interface DecideInput {
  role: string;
  tool: string;
  args: Readonly<Record<string, unknown>>;
  ctx?: Readonly<Record<string, unknown>> | null;
  run?: Readonly<Record<string, unknown>> | null;
  usage?: UsageInputs;
}

interface OpaExports {
  memory?: WebAssembly.Memory;
  opa_malloc(size: number): number;
  opa_heap_ptr_get(): number;
  opa_heap_ptr_set(addr: number): void;
  opa_json_dump(valueAddr: number): number;
  opa_eval(
    reserved: number,
    entrypoint: number,
    data: number,
    input: number,
    inputLength: number,
    heap: number,
    format: number,
  ): number;
  entrypoints(): number;
  opa_wasm_abi_version?: WebAssembly.Global;
}

// Python truthiness, as `bool(payload.get(...))` applies it.
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0 || value === "") {
    return false;
  }
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return true;
}

function readCString(memory: WebAssembly.Memory, addr: number): string {
  const bytes = new Uint8Array(memory.buffer);
  if (addr >= bytes.length) {
    throw new WasmEvalError(`string address ${addr} out of memory bounds ${bytes.length}`);
  }
  let end = bytes.indexOf(0, addr);
  if (end === -1) end = bytes.length;
  return decodeUtf8(bytes.subarray(addr, end));
}

function parseDecision(raw: unknown): RegoVerdict {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new WasmEvalError(`opa_eval returned a non-list result: ${JSON.stringify(raw)}`);
  }
  const first: unknown = raw[0];
  if (typeof first !== "object" || first === null || Array.isArray(first) || !("result" in first)) {
    throw new WasmEvalError(
      `opa_eval result lacks the expected 'result' key: ${JSON.stringify(first)}`,
    );
  }
  const payload: unknown = (first as { result: unknown }).result;
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw new WasmEvalError(`opa_eval result.result is not an object: ${JSON.stringify(payload)}`);
  }
  const fields = payload as Record<string, unknown>;
  const rawViolations = pyTruthy(fields.violations) ? fields.violations : [];
  if (!Array.isArray(rawViolations) || !rawViolations.every((v) => typeof v === "string")) {
    throw new WasmEvalError(
      `opa_eval result.violations is not a list of strings: ${JSON.stringify(fields.violations)}`,
    );
  }
  return Object.freeze({
    allow: pyTruthy(fields.allow),
    requiresApproval: pyTruthy(fields.requires_approval),
    violations: Object.freeze([...rawViolations]),
  });
}

/**
 * Serialize the engine input, refusing numbers JavaScript cannot carry
 * faithfully. The decision then fails closed instead of being made on a
 * value the caller did not send:
 *
 * - NaN and Infinity, which JSON.stringify would turn into null;
 * - integers beyond Number.MAX_SAFE_INTEGER (2^53 - 1). They were already
 *   rounded when the JSON was parsed, so 2^53 + 1 reads as 2^53 and a
 *   comparison between two such values can flip from deny to allow. Every
 *   double of that magnitude is an integer, so large floats like 1e20 are
 *   refused too, where the Python SDK would accept them;
 * - BigInt, which JSON cannot encode as a number here.
 */
function encodeInput(input: unknown): Uint8Array {
  const text = JSON.stringify(input, (_key, value: unknown) => {
    if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        throw new WasmEvalError(`policy input holds a non-finite number (${value})`);
      }
      if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
        throw new WasmEvalError(
          `policy input holds an integer beyond 2^53 - 1 (${value}), which JavaScript cannot represent exactly`,
        );
      }
    } else if (typeof value === "bigint") {
      throw new WasmEvalError(`policy input holds a BigInt (${value}), which is not supported`);
    }
    return value;
  });
  return new TextEncoder().encode(text);
}

function buildImports(module: WebAssembly.Module, memory: WebAssembly.Memory) {
  let instanceMemory: WebAssembly.Memory = memory;
  const env: Record<string, WebAssembly.ImportValue> = {};
  for (const imp of WebAssembly.Module.imports(module)) {
    if (imp.name === "memory") {
      env.memory = memory;
    } else if (imp.name === "opa_abort") {
      env.opa_abort = (addr: number): undefined => {
        let message = "";
        try {
          message = `: ${readCString(instanceMemory, addr)}`;
        } catch {
          // Keep the address-only message.
        }
        throw new WasmEvalError(`opa_abort invoked (message at addr ${addr})${message}`);
      };
    } else if (/^opa_builtin[0-4]$/.test(imp.name)) {
      const arity = imp.name.slice("opa_builtin".length);
      env[imp.name] = (builtinId: number): number => {
        throw new WasmEvalError(
          `policy invoked unsupported Rego builtin (builtin${arity}, id=${builtinId}); the Hexgate constraint grammar does not expose builtins.`,
        );
      };
    } else {
      throw new WasmEvalError(
        `bundle imports ${imp.module}.${imp.name} which the host does not provide — recompile the policy or extend the host shim.`,
      );
    }
  }
  return {
    imports: { env },
    useMemory(exported: WebAssembly.Memory | undefined) {
      if (exported) instanceMemory = exported;
      return instanceMemory;
    },
  };
}

/** A loaded, evaluable Hexgate policy wasm module. */
export class WasmPolicy {
  readonly #exports: OpaExports;
  readonly #memory: WebAssembly.Memory;
  readonly #entrypointId: number;
  readonly #baseHeapPtr: number;

  private constructor(exports: OpaExports, memory: WebAssembly.Memory, entrypointId: number) {
    this.#exports = exports;
    this.#memory = memory;
    this.#entrypointId = entrypointId;
    this.#baseHeapPtr = exports.opa_heap_ptr_get();
  }

  /** Compile and instantiate a policy from raw module bytes. */
  static fromBytes(wasm: Uint8Array, entrypoint: string = DEFAULT_ENTRYPOINT): WasmPolicy {
    if (wasm.length < 4 || WASM_MAGIC.some((byte, i) => wasm[i] !== byte)) {
      throw new WasmEvalError("input is not a WebAssembly module (bad magic header)");
    }
    let module: WebAssembly.Module;
    try {
      module = new WebAssembly.Module(wasm);
    } catch (error) {
      throw new WasmEvalError(`cannot compile the policy module: ${(error as Error).message}`, {
        cause: error,
      });
    }
    const memory = new WebAssembly.Memory({ initial: INITIAL_MEMORY_PAGES });
    const { imports, useMemory } = buildImports(module, memory);
    let instance: WebAssembly.Instance;
    try {
      instance = new WebAssembly.Instance(module, imports);
    } catch (error) {
      throw new WasmEvalError(`cannot instantiate the policy module: ${(error as Error).message}`, {
        cause: error,
      });
    }
    const exports = instance.exports as unknown as OpaExports;
    const activeMemory = useMemory(exports.memory);

    const abi = exports.opa_wasm_abi_version;
    if (abi !== undefined && abi.value !== SUPPORTED_ABI_MAJOR) {
      throw new WasmEvalError(
        `bundle wasm ABI v${abi.value} is incompatible with this runtime (expected v${SUPPORTED_ABI_MAJOR}); recompile with a matching opa version.`,
      );
    }

    const entrypoints = JSON.parse(
      readCString(activeMemory, exports.opa_json_dump(exports.entrypoints())),
    ) as Record<string, number>;
    if (!Object.hasOwn(entrypoints, entrypoint)) {
      throw new WasmEvalError(
        `entrypoint "${entrypoint}" not in bundle (available: ${JSON.stringify(Object.keys(entrypoints).sort())})`,
      );
    }
    return new WasmPolicy(exports, activeMemory, entrypoints[entrypoint] as number);
  }

  /**
   * Like `fromBytes`, but reuses an instance for identical wasm bytes (LRU
   * of 16). Python keys this cache on the manifest's `wasm_hash`; here the
   * key is the sha256 of the bytes themselves, so an unverified manifest can
   * never select another module.
   */
  static async fromBytesCached(
    wasm: Uint8Array,
    entrypoint: string = DEFAULT_ENTRYPOINT,
  ): Promise<WasmPolicy> {
    return cachedWasmPolicy(wasm, await sha256Hex(wasm), entrypoint);
  }

  /** Evaluate one tool-call decision. */
  decide(input: DecideInput): RegoVerdict {
    return this.evaluate({
      role: input.role,
      tool: input.tool,
      args: input.args,
      ctx: pyTruthy(input.ctx) ? input.ctx : {},
      run: pyTruthy(input.run) ? input.run : {},
      [AGENT_USAGE_ROOT]: { ...(input.usage?.agentUsage ?? {}) },
      [USER_USAGE_ROOT]: { ...(input.usage?.userUsage ?? {}) },
    });
  }

  /** Lower level: evaluate an arbitrary input object. */
  evaluate(input: Readonly<Record<string, unknown>>): RegoVerdict {
    const exports = this.#exports;
    exports.opa_heap_ptr_set(this.#baseHeapPtr);

    const bytes = encodeInput(input);
    let raw: string;
    try {
      const inputAddr = exports.opa_malloc(bytes.length);
      new Uint8Array(this.#memory.buffer, inputAddr, bytes.length).set(bytes);
      const heap = exports.opa_heap_ptr_get();
      const resultAddr = exports.opa_eval(
        0,
        this.#entrypointId,
        0,
        inputAddr,
        bytes.length,
        heap,
        0,
      );
      raw = readCString(this.#memory, resultAddr);
    } catch (error) {
      if (error instanceof WasmEvalError) throw error;
      throw new WasmEvalError(`policy evaluation failed: ${(error as Error).message}`, {
        cause: error,
      });
    }
    return parseDecision(JSON.parse(raw));
  }
}

class WasmPolicyCache {
  static readonly MAX_ENTRIES = 16;
  readonly #policies = new Map<string, WasmPolicy>();

  getOrLoad(key: string, loader: () => WasmPolicy): WasmPolicy {
    const cached = this.#policies.get(key);
    if (cached !== undefined) {
      this.#policies.delete(key);
      this.#policies.set(key, cached);
      return cached;
    }
    const policy = loader();
    this.#policies.set(key, policy);
    while (this.#policies.size > WasmPolicyCache.MAX_ENTRIES) {
      const oldest = this.#policies.keys().next().value as string;
      this.#policies.delete(oldest);
    }
    return policy;
  }

  clear(): void {
    this.#policies.clear();
  }
}

const policyCache = new WasmPolicyCache();

/**
 * The cached policy for `wasm`, whose sha256 the caller has just computed
 * from these exact bytes (never a hash read from a manifest). Internal:
 * `PolicyBundle` hashes its wasm once at load time and keys the cache here.
 */
export function cachedWasmPolicy(
  wasm: Uint8Array,
  sha256: string,
  entrypoint: string = DEFAULT_ENTRYPOINT,
): WasmPolicy {
  return policyCache.getOrLoad(`${entrypoint}\0${sha256}`, () =>
    WasmPolicy.fromBytes(wasm, entrypoint),
  );
}

/** Empty the `fromBytesCached` cache. Mostly useful in tests. */
export function clearWasmPolicyCache(): void {
  policyCache.clear();
}
