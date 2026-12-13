import path from "node:path";
import type { ClangNode } from "./ast-types.ts";

/**
 * Checks whether a Clang JSON AST contains any `MaxFieldAlignmentAttr` nodes
 * (emitted for `#pragma pack(N)`), whose numeric bit width is omitted from
 * Clang's JSON AST dump and recovered via text `-ast-dump`.
 */
export function hasMaxFieldAlignmentAttrs(node: ClangNode): boolean {
  if (node.kind === "MaxFieldAlignmentAttr") return true;
  if (node.inner) {
    for (const child of node.inner) {
      if (hasMaxFieldAlignmentAttrs(child)) return true;
    }
  }
  return false;
}

/**
 * Index of `#pragma pack(N)` byte widths extracted from `clang -Xclang -ast-dump`:
 * - `orderedPacks`: pre-order sequence of every `MaxFieldAlignmentAttr` byte alignment
 *   in the translation unit (matches JSON `-ast-dump=json` pre-order 1-to-1, immune to
 *   Windows path casing, `prev`/`parent` pointers, same-line structs, and macro expansions).
 * - `byLocKey` / `byName`: secondary lookup maps for standalone diagnostics & fallback.
 */
export interface PragmaPackIndex {
  orderedPacks: number[];
  byLocKey: Map<string, number>;
  byName: Map<string, number>;
}

const RECORD_LINE =
  /RecordDecl\s+0x[0-9a-f]+\s+(?:(?:parent|prev)\s+0x[0-9a-f]+\s+)*<((?:<[^>]*>|[^>])+)>\s+((?:(?:line:\d+:\d+|col:\d+|(?:[A-Za-z]:[\\/]|\/|<stdin>)[^:\s]+:\d+:\d+)\s+)*)(?:implicit\s+)?(struct|union)(?:\s+([A-Za-z_][A-Za-z0-9_]*))?\s+definition\b/;
const MAX_ALIGN_LINE = /MaxFieldAlignmentAttr\s+0x[0-9a-f]+\s+<(?:<[^>]*>|[^>])+>\s+(?:Implicit\s+)?(\d+)/;

function normalizeFilePath(file: string): string {
  if (file === "<stdin>" || file === "<built-in>" || file === "<command line>") return file;
  return path.normalize(file);
}

function parseLocToken(
  token: string,
  currentFile: string,
  currentLine: number,
): { file: string; line: number; col: number } | undefined {
  const trimmed = token.trim();
  const colOnly = /^col:(\d+)$/.exec(trimmed);
  if (colOnly) {
    return { file: currentFile, line: currentLine, col: Number(colOnly[1]) };
  }
  const lineCol = /^line:(\d+):(\d+)$/.exec(trimmed);
  if (lineCol) {
    return { file: currentFile, line: Number(lineCol[1]), col: Number(lineCol[2]) };
  }
  const full = /^(.+):(\d+):(\d+)$/.exec(trimmed);
  if (full) {
    return { file: normalizeFilePath(full[1]), line: Number(full[2]), col: Number(full[3]) };
  }
  return undefined;
}

export function parsePragmaPackFromTextAst(textAst: string): PragmaPackIndex {
  const orderedPacks: number[] = [];
  const byLocKey = new Map<string, number>();
  const byName = new Map<string, number>();

  let currentFile = "<stdin>";
  let currentLine = 1;
  const recordStack: Array<{ depth: number; locKeys: string[]; name?: string }> = [];

  for (const rawLine of textAst.split(/\r?\n/)) {
    const matchIndent = /^([| `\\-]*)/.exec(rawLine);
    const depth = matchIndent ? matchIndent[1].length : 0;

    // Update running file/line cursor from any full `<file:line:col>` or `line:N:M` span
    const fullFileLoc = /<((?:[A-Za-z]:[\\/]|\/\/|\\\\|\/|<stdin>)[^:>,]*):(\d+):\d+/.exec(rawLine);
    if (fullFileLoc) {
      currentFile = normalizeFilePath(fullFileLoc[1]);
      currentLine = Number(fullFileLoc[2]);
    } else {
      const relLine = /<line:(\d+):\d+/.exec(rawLine);
      if (relLine) currentLine = Number(relLine[1]);
    }

    while (recordStack.length > 0 && depth <= recordStack[recordStack.length - 1].depth) {
      recordStack.pop();
    }

    const recMatch = RECORD_LINE.exec(rawLine);
    if (recMatch) {
      const span = recMatch[1];
      const postLoc = recMatch[2]?.trim() ?? "";
      const tag = recMatch[3];
      const name = recMatch[4];

      const spanStart = span.split(",")[0]?.trim() ?? "";
      const parsedSpan = parseLocToken(spanStart, currentFile, currentLine);
      if (parsedSpan) {
        currentFile = parsedSpan.file;
        currentLine = parsedSpan.line;
      }
      const parsedDecl = postLoc ? parseLocToken(postLoc.split(/\s+/)[0] ?? "", currentFile, currentLine) : undefined;
      if (parsedDecl) {
        currentFile = parsedDecl.file;
        currentLine = parsedDecl.line;
      }

      const locKeys: string[] = [];
      for (const loc of [parsedDecl, parsedSpan]) {
        if (loc) {
          locKeys.push(`${loc.file}:${loc.line}:${loc.col}:${tag}`);
          locKeys.push(`${loc.file}:${loc.line}:${tag}`);
        }
      }
      recordStack.push({ depth, locKeys, name });
      continue;
    }

    const packMatch = MAX_ALIGN_LINE.exec(rawLine);
    if (packMatch) {
      const bits = Number(packMatch[1]);
      const bytes = Number.isInteger(bits) && bits >= 8 && bits % 8 === 0 ? bits / 8 : 0;
      orderedPacks.push(bytes);

      const top = recordStack[recordStack.length - 1];
      if (top && depth === top.depth + 2 && bytes > 0) {
        for (const k of top.locKeys) byLocKey.set(k, bytes);
        if (top.name) byName.set(top.name, bytes);
      }
    }
  }

  return { orderedPacks, byLocKey, byName };
}

/**
 * Pair every `MaxFieldAlignmentAttr` node in the JSON AST with its exact byte alignment
 * using deterministic pre-order correspondence with text `-ast-dump`.
 */
export function buildMaxFieldAlignmentMap(
  ast: ClangNode,
  pragmaPacks: PragmaPackIndex,
): Map<string, number> {
  const attrIdToBytes = new Map<string, number>();
  let idx = 0;

  const visit = (node: ClangNode): void => {
    if (node.kind === "MaxFieldAlignmentAttr") {
      const bytes = pragmaPacks.orderedPacks[idx++];
      if (bytes !== undefined && bytes > 0 && node.id) {
        attrIdToBytes.set(node.id, bytes);
      }
    }
    if (node.inner) {
      for (const child of node.inner) visit(child);
    }
  };
  visit(ast);
  return attrIdToBytes;
}
