import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  generate,
  type BindingMode,
  type CallingConvention,
  type GenerateOptions,
  type OutputFormat,
  type StringPointerMode,
  type SymbolKind,
  type SymbolRule,
  type SymbolRuleAction,
} from "./index.ts";

const VALID_ACTIONS = new Set<SymbolRuleAction>(["always", "if_needed", "never", "optional"]);
const VALID_KINDS = new Set<SymbolKind>(["function", "struct", "union", "enum", "typedef", "macro", "variable"]);

function readPackageVersion(): string {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pkgPath = path.resolve(here, "..", "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export function formatHelp(): string {
  return `Usage: ctypesgen [options] <header1.h> [header2.h ...]

Generate strict ESM + TypeScript bindings for node-ctypes from C headers via Clang AST.

Required:
  -l, --library <name>               Logical native library name (e.g. pdfium, sqlite3)
  <headers...>                       One or more C header paths (or configured via --config)

Output:
  -o, --out <file>                   Output file path (.js/.mjs/.ts; stdout if omitted)
  --out-dts <file>                   Explicit .d.ts output path when --format js
  --format <js|ts>                   Emit JS + .d.ts ("js", default) or single-file TS ("ts")
  --banner <text>                    Custom header comment banner

Library Resolution & Runtime:
  --runtime-libdir <dir>             Add runtime search directory (repeatable)
  --lib-env <ENV_VAR>                Environment variable overriding library path at runtime
  --win-lib <name>                   Windows library filename candidate (repeatable)
  --darwin-lib <name>                macOS library filename candidate (repeatable)
  --linux-lib <name>                 Linux library filename candidate (repeatable)
  --binding-mode <lazy|eager>        Function binding strategy (default: lazy)
  --calling-conv <cdecl|stdcall>     Default calling convention (default: cdecl)
  --embed-preamble / --no-embed-preamble
                                     Inline runtime helpers (default) or import from --runtime-import
  --runtime-import <specifier>       Runtime module specifier (default: @node-ctypes/ctypesgen/runtime)
  --node-ctypes-import <specifier>   node-ctypes module specifier (default: node-ctypes)
  --executor / --no-executor         Generate .on(executor) typed proxy (default: enabled)

Clang & Preprocessing:
  -I, --include <dir>                Add C include directory (repeatable)
  -D, --define <NAME[=VAL]>          Define preprocessor macro (repeatable)
  -U, --undef <NAME>                 Undefine preprocessor macro (repeatable)
  --target <triple>                  Cross-target Clang triple (e.g. x86_64-pc-windows-msvc)
  --clang <path>                     Path to clang executable (default: $CLANG or "clang")
  --clang-arg <arg>                  Extra raw argument passed to clang (repeatable)

Filtering & Codegen:
  --symbol-rule <action>:<regex>[:kind]
                                     Ordered rule: action=always|if_needed|never|optional,
                                     optional kind=function|struct|union|enum|typedef|macro|variable
  --all-headers / --no-all-headers   Include symbols from all non-system included headers
  --header-pattern <regex>           Treat matching header paths as primary (repeatable)
  --include-system / --no-include-system
                                     Also include symbols from system headers
  --string-pointer-mode <mode>       string (default) | const-string | pointer
  --type-override <name>=<expr>      Map typedef name to explicit node-ctypes expression
  --macros / --no-macros             Enable/disable #define macro constant extraction
  --comments / --no-comments         Enable/disable C/Doxygen JSDoc extraction

General:
  -c, --config <file.json>           Load GenerateOptions JSON config (CLI flags override)
  -q, --quiet                        Suppress diagnostic warnings on stderr
  -v, --version                      Show version
  -h, --help                         Show this help message
`;
}

export function parseSymbolRuleArg(raw: string): SymbolRule {
  const firstColon = raw.indexOf(":");
  if (firstColon <= 0) {
    throw new Error(`Invalid --symbol-rule "${raw}": expected <action>:<regex>[:kind]`);
  }
  const action = raw.slice(0, firstColon) as SymbolRuleAction;
  if (!VALID_ACTIONS.has(action)) {
    throw new Error(`Invalid --symbol-rule action "${action}": expected always | if_needed | never | optional`);
  }
  const rest = raw.slice(firstColon + 1);
  if (!rest || rest.startsWith(":")) {
    throw new Error(`Invalid --symbol-rule "${raw}": empty regex pattern`);
  }

  const lastColon = rest.lastIndexOf(":");
  let patternStr = rest;
  let kind: SymbolKind | undefined;
  if (lastColon > 0) {
    const tail = rest.slice(lastColon + 1);
    if (VALID_KINDS.has(tail as SymbolKind)) {
      patternStr = rest.slice(0, lastColon);
      kind = tail as SymbolKind;
    } else if (/^[a-z]+$/.test(tail) && !rest.includes("(")) {
      // Catch obvious kind typos like `never:^foo:func` while still permitting regexes with `:` (e.g. `(?:foo)`)
      throw new Error(
        `Invalid --symbol-rule kind "${tail}": expected function | struct | union | enum | typedef | macro | variable`,
      );
    }
  }
  if (!patternStr) {
    throw new Error(`Invalid --symbol-rule "${raw}": empty regex pattern`);
  }
  new RegExp(patternStr);
  return { action, pattern: patternStr, kind };
}

export interface ParsedCliArgs {
  options: GenerateOptions;
  quiet: boolean;
  help: boolean;
  version: boolean;
}

function isFileSync(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Expand `--flag=value` into `["--flag", "value"]` (stopping after `--`). */
function expandEqualsFlags(argv: readonly string[]): string[] {
  const out: string[] = [];
  let passthrough = false;
  for (const arg of argv) {
    if (passthrough) {
      out.push(arg);
      continue;
    }
    if (arg === "--") {
      passthrough = true;
      out.push(arg);
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq > 2) {
        out.push(arg.slice(0, eq), arg.slice(eq + 1));
        continue;
      }
    }
    out.push(arg);
  }
  return out;
}

export function parseCliArgs(rawArgv: readonly string[], cwd = process.cwd()): ParsedCliArgs {
  const argv = expandEqualsFlags(rawArgv);
  let help = false;
  let version = false;
  let quiet = false;
  let configPath: string | undefined;

  const headers: string[] = [];
  let libraryName: string | undefined;
  let outFile: string | undefined;
  let outDtsFile: string | undefined;
  let format: OutputFormat | undefined;
  let banner: string | undefined;
  const runtimeLibdirs: string[] = [];
  let libraryEnvVar: string | undefined;
  const winLibs: string[] = [];
  const darwinLibs: string[] = [];
  const linuxLibs: string[] = [];
  let bindingMode: BindingMode | undefined;
  let callingConv: CallingConvention | undefined;
  let embedPreamble: boolean | undefined;
  let runtimeImport: string | undefined;
  let nodeCtypesImport: string | undefined;
  let executor: boolean | undefined;
  const includeDirs: string[] = [];
  const defines: string[] = [];
  const undefines: string[] = [];
  let target: string | undefined;
  let clangPath: string | undefined;
  const clangArgs: string[] = [];
  const symbolRules: SymbolRule[] = [];
  let allHeaders: boolean | undefined;
  const headerPatterns: string[] = [];
  let includeSystemHeaders: boolean | undefined;
  let stringPointerMode: StringPointerMode | undefined;
  const typeOverrides: Record<string, string> = {};
  let macros: boolean | undefined;
  let comments: boolean | undefined;

  const takeValue = (i: number, flag: string): [string, number] => {
    const next = argv[i + 1];
    if (next === undefined) {
      throw new Error(`Missing value for option ${flag}`);
    }
    return [next, i + 1];
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      help = true;
      continue;
    }
    if (arg === "-v" || arg === "--version") {
      version = true;
      continue;
    }
    if (arg === "-q" || arg === "--quiet") {
      quiet = true;
      continue;
    }
    if (arg === "-c" || arg === "--config") {
      [configPath, i] = takeValue(i, arg);
      continue;
    }
    if (arg === "-l" || arg === "--library") {
      [libraryName, i] = takeValue(i, arg);
      continue;
    }
    if (arg === "-o" || arg === "--out") {
      [outFile, i] = takeValue(i, arg);
      continue;
    }
    if (arg === "--out-dts") {
      [outDtsFile, i] = takeValue(i, arg);
      continue;
    }
    if (arg === "--format") {
      const [val, ni] = takeValue(i, arg);
      i = ni;
      if (val !== "js" && val !== "ts") {
        throw new Error(`Invalid --format "${val}": expected "js" or "ts"`);
      }
      format = val;
      continue;
    }
    if (arg === "--banner") {
      [banner, i] = takeValue(i, arg);
      continue;
    }
    if (arg === "--runtime-libdir") {
      const [val, ni] = takeValue(i, arg);
      i = ni;
      runtimeLibdirs.push(val);
      continue;
    }
    if (arg === "--lib-env") {
      [libraryEnvVar, i] = takeValue(i, arg);
      continue;
    }
    if (arg === "--win-lib") {
      const [val, ni] = takeValue(i, arg);
      i = ni;
      winLibs.push(val);
      continue;
    }
    if (arg === "--darwin-lib") {
      const [val, ni] = takeValue(i, arg);
      i = ni;
      darwinLibs.push(val);
      continue;
    }
    if (arg === "--linux-lib") {
      const [val, ni] = takeValue(i, arg);
      i = ni;
      linuxLibs.push(val);
      continue;
    }
    if (arg === "--binding-mode") {
      const [val, ni] = takeValue(i, arg);
      i = ni;
      if (val !== "lazy" && val !== "eager") {
        throw new Error(`Invalid --binding-mode "${val}": expected "lazy" or "eager"`);
      }
      bindingMode = val;
      continue;
    }
    if (arg === "--calling-conv") {
      const [val, ni] = takeValue(i, arg);
      i = ni;
      if (val !== "cdecl" && val !== "stdcall") {
        throw new Error(`Invalid --calling-conv "${val}": expected "cdecl" or "stdcall"`);
      }
      callingConv = val;
      continue;
    }
    if (arg === "--embed-preamble") {
      embedPreamble = true;
      continue;
    }
    if (arg === "--no-embed-preamble") {
      embedPreamble = false;
      continue;
    }
    if (arg === "--runtime-import") {
      [runtimeImport, i] = takeValue(i, arg);
      continue;
    }
    if (arg === "--node-ctypes-import") {
      [nodeCtypesImport, i] = takeValue(i, arg);
      continue;
    }
    if (arg === "--executor") {
      executor = true;
      continue;
    }
    if (arg === "--no-executor") {
      executor = false;
      continue;
    }
    if (arg === "-I" || arg === "--include") {
      const [val, ni] = takeValue(i, arg);
      i = ni;
      includeDirs.push(val);
      continue;
    }
    if (arg.startsWith("-I") && arg.length > 2) {
      includeDirs.push(arg.slice(2));
      continue;
    }
    if (arg === "-D" || arg === "--define") {
      const [val, ni] = takeValue(i, arg);
      i = ni;
      defines.push(val);
      continue;
    }
    if (arg.startsWith("-D") && arg.length > 2) {
      defines.push(arg.slice(2));
      continue;
    }
    if (arg === "-U" || arg === "--undef") {
      const [val, ni] = takeValue(i, arg);
      i = ni;
      undefines.push(val);
      continue;
    }
    if (arg.startsWith("-U") && arg.length > 2) {
      undefines.push(arg.slice(2));
      continue;
    }
    if (arg === "--target") {
      [target, i] = takeValue(i, arg);
      continue;
    }
    if (arg === "--clang") {
      [clangPath, i] = takeValue(i, arg);
      continue;
    }
    if (arg === "--clang-arg") {
      const [val, ni] = takeValue(i, arg);
      i = ni;
      clangArgs.push(val);
      continue;
    }
    if (arg === "--symbol-rule") {
      const [val, ni] = takeValue(i, arg);
      i = ni;
      symbolRules.push(parseSymbolRuleArg(val));
      continue;
    }
    if (arg === "--all-headers") {
      allHeaders = true;
      continue;
    }
    if (arg === "--no-all-headers") {
      allHeaders = false;
      continue;
    }
    if (arg === "--header-pattern") {
      const [val, ni] = takeValue(i, arg);
      i = ni;
      headerPatterns.push(val);
      continue;
    }
    if (arg === "--include-system") {
      includeSystemHeaders = true;
      continue;
    }
    if (arg === "--no-include-system") {
      includeSystemHeaders = false;
      continue;
    }
    if (arg === "--string-pointer-mode") {
      const [val, ni] = takeValue(i, arg);
      i = ni;
      if (val !== "string" && val !== "const-string" && val !== "pointer") {
        throw new Error(`Invalid --string-pointer-mode "${val}": expected string | const-string | pointer`);
      }
      stringPointerMode = val;
      continue;
    }
    if (arg === "--type-override") {
      const [val, ni] = takeValue(i, arg);
      i = ni;
      const eq = val.indexOf("=");
      const rhs = eq > 0 ? val.slice(eq + 1).trim() : "";
      if (eq <= 0 || !rhs) {
        throw new Error(`Invalid --type-override "${val}": expected <name>=<expr>`);
      }
      typeOverrides[val.slice(0, eq)] = rhs;
      continue;
    }
    if (arg === "--macros") {
      macros = true;
      continue;
    }
    if (arg === "--no-macros") {
      macros = false;
      continue;
    }
    if (arg === "--comments") {
      comments = true;
      continue;
    }
    if (arg === "--no-comments") {
      comments = false;
      continue;
    }
    if (arg === "--") {
      for (let j = i + 1; j < argv.length; j++) headers.push(argv[j]);
      break;
    }
    if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    }
    headers.push(arg);
  }

  if (help || version) {
    return {
      options: { libraryName: "", headers: [] },
      quiet,
      help,
      version,
    };
  }

  let baseConfig: Partial<GenerateOptions> = {};
  let configBaseDir = cwd;
  if (configPath) {
    const resolvedConfig = path.resolve(cwd, configPath);
    const configDir = path.dirname(resolvedConfig);
    const rawJson: unknown = JSON.parse(fs.readFileSync(resolvedConfig, "utf8"));
    if (!rawJson || typeof rawJson !== "object" || Array.isArray(rawJson)) {
      throw new Error(`Config file "${configPath}" must contain a JSON object`);
    }
    baseConfig = rawJson as Partial<GenerateOptions>;
    configBaseDir = baseConfig.cwd ? path.resolve(configDir, baseConfig.cwd) : configDir;
  }

  // Resolve CLI-supplied relative paths against caller's `cwd` so `--config` directory never hijacks CLI paths
  const resolvedCliOutFile = outFile !== undefined ? path.resolve(cwd, outFile) : undefined;
  const resolvedCliOutDtsFile = outDtsFile !== undefined ? path.resolve(cwd, outDtsFile) : undefined;
  const resolvedCliIncludeDirs = includeDirs.map((d) => path.resolve(cwd, d));
  const resolvedCliHeaders = headers.map((h) => {
    const candidate = path.resolve(cwd, h);
    return isFileSync(candidate) ? candidate : h;
  });

  const effectiveOutFile =
    resolvedCliOutFile ??
    (baseConfig.outFile !== undefined ? path.resolve(configBaseDir, baseConfig.outFile) : undefined);
  const effectiveOutDtsFile =
    resolvedCliOutDtsFile ??
    (baseConfig.outDtsFile !== undefined ? path.resolve(configBaseDir, baseConfig.outDtsFile) : undefined);

  if (effectiveOutDtsFile !== undefined && effectiveOutFile === undefined) {
    throw new Error("--out-dts requires -o / --out to be specified");
  }

  const effectiveFormat: OutputFormat =
    format ??
    baseConfig.format ??
    (effectiveOutFile && /\.[mc]?ts$/i.test(effectiveOutFile) ? "ts" : "js");

  const mergedLibraries =
    winLibs.length > 0 || darwinLibs.length > 0 || linuxLibs.length > 0 || baseConfig.libraries
      ? {
          win32: winLibs.length > 0 ? winLibs : baseConfig.libraries?.win32,
          darwin: darwinLibs.length > 0 ? darwinLibs : baseConfig.libraries?.darwin,
          linux: linuxLibs.length > 0 ? linuxLibs : baseConfig.libraries?.linux,
        }
      : undefined;

  const finalLibraryName = libraryName ?? baseConfig.libraryName;
  if (!finalLibraryName) {
    throw new Error("Missing required option: -l / --library <name>");
  }

  const mergedHeaders = [...(baseConfig.headers ?? []), ...resolvedCliHeaders];
  if (mergedHeaders.length === 0 && baseConfig.source === undefined) {
    throw new Error("At least one C header file is required");
  }

  const options: GenerateOptions = {
    ...baseConfig,
    cwd: configBaseDir,
    libraryName: finalLibraryName,
    headers: mergedHeaders,
    libraries: mergedLibraries,
    outFile: effectiveOutFile,
    outDtsFile: effectiveOutDtsFile,
    format: effectiveFormat,
    banner: banner ?? baseConfig.banner,
    runtimeLibdirs: [...(baseConfig.runtimeLibdirs ?? []), ...runtimeLibdirs],
    libraryEnvVar: libraryEnvVar ?? baseConfig.libraryEnvVar,
    bindingMode: bindingMode ?? baseConfig.bindingMode,
    callingConv: callingConv ?? baseConfig.callingConv,
    embedPreamble: embedPreamble ?? baseConfig.embedPreamble,
    runtimeImport: runtimeImport ?? baseConfig.runtimeImport,
    nodeCtypesImport: nodeCtypesImport ?? baseConfig.nodeCtypesImport,
    executor: executor ?? baseConfig.executor,
    includeDirs: [...(baseConfig.includeDirs ?? []), ...resolvedCliIncludeDirs],
    defines: [...(baseConfig.defines ?? []), ...defines],
    undefines: [...(baseConfig.undefines ?? []), ...undefines],
    target: target ?? baseConfig.target,
    clangPath: clangPath ?? baseConfig.clangPath,
    clangArgs: [...(baseConfig.clangArgs ?? []), ...clangArgs],
    symbolRules: [...(baseConfig.symbolRules ?? []), ...symbolRules],
    allHeaders: allHeaders ?? baseConfig.allHeaders,
    headerPatterns: [...(baseConfig.headerPatterns ?? []), ...headerPatterns],
    includeSystemHeaders: includeSystemHeaders ?? baseConfig.includeSystemHeaders,
    stringPointerMode: stringPointerMode ?? baseConfig.stringPointerMode,
    typeOverrides: { ...(baseConfig.typeOverrides ?? {}), ...typeOverrides },
    macros: macros ?? baseConfig.macros,
    comments: comments ?? baseConfig.comments,
  };

  return { options, quiet, help, version };
}

export function runCli(
  argv: readonly string[],
  io: {
    stdout?: (text: string) => void;
    stderr?: (text: string) => void;
    cwd?: string;
  } = {},
): number {
  const stdout = io.stdout ?? ((s: string) => process.stdout.write(s));
  const stderr = io.stderr ?? ((s: string) => process.stderr.write(s));

  try {
    const parsed = parseCliArgs(argv, io.cwd ?? process.cwd());
    if (parsed.help) {
      stdout(formatHelp());
      return 0;
    }
    if (parsed.version) {
      stdout(`${readPackageVersion()}\n`);
      return 0;
    }

    const result = generate(parsed.options);

    if (!parsed.quiet && result.diagnostics.length > 0) {
      for (const diag of result.diagnostics) {
        stderr(`[ctypesgen] warning: ${diag}\n`);
      }
    }

    if (result.writtenFiles.length === 0) {
      if (result.ts !== undefined) stdout(result.ts);
      else if (result.js !== undefined) stdout(result.js);
    }

    return 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    stderr(`[ctypesgen] error: ${msg}\n`);
    return 1;
  }
}

const isDirectMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectMain) {
  process.exitCode = runCli(process.argv.slice(2));
}
