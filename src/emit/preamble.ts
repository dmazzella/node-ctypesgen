import type { NormalizedOptions } from "../config.ts";

export interface PreambleNeeds {
  bindFunction: boolean;
  bindVariable: boolean;
  defineLazy: boolean;
  executorProxy: boolean;
}

/**
 * Emit the embedded runtime loader helpers for JS (`typed = false`) or TS (`typed = true`).
 * Only includes helpers actually referenced by the generated module (safe under `noUnusedLocals`).
 */
export function emitEmbeddedPreamble(
  options: NormalizedOptions,
  typed: boolean,
  needs: PreambleNeeds,
): string {
  const needsWinDLL = options.callingConv === "stdcall";
  const dllSelect = needsWinDLL
    ? `const DllClass = opts.dllClass ?? (spec.callingConv === "stdcall" && process.platform === "win32" ? WinDLL : CDLL);`
    : `const DllClass = opts.dllClass ?? CDLL;`;

  const blocks: string[] = [];

  if (!typed) {
    blocks.push(`function _resolveLibraryCandidates(spec, pathOrOptions) {
  if (typeof pathOrOptions === "string" || pathOrOptions === null) {
    return [pathOrOptions];
  }
  if (pathOrOptions?.path !== undefined) {
    return [pathOrOptions.path];
  }
  const candidates = [];
  const seen = new Set();
  const add = (p) => {
    if (!p || seen.has(p)) return;
    seen.add(p);
    candidates.push(p);
  };
  if (spec.libraryEnvVar) {
    const envVal = process.env[spec.libraryEnvVar];
    if (envVal && envVal.trim().length > 0) add(envVal.trim());
  }
  const plat = process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";
  const platNames = spec.libraries[plat] ?? [];
  const dirs = [...(pathOrOptions?.searchDirs ?? []), ...(spec.runtimeLibdirs ?? [])];
  for (const dir of dirs) {
    for (const file of platNames) {
      const full = _path.join(dir, file);
      if (_fs.existsSync(full)) add(full);
    }
  }
  const discovered = find_library(spec.libraryName);
  if (discovered) add(discovered);
  for (const file of platNames) add(file);
  return candidates;
}`);

    blocks.push(`function _openLibrary(spec, pathOrOptions) {
  const opts = typeof pathOrOptions === "string" || pathOrOptions === null ? { path: pathOrOptions } : (pathOrOptions ?? {});
  ${dllSelect}
  const candidates = _resolveLibraryCandidates(spec, pathOrOptions);
  const errors = [];
  for (const candidate of candidates) {
    try {
      return new DllClass(candidate, opts.libraryOptions);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(\`  - \${candidate === null ? "<process>" : candidate}: \${msg}\`);
    }
  }
  throw new Error(\`Failed to load native library "\${spec.libraryName}". Attempted candidates:\\n\${errors.join("\\n")}\`);
}`);

    if (needs.bindFunction) {
      blocks.push(`function _bindFunction(lib, symbolName, restype, argtypes, options) {
  if (options?.optional) {
    try {
      lib.symbol(symbolName);
    } catch {
      return undefined;
    }
  }
  const fnOpts = options?.abi === "stdcall" ? { abi: "stdcall" } : undefined;
  return lib.func(symbolName, restype, argtypes, fnOpts);
}`);
    }

    if (needs.bindVariable) {
      blocks.push(`function _bindVariable(lib, symbolName, type, optional) {
  if (optional) {
    try {
      return type.in_dll(lib, symbolName);
    } catch {
      return undefined;
    }
  }
  return type.in_dll(lib, symbolName);
}`);
    }

    if (needs.defineLazy || needs.executorProxy) {
      blocks.push(`function _defineLazy(target, propName, factory) {
  Object.defineProperty(target, propName, {
    enumerable: true,
    configurable: true,
    get() {
      const value = factory();
      Object.defineProperty(target, propName, {
        value,
        enumerable: true,
        configurable: true,
        writable: false,
      });
      return value;
    },
  });
}`);
    }

    if (needs.executorProxy) {
      blocks.push(`function _createExecutorProxy(bindings, executorTarget, functionNames) {
  const proxy = {};
  for (const name of functionNames) {
    _defineLazy(proxy, name, () => {
      const fn = bindings[name];
      if (typeof fn !== "function") return undefined;
      return (...args) => fn.callOn(executorTarget, ...args);
    });
  }
  return proxy;
}`);
    }

    return blocks.join("\n\n");
  }

  blocks.push(`export interface LibrarySpec {
  readonly libraryName: string;
  readonly libraries: {
    readonly win32: readonly string[];
    readonly darwin: readonly string[];
    readonly linux: readonly string[];
  };
  readonly runtimeLibdirs?: readonly string[];
  readonly libraryEnvVar?: string;
  readonly callingConv?: "cdecl" | "stdcall";
}`);

  blocks.push(`function _resolveLibraryCandidates(
  spec: LibrarySpec,
  pathOrOptions?: string | null | LoadLibraryOptions,
): Array<string | null> {
  if (typeof pathOrOptions === "string" || pathOrOptions === null) {
    return [pathOrOptions];
  }
  if (pathOrOptions?.path !== undefined) {
    return [pathOrOptions.path];
  }
  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (p: string | null | undefined): void => {
    if (!p || seen.has(p)) return;
    seen.add(p);
    candidates.push(p);
  };
  if (spec.libraryEnvVar) {
    const envVal = process.env[spec.libraryEnvVar];
    if (envVal && envVal.trim().length > 0) add(envVal.trim());
  }
  const plat = process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";
  const platNames = spec.libraries[plat] ?? [];
  const dirs = [...(pathOrOptions?.searchDirs ?? []), ...(spec.runtimeLibdirs ?? [])];
  for (const dir of dirs) {
    for (const file of platNames) {
      const full = _path.join(dir, file);
      if (_fs.existsSync(full)) add(full);
    }
  }
  const discovered = find_library(spec.libraryName);
  if (discovered) add(discovered);
  for (const file of platNames) add(file);
  return candidates;
}`);

  blocks.push(`function _openLibrary(
  spec: LibrarySpec,
  pathOrOptions?: string | null | LoadLibraryOptions,
): CDLL {
  const opts: LoadLibraryOptions =
    typeof pathOrOptions === "string" || pathOrOptions === null ? { path: pathOrOptions } : (pathOrOptions ?? {});
  ${dllSelect}
  const candidates = _resolveLibraryCandidates(spec, pathOrOptions);
  const errors: string[] = [];
  for (const candidate of candidates) {
    try {
      return new DllClass(candidate, opts.libraryOptions);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(\`  - \${candidate === null ? "<process>" : candidate}: \${msg}\`);
    }
  }
  throw new Error(\`Failed to load native library "\${spec.libraryName}". Attempted candidates:\\n\${errors.join("\\n")}\`);
}`);

  if (needs.bindFunction) {
    blocks.push(`function _bindFunction(
  lib: CDLL,
  symbolName: string,
  restype: FFIType | null,
  argtypes: FFIType[],
  options?: { abi?: "cdecl" | "stdcall"; optional?: boolean },
): FFIFunction | undefined {
  if (options?.optional) {
    try {
      lib.symbol(symbolName);
    } catch {
      return undefined;
    }
  }
  const fnOpts = options?.abi === "stdcall" ? { abi: "stdcall" as const } : undefined;
  return lib.func(symbolName, restype, argtypes, fnOpts);
}`);
  }

  if (needs.bindVariable) {
    blocks.push(`function _bindVariable<T>(
  lib: CDLL,
  symbolName: string,
  type: { in_dll(library: CDLL, name: string): T },
  optional?: boolean,
): T | undefined {
  if (optional) {
    try {
      return type.in_dll(lib, symbolName);
    } catch {
      return undefined;
    }
  }
  return type.in_dll(lib, symbolName);
}`);
  }

  if (needs.defineLazy || needs.executorProxy) {
    blocks.push(`function _defineLazy<T>(
  target: Record<string, unknown>,
  propName: string,
  factory: () => T,
): void {
  Object.defineProperty(target, propName, {
    enumerable: true,
    configurable: true,
    get() {
      const value = factory();
      Object.defineProperty(target, propName, {
        value,
        enumerable: true,
        configurable: true,
        writable: false,
      });
      return value;
    },
  });
}`);
  }

  if (needs.executorProxy) {
    blocks.push(`function _createExecutorProxy(
  bindings: Record<string, unknown>,
  executorTarget: ExecutorTarget,
  functionNames: readonly string[],
): Record<string, unknown> {
  const proxy: Record<string, unknown> = {};
  for (const name of functionNames) {
    _defineLazy(proxy, name, () => {
      const fn = bindings[name] as FFIFunction | undefined;
      if (typeof fn !== "function") return undefined;
      return (...args: unknown[]) => fn.callOn(executorTarget, ...args);
    });
  }
  return proxy;
}`);
  }

  return blocks.join("\n\n");
}
