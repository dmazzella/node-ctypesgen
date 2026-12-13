import fs from "node:fs";
import path from "node:path";
import type { NormalizedOptions, NormalizedSymbolRule, SymbolKind, SymbolRuleAction } from "../config.ts";
import type { IrSourceLocation } from "./model.ts";

export interface HeaderClassifier {
  isPrimary(loc: IrSourceLocation): boolean;
}

function tryRealpath(filePath: string): string {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return path.normalize(filePath);
  }
}

export function createHeaderClassifier(
  entryHeaderPaths: Iterable<string>,
  options: NormalizedOptions,
): HeaderClassifier {
  const entrySet = new Set<string>();
  for (const p of entryHeaderPaths) {
    const resolved = path.resolve(options.cwd, p);
    entrySet.add(path.normalize(resolved));
    entrySet.add(tryRealpath(resolved));
  }
  const realpathCache = new Map<string, string>();
  const getReal = (file: string): string => {
    let cached = realpathCache.get(file);
    if (cached === undefined) {
      cached = tryRealpath(file);
      realpathCache.set(file, cached);
    }
    return cached;
  };

  const hasInlineSource = options.source !== undefined;
  const normalizedSourceName = path.normalize(options.sourceName);

  return {
    isPrimary(loc: IrSourceLocation): boolean {
      if (loc.isSystemHeader && !options.includeSystemHeaders) {
        return false;
      }
      if (hasInlineSource && (loc.file === "<stdin>" || loc.file === normalizedSourceName)) {
        return true;
      }
      if (options.allHeaders) {
        return !loc.isSystemHeader || options.includeSystemHeaders;
      }
      const norm = path.normalize(loc.file);
      if (entrySet.has(norm) || entrySet.has(getReal(norm))) {
        return true;
      }
      for (const re of options.headerPatterns) {
        if (re.test(loc.file) || re.test(norm)) {
          return true;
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
): SymbolRuleAction {
  const isPrimary = classifier.isPrimary(loc);
  let action: SymbolRuleAction;
  if (loc.isSystemHeader && !includeSystemHeaders) {
    action = "if_needed";
  } else if (isPrimary) {
    action = "always";
  } else {
    action = "if_needed";
  }

  for (const rule of rules) {
    if (rule.kind !== undefined && rule.kind !== kind) continue;
    let matched = false;
    for (const candidate of names) {
      if (candidate && rule.pattern.test(candidate)) {
        matched = true;
        break;
      }
    }
    if (matched) {
      action = rule.action;
    }
  }

  return action;
}
