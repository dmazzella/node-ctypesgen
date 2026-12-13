import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { NormalizedOptions } from "../config.ts";
import type { ClangTranslationUnit } from "./ast-types.ts";
import { hasMaxFieldAlignmentAttrs, parsePragmaPackFromTextAst, type PragmaPackIndex } from "./pragma-pack.ts";

export interface ClangInvocationResult {
  ast: ClangTranslationUnit;
  entryHeaderPaths: Set<string>;
  pragmaPacks: PragmaPackIndex;
  preprocessedMacros?: string;
}

function isFileSync(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function buildUmbrellaSource(options: NormalizedOptions): {
  input: string;
  includeFlagArgs: string[];
  entryHeaderPaths: Set<string>;
} {
  const entryHeaderPaths = new Set<string>();
  const includeFlagArgs: string[] = [];

  for (const header of options.headers) {
    let resolvedTarget: string | undefined;
    const direct = path.isAbsolute(header) ? header : path.resolve(options.cwd, header);
    if (isFileSync(direct)) {
      resolvedTarget = direct;
    } else {
      for (const inc of options.includeDirs) {
        const incResolved = path.resolve(options.cwd, inc, header);
        if (isFileSync(incResolved)) {
          resolvedTarget = incResolved;
          break;
        }
      }
    }

    if (resolvedTarget !== undefined) {
      entryHeaderPaths.add(resolvedTarget);
      entryHeaderPaths.add(header);
      // `-include <path>` avoids all C11 #include header-name escaping pitfalls (Windows \, UNC, quotes)
      includeFlagArgs.push("-include", resolvedTarget);
    } else {
      // Bare/system header resolved via clang's own include paths (`-I` in clangArgs or system SDKs)
      entryHeaderPaths.add(header);
      includeFlagArgs.push("-include", header);
    }
  }

  const lines: string[] = [];
  if (options.source !== undefined) {
    entryHeaderPaths.add("<stdin>");
    entryHeaderPaths.add(options.sourceName);
    lines.push(options.source);
  }
  lines.push("");
  return { input: lines.join("\n"), includeFlagArgs, entryHeaderPaths };
}

function buildCommonClangArgs(options: NormalizedOptions, includeFlagArgs: string[]): string[] {
  const args: string[] = ["-x", "c"];
  if (options.target) {
    args.push(`--target=${options.target}`);
  }
  for (const dir of options.includeDirs) {
    const resolved = path.isAbsolute(dir) ? dir : path.resolve(options.cwd, dir);
    args.push("-I", resolved);
  }
  for (const def of options.defines) {
    args.push(`-D${def}`);
  }
  for (const undef of options.undefines) {
    args.push(`-U${undef}`);
  }
  for (const extra of options.clangArgs) {
    args.push(extra);
  }
  args.push(...includeFlagArgs);
  return args;
}

function runClang(clangPath: string, args: string[], input: string, cwd: string): string {
  try {
    return execFileSync(clangPath, args, {
      cwd,
      input,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { stderr?: string; status?: number };
    if (err.code === "ENOENT") {
      throw new Error(
        `Could not find clang executable "${clangPath}". Install LLVM/Clang or pass --clang <path> (or set CLANG).`,
        { cause: error },
      );
    }
    const stderr = typeof err.stderr === "string" && err.stderr.trim() ? `\n${err.stderr.trim()}` : "";
    throw new Error(`clang failed (exit ${err.status ?? "unknown"}) while parsing C headers:${stderr}`, {
      cause: error,
    });
  }
}

export function invokeClang(options: NormalizedOptions): ClangInvocationResult {
  const { input, includeFlagArgs, entryHeaderPaths } = buildUmbrellaSource(options);
  const commonArgs = buildCommonClangArgs(options, includeFlagArgs);

  // 1. JSON AST dump (with comment parsing when enabled)
  const astArgs = [...commonArgs, "-Xclang", "-ast-dump=json", "-fsyntax-only"];
  if (options.comments) {
    astArgs.push("-fparse-all-comments");
  }
  astArgs.push("-");

  const rawJson = runClang(options.clangPath, astArgs, input, options.cwd);
  let ast: ClangTranslationUnit;
  try {
    ast = JSON.parse(rawJson) as ClangTranslationUnit;
  } catch (error) {
    throw new Error(`Failed to parse clang JSON AST output: ${(error as Error).message}`, { cause: error });
  }

  // 2. Recover #pragma pack(N) numeric byte values only when MaxFieldAlignmentAttr is present
  let pragmaPacks: PragmaPackIndex = { orderedPacks: [], byLocKey: new Map(), byName: new Map() };
  if (hasMaxFieldAlignmentAttrs(ast)) {
    const textAstArgs = [...commonArgs, "-Xclang", "-ast-dump", "-fno-color-diagnostics", "-fsyntax-only", "-"];
    const textAst = runClang(options.clangPath, textAstArgs, input, options.cwd);
    pragmaPacks = parsePragmaPackFromTextAst(textAst);
  }

  // 3. Preprocessed macro dump with linemarkers (-E -dD) when macros are enabled
  let preprocessedMacros: string | undefined;
  if (options.macros) {
    const macroArgs = [...commonArgs, "-E", "-dD", "-"];
    preprocessedMacros = runClang(options.clangPath, macroArgs, input, options.cwd);
  }

  return { ast, entryHeaderPaths, pragmaPacks, preprocessedMacros };
}
