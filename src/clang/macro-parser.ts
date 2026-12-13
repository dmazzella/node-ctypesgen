export interface RawMacroDefinition {
  name: string;
  body: string;
  file: string;
  line: number;
  isSystemHeader: boolean;
}

export type MacroValueKind = "int" | "bigint" | "float" | "string" | "bool";

export interface EvaluatedMacro {
  name: string;
  value: number | bigint | string | boolean;
  valueKind: MacroValueKind;
  raw: string;
  file: string;
  line: number;
  isSystemHeader: boolean;
}

const LINEMARKER_RE = /^#\s+(\d+)\s+"((?:[^"\\]|\\.)*)"(.*)$/;
const DEFINE_RE = /^#\s*define\s+([A-Za-z_][A-Za-z0-9_]*)(\s+(.*)|$)/;
const UNDEF_RE = /^#\s*undef\s+([A-Za-z_][A-Za-z0-9_]*)\b/;

/**
 * Extracts active object-like `#define` macros from `clang -E -dD` output,
 * tracking each macro's originating header path and whether it came from a
 * system header (linemarker flag `3`).
 */
export function collectRawMacros(preprocessed: string): Map<string, RawMacroDefinition> {
  const macros = new Map<string, RawMacroDefinition>();
  let currentFile = "<stdin>";
  let currentLine = 1;
  let isSystemHeader = false;

  const lines = preprocessed.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];

    // Join backslash-continued macro lines if any slipped through.
    while (line.endsWith("\\") && i + 1 < lines.length) {
      line = line.slice(0, -1) + lines[++i];
    }

    const lm = LINEMARKER_RE.exec(line);
    if (lm) {
      currentLine = Number(lm[1]);
      currentFile = lm[2].replace(/\\"/g, '"').replace(/\\\\/g, "\\");
      const flags = lm[3].trim().split(/\s+/).filter(Boolean);
      isSystemHeader = flags.includes("3");
      continue;
    }

    const undef = UNDEF_RE.exec(line);
    if (undef) {
      macros.delete(undef[1]);
      currentLine++;
      continue;
    }

    const def = DEFINE_RE.exec(line);
    if (def) {
      const name = def[1];
      // Function-like macro (`#define FOO(x) ...`): no whitespace before `(`
      const restStart = def[0].length - (def[2]?.length ?? 0);
      if (line[restStart] === "(") {
        currentLine++;
        continue;
      }
      const body = (def[3] ?? "").trim();
      if (body.length > 0) {
        macros.set(name, {
          name,
          body,
          file: currentFile,
          line: currentLine,
          isSystemHeader,
        });
      }
      currentLine++;
      continue;
    }

    currentLine++;
  }

  return macros;
}

// ============================================================================
// Safe C constant expression tokenizer & recursive-descent evaluator
// ============================================================================

type TokenKind = "int" | "float" | "string" | "ident" | "op" | "eof";

interface Token {
  kind: TokenKind;
  text: string;
  intValue?: bigint;
  floatValue?: number;
  stringValue?: string;
}

type EvalValue =
  | { kind: "int"; value: bigint }
  | { kind: "float"; value: number }
  | { kind: "string"; value: string }
  | { kind: "bool"; value: boolean };

function unescapeCChar(str: string, startIndex: number): { code: number; nextIndex: number } {
  const ch = str[startIndex];
  if (ch !== "\\") {
    return { code: str.codePointAt(startIndex) ?? 0, nextIndex: startIndex + (str.codePointAt(startIndex)! > 0xffff ? 2 : 1) };
  }
  const next = str[startIndex + 1];
  switch (next) {
    case "n": return { code: 0x0a, nextIndex: startIndex + 2 };
    case "r": return { code: 0x0d, nextIndex: startIndex + 2 };
    case "t": return { code: 0x09, nextIndex: startIndex + 2 };
    case "0":
    case "1":
    case "2":
    case "3":
    case "4":
    case "5":
    case "6":
    case "7": {
      const m = /^[0-7]{1,3}/.exec(str.slice(startIndex + 1));
      const oct = m ? m[0] : "0";
      return { code: Number.parseInt(oct, 8), nextIndex: startIndex + 1 + oct.length };
    }
    case "x": {
      const m = /^[0-9a-fA-F]+/.exec(str.slice(startIndex + 2));
      if (!m) throw new Error("Invalid hex escape");
      return { code: Number.parseInt(m[0], 16), nextIndex: startIndex + 2 + m[0].length };
    }
    case "u": {
      const m = /^[0-9a-fA-F]{4}/.exec(str.slice(startIndex + 2));
      if (!m) throw new Error("Invalid unicode escape");
      return { code: Number.parseInt(m[0], 16), nextIndex: startIndex + 6 };
    }
    case "U": {
      const m = /^[0-9a-fA-F]{8}/.exec(str.slice(startIndex + 2));
      if (!m) throw new Error("Invalid unicode escape");
      return { code: Number.parseInt(m[0], 16), nextIndex: startIndex + 10 };
    }
    case "\\": return { code: 0x5c, nextIndex: startIndex + 2 };
    case "'": return { code: 0x27, nextIndex: startIndex + 2 };
    case '"': return { code: 0x22, nextIndex: startIndex + 2 };
    case "a": return { code: 0x07, nextIndex: startIndex + 2 };
    case "b": return { code: 0x08, nextIndex: startIndex + 2 };
    case "f": return { code: 0x0c, nextIndex: startIndex + 2 };
    case "v": return { code: 0x0b, nextIndex: startIndex + 2 };
    default:
      if (next === undefined) throw new Error("Unterminated escape");
      return { code: next.charCodeAt(0), nextIndex: startIndex + 2 };
  }
}

function tokenize(input: string): Token[] | undefined {
  const tokens: Token[] = [];
  let i = 0;
  const n = input.length;

  while (i < n) {
    const c = input[i];
    // Whitespace
    if (c === " " || c === "\t" || c === "\r" || c === "\n") {
      i++;
      continue;
    }
    // Comments
    if (c === "/" && input[i + 1] === "/") break;
    if (c === "/" && input[i + 1] === "*") {
      const end = input.indexOf("*/", i + 2);
      if (end === -1) return undefined;
      i = end + 2;
      continue;
    }

    // String literal (including L"...", u8"...", u"...", U"...")
    const strPrefix = /^(u8|L|u|U)?"/.exec(input.slice(i));
    if (strPrefix) {
      i += strPrefix[0].length;
      let out = "";
      while (i < n && input[i] !== '"') {
        try {
          const { code, nextIndex } = unescapeCChar(input, i);
          out += String.fromCodePoint(code);
          i = nextIndex;
        } catch {
          return undefined;
        }
      }
      if (i >= n) return undefined;
      i++; // closing quote
      // Concatenate adjacent string literals as in C
      const prev = tokens[tokens.length - 1];
      if (prev && prev.kind === "string") {
        prev.stringValue = (prev.stringValue ?? "") + out;
        prev.text += JSON.stringify(out);
      } else {
        tokens.push({ kind: "string", text: JSON.stringify(out), stringValue: out });
      }
      continue;
    }

    // Character literal ('a', '\0', 'ABCD', L'a')
    const charPrefix = /^(u8|L|u|U)?'/.exec(input.slice(i));
    if (charPrefix) {
      i += charPrefix[0].length;
      let acc = 0n;
      let count = 0;
      while (i < n && input[i] !== "'") {
        try {
          const { code, nextIndex } = unescapeCChar(input, i);
          acc = (acc << 8n) | BigInt(code & 0xff);
          if (count === 0 && code > 0xff) acc = BigInt(code);
          count++;
          i = nextIndex;
        } catch {
          return undefined;
        }
      }
      if (i >= n || count === 0) return undefined;
      i++;
      tokens.push({ kind: "int", text: acc.toString(), intValue: acc });
      continue;
    }

    // Numbers: hex, binary, octal, decimal, float
    if ((c >= "0" && c <= "9") || (c === "." && input[i + 1] >= "0" && input[i + 1] <= "9")) {
      const slice = input.slice(i);
      const hex = /^0[xX]([0-9a-fA-F']+)(?:[uUlL]{0,3})\b/.exec(slice);
      if (hex) {
        const digits = hex[1].replace(/'/g, "");
        tokens.push({ kind: "int", text: hex[0], intValue: BigInt(`0x${digits}`) });
        i += hex[0].length;
        continue;
      }
      const bin = /^0[bB]([01']+)(?:[uUlL]{0,3})\b/.exec(slice);
      if (bin) {
        const digits = bin[1].replace(/'/g, "");
        tokens.push({ kind: "int", text: bin[0], intValue: BigInt(`0b${digits}`) });
        i += bin[0].length;
        continue;
      }
      const flt = /^(?:(?:\d[\d']*\.\d[\d']*|\d[\d']*\.|\.\d[\d']*)(?:[eE][+-]?\d[\d']*)?|\d[\d']*[eE][+-]?\d[\d']*)[fFlL]?\b/.exec(slice);
      if (flt) {
        const rawNum = flt[0].replace(/'/g, "").replace(/[fFlL]$/, "");
        const parsed = Number(rawNum);
        if (Number.isNaN(parsed)) return undefined;
        tokens.push({ kind: "float", text: flt[0], floatValue: parsed });
        i += flt[0].length;
        continue;
      }
      const decOrOct = /^(\d[\d']*)(?:[uUlL]{0,3})\b/.exec(slice);
      if (decOrOct) {
        const digits = decOrOct[1].replace(/'/g, "");
        let val: bigint;
        if (digits.length > 1 && digits.startsWith("0")) {
          if (!/^[0-7]+$/.test(digits)) return undefined;
          val = BigInt(`0o${digits}`);
        } else {
          val = BigInt(digits);
        }
        tokens.push({ kind: "int", text: decOrOct[0], intValue: val });
        i += decOrOct[0].length;
        continue;
      }
      return undefined;
    }

    // Identifiers
    if ((c >= "A" && c <= "Z") || (c >= "a" && c <= "z") || c === "_") {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(input.slice(i))!;
      tokens.push({ kind: "ident", text: m[0] });
      i += m[0].length;
      continue;
    }

    // Multi-char operators
    const two = input.slice(i, i + 2);
    if (
      two === "<<" || two === ">>" || two === "<=" || two === ">=" ||
      two === "==" || two === "!=" || two === "&&" || two === "||"
    ) {
      tokens.push({ kind: "op", text: two });
      i += 2;
      continue;
    }

    // Single-char operators/punctuators
    if ("+-*/%&|^~!()?:<>".includes(c)) {
      tokens.push({ kind: "op", text: c });
      i++;
      continue;
    }

    // Unsupported token (e.g. `{`, `}`, `;`, `,`, `#`, `@`) -> not a constant expression
    return undefined;
  }

  tokens.push({ kind: "eof", text: "" });
  return tokens;
}

const CAST_TYPES: Record<string, { bits: number; signed: boolean } | "float" | "pass"> = {
  "int8_t": { bits: 8, signed: true },
  "signed char": { bits: 8, signed: true },
  "uint8_t": { bits: 8, signed: false },
  "unsigned char": { bits: 8, signed: false },
  "int16_t": { bits: 16, signed: true },
  "short": { bits: 16, signed: true },
  "signed short": { bits: 16, signed: true },
  "uint16_t": { bits: 16, signed: false },
  "unsigned short": { bits: 16, signed: false },
  "int32_t": { bits: 32, signed: true },
  "int": { bits: 32, signed: true },
  "signed": { bits: 32, signed: true },
  "signed int": { bits: 32, signed: true },
  "uint32_t": { bits: 32, signed: false },
  "unsigned": { bits: 32, signed: false },
  "unsigned int": { bits: 32, signed: false },
  "int64_t": { bits: 64, signed: true },
  "long long": { bits: 64, signed: true },
  "signed long long": { bits: 64, signed: true },
  "uint64_t": { bits: 64, signed: false },
  "unsigned long long": { bits: 64, signed: false },
  "long": "pass",
  "signed long": "pass",
  "unsigned long": "pass",
  "size_t": "pass",
  "ssize_t": "pass",
  "uintptr_t": "pass",
  "intptr_t": "pass",
  "float": "float",
  "double": "float",
};

function toNum(v: EvalValue): number | undefined {
  if (v.kind === "float") return v.value;
  if (v.kind === "int") return Number(v.value);
  if (v.kind === "bool") return v.value ? 1 : 0;
  return undefined;
}

function toBig(v: EvalValue): bigint | undefined {
  if (v.kind === "int") return v.value;
  if (v.kind === "bool") return v.value ? 1n : 0n;
  return undefined;
}

function isTruthy(v: EvalValue): boolean {
  if (v.kind === "bool") return v.value;
  if (v.kind === "int") return v.value !== 0n;
  if (v.kind === "float") return v.value !== 0;
  return v.value.length > 0;
}

class ExprParser {
  readonly tokens: Token[];
  pos = 0;
  readonly resolveIdent: (name: string) => EvalValue | undefined;

  constructor(tokens: Token[], resolveIdent: (name: string) => EvalValue | undefined) {
    this.tokens = tokens;
    this.resolveIdent = resolveIdent;
  }

  peek(offset = 0): Token {
    return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)];
  }

  consume(): Token {
    return this.tokens[this.pos++];
  }

  matchOp(op: string): boolean {
    if (this.peek().kind === "op" && this.peek().text === op) {
      this.pos++;
      return true;
    }
    return false;
  }

  parse(): EvalValue | undefined {
    const val = this.parseTernary();
    if (!val || this.peek().kind !== "eof") return undefined;
    return val;
  }

  parseTernary(): EvalValue | undefined {
    const cond = this.parseLogicalOr();
    if (!cond) return undefined;
    if (!this.matchOp("?")) return cond;
    const thenVal = this.parseTernary();
    if (!thenVal || !this.matchOp(":")) return undefined;
    const elseVal = this.parseTernary();
    if (!elseVal) return undefined;
    return isTruthy(cond) ? thenVal : elseVal;
  }

  parseLogicalOr(): EvalValue | undefined {
    let left = this.parseLogicalAnd();
    while (left && this.matchOp("||")) {
      const right = this.parseLogicalAnd();
      if (!right) return undefined;
      left = { kind: "int", value: isTruthy(left) || isTruthy(right) ? 1n : 0n };
    }
    return left;
  }

  parseLogicalAnd(): EvalValue | undefined {
    let left = this.parseBitOr();
    while (left && this.matchOp("&&")) {
      const right = this.parseBitOr();
      if (!right) return undefined;
      left = { kind: "int", value: isTruthy(left) && isTruthy(right) ? 1n : 0n };
    }
    return left;
  }

  parseBitOr(): EvalValue | undefined {
    let left = this.parseBitXor();
    while (left && this.matchOp("|")) {
      const right = this.parseBitXor();
      const a = left && toBig(left);
      const b = right && toBig(right);
      if (a === undefined || b === undefined) return undefined;
      left = { kind: "int", value: a | b };
    }
    return left;
  }

  parseBitXor(): EvalValue | undefined {
    let left = this.parseBitAnd();
    while (left && this.matchOp("^")) {
      const right = this.parseBitAnd();
      const a = left && toBig(left);
      const b = right && toBig(right);
      if (a === undefined || b === undefined) return undefined;
      left = { kind: "int", value: a ^ b };
    }
    return left;
  }

  parseBitAnd(): EvalValue | undefined {
    let left = this.parseEquality();
    while (left && this.matchOp("&")) {
      const right = this.parseEquality();
      const a = left && toBig(left);
      const b = right && toBig(right);
      if (a === undefined || b === undefined) return undefined;
      left = { kind: "int", value: a & b };
    }
    return left;
  }

  parseEquality(): EvalValue | undefined {
    let left = this.parseRelational();
    while (left && (this.peek().text === "==" || this.peek().text === "!=")) {
      const op = this.consume().text;
      const right = this.parseRelational();
      if (!right) return undefined;
      let eq: boolean;
      if (left.kind === "string" && right.kind === "string") {
        eq = left.value === right.value;
      } else if (left.kind === "float" || right.kind === "float") {
        const a = toNum(left);
        const b = toNum(right);
        if (a === undefined || b === undefined) return undefined;
        eq = a === b;
      } else {
        const a = toBig(left);
        const b = toBig(right);
        if (a === undefined || b === undefined) return undefined;
        eq = a === b;
      }
      left = { kind: "int", value: (op === "==" ? eq : !eq) ? 1n : 0n };
    }
    return left;
  }

  parseRelational(): EvalValue | undefined {
    let left = this.parseShift();
    while (left && (this.peek().text === "<" || this.peek().text === ">" || this.peek().text === "<=" || this.peek().text === ">=")) {
      const op = this.consume().text;
      const right = this.parseShift();
      if (!right) return undefined;
      let cmp: boolean;
      if (left.kind === "float" || right.kind === "float") {
        const a = toNum(left);
        const b = toNum(right);
        if (a === undefined || b === undefined) return undefined;
        cmp = op === "<" ? a < b : op === ">" ? a > b : op === "<=" ? a <= b : a >= b;
      } else {
        const a = toBig(left);
        const b = toBig(right);
        if (a === undefined || b === undefined) return undefined;
        cmp = op === "<" ? a < b : op === ">" ? a > b : op === "<=" ? a <= b : a >= b;
      }
      left = { kind: "int", value: cmp ? 1n : 0n };
    }
    return left;
  }

  parseShift(): EvalValue | undefined {
    let left = this.parseAdditive();
    while (left && (this.peek().text === "<<" || this.peek().text === ">>")) {
      const op = this.consume().text;
      const right = this.parseAdditive();
      const a = left && toBig(left);
      const b = right && toBig(right);
      if (a === undefined || b === undefined || b < 0n || b > 128n) return undefined;
      left = { kind: "int", value: op === "<<" ? a << b : a >> b };
    }
    return left;
  }

  parseAdditive(): EvalValue | undefined {
    let left = this.parseMultiplicative();
    while (left && (this.peek().text === "+" || this.peek().text === "-")) {
      const op = this.consume().text;
      const right = this.parseMultiplicative();
      if (!right) return undefined;
      if (left.kind === "float" || right.kind === "float") {
        const a = toNum(left);
        const b = toNum(right);
        if (a === undefined || b === undefined) return undefined;
        left = { kind: "float", value: op === "+" ? a + b : a - b };
      } else {
        const a = toBig(left);
        const b = toBig(right);
        if (a === undefined || b === undefined) return undefined;
        left = { kind: "int", value: op === "+" ? a + b : a - b };
      }
    }
    return left;
  }

  parseMultiplicative(): EvalValue | undefined {
    let left = this.parseUnary();
    while (left && (this.peek().text === "*" || this.peek().text === "/" || this.peek().text === "%")) {
      const op = this.consume().text;
      const right = this.parseUnary();
      if (!right) return undefined;
      if (left.kind === "float" || right.kind === "float") {
        if (op === "%") return undefined;
        const a = toNum(left);
        const b = toNum(right);
        if (a === undefined || b === undefined || (op === "/" && b === 0)) return undefined;
        left = { kind: "float", value: op === "*" ? a * b : a / b };
      } else {
        const a = toBig(left);
        const b = toBig(right);
        if (a === undefined || b === undefined || ((op === "/" || op === "%") && b === 0n)) return undefined;
        left = { kind: "int", value: op === "*" ? a * b : op === "/" ? a / b : a % b };
      }
    }
    return left;
  }

  tryParseCast(): { bits: number; signed: boolean } | "float" | "pass" | undefined {
    if (this.peek().kind !== "op" || this.peek().text !== "(") return undefined;
    const saved = this.pos;
    this.pos++; // skip '('
    const parts: string[] = [];
    let isPointer = false;
    while (this.peek().kind === "ident" || (this.peek().kind === "op" && this.peek().text === "*")) {
      const tok = this.consume();
      if (tok.text === "*") {
        isPointer = true;
      } else if (tok.text !== "const" && tok.text !== "volatile") {
        parts.push(tok.text);
      }
    }
    if (parts.length > 0 && this.matchOp(")")) {
      // A cast must be followed by a valid unary operand, not a binary operator or EOF.
      const next = this.peek();
      const canFollow =
        next.kind === "int" ||
        next.kind === "float" ||
        next.kind === "string" ||
        next.kind === "ident" ||
        (next.kind === "op" && (next.text === "(" || next.text === "+" || next.text === "-" || next.text === "~" || next.text === "!"));
      if (canFollow) {
        const key = parts.join(" ");
        if (isPointer) return "pass";
        const spec = CAST_TYPES[key];
        if (spec !== undefined) return spec;
        // Unknown typedef cast like `(FPDF_DWORD)0x1`: treat as pass-through if not a known identifier value.
        if (parts.length === 1 && this.resolveIdent(parts[0]) === undefined) {
          return "pass";
        }
      }
    }
    this.pos = saved;
    return undefined;
  }

  parseUnary(): EvalValue | undefined {
    const castSpec = this.tryParseCast();
    if (castSpec !== undefined) {
      const operand = this.parseUnary();
      if (!operand) return undefined;
      if (castSpec === "pass") return operand;
      if (castSpec === "float") {
        const num = toNum(operand);
        return num === undefined ? undefined : { kind: "float", value: num };
      }
      const big = toBig(operand);
      if (big === undefined) return undefined;
      return {
        kind: "int",
        value: castSpec.signed ? BigInt.asIntN(castSpec.bits, big) : BigInt.asUintN(castSpec.bits, big),
      };
    }

    if (this.matchOp("+")) {
      const v = this.parseUnary();
      return v && (v.kind === "int" || v.kind === "float") ? v : undefined;
    }
    if (this.matchOp("-")) {
      const v = this.parseUnary();
      if (!v) return undefined;
      if (v.kind === "int") return { kind: "int", value: -v.value };
      if (v.kind === "float") return { kind: "float", value: -v.value };
      return undefined;
    }
    if (this.matchOp("~")) {
      const v = this.parseUnary();
      const b = v && toBig(v);
      return b === undefined ? undefined : { kind: "int", value: ~b };
    }
    if (this.matchOp("!")) {
      const v = this.parseUnary();
      return v ? { kind: "int", value: isTruthy(v) ? 0n : 1n } : undefined;
    }
    return this.parsePrimary();
  }

  parsePrimary(): EvalValue | undefined {
    const tok = this.peek();
    if (tok.kind === "int") {
      this.consume();
      return { kind: "int", value: tok.intValue! };
    }
    if (tok.kind === "float") {
      this.consume();
      return { kind: "float", value: tok.floatValue! };
    }
    if (tok.kind === "string") {
      this.consume();
      return { kind: "string", value: tok.stringValue! };
    }
    if (tok.kind === "ident") {
      this.consume();
      if (tok.text === "true") return { kind: "bool", value: true };
      if (tok.text === "false") return { kind: "bool", value: false };
      return this.resolveIdent(tok.text);
    }
    if (this.matchOp("(")) {
      const val = this.parseTernary();
      if (!val || !this.matchOp(")")) return undefined;
      return val;
    }
    return undefined;
  }
}

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE = BigInt(Number.MIN_SAFE_INTEGER);

/**
 * Evaluates raw object-like `#define` macros to typed JS/TS constants using
 * other macros and enum constants as symbol scope (with cycle protection).
 */
export function evaluateMacros(
  rawMacros: Map<string, RawMacroDefinition>,
  enumConstants: Map<string, bigint>,
): Map<string, EvaluatedMacro> {
  const cache = new Map<string, EvalValue | null>();
  const visiting = new Set<string>();

  const resolve = (name: string): EvalValue | undefined => {
    const cached = cache.get(name);
    if (cached !== undefined) return cached ?? undefined;
    const enumVal = enumConstants.get(name);
    if (enumVal !== undefined) return { kind: "int", value: enumVal };
    const raw = rawMacros.get(name);
    if (!raw || visiting.has(name)) return undefined;

    visiting.add(name);
    try {
      const tokens = tokenize(raw.body);
      if (!tokens || tokens.length <= 1) {
        cache.set(name, null);
        return undefined;
      }
      const parser = new ExprParser(tokens, resolve);
      const val = parser.parse();
      cache.set(name, val ?? null);
      return val;
    } finally {
      visiting.delete(name);
    }
  };

  const evaluated = new Map<string, EvaluatedMacro>();
  for (const [name, raw] of rawMacros) {
    const val = resolve(name);
    if (!val) continue;
    let jsValue: number | bigint | string | boolean;
    let valueKind: MacroValueKind;
    if (val.kind === "int") {
      if (val.value >= MIN_SAFE && val.value <= MAX_SAFE) {
        jsValue = Number(val.value);
        valueKind = "int";
      } else {
        jsValue = val.value;
        valueKind = "bigint";
      }
    } else if (val.kind === "float") {
      jsValue = val.value;
      valueKind = "float";
    } else if (val.kind === "string") {
      jsValue = val.value;
      valueKind = "string";
    } else {
      jsValue = val.value;
      valueKind = "bool";
    }
    evaluated.set(name, {
      name,
      value: jsValue,
      valueKind,
      raw: raw.body,
      file: raw.file,
      line: raw.line,
      isSystemHeader: raw.isSystemHeader,
    });
  }

  return evaluated;
}
