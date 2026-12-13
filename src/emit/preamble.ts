import type { NormalizedOptions } from "../config.ts";
import type { EmitContext } from "./common.ts";

export interface PreambleNeeds {
  bindFunction: boolean;
  bindVariable: boolean;
  bindExternArray: boolean;
  defineLazy: boolean;
  executorProxy: boolean;
}

/**
 * Emit the embedded runtime loader helpers for JS (`typed = false`) or TS (`typed = true`).
 * Uses `__cg_*` prefixed helper names and `globalThis.*` built-ins so C declarations can never
 * shadow runtime internals, and emits only helpers actually used (safe under `noUnusedLocals`).
 */
export function emitEmbeddedPreamble(
  options: NormalizedOptions,
  typed: boolean,
  needs: PreambleNeeds,
  ctx: EmitContext,
): string {
  const cdllRef = ctx.ctRef("CDLL");
  const findLibRef = ctx.ctRef("find_library");
  const needsWinDLL = options.callingConv === "stdcall";
  const winDllRef = needsWinDLL ? ctx.ctRef("WinDLL") : cdllRef;
  const dllSelect = needsWinDLL
    ? `const DllClass = opts.dllClass ?? (spec.callingConv === "stdcall" && globalThis.process.platform === "win32" ? ${winDllRef} : ${cdllRef});`
    : `const DllClass = opts.dllClass ?? ${cdllRef};`;

  const blocks: string[] = [];

  if (!typed) {
    blocks.push(`function __cg_isFile(p) {
  try {
    return __cg_fs.statSync(p).isFile();
  } catch {
    return false;
  }
}`);

    blocks.push(`function __cg_resolveLibraryCandidates(spec, pathOrOptions) {
  if (typeof pathOrOptions === "string" || pathOrOptions === null) {
    return [pathOrOptions];
  }
  if (pathOrOptions?.path !== undefined) {
    return [pathOrOptions.path];
  }
  if (
    pathOrOptions?.libraryOptions !== undefined &&
    typeof pathOrOptions.libraryOptions === "object" &&
    pathOrOptions.libraryOptions !== null &&
    pathOrOptions.libraryOptions.handle !== undefined
  ) {
    return [null];
  }
  const candidates = [];
  const seen = new globalThis.Set();
  const add = (p) => {
    if (!p || seen.has(p)) return;
    seen.add(p);
    candidates.push(p);
  };
  if (spec.libraryEnvVar) {
    const envVal = globalThis.process.env[spec.libraryEnvVar];
    if (envVal && envVal.trim().length > 0) add(envVal.trim());
  }
  const plat = globalThis.process.platform === "win32" ? "win32" : globalThis.process.platform === "darwin" ? "darwin" : "linux";
  const platNames = spec.libraries[plat] ?? [];
  for (const dir of pathOrOptions?.searchDirs ?? []) {
    const resolvedDir = __cg_path.resolve(dir);
    for (const file of platNames) {
      if (__cg_path.isAbsolute(file)) {
        if (__cg_isFile(file)) add(file);
        continue;
      }
      const full = __cg_path.join(resolvedDir, file);
      if (__cg_isFile(full)) add(full);
    }
  }
  const baseDir = spec.baseDir ?? globalThis.process.cwd();
  for (const dir of spec.runtimeLibdirs ?? []) {
    const resolvedDir = __cg_path.isAbsolute(dir) ? dir : __cg_path.resolve(baseDir, dir);
    for (const file of platNames) {
      if (__cg_path.isAbsolute(file)) {
        if (__cg_isFile(file)) add(file);
        continue;
      }
      const full = __cg_path.join(resolvedDir, file);
      if (__cg_isFile(full)) add(full);
    }
  }
  if (!spec.libraryName.includes("/") && !spec.libraryName.includes("\\\\")) {
    const cleanName = spec.libraryName.replace(/^lib/, "").replace(/\\.(dll|so(\\.\\d+)*|dylib)$/i, "");
    const discovered = ${findLibRef}(cleanName);
    if (discovered) add(discovered);
  }
  for (const file of platNames) add(file);
  return candidates;
}`);

    blocks.push(`function __cg_openLibrary(spec, pathOrOptions) {
  const opts = typeof pathOrOptions === "string" || pathOrOptions === null ? { path: pathOrOptions } : (pathOrOptions ?? {});
  ${dllSelect}
  const candidates = __cg_resolveLibraryCandidates(spec, pathOrOptions);
  const errors = [];
  for (const candidate of candidates) {
    try {
      return new DllClass(candidate, opts.libraryOptions);
    } catch (err) {
      const msg = err instanceof globalThis.Error ? err.message : globalThis.String(err);
      errors.push(\`  - \${candidate === null ? "<process>" : candidate}: \${msg}\`);
    }
  }
  throw new globalThis.Error(\`Failed to load native library "\${spec.libraryName}". Attempted candidates:\\n\${errors.join("\\n")}\`);
}`);

    if (needs.bindFunction) {
      blocks.push(`function __cg_bindFunction(lib, symbolName, restype, argtypes, options) {
  if (options?.optional) {
    try {
      lib.symbol(symbolName);
    } catch (err) {
      if (!lib.loaded) throw err;
      return undefined;
    }
  }
  const fnOpts = options?.abi ? { abi: options.abi } : undefined;
  return lib.func(symbolName, restype, argtypes, fnOpts);
}`);
    }

    if (needs.bindVariable) {
      blocks.push(`function __cg_bindVariable(lib, symbolName, type, optional) {
  if (optional) {
    try {
      lib.symbol(symbolName);
    } catch (err) {
      if (!lib.loaded) throw err;
      return undefined;
    }
  }
  return type.in_dll(lib, symbolName);
}`);
    }

    if (needs.bindExternArray) {
      blocks.push(`function __cg_bindExternArray(lib, symbolName, pointerType, optional) {
  let addr;
  try {
    addr = lib.symbol(symbolName);
  } catch (err) {
    if (optional && lib.loaded) return undefined;
    throw err;
  }
  return pointerType.fromAddress(addr);
}`);
    }

    if (needs.defineLazy || needs.executorProxy) {
      blocks.push(`function __cg_defineLazy(target, propName, factory) {
  globalThis.Object.defineProperty(target, propName, {
    enumerable: true,
    configurable: true,
    get() {
      const value = factory();
      globalThis.Object.defineProperty(target, propName, {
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
      blocks.push(`function __cg_createExecutorProxy(bindings, executorTarget, functionNames) {
  const proxy = globalThis.Object.create(null);
  for (const name of functionNames) {
    __cg_defineLazy(proxy, name, () => {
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

  // TypeScript embedded preamble
  blocks.push(`function __cg_isFile(p: string): boolean {
  try {
    return __cg_fs.statSync(p).isFile();
  } catch {
    return false;
  }
}`);

  blocks.push(`function __cg_resolveLibraryCandidates(
  spec: LibrarySpec,
  pathOrOptions?: string | null | LoadLibraryOptions,
): Array<string | null> {
  if (typeof pathOrOptions === "string" || pathOrOptions === null) {
    return [pathOrOptions];
  }
  if (pathOrOptions?.path !== undefined) {
    return [pathOrOptions.path];
  }
  if (
    pathOrOptions?.libraryOptions !== undefined &&
    typeof pathOrOptions.libraryOptions === "object" &&
    pathOrOptions.libraryOptions.handle !== undefined
  ) {
    return [null];
  }
  const candidates: string[] = [];
  const seen = new globalThis.Set<string>();
  const add = (p: string | null | undefined): void => {
    if (!p || seen.has(p)) return;
    seen.add(p);
    candidates.push(p);
  };
  if (spec.libraryEnvVar) {
    const envVal = globalThis.process.env[spec.libraryEnvVar];
    if (envVal && envVal.trim().length > 0) add(envVal.trim());
  }
  const plat = globalThis.process.platform === "win32" ? "win32" : globalThis.process.platform === "darwin" ? "darwin" : "linux";
  const platNames = spec.libraries[plat] ?? [];
  for (const dir of pathOrOptions?.searchDirs ?? []) {
    const resolvedDir = __cg_path.resolve(dir);
    for (const file of platNames) {
      if (__cg_path.isAbsolute(file)) {
        if (__cg_isFile(file)) add(file);
        continue;
      }
      const full = __cg_path.join(resolvedDir, file);
      if (__cg_isFile(full)) add(full);
    }
  }
  const baseDir = spec.baseDir ?? globalThis.process.cwd();
  for (const dir of spec.runtimeLibdirs ?? []) {
    const resolvedDir = __cg_path.isAbsolute(dir) ? dir : __cg_path.resolve(baseDir, dir);
    for (const file of platNames) {
      if (__cg_path.isAbsolute(file)) {
        if (__cg_isFile(file)) add(file);
        continue;
      }
      const full = __cg_path.join(resolvedDir, file);
      if (__cg_isFile(full)) add(full);
    }
  }
  if (!spec.libraryName.includes("/") && !spec.libraryName.includes("\\\\")) {
    const cleanName = spec.libraryName.replace(/^lib/, "").replace(/\\.(dll|so(\\.\\d+)*|dylib)$/i, "");
    const discovered = ${findLibRef}(cleanName);
    if (discovered) add(discovered);
  }
  for (const file of platNames) add(file);
  return candidates;
}`);

  blocks.push(`function __cg_openLibrary(
  spec: LibrarySpec,
  pathOrOptions?: string | null | LoadLibraryOptions,
): ${cdllRef} {
  const opts: LoadLibraryOptions =
    typeof pathOrOptions === "string" || pathOrOptions === null ? { path: pathOrOptions } : (pathOrOptions ?? {});
  ${dllSelect}
  const candidates = __cg_resolveLibraryCandidates(spec, pathOrOptions);
  const errors: string[] = [];
  for (const candidate of candidates) {
    try {
      return new DllClass(candidate, opts.libraryOptions);
    } catch (err) {
      const msg = err instanceof globalThis.Error ? err.message : globalThis.String(err);
      errors.push(\`  - \${candidate === null ? "<process>" : candidate}: \${msg}\`);
    }
  }
  throw new globalThis.Error(\`Failed to load native library "\${spec.libraryName}". Attempted candidates:\\n\${errors.join("\\n")}\`);
}`);

  if (needs.bindFunction) {
    blocks.push(`function __cg_bindFunction(
  lib: ${cdllRef},
  symbolName: string,
  restype: unknown,
  argtypes: readonly unknown[],
  options?: { abi?: "cdecl" | "stdcall"; optional?: boolean },
): FFIFunction | undefined {
  if (options?.optional) {
    try {
      lib.symbol(symbolName);
    } catch (err) {
      if (!lib.loaded) throw err;
      return undefined;
    }
  }
  const fnOpts = options?.abi ? { abi: options.abi } : undefined;
  return lib.func(symbolName, restype as FFIType | null, argtypes as FFIType[], fnOpts);
}`);
  }

  if (needs.bindVariable) {
    blocks.push(`function __cg_bindVariable<T>(
  lib: ${cdllRef},
  symbolName: string,
  type: { in_dll(library: ${cdllRef}, name: string): T },
  optional?: boolean,
): T | undefined {
  if (optional) {
    try {
      lib.symbol(symbolName);
    } catch (err) {
      if (!lib.loaded) throw err;
      return undefined;
    }
  }
  return type.in_dll(lib, symbolName);
}`);
  }

  if (needs.bindExternArray) {
    blocks.push(`function __cg_bindExternArray<T>(
  lib: ${cdllRef},
  symbolName: string,
  pointerType: PointerTypeDef<T>,
  optional?: boolean,
): PointerInstance<T> | undefined {
  let addr: bigint;
  try {
    addr = lib.symbol(symbolName);
  } catch (err) {
    if (optional && lib.loaded) return undefined;
    throw err;
  }
  return pointerType.fromAddress(addr);
}`);
  }

  if (needs.defineLazy || needs.executorProxy) {
    blocks.push(`function __cg_defineLazy<T>(
  target: Record<string, unknown>,
  propName: string,
  factory: () => T,
): void {
  globalThis.Object.defineProperty(target, propName, {
    enumerable: true,
    configurable: true,
    get() {
      const value = factory();
      globalThis.Object.defineProperty(target, propName, {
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
    blocks.push(`function __cg_createExecutorProxy(
  bindings: Record<string, unknown>,
  executorTarget: ExecutorTarget,
  functionNames: readonly string[],
): Record<string, unknown> {
  const proxy = globalThis.Object.create(null) as Record<string, unknown>;
  for (const name of functionNames) {
    __cg_defineLazy(proxy, name, () => {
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
