export type SymbolKind = "function" | "struct" | "union" | "enum" | "typedef" | "macro" | "variable";

export type SymbolRuleAction = "always" | "if_needed" | "never" | "optional";

export interface SymbolRule {
  /** Rule action applied to matching symbol names. Later matching rules win. */
  action: SymbolRuleAction;
  /** Regular expression (or string pattern) matched against the C symbol name. */
  pattern: string | RegExp;
  /** Optional restriction to a specific declaration kind. */
  kind?: SymbolKind;
}

export type OutputFormat = "js" | "ts";

export type BindingMode = "lazy" | "eager";

/**
 * How `char *` / `wchar_t *` pointer types are mapped:
 * - `"string"` (default, ctypesgen parity): both `const char*` and `char*` map to `c_char_p` (and `wchar_t*` to `c_wchar_p`).
 * - `"const-string"`: `const char*` -> `c_char_p`, mutable `char*` -> `POINTER(c_char)` (same for `wchar_t*`).
 * - `"pointer"`: always `POINTER(c_char)` / `POINTER(c_wchar)`.
 */
export type StringPointerMode = "string" | "const-string" | "pointer";

export type CallingConvention = "cdecl" | "stdcall";

export interface PlatformLibraries {
  win32?: string[];
  darwin?: string[];
  linux?: string[];
}

export interface GenerateOptions {
  /** Header file paths to parse (resolved via cwd or includeDirs). */
  headers?: string[];
  /** Inline C header source (primarily for programmatic usage and tests). */
  source?: string;
  /** Logical filename used when `source` is provided (default `"<input>.h"`). */
  sourceName?: string;
  /** Logical library name (e.g. `"pdfium"`, `"sqlite3"`). */
  libraryName: string;
  /** Platform-specific shared library filenames (derived from `libraryName` when omitted). */
  libraries?: PlatformLibraries;
  /** Runtime search directories embedded in the generated loader. */
  runtimeLibdirs?: string[];
  /** Environment variable checked at runtime for an explicit library path override. */
  libraryEnvVar?: string;
  /** Additional C include directories (`-I`). */
  includeDirs?: string[];
  /** Preprocessor defines (`-D`, e.g. `"FPDF_USE_SKIA=1"` or `"MY_FLAG"`). */
  defines?: string[];
  /** Preprocessor undefines (`-U`). */
  undefines?: string[];
  /** Target triple passed to clang (`--target=...`) for cross-target generation. */
  target?: string;
  /** Additional raw flags passed to clang. */
  clangArgs?: string[];
  /** Path to the `clang` executable (default `process.env.CLANG ?? "clang"`). */
  clangPath?: string;
  /** Ordered symbol inclusion rules (inspired by pypdfium2-team/ctypesgen `--symbol-rules`). */
  symbolRules?: SymbolRule[];
  /** Include declarations from all non-system included headers, not only entry headers (default `false`). */
  allHeaders?: boolean;
  /** Optional header path regexes/substrings treated as primary headers. */
  headerPatterns?: (string | RegExp)[];
  /** Include declarations originating in system headers (default `false`). */
  includeSystemHeaders?: boolean;
  /** Extract `#define` constant macros (default `true`). */
  macros?: boolean;
  /** Extract C/Doxygen comments into generated JSDoc (default `true`). */
  comments?: boolean;
  /** Output format: `"js"` emits ESM `.js` + `.d.ts`; `"ts"` emits a single `.ts` file (default `"js"`). */
  format?: OutputFormat;
  /** Output path for generated `.js` or `.ts` file. Omit for in-memory generation. */
  outFile?: string;
  /** Explicit output path for generated `.d.ts` file when `format === "js"`. */
  outDtsFile?: string;
  /** Embed runtime loader preamble inline (default `true`). Set `false` for `--no-embed-preamble`. */
  embedPreamble?: boolean;
  /** Module specifier imported when `embedPreamble === false` (default `"@node-ctypes/ctypesgen/runtime"`). */
  runtimeImport?: string;
  /** Module specifier for `node-ctypes` imports (default `"node-ctypes"`). */
  nodeCtypesImport?: string;
  /** Default calling convention when not specified by AST attributes (default `"cdecl"`). */
  callingConv?: CallingConvention;
  /** Function binding strategy: `"lazy"` (bind on first access) or `"eager"` (bind in loadLibrary) (default `"lazy"`). */
  bindingMode?: BindingMode;
  /** How `char*` and `wchar_t*` map to `node-ctypes` types (default `"string"`). */
  stringPointerMode?: StringPointerMode;
  /** Generate `.on(executor)` typed adapter for `callOn()` (default `true`). */
  executor?: boolean;
  /** Custom header banner inserted at the top of generated files. */
  banner?: string;
  /** Map of C typedef names to explicit `node-ctypes` type expressions (e.g. `{ my_handle: "c_void_p" }`). */
  typeOverrides?: Record<string, string>;
  /** Working directory used to resolve relative header paths (default `process.cwd()`). */
  cwd?: string;
}

export interface NormalizedSymbolRule {
  action: SymbolRuleAction;
  pattern: RegExp;
  kind?: SymbolKind;
}

export interface NormalizedOptions {
  headers: string[];
  source?: string;
  sourceName: string;
  libraryName: string;
  libraries: Required<PlatformLibraries>;
  runtimeLibdirs: string[];
  libraryEnvVar?: string;
  includeDirs: string[];
  defines: string[];
  undefines: string[];
  target?: string;
  clangArgs: string[];
  clangPath: string;
  symbolRules: NormalizedSymbolRule[];
  allHeaders: boolean;
  headerPatterns: RegExp[];
  includeSystemHeaders: boolean;
  macros: boolean;
  comments: boolean;
  format: OutputFormat;
  outFile?: string;
  outDtsFile?: string;
  embedPreamble: boolean;
  runtimeImport: string;
  nodeCtypesImport: string;
  callingConv: CallingConvention;
  bindingMode: BindingMode;
  stringPointerMode: StringPointerMode;
  executor: boolean;
  banner: string;
  typeOverrides: Record<string, string>;
  cwd: string;
}

function compileRegex(input: string | RegExp): RegExp {
  return input instanceof RegExp ? input : new RegExp(input);
}

export function defaultLibrariesFor(libraryName: string): Required<PlatformLibraries> {
  const clean = libraryName.replace(/^lib/, "").replace(/\.(dll|so(\.\d+)*|dylib)$/i, "");
  return {
    win32: [`${clean}.dll`, `lib${clean}.dll`],
    darwin: [`lib${clean}.dylib`, `${clean}.dylib`],
    linux: [`lib${clean}.so`, `${clean}.so`],
  };
}

export function normalizeOptions(options: GenerateOptions): NormalizedOptions {
  if (!options.libraryName || typeof options.libraryName !== "string") {
    throw new TypeError("options.libraryName must be a non-empty string");
  }
  const headers = options.headers ?? [];
  if (headers.length === 0 && options.source === undefined) {
    throw new TypeError("At least one header path (`headers`) or inline `source` is required");
  }
  const defaults = defaultLibrariesFor(options.libraryName);
  const libraries: Required<PlatformLibraries> = {
    win32: options.libraries?.win32 ?? defaults.win32,
    darwin: options.libraries?.darwin ?? defaults.darwin,
    linux: options.libraries?.linux ?? defaults.linux,
  };
  const symbolRules: NormalizedSymbolRule[] = (options.symbolRules ?? []).map((rule) => ({
    action: rule.action,
    pattern: compileRegex(rule.pattern),
    kind: rule.kind,
  }));
  const headerPatterns = (options.headerPatterns ?? []).map(compileRegex);
  const format = options.format ?? "js";
  const outFile = options.outFile;
  const outDtsFile =
    options.outDtsFile ??
    (format === "js" && outFile !== undefined ? outFile.replace(/\.(m?js)$/i, ".d.ts") : undefined);

  return {
    headers,
    source: options.source,
    sourceName: options.sourceName ?? "<input>.h",
    libraryName: options.libraryName,
    libraries,
    runtimeLibdirs: options.runtimeLibdirs ?? [],
    libraryEnvVar: options.libraryEnvVar,
    includeDirs: options.includeDirs ?? [],
    defines: options.defines ?? [],
    undefines: options.undefines ?? [],
    target: options.target,
    clangArgs: options.clangArgs ?? [],
    clangPath: options.clangPath ?? process.env.CLANG ?? "clang",
    symbolRules,
    allHeaders: options.allHeaders ?? false,
    headerPatterns,
    includeSystemHeaders: options.includeSystemHeaders ?? false,
    macros: options.macros ?? true,
    comments: options.comments ?? true,
    format,
    outFile,
    outDtsFile,
    embedPreamble: options.embedPreamble ?? true,
    runtimeImport: options.runtimeImport ?? "@node-ctypes/ctypesgen/runtime",
    nodeCtypesImport: options.nodeCtypesImport ?? "node-ctypes",
    callingConv: options.callingConv ?? "cdecl",
    bindingMode: options.bindingMode ?? "lazy",
    stringPointerMode: options.stringPointerMode ?? "string",
    executor: options.executor ?? true,
    banner:
      options.banner ??
      `Auto-generated by @node-ctypes/ctypesgen for "${options.libraryName}". Do not edit manually.`,
    typeOverrides: options.typeOverrides ?? {},
    cwd: options.cwd ?? process.cwd(),
  };
}
