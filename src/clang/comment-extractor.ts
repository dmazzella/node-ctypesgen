import type { ClangNode } from "./ast-types.ts";

export interface ExtractedComment {
  summary: string;
  params: Map<string, string>;
  returns?: string;
  deprecated?: string;
}

function escapeJsDocLine(line: string): string {
  return line.replace(/\*\//g, "*\\/");
}

function escapeLeadingAt(line: string): string {
  return line.replace(/^(\s*)@/, "$1\\@");
}

function sanitizeParamName(name: string): string {
  return name.replace(/\*\//g, "").replace(/\s+/g, "_").trim();
}

function collectInlineText(node: ClangNode): string {
  switch (node.kind) {
    case "TextComment": {
      const raw = node.text ?? "";
      // Clang prepends one space after `///` or ` * ` to TextComment.text; strip only that single margin space.
      return raw.startsWith(" ") ? raw.slice(1) : raw;
    }
    case "InlineCommandComment": {
      const args = node.args?.filter((a) => a.length > 0) ?? [];
      if (args.length > 0) {
        if (node.name === "c" || node.name === "p") {
          return `\`${args.join(" ")}\``;
        }
        return args.join(" ");
      }
      const inner = (node.inner ?? []).map(collectInlineText).join("").trim();
      if (inner) return inner;
      return node.name ? `\\@${node.name}` : "";
    }
    case "HTMLStartTagComment":
    case "HTMLEndTagComment":
      return "";
    case "VerbatimLineComment":
      return (node.text ?? "").trim();
    case "VerbatimBlockComment": {
      const lines = (node.inner ?? [])
        .map((c) => c.text ?? "")
        .join("\n")
        .trimEnd();
      return lines ? `\n\`\`\`c\n${lines}\n\`\`\`\n` : "";
    }
    case "VerbatimBlockLineComment":
      return node.text ?? "";
    case "ParagraphComment":
      return collectParagraphText(node);
    default:
      return (node.inner ?? []).map(collectInlineText).join("");
  }
}

/**
 * Reconstruct paragraph text cleanly: inline nodes on the same logical line
 * (e.g. `TextComment`, `InlineCommandComment`, `TextComment`) concatenate with
 * spacing preserved, while consecutive `TextComment` lines join with `\n`.
 */
function collectParagraphText(node: ClangNode): string {
  const children = node.inner ?? [];
  if (children.length === 0) return "";

  const lines: string[] = [];
  let current = "";
  let prevKind: string | undefined;

  for (const child of children) {
    const piece = collectInlineText(child);
    if (child.kind === "TextComment" && prevKind === "TextComment") {
      lines.push(current.trimEnd());
      current = piece;
    } else if (child.kind === "VerbatimBlockComment") {
      if (current.trim().length > 0) {
        lines.push(current.trimEnd());
        current = "";
      }
      lines.push(piece.trim());
    } else {
      if (
        current.length > 0 &&
        piece.length > 0 &&
        !/\s$/.test(current) &&
        !/^[\s.,;:!?)]/.test(piece)
      ) {
        current += " ";
      }
      current += piece;
    }
    prevKind = child.kind;
  }
  if (current.trim().length > 0) {
    lines.push(current.trimEnd());
  }

  return lines.join("\n").trim();
}

/**
 * Extracts structured Doxygen/C doc comment from a Clang AST declaration node's `FullComment` child.
 */
export function extractComment(node: ClangNode): ExtractedComment | undefined {
  const full = node.inner?.find((c) => c.kind === "FullComment");
  if (!full || !full.inner || full.inner.length === 0) return undefined;

  const summaryParts: string[] = [];
  const params = new Map<string, string>();
  const returnParts: string[] = [];
  const deprecatedParts: string[] = [];

  for (const child of full.inner) {
    if (child.kind === "ParagraphComment") {
      const text = collectParagraphText(child);
      if (text) summaryParts.push(text);
    } else if (child.kind === "VerbatimBlockComment") {
      const block = collectInlineText(child).trim();
      if (block) summaryParts.push(block);
    } else if (child.kind === "VerbatimLineComment") {
      const line = collectInlineText(child).trim();
      if (line) summaryParts.push(line);
    } else if (child.kind === "ParamCommandComment") {
      const paramName = child.param ? sanitizeParamName(child.param) : undefined;
      const body = (child.inner ?? [])
        .map(collectInlineText)
        .filter(Boolean)
        .join("\n")
        .trim();
      if (paramName && body) {
        const prev = params.get(paramName);
        params.set(paramName, prev ? `${prev}\n${body}` : body);
      }
    } else if (child.kind === "BlockCommandComment") {
      const cmd = (child.name ?? "").toLowerCase();
      const body = (child.inner ?? [])
        .map(collectInlineText)
        .filter(Boolean)
        .join("\n")
        .trim();
      if (cmd === "return" || cmd === "returns" || cmd === "result") {
        if (body) returnParts.push(body);
      } else if (cmd === "retval") {
        const code = child.args?.filter((a) => a.length > 0).join(" ");
        const entry = code ? (body ? `\`${code}\` — ${body}` : `\`${code}\``) : body;
        if (entry) returnParts.push(entry);
      } else if (cmd === "deprecated") {
        deprecatedParts.push(body || "Deprecated.");
      } else if (cmd === "brief" || cmd === "details" || cmd === "note" || cmd === "warning") {
        if (body) summaryParts.push(body);
      }
    }
  }

  const summary = summaryParts.join("\n\n").trim();
  const returns = returnParts.length > 0 ? returnParts.join("; ") : undefined;
  const deprecated = deprecatedParts.length > 0 ? deprecatedParts.join(" ") : undefined;
  if (!summary && params.size === 0 && !returns && !deprecated) return undefined;
  return { summary, params, returns, deprecated };
}

/**
 * Formats an `ExtractedComment` as a JSDoc comment block with the requested indentation.
 * Does NOT include a trailing newline so callers control line joining cleanly.
 */
export function formatJsDoc(comment: ExtractedComment | undefined, indent = ""): string {
  if (!comment) return "";
  const lines: string[] = [];

  if (comment.summary) {
    let inFence = false;
    for (const rawLine of comment.summary.split("\n")) {
      const safe = escapeJsDocLine(rawLine);
      if (safe.trimStart().startsWith("```")) inFence = !inFence;
      lines.push(inFence ? safe : escapeLeadingAt(safe));
    }
  }

  if (comment.params.size > 0 || comment.returns || comment.deprecated) {
    if (lines.length > 0) lines.push("");
    for (const [param, desc] of comment.params) {
      const descLines = desc.split("\n").map((l) => escapeJsDocLine(l));
      lines.push(`@param ${sanitizeParamName(param)} ${descLines[0]}`);
      for (let i = 1; i < descLines.length; i++) {
        lines.push(`  ${escapeLeadingAt(descLines[i])}`);
      }
    }
    if (comment.returns) {
      const retLines = comment.returns.split("\n").map((l) => escapeJsDocLine(l));
      lines.push(`@returns ${retLines[0]}`);
      for (let i = 1; i < retLines.length; i++) {
        lines.push(`  ${escapeLeadingAt(retLines[i])}`);
      }
    }
    if (comment.deprecated) {
      const depLines = comment.deprecated.split("\n").map((l) => escapeJsDocLine(l));
      lines.push(`@deprecated ${depLines[0]}`);
      for (let i = 1; i < depLines.length; i++) {
        lines.push(`  ${escapeLeadingAt(depLines[i])}`);
      }
    }
  }

  if (lines.length === 0) return "";
  if (lines.length === 1 && lines[0].length <= 90) {
    return `${indent}/** ${lines[0]} */`;
  }
  const formatted = lines.map((l) => (l ? `${indent} * ${l}` : `${indent} *`)).join("\n");
  return `${indent}/**\n${formatted}\n${indent} */`;
}
