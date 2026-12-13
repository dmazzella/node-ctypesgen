import fs from "node:fs";
import path from "node:path";
import type { NormalizedOptions, NormalizedSymbolRule, SymbolKind, SymbolRuleAction } from "../config.ts";
import type { IrSourceLocation } from "./model.ts";
import { isPseudoHeaderPath } from "./lower.ts";

export interface HeaderClassifier {
  isPrimary(loc: IrSourceLocation): boolean;
  isPrimaryAny(loc: IrSourceLocation, extraLocs?: readonly IrSourceLocation[]): boolean;
}

const CASE_INSENSITIVE_FS = process.platform === "win32" || process.platform === "darwin";

function normalizeKey(filePath: string): string {
  const norm = path.normalize(filePath);
  return CASE_INSENSITIVE_FS ? norm.toLowerCase() : norm;
}

function tryRealpath(filePath: string): string {
  try {
    return fs.realpathSync.native(filePath);
  } catch {
    return path.normalize(filePath);
  }
}

export function createHeaderClassifier(
  entryHeaderPaths: Iterable<string>,
  options: NormalizedOptions,
): HeaderClassifier {
  const entrySet = new Set<string>();
  const unresolvedEntrySuffixes: string[] = [];

  for (const p of entryHeaderPaths) {
    if (p === "<stdin>" || isPseudoHeaderPath(p)) {
      entrySet.add(p);
      continue;
    }
    const resolved = path.resolve(options.cwd, p);
    entrySet.add(normalizeKey(resolved));
    entrySet.add(normalizeKey(tryRealpath(resolved)));
    if (!path.isAbsolute(p)) {
      // Support bare headers resolved via clang's own include paths (e.g. `headers: ["zlib.h"]`)
      const posixSuffix = `/${p.replace(/\\/g, "/").replace(/^\.\//, "")}`;
      unresolvedEntrySuffixes.push(CASE_INSENSITIVE_FS ? posixSuffix.toLowerCase() : posixSuffix);
    }
  }

  const realpathCache = new Map<string, string>();
  const getRealKey = (file: string): string => {
    let cached = realpathCache.get(file);
    if (cached === undefined) {
      const resolved = path.isAbsolute(file) ? file : path.resolve(options.cwd, file);
      cached = normalizeKey(tryRealpath(resolved));
      realpathCache.set(file, cached);
    }
    return cached;
  };

  const hasInlineSource = options.source !== undefined;
  const normalizedSourceName = normalizeKey(options.sourceName);

  const isPrimary = (loc: IrSourceLocation): boolean => {
    if (isPseudoHeaderPath(loc.file)) {
      return false;
    }
    if (loc.isSystemHeader && !options.includeSystemHeaders) {
      return false;
    }
    if (hasInlineSource && (loc.file === "<stdin>" || normalizeKey(loc.file) === normalizedSourceName)) {
      return true;
    }
    if (options.allHeaders) {
      return !loc.isSystemHeader || options.includeSystemHeaders;
    }
    const resolvedLoc = path.isAbsolute(loc.file) ? loc.file : path.resolve(options.cwd, loc.file);
    if (entrySet.has(normalizeKey(resolvedLoc)) || entrySet.has(getRealKey(loc.file))) {
      return true;
    }
    const posixLoc = loc.file.replace(/\\/g, "/");
    const posixLocCmp = CASE_INSENSITIVE_FS ? posixLoc.toLowerCase() : posixLoc;
    for (const suffix of unresolvedEntrySuffixes) {
      if (posixLocCmp.endsWith(suffix)) return true;
    }
    const norm = path.normalize(loc.file);
    for (const re of options.headerPatterns) {
      re.lastIndex = 0;
      if (re.test(loc.file) || re.test(norm) || re.test(posixLoc)) {
        return true;
      }
    }
    return false;
  };

  return {
    isPrimary,
    isPrimaryAny(loc: IrSourceLocation, extraLocs?: readonly IrSourceLocation[]): boolean {
      if (isPrimary(loc)) return true;
      if (extraLocs) {
        for (const extra of extraLocs) {
          if (isPrimary(extra)) return true;
        }
      }
      return false;
    },
  };
}

/**
 * Evaluate ordered symbol rules against a declaration.
 * Later matching rules win (matching pypdfium2-team/ctypesgen semantics).
 */
export function evaluateSymbolAction(
  names: readonly string[],
  kind: SymbolKind,
  loc: IrSourceLocation,
  classifier: HeaderClassifier,
  rules: readonly NormalizedSymbolRule[],
  includeSystemHeaders: boolean,
  extraLocs?: readonly IrSourceLocation[],
  initialActionOverride?: SymbolRuleAction,
): SymbolRuleAction {
  let action: SymbolRuleAction;
  if (initialActionOverride !== undefined) {
    action = initialActionOverride;
  } else if (isPseudoHeaderPath(loc.file)) {
    action = "if_needed";
  } else {
    const isPrimary = classifier.isPrimaryAny(loc, extraLocs);
    if (loc.isSystemHeader && !includeSystemHeaders && !isPrimary) {
      action = "if_needed";
    } else if (isPrimary) {
      action = "always";
    } else {
      action = "if_needed";
    }
  }

  for (const rule of rules) {
    if (rule.kind !== undefined && rule.kind !== kind) continue;
    let matched = false;
    for (const candidate of names) {
      if (candidate) {
        rule.pattern.lastIndex = 0;
        if (rule.pattern.test(candidate)) {
          matched = true;
          break;
        }
      }
    }
    if (matched) {
      action = rule.action;
    }
  }

  return action;
}
