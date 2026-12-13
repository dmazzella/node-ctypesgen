import fs from "node:fs";
import path from "node:path";
import {
  CDLL,
  WinDLL,
  find_library,
  type ExecutorTarget,
  type FFIFunction,
  type FFIType,
  type LibraryOptions,
} from "node-ctypes";
import type { CallingConvention, PlatformLibraries } from "../config.ts";

export interface LibrarySpec {
  readonly libraryName: string;
  readonly libraries: {
    readonly win32: readonly string[];
    readonly darwin: readonly string[];
    readonly linux: readonly string[];
  };
  readonly runtimeLibdirs?: readonly string[];
  readonly libraryEnvVar?: string;
  readonly callingConv?: CallingConvention;
}

export interface LoadLibraryOptions {
  /** Explicit library file path (or `null` for current process on POSIX). Skips search when provided. */
  path?: string | null;
  /** Additional search directories prepended before embedded `runtimeLibdirs`. */
  searchDirs?: string[];
  /** Options forwarded to `CDLL` / `WinDLL` (`mode`, `winmode`, `use_errno`, `use_last_error`, etc.). */
  libraryOptions?: number | LibraryOptions;
  /** Override the loader class (`CDLL`, `WinDLL`, or custom subclass). */
  dllClass?: typeof CDLL;
}

export interface BindFunctionOptions {
  abi?: CallingConvention;
  optional?: boolean;
}

/**
 * Resolve candidate library paths in search priority order:
 * 1. Explicit `path` argument (string or `null`)
 * 2. Environment variable (`spec.libraryEnvVar`)
 * 3. `searchDirs` + `spec.runtimeLibdirs` joined with platform filenames (if existing on disk)
 * 4. `node-ctypes`'s `find_library(spec.libraryName)`
 * 5. Raw platform filenames (for OS dynamic linker resolution)
 */
export function resolveLibraryCandidates(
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
    if (envVal && envVal.trim().length > 0) {
      add(envVal.trim());
    }
  }

  const plat =
    process.platform === "win32"
      ? "win32"
      : process.platform === "darwin"
        ? "darwin"
        : "linux";
  const platNames = spec.libraries[plat] ?? [];
  const dirs = [...(pathOrOptions?.searchDirs ?? []), ...(spec.runtimeLibdirs ?? [])];

  for (const dir of dirs) {
    for (const file of platNames) {
      const full = path.join(dir, file);
      if (fs.existsSync(full)) add(full);
    }
  }

  const discovered = find_library(spec.libraryName);
  if (discovered) add(discovered);

  for (const file of platNames) {
    add(file);
  }

  return candidates;
}

/**
 * Open a native shared library using `CDLL` (or `WinDLL` on win32 when `callingConv === "stdcall"`).
 */
export function openLibrary(
  spec: LibrarySpec,
  pathOrOptions?: string | null | LoadLibraryOptions,
): CDLL {
  const opts: LoadLibraryOptions =
    typeof pathOrOptions === "string" || pathOrOptions === null
      ? { path: pathOrOptions }
      : (pathOrOptions ?? {});

  const DllClass =
    opts.dllClass ??
    (spec.callingConv === "stdcall" && process.platform === "win32" ? WinDLL : CDLL);

  const candidates = resolveLibraryCandidates(spec, pathOrOptions);
  const errors: string[] = [];

  for (const candidate of candidates) {
    try {
      return new DllClass(candidate, opts.libraryOptions);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`  - ${candidate === null ? "<process>" : candidate}: ${msg}`);
    }
  }

  throw new Error(
    `Failed to load native library "${spec.libraryName}". Attempted candidates:\n${errors.join("\n")}`,
  );
}

/**
 * Bind an exported native function on an opened `CDLL` / `WinDLL` instance.
 * When `options.optional` is `true`, returns `undefined` if the symbol is absent.
 */
export function bindFunction(
  lib: CDLL,
  symbolName: string,
  restype: FFIType | null,
  argtypes: FFIType[],
  options?: BindFunctionOptions,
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
}

/**
 * Bind an exported global variable via `type.in_dll(lib, symbolName)`.
 * When `optional` is `true`, returns `undefined` if the symbol is absent.
 */
export function bindVariable<T>(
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
}

/**
 * Define a memoized lazy property on `target` that replaces itself with a data property on first access.
 */
export function defineLazyProperty<T>(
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
}

/**
 * Create a lazy executor-bound proxy where every bound function executes via `fn.callOn(target, ...args)`.
 */
export function createExecutorProxy<T extends Record<string, unknown>>(
  bindings: T,
  executorTarget: ExecutorTarget,
  functionNames: readonly string[],
): Record<string, ((...args: unknown[]) => Promise<unknown>) | undefined> {
  const proxy: Record<string, ((...args: unknown[]) => Promise<unknown>) | undefined> = {};
  for (const name of functionNames) {
    defineLazyProperty(proxy, name, () => {
      const fn = bindings[name] as FFIFunction | undefined;
      if (typeof fn !== "function") return undefined;
      return (...args: unknown[]) => fn.callOn(executorTarget, ...args);
    });
  }
  return proxy;
}
