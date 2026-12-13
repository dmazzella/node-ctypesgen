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
 * Parses `MaxFieldAlignmentAttr 0x<hex> <<invalid sloc>> Implicit <bits>` lines
 * from `clang -Xclang -ast-dump -fno-color-diagnostics` into a map from AST
 * node id (`0x...`) to byte alignment (`bits / 8`).
 *
 * Also maps the enclosing `RecordDecl` id (`0x...`) -> byte pack value when the
 * JSON and text dumps are produced from separate clang runs (where pointer IDs
 * differ between processes!) by keying on `(file, line, col, tagUsed, name)`.
 */
export interface PragmaPackIndex {
  byLocKey: Map<string, number>;
  byName: Map<string, number>;
}

const RECORD_LINE =
  /RecordDecl\s+0x[0-9a-f]+\s+<((?:<[^>]*>|[^>])+)>.*?\b(struct|union)(?:\s+([A-Za-z_][A-Za-z0-9_]*))?\s+definition/;
const MAX_ALIGN_LINE = /MaxFieldAlignmentAttr\s+0x[0-9a-f]+\s+<(?:<[^>]*>|[^>])+>\s+(?:Implicit\s+)?(\d+)/;

function normalizeFileFromSpan(span: string, currentFile: string): { file: string; line: number; col: number } | undefined {
  // Examples:
  //   "/path/foo.h:12:1, line:18:1"
  //   "<stdin>:3:1, col:41"
  //   "line:10:1, line:15:1"
  //   "col:9, col:41"
  const start = span.split(",")[0]?.trim() ?? "";
  const fullMatch = /^(.+):(\d+):(\d+)$/.exec(start);
  if (fullMatch) {
    const prefix = fullMatch[1];
    const line = Number(fullMatch[2]);
    const col = Number(fullMatch[3]);
    if (prefix === "line") {
      return { file: currentFile, line, col };
    }
    return { file: prefix, line, col };
  }
  return undefined;
}

export function parsePragmaPackFromTextAst(textAst: string): PragmaPackIndex {
  const byLocKey = new Map<string, number>();
  const byName = new Map<string, number>();

  let currentFile = "<stdin>";
  let activeRecord: { depth: number; locKey?: string; name?: string } | undefined;

  for (const rawLine of textAst.split(/\r?\n/)) {
    // Track depth by leading tree characters (`|`, ` `, `-`, `` ` ``)
    const matchIndent = /^([| `\\-]*)/.exec(rawLine);
    const depth = matchIndent ? matchIndent[1].length : 0;

    // Update active file if a full file path appears in `<file:line:col>` or `<<stdin>:line:col>`
    const fileLoc = /<((?:\/|[A-Za-z]:\\|<stdin>)[^:>,]*):\d+:\d+/.exec(rawLine);
    if (fileLoc) {
      currentFile = fileLoc[1];
    }

    if (activeRecord !== undefined && depth <= activeRecord.depth) {
      activeRecord = undefined;
    }

    const recMatch = RECORD_LINE.exec(rawLine);
    if (recMatch) {
      const span = recMatch[1];
      const tag = recMatch[2];
      const name = recMatch[3];
      const parsedLoc = normalizeFileFromSpan(span, currentFile);
      if (parsedLoc) {
        currentFile = parsedLoc.file;
      }
      const locKey = parsedLoc ? `${parsedLoc.file}:${parsedLoc.line}:${tag}` : undefined;
      activeRecord = { depth, locKey, name };
      continue;
    }

    if (activeRecord !== undefined) {
      const packMatch = MAX_ALIGN_LINE.exec(rawLine);
      if (packMatch) {
        const bits = Number(packMatch[1]);
        if (Number.isInteger(bits) && bits >= 8 && bits % 8 === 0) {
          const bytes = bits / 8;
          if (activeRecord.locKey) byLocKey.set(activeRecord.locKey, bytes);
          if (activeRecord.name) byName.set(activeRecord.name, bytes);
        }
      }
    }
  }

  return { byLocKey, byName };
}
