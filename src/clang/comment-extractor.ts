import type { ClangNode } from "./ast-types.ts";

export interface ExtractedComment {
  summary: string;
  params: Map<string, string>;
  returns?: string;
  deprecated?: string;
}

function collectInlineText(node: ClangNode): string {
  switch (node.kind) {
    case "TextComment":
      return node.text ?? "";
    case "InlineCommandComment": {
      const cmd = node.name ?? "";
      const args = (node.inner ?? []).map(collectInlineText).join(" ").trim();
      if (cmd === "c" || cmd === "p" || cmd === "code") {
        return args ? `\`${args}\`` : "";
      }
      return args || (cmd ? `@${cmd}` : "");
    }
    case "VerbatimLineComment":
      return (node.text ?? "").trim();
    case "VerbatimBlockLineComment":
      return node.text ?? "";
    case "VerbatimBlockComment":
      return (node.inner ?? []).map(collectInlineText).join("\n");
    case "HTMLStartTagComment":
    case "HTMLEndTagComment":
      return "";
    default:
      return (node.inner ?? []).map(collectInlineText).join("");
  }
}

function normalizeParagraph(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*\*?\s?/, "").trimEnd())
    .map((line) => line.replace(/\*\//g, "*\\/"));
  // Collapse leading/trailing blank lines while preserving internal breaks.
  while (lines.length > 0 && lines[0].trim() === "") lines.shift();
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
  return lines.join("\n").trim();
}

export function extractComment(node: ClangNode): ExtractedComment | undefined {
  const full = node.inner?.find((child) => child.kind === "FullComment");
  if (!full || !full.inner || full.inner.length === 0) return undefined;

  const paragraphs: string[] = [];
  const params = new Map<string, string>();
  let returns: string | undefined;
  let deprecated: string | undefined;

  for (const child of full.inner) {
    if (child.kind === "ParagraphComment") {
      const text = normalizeParagraph((child.inner ?? []).map(collectInlineText).join("\n"));
      if (text) paragraphs.push(text);
    } else if (child.kind === "ParamCommandComment") {
      const paramName = child.param ?? child.name;
      const body = normalizeParagraph((child.inner ?? []).map(collectInlineText).join("\n"));
      if (paramName && body) params.set(paramName, body);
    } else if (child.kind === "BlockCommandComment") {
      const cmd = (child.name ?? "").toLowerCase();
      const body = normalizeParagraph((child.inner ?? []).map(collectInlineText).join("\n"));
      if (cmd === "return" || cmd === "returns" || cmd === "retval") {
        if (body) returns = returns ? `${returns}\n${body}` : body;
      } else if (cmd === "deprecated") {
        deprecated = body || "Deprecated";
      } else if (body) {
        paragraphs.push(body);
      }
    } else if (child.kind === "VerbatimBlockComment" || child.kind === "VerbatimLineComment") {
      const body = normalizeParagraph(collectInlineText(child));
      if (body) paragraphs.push(body);
    }
  }

  const summary = paragraphs.join("\n\n").trim();
  if (!summary && params.size === 0 && !returns && !deprecated) return undefined;
  return { summary, params, returns, deprecated };
}

export function formatJsDoc(comment: ExtractedComment | undefined, indent = ""): string {
  if (!comment) return "";
  const lines: string[] = [];
  if (comment.summary) {
    for (const line of comment.summary.split("\n")) {
      lines.push(line);
    }
  }
  for (const [param, desc] of comment.params) {
    const clean = desc.replace(/\s*\n\s*/g, " ");
    lines.push(`@param ${param} ${clean}`);
  }
  if (comment.returns) {
    lines.push(`@returns ${comment.returns.replace(/\s*\n\s*/g, " ")}`);
  }
  if (comment.deprecated) {
    lines.push(`@deprecated ${comment.deprecated.replace(/\s*\n\s*/g, " ")}`);
  }
  if (lines.length === 0) return "";
  if (lines.length === 1 && !lines[0].startsWith("@")) {
    return `${indent}/** ${lines[0]} */\n`;
  }
  return `${indent}/**\n${lines.map((l) => (l ? `${indent} * ${l}` : `${indent} *`)).join("\n")}\n${indent} */\n`;
}
