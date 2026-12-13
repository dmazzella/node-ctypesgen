export type MacroValueKind = "int" | "bigint" | "float" | "string" | "bool";

export interface RawMacro {
  name: string;
  body: string;
  file: string;
  line: number;
  isSystemHeader: boolean;
}

export interface EvaluatedMacro {
  name: string;
  value: number | bigint | string | boolean;
  valueKind: MacroValueKind;
  raw: string;
  file: string;
  line: number;
  isSystemHeader: boolean;
}

export type MacroCastSpec =
  | { kind: "int"; bits: number; signed: boolean }
  | { kind: "float" }
  | { kind: "bool" }
  | { kind: "pointer" };

const LINEMARKER_RE = /^#(?:\s*line)?\s+(\d+)\s+"((?:[^"\\]|\\.)*)"(.*)$/;
const DEFINE_HEAD_RE = /^#\s*define\s+([A-Za-z_][A-Za-z0-9_]*)(.*)$/;
const UNDEF_RE = /^#\s*undef\s+([A-Za-z_][A-Za-z0-9_]*)/;

/**
 * Unescape a Clang linemarker filename string, decoding C octal UTF-8 byte escapes
 * (e.g. `"/tmp/caf\303\251/a.h"` -> `"/tmp/café/a.h"`) as well as `\\` and `\"`.
 */
function unescapeLinemarkerPath(raw: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "\\" && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next >= "0" && next <= "7") {
        let oct = next;
        let j = i + 2;
        while (j < raw.length && oct.length < 3 && raw[j] >= "0" && raw[j] <= "7") {
          oct += raw[j++];
        }
        bytes.push(Number.parseInt(oct, 8) & 0xff);
        i = j - 1;
        continue;
      }
      if (next === "\\" || next === '"' || next === "'") {
        bytes.push(next.charCodeAt(0));
        i++;
        continue;
      }
    }
    const encoded = Buffer.from(ch, "utf8");
    for (const b of encoded) bytes.push(b);
  }
  return Buffer.from(bytes).toString("utf8");
}

/**
 * Parses `clang -E -dD` output into raw object-like `#define` macros while
 * accurately tracking source file, line number, system-header status (flag `3`),
 * `#line` directives, and `#undef` removals.
 */
export function collectRawMacros(preprocessed: string): Map<string, RawMacro> {
  const macros = new Map<string, RawMacro>();
  let currentFile = "<stdin>";
  let currentLine = 1;
  let isSystemHeader = false;

  const lines = preprocessed.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    let splicedCount = 0;
    while (line.endsWith("\\") && i + 1 < lines.length) {
      line = line.slice(0, -1) + lines[++i];
      splicedCount++;
    }

    const lm = LINEMARKER_RE.exec(line);
    if (lm) {
      currentLine = Number(lm[1]);
      currentFile = unescapeLinemarkerPath(lm[2]);
      const flags = lm[3].trim().split(/\s+/).filter(Boolean);
      isSystemHeader = flags.includes("3");
      continue;
    }

    const undef = UNDEF_RE.exec(line);
    if (undef) {
      macros.delete(undef[1]);
      currentLine += 1 + splicedCount;
      continue;
    }

    const def = DEFINE_HEAD_RE.exec(line);
    if (def) {
      const name = def[1];
      const rest = def[2];
      // Function-like macro (`#define FOO(x) ...`) — no whitespace before `(`
      if (rest.startsWith("(")) {
        macros.delete(name);
        currentLine += 1 + splicedCount;
        continue;
      }
      const body = stripCComments(rest).trim();
      if (!body) {
        // Empty macro (`#define GUARD`) deletes any earlier value definition
        macros.delete(name);
        currentLine += 1 + splicedCount;
        continue;
      }
      macros.set(name, {
        name,
        body,
        file: currentFile,
        line: currentLine,
        isSystemHeader,
      });
    }
    currentLine += 1 + splicedCount;
  }

  return macros;
}

function stripCComments(src: string): string {
  let out = "";
  let i = 0;
  let inQuote: string | null = null;
  while (i < src.length) {
    const ch = src[i];
    if (inQuote) {
      out += ch;
      if (ch === "\\" && i + 1 < src.length) {
        out += src[++i];
      } else if (ch === inQuote) {
        inQuote = null;
      }
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      break;
    }
    if (ch === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      if (end === -1) break;
      out += " ";
      i = end + 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

// ============================================================================
// Pure-TS C constant expression tokenizer & recursive-descent evaluator
// ============================================================================

type Token =
  | { kind: "int"; value: bigint; bits?: number; signed?: boolean }
  | { kind: "float"; value: number }
  | { kind: "string"; value: string }
  | { kind: "ident"; value: string }
  | { kind: "op"; value: string };

const TWO_CHAR_OPS = new Set(["<<", ">>", "<=", ">=", "==", "!=", "&&", "||"]);
const SINGLE_CHAR_OPS = new Set(["+", "-", "*", "/", "%", "~", "!", "&", "|", "^", "<", ">", "?", ":", "(", ")", ","]);

function unescapeCChar(str: string, idx: number): { char: string; code: number; next: number } | undefined {
  const ch = str[idx];
  if (ch !== "\\") {
    const cp = str.codePointAt(idx);
    if (cp === undefined) return undefined;
    return { char: String.fromCodePoint(cp), code: cp, next: idx + (cp > 0xffff ? 2 : 1) };
  }
  if (idx + 1 >= str.length) return undefined;
  const esc = str[idx + 1];
  switch (esc) {
    case "n": return { char: "\n", code: 10, next: idx + 2 };
    case "r": return { char: "\r", code: 13, next: idx + 2 };
    case "t": return { char: "\t", code: 9, next: idx + 2 };
    case "v": return { char: "\v", code: 11, next: idx + 2 };
    case "f": return { char: "\f", code: 12, next: idx + 2 };
    case "a": return { char: "\x07", code: 7, next: idx + 2 };
    case "b": return { char: "\b", code: 8, next: idx + 2 };
    case "e": return { char: "\x1b", code: 27, next: idx + 2 }; // GNU ESC extension
    case "\\": return { char: "\\", code: 92, next: idx + 2 };
    case "'": return { char: "'", code: 39, next: idx + 2 };
    case '"': return { char: '"', code: 34, next: idx + 2 };
    case "?": return { char: "?", code: 63, next: idx + 2 };
    case "x": {
      let j = idx + 2;
      while (j < str.length && /[0-9a-fA-F]/.test(str[j])) j++;
      if (j === idx + 2) return undefined;
      const code = Number.parseInt(str.slice(idx + 2, j), 16);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return undefined;
      return { char: String.fromCodePoint(code), code, next: j };
    }
    case "u":
    case "U": {
      const len = esc === "u" ? 4 : 8;
      const hex = str.slice(idx + 2, idx + 2 + len);
      if (hex.length !== len || !/^[0-9a-fA-F]+$/.test(hex)) return undefined;
      const code = Number.parseInt(hex, 16);
      if (code > 0x10ffff) return undefined;
      return { char: String.fromCodePoint(code), code, next: idx + 2 + len };
    }
    default: {
      if (esc >= "0" && esc <= "7") {
        let j = idx + 1;
        while (j < str.length && j < idx + 4 && str[j] >= "0" && str[j] <= "7") j++;
        const code = Number.parseInt(str.slice(idx + 1, j), 8);
        if (code > 0xff) return undefined;
        return { char: String.fromCharCode(code), code, next: j };
      }
      return { char: esc, code: esc.charCodeAt(0), next: idx + 2 };
    }
  }
}

function parseHexFloat(raw: string): number | undefined {
  // 0x<hex>[.<hex>]p[+-]<dec>[fFlL]
  const clean = raw.replace(/'/g, "").replace(/[fFlL]$/, "");
  const m = /^0[xX]([0-9a-fA-F]*)(?:\.([0-9a-fA-F]*))?[pP]([+-]?\d+)$/.exec(clean);
  if (!m) return undefined;
  const intHex = m[1];
  const fracHex = m[2] ?? "";
  if (!intHex && !fracHex) return undefined;
  const exp = Number.parseInt(m[3], 10);
  if (!Number.isFinite(exp)) return undefined;
  let mantissa = intHex ? Number.parseInt(intHex, 16) : 0;
  let scale = 1 / 16;
  for (let i = 0; i < fracHex.length; i++) {
    mantissa += Number.parseInt(fracHex[i], 16) * scale;
    scale /= 16;
  }
  const result = mantissa * Math.pow(2, exp);
  return Number.isFinite(result) ? result : undefined;
}

function parseIntSuffix(
  suffix: string,
  longBits: number,
): { bits?: number; signed?: boolean } {
  if (!suffix) return {};
  const s = suffix.toLowerCase();
  const msvc = /^(u?)i(8|16|32|64)$/.exec(s);
  if (msvc) {
    return { bits: Number(msvc[2]), signed: msvc[1] !== "u" };
  }
  const unsigned = s.includes("u");
  if (s.includes("ll")) return { bits: 64, signed: !unsigned };
  if (s.includes("z")) return { bits: 64, signed: !unsigned };
  if (s.includes("l")) return { bits: longBits, signed: !unsigned };
  if (unsigned) return { bits: 32, signed: false };
  return {};
}

const INT_SUFFIX_PATTERN = `(?:[uU]?[iI](?:8|16|32|64)|[uU]?(?:ll|LL|l|L|z|Z)?|(?:ll|LL|l|L|z|Z)[uU]?)`;
const HEX_FLOAT_RE = /^0[xX](?:[0-9a-fA-F']+\.[0-9a-fA-F']*|\.[0-9a-fA-F']+|[0-9a-fA-F']+)[pP][+-]?\d[\d']*[fFlL]?(?![A-Za-z0-9_])/;
const HEX_INT_RE = new RegExp(`^0[xX]([0-9a-fA-F][0-9a-fA-F']*)(${INT_SUFFIX_PATTERN})(?![A-Za-z0-9_])`);
const BIN_INT_RE = new RegExp(`^0[bB]([01][01']*)(${INT_SUFFIX_PATTERN})(?![A-Za-z0-9_])`);
const DEC_FLOAT_RE = /^(?:(?:\d[\d']*\.\d[\d']*|\d[\d']*\.|\.\d[\d']*)(?:[eE][+-]?\d[\d']*)?|\d[\d']*[eE][+-]?\d[\d']*)[fFlL]?(?![A-Za-z0-9_])/;
const DEC_INT_RE = new RegExp(`^(\\d[\\d']*)(${INT_SUFFIX_PATTERN})(?![A-Za-z0-9_])`);

function tokenize(src: string, longBits: number): Token[] | undefined {
  const tokens: Token[] = [];
  let i = 0;

  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    // String literal (including L"...", u8"...", u"...", U"...")
    const strPrefix = /^(?:u8|[LuU])?"/.exec(src.slice(i));
    if (strPrefix) {
      i += strPrefix[0].length;
      let val = "";
      let closed = false;
      while (i < src.length) {
        if (src[i] === '"') {
          i++;
          closed = true;
          break;
        }
        const parsed = unescapeCChar(src, i);
        if (!parsed) return undefined;
        val += parsed.char;
        i = parsed.next;
      }
      if (!closed) return undefined;
      if (tokens.length > 0 && tokens[tokens.length - 1].kind === "string") {
        (tokens[tokens.length - 1] as { kind: "string"; value: string }).value += val;
      } else {
        tokens.push({ kind: "string", value: val });
      }
      continue;
    }

    // Character literal (including multi-char constants like 'ABCD')
    const charPrefix = /^(?:u8|[LuU])?'/.exec(src.slice(i));
    if (charPrefix) {
      i += charPrefix[0].length;
      let acc = 0n;
      let count = 0;
      let closed = false;
      while (i < src.length) {
        if (src[i] === "'") {
          i++;
          closed = true;
          break;
        }
        const parsed = unescapeCChar(src, i);
        if (!parsed) return undefined;
        acc = (acc << 8n) | BigInt(parsed.code & 0xff);
        count++;
        i = parsed.next;
      }
      if (!closed || count === 0 || count > 8) return undefined;
      tokens.push({ kind: "int", value: acc });
      continue;
    }

    // Numeric literal
    if (/[0-9]/.test(ch) || (ch === "." && i + 1 < src.length && /[0-9]/.test(src[i + 1]))) {
      const slice = src.slice(i);

      // Hex float BEFORE hex int (`0x1.5p+3`)
      const hexFloat = HEX_FLOAT_RE.exec(slice);
      if (hexFloat) {
        const val = parseHexFloat(hexFloat[0]);
        if (val === undefined) return undefined;
        tokens.push({ kind: "float", value: val });
        i += hexFloat[0].length;
        continue;
      }

      const hex = HEX_INT_RE.exec(slice);
      if (hex) {
        const digits = hex[1].replace(/'/g, "");
        const meta = parseIntSuffix(hex[2], longBits);
        tokens.push({ kind: "int", value: BigInt(`0x${digits}`), ...meta });
        i += hex[0].length;
        continue;
      }

      const bin = BIN_INT_RE.exec(slice);
      if (bin) {
        const digits = bin[1].replace(/'/g, "");
        const meta = parseIntSuffix(bin[2], longBits);
        tokens.push({ kind: "int", value: BigInt(`0b${digits}`), ...meta });
        i += bin[0].length;
        continue;
      }

      const flt = DEC_FLOAT_RE.exec(slice);
      if (flt) {
        const clean = flt[0].replace(/'/g, "").replace(/[fFlL]$/, "");
        const num = Number(clean);
        if (!Number.isFinite(num)) return undefined;
        tokens.push({ kind: "float", value: num });
        i += flt[0].length;
        continue;
      }

      const dec = DEC_INT_RE.exec(slice);
      if (dec) {
        const digits = dec[1].replace(/'/g, "");
        const meta = parseIntSuffix(dec[2], longBits);
        if (digits.length > 1 && digits.startsWith("0")) {
          if (!/^[0-7]+$/.test(digits)) return undefined;
          tokens.push({ kind: "int", value: BigInt(`0o${digits}`), ...meta });
        } else {
          tokens.push({ kind: "int", value: BigInt(digits), ...meta });
        }
        i += dec[0].length;
        continue;
      }

      return undefined;
    }

    // Identifier
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < src.length && /[A-Za-z0-9_]/.test(src[j])) j++;
      tokens.push({ kind: "ident", value: src.slice(i, j) });
      i = j;
      continue;
    }

    // Two-character operator
    const two = src.slice(i, i + 2);
    if (TWO_CHAR_OPS.has(two)) {
      tokens.push({ kind: "op", value: two });
      i += 2;
      continue;
    }

    if (SINGLE_CHAR_OPS.has(ch)) {
      tokens.push({ kind: "op", value: ch });
      i++;
      continue;
    }

    return undefined;
  }

  return tokens;
}

type EvalValue =
  | { kind: "int"; value: bigint; bits?: number; signed?: boolean }
  | { kind: "float"; value: number }
  | { kind: "string"; value: string }
  | { kind: "bool"; value: boolean };

function buildCastTypes(longBits: number): Record<string, MacroCastSpec> {
  const ptrBits = 64;
  return {
    bool: { kind: "bool" },
    _Bool: { kind: "bool" },
    char: { kind: "int", bits: 8, signed: true },
    "signed char": { kind: "int", bits: 8, signed: true },
    "unsigned char": { kind: "int", bits: 8, signed: false },
    short: { kind: "int", bits: 16, signed: true },
    "short int": { kind: "int", bits: 16, signed: true },
    "signed short": { kind: "int", bits: 16, signed: true },
    "signed short int": { kind: "int", bits: 16, signed: true },
    "unsigned short": { kind: "int", bits: 16, signed: false },
    "unsigned short int": { kind: "int", bits: 16, signed: false },
    int: { kind: "int", bits: 32, signed: true },
    signed: { kind: "int", bits: 32, signed: true },
    "signed int": { kind: "int", bits: 32, signed: true },
    unsigned: { kind: "int", bits: 32, signed: false },
    "unsigned int": { kind: "int", bits: 32, signed: false },
    long: { kind: "int", bits: longBits, signed: true },
    "long int": { kind: "int", bits: longBits, signed: true },
    "signed long": { kind: "int", bits: longBits, signed: true },
    "signed long int": { kind: "int", bits: longBits, signed: true },
    "unsigned long": { kind: "int", bits: longBits, signed: false },
    "unsigned long int": { kind: "int", bits: longBits, signed: false },
    "long unsigned": { kind: "int", bits: longBits, signed: false },
    "long unsigned int": { kind: "int", bits: longBits, signed: false },
    "long long": { kind: "int", bits: 64, signed: true },
    "long long int": { kind: "int", bits: 64, signed: true },
    "signed long long": { kind: "int", bits: 64, signed: true },
    "signed long long int": { kind: "int", bits: 64, signed: true },
    "unsigned long long": { kind: "int", bits: 64, signed: false },
    "unsigned long long int": { kind: "int", bits: 64, signed: false },
    int8_t: { kind: "int", bits: 8, signed: true },
    uint8_t: { kind: "int", bits: 8, signed: false },
    int16_t: { kind: "int", bits: 16, signed: true },
    uint16_t: { kind: "int", bits: 16, signed: false },
    int32_t: { kind: "int", bits: 32, signed: true },
    uint32_t: { kind: "int", bits: 32, signed: false },
    int64_t: { kind: "int", bits: 64, signed: true },
    uint64_t: { kind: "int", bits: 64, signed: false },
    size_t: { kind: "int", bits: ptrBits, signed: false },
    ssize_t: { kind: "int", bits: ptrBits, signed: true },
    intptr_t: { kind: "int", bits: ptrBits, signed: true },
    uintptr_t: { kind: "int", bits: ptrBits, signed: false },
    ptrdiff_t: { kind: "int", bits: ptrBits, signed: true },
    intmax_t: { kind: "int", bits: 64, signed: true },
    uintmax_t: { kind: "int", bits: 64, signed: false },
    float: { kind: "float" },
    double: { kind: "float" },
    "long double": { kind: "float" },
  };
}

const TYPE_QUALIFIERS = new Set(["const", "volatile", "restrict", "__restrict", "__restrict__"]);
const TAG_KEYWORDS = new Set(["struct", "union", "enum"]);

function maskInt(val: bigint, bits: number, signed: boolean): bigint {
  const b = BigInt(bits);
  const mask = (1n << b) - 1n;
  const masked = val & mask;
  if (!signed) return masked;
  const signBit = 1n << (b - 1n);
  return masked >= signBit ? masked - (1n << b) : masked;
}

function wrapIfUnsigned(val: bigint, bits?: number, signed?: boolean): EvalValue {
  if (signed === false && bits !== undefined) {
    return { kind: "int", value: maskInt(val, bits, false), bits, signed: false };
  }
  if (bits !== undefined && signed === true) {
    return { kind: "int", value: val, bits, signed: true };
  }
  return { kind: "int", value: val };
}

function combineIntMeta(
  a: { bits?: number; signed?: boolean },
  b: { bits?: number; signed?: boolean },
): { bits?: number; signed?: boolean } {
  const bits = a.bits !== undefined || b.bits !== undefined ? Math.max(a.bits ?? 32, b.bits ?? 32) : undefined;
  const signed = a.signed === false || b.signed === false ? false : a.signed ?? b.signed;
  return { bits, signed };
}

function isTruthy(v: EvalValue): boolean {
  switch (v.kind) {
    case "int": return v.value !== 0n;
    case "float": return v.value !== 0;
    case "bool": return v.value;
    case "string": return true;
  }
}

function toNum(v: EvalValue): number | undefined {
  if (v.kind === "float") return v.value;
  if (v.kind === "int") return Number(v.value);
  if (v.kind === "bool") return v.value ? 1 : 0;
  return undefined;
}

function toIntMeta(v: EvalValue): { value: bigint; bits?: number; signed?: boolean } | undefined {
  if (v.kind === "int") return { value: v.value, bits: v.bits, signed: v.signed };
  if (v.kind === "bool") return { value: v.value ? 1n : 0n };
  return undefined;
}

const SKIP_SENTINEL: EvalValue = { kind: "int", value: 0n };

class ExprParser {
  private readonly tokens: Token[];
  private readonly resolveIdent: (name: string) => EvalValue | undefined;
  private readonly castTypes: Record<string, MacroCastSpec>;
  private readonly knownTypedefs: ReadonlyMap<string, MacroCastSpec>;
  private pos = 0;

  constructor(
    tokens: Token[],
    resolveIdent: (name: string) => EvalValue | undefined,
    castTypes: Record<string, MacroCastSpec>,
    knownTypedefs: ReadonlyMap<string, MacroCastSpec>,
  ) {
    this.tokens = tokens;
    this.resolveIdent = resolveIdent;
    this.castTypes = castTypes;
    this.knownTypedefs = knownTypedefs;
  }

  parse(): EvalValue | undefined {
    const val = this.parseTernary(true);
    if (val === undefined || this.pos !== this.tokens.length) return undefined;
    return val;
  }

  private peek(offset = 0): Token | undefined {
    return this.tokens[this.pos + offset];
  }

  private matchOp(op: string): boolean {
    const tok = this.peek();
    if (tok?.kind === "op" && tok.value === op) {
      this.pos++;
      return true;
    }
    return false;
  }

  private parseTernary(evalActive: boolean): EvalValue | undefined {
    const cond = this.parseLogicalOr(evalActive);
    if (cond === undefined) return undefined;
    if (!this.matchOp("?")) return cond;
    const takeThen = evalActive ? isTruthy(cond) : false;
    const thenVal = this.parseTernary(evalActive && takeThen);
    if (thenVal === undefined) return undefined;
    if (!this.matchOp(":")) return undefined;
    const elseVal = this.parseTernary(evalActive && !takeThen);
    if (elseVal === undefined) return undefined;
    if (!evalActive) return SKIP_SENTINEL;
    return takeThen ? thenVal : elseVal;
  }

  private parseLogicalOr(evalActive: boolean): EvalValue | undefined {
    let left = this.parseLogicalAnd(evalActive);
    if (left === undefined) return undefined;
    while (this.matchOp("||")) {
      const leftTrue: boolean = evalActive && isTruthy(left);
      const right = this.parseLogicalAnd(evalActive && !leftTrue);
      if (right === undefined) return undefined;
      if (!evalActive) {
        left = SKIP_SENTINEL;
      } else {
        left = { kind: "int", value: leftTrue || isTruthy(right) ? 1n : 0n };
      }
    }
    return left;
  }

  private parseLogicalAnd(evalActive: boolean): EvalValue | undefined {
    let left = this.parseBitOr(evalActive);
    if (left === undefined) return undefined;
    while (this.matchOp("&&")) {
      const leftTrue: boolean = evalActive && isTruthy(left);
      const right = this.parseBitOr(evalActive && leftTrue);
      if (right === undefined) return undefined;
      if (!evalActive) {
        left = SKIP_SENTINEL;
      } else {
        left = { kind: "int", value: leftTrue && isTruthy(right) ? 1n : 0n };
      }
    }
    return left;
  }

  private parseBitOr(evalActive: boolean): EvalValue | undefined {
    let left = this.parseBitXor(evalActive);
    if (left === undefined) return undefined;
    while (this.matchOp("|")) {
      const right = this.parseBitXor(evalActive);
      if (right === undefined) return undefined;
      if (!evalActive) { left = SKIP_SENTINEL; continue; }
      const a = toIntMeta(left);
      const b = toIntMeta(right);
      if (!a || !b) return undefined;
      const meta = combineIntMeta(a, b);
      left = wrapIfUnsigned(a.value | b.value, meta.bits, meta.signed);
    }
    return left;
  }

  private parseBitXor(evalActive: boolean): EvalValue | undefined {
    let left = this.parseBitAnd(evalActive);
    if (left === undefined) return undefined;
    while (this.matchOp("^")) {
      const right = this.parseBitAnd(evalActive);
      if (right === undefined) return undefined;
      if (!evalActive) { left = SKIP_SENTINEL; continue; }
      const a = toIntMeta(left);
      const b = toIntMeta(right);
      if (!a || !b) return undefined;
      const meta = combineIntMeta(a, b);
      left = wrapIfUnsigned(a.value ^ b.value, meta.bits, meta.signed);
    }
    return left;
  }

  private parseBitAnd(evalActive: boolean): EvalValue | undefined {
    let left = this.parseEquality(evalActive);
    if (left === undefined) return undefined;
    while (this.matchOp("&")) {
      const right = this.parseEquality(evalActive);
      if (right === undefined) return undefined;
      if (!evalActive) { left = SKIP_SENTINEL; continue; }
      const a = toIntMeta(left);
      const b = toIntMeta(right);
      if (!a || !b) return undefined;
      const meta = combineIntMeta(a, b);
      left = wrapIfUnsigned(a.value & b.value, meta.bits, meta.signed);
    }
    return left;
  }

  private parseEquality(evalActive: boolean): EvalValue | undefined {
    let left = this.parseRelational(evalActive);
    if (left === undefined) return undefined;
    while (true) {
      let op: string | undefined;
      if (this.matchOp("==")) op = "==";
      else if (this.matchOp("!=")) op = "!=";
      else break;
      const right = this.parseRelational(evalActive);
      if (right === undefined) return undefined;
      if (!evalActive) { left = SKIP_SENTINEL; continue; }
      let eq: boolean;
      if (left.kind === "string" && right.kind === "string") {
        eq = left.value === right.value;
      } else if (left.kind === "float" || right.kind === "float") {
        const a = toNum(left);
        const b = toNum(right);
        if (a === undefined || b === undefined) return undefined;
        eq = a === b;
      } else {
        const a = toIntMeta(left);
        const b = toIntMeta(right);
        if (!a || !b) return undefined;
        eq = a.value === b.value;
      }
      left = { kind: "int", value: (op === "==" ? eq : !eq) ? 1n : 0n };
    }
    return left;
  }

  private parseRelational(evalActive: boolean): EvalValue | undefined {
    let left = this.parseShift(evalActive);
    if (left === undefined) return undefined;
    while (true) {
      let op: string | undefined;
      if (this.matchOp("<=")) op = "<=";
      else if (this.matchOp(">=")) op = ">=";
      else if (this.matchOp("<")) op = "<";
      else if (this.matchOp(">")) op = ">";
      else break;
      const right = this.parseShift(evalActive);
      if (right === undefined) return undefined;
      if (!evalActive) { left = SKIP_SENTINEL; continue; }
      let res: boolean;
      if (left.kind === "float" || right.kind === "float") {
        const a = toNum(left);
        const b = toNum(right);
        if (a === undefined || b === undefined) return undefined;
        res = op === "<" ? a < b : op === "<=" ? a <= b : op === ">" ? a > b : a >= b;
      } else {
        const a = toIntMeta(left);
        const b = toIntMeta(right);
        if (!a || !b) return undefined;
        res = op === "<" ? a.value < b.value : op === "<=" ? a.value <= b.value : op === ">" ? a.value > b.value : a.value >= b.value;
      }
      left = { kind: "int", value: res ? 1n : 0n };
    }
    return left;
  }

  private parseShift(evalActive: boolean): EvalValue | undefined {
    let left = this.parseAdditive(evalActive);
    if (left === undefined) return undefined;
    while (true) {
      let op: string | undefined;
      if (this.matchOp("<<")) op = "<<";
      else if (this.matchOp(">>")) op = ">>";
      else break;
      const right = this.parseAdditive(evalActive);
      if (right === undefined) return undefined;
      if (!evalActive) { left = SKIP_SENTINEL; continue; }
      const a = toIntMeta(left);
      const b = toIntMeta(right);
      if (!a || !b || b.value < 0n || b.value > 128n) return undefined;
      if (op === "<<") {
        left = wrapIfUnsigned(a.value << b.value, a.bits, a.signed);
      } else {
        // Unsigned values are already non-negative in [0, 2^bits - 1], so >> is logical shift.
        const base = a.signed === false && a.bits !== undefined ? maskInt(a.value, a.bits, false) : a.value;
        left = wrapIfUnsigned(base >> b.value, a.bits, a.signed);
      }
    }
    return left;
  }

  private parseAdditive(evalActive: boolean): EvalValue | undefined {
    let left = this.parseMultiplicative(evalActive);
    if (left === undefined) return undefined;
    while (true) {
      let op: string | undefined;
      if (this.matchOp("+")) op = "+";
      else if (this.matchOp("-")) op = "-";
      else break;
      const right = this.parseMultiplicative(evalActive);
      if (right === undefined) return undefined;
      if (!evalActive) { left = SKIP_SENTINEL; continue; }
      if (left.kind === "float" || right.kind === "float") {
        const a = toNum(left);
        const b = toNum(right);
        if (a === undefined || b === undefined) return undefined;
        left = { kind: "float", value: op === "+" ? a + b : a - b };
      } else {
        const a = toIntMeta(left);
        const b = toIntMeta(right);
        if (!a || !b) return undefined;
        const meta = combineIntMeta(a, b);
        left = wrapIfUnsigned(op === "+" ? a.value + b.value : a.value - b.value, meta.bits, meta.signed);
      }
    }
    return left;
  }

  private parseMultiplicative(evalActive: boolean): EvalValue | undefined {
    let left = this.parseUnary(evalActive);
    if (left === undefined) return undefined;
    while (true) {
      let op: string | undefined;
      if (this.matchOp("*")) op = "*";
      else if (this.matchOp("/")) op = "/";
      else if (this.matchOp("%")) op = "%";
      else break;
      const right = this.parseUnary(evalActive);
      if (right === undefined) return undefined;
      if (!evalActive) { left = SKIP_SENTINEL; continue; }
      if (left.kind === "float" || right.kind === "float") {
        if (op === "%") return undefined;
        const a = toNum(left);
        const b = toNum(right);
        if (a === undefined || b === undefined || (op === "/" && b === 0)) return undefined;
        left = { kind: "float", value: op === "*" ? a * b : a / b };
      } else {
        const a = toIntMeta(left);
        const b = toIntMeta(right);
        if (!a || !b) return undefined;
        if ((op === "/" || op === "%") && b.value === 0n) return undefined;
        const meta = combineIntMeta(a, b);
        const val = op === "*" ? a.value * b.value : op === "/" ? a.value / b.value : a.value % b.value;
        left = wrapIfUnsigned(val, meta.bits, meta.signed);
      }
    }
    return left;
  }

  /**
   * Recognize genuine C type casts like `(uint32_t)-1`, `(unsigned long)1`, `(void *)0`,
   * `(const struct foo *)0`, `(FPDF_DWORD)-1` WITHOUT misidentifying parenthesized expressions
   * like `(WIDTH * HEIGHT) + 1` or `(UNEVAL) + 16`.
   */
  private tryParseCast(): MacroCastSpec | undefined {
    const start = this.pos;
    if (!this.matchOp("(")) return undefined;

    const specTokens: string[] = [];
    let sawStar = false;
    let sawTagKeyword = false;

    while (this.pos < this.tokens.length) {
      const tok = this.peek()!;
      if (tok.kind === "op" && tok.value === ")") {
        this.pos++;
        break;
      }
      if (tok.kind === "op" && tok.value === "*") {
        // `*` is only valid AFTER at least one type specifier (never `(* ...)` or `A * B`)
        if (specTokens.length === 0) {
          this.pos = start;
          return undefined;
        }
        sawStar = true;
        this.pos++;
        continue;
      }
      if (tok.kind === "ident") {
        if (sawStar) {
          // After `*`, only CVR qualifiers (`const`, `volatile`, `restrict`) are valid in a pointer cast
          if (!TYPE_QUALIFIERS.has(tok.value)) {
            this.pos = start;
            return undefined;
          }
          this.pos++;
          continue;
        }
        if (TYPE_QUALIFIERS.has(tok.value)) {
          this.pos++;
          continue;
        }
        if (TAG_KEYWORDS.has(tok.value)) {
          sawTagKeyword = true;
        }
        specTokens.push(tok.value);
        this.pos++;
        continue;
      }
      this.pos = start;
      return undefined;
    }

    // Must be followed by a unary expression start
    const next = this.peek();
    const canFollow =
      next !== undefined &&
      (next.kind === "int" ||
        next.kind === "float" ||
        next.kind === "string" ||
        next.kind === "ident" ||
        (next.kind === "op" && (next.value === "+" || next.value === "-" || next.value === "~" || next.value === "!" || next.value === "(")));

    if (!canFollow || specTokens.length === 0) {
      this.pos = start;
      return undefined;
    }

    const typeKey = specTokens.join(" ");

    if (sawStar) {
      // Valid pointer cast only if base is `void`, a built-in cast type, `struct/union/enum <tag>`, or a known AST typedef
      const isValidPtrBase =
        typeKey === "void" ||
        Object.hasOwn(this.castTypes, typeKey) ||
        (sawTagKeyword && specTokens.length === 2) ||
        (specTokens.length === 1 && this.knownTypedefs.has(specTokens[0]));
      if (isValidPtrBase) {
        return { kind: "pointer" };
      }
      this.pos = start;
      return undefined;
    }

    if (Object.hasOwn(this.castTypes, typeKey)) {
      return this.castTypes[typeKey];
    }

    if (specTokens.length === 1) {
      const tdSpec = this.knownTypedefs.get(specTokens[0]);
      if (tdSpec) return tdSpec;
    }

    this.pos = start;
    return undefined;
  }

  private parseUnary(evalActive: boolean): EvalValue | undefined {
    const castSpec = this.tryParseCast();
    if (castSpec !== undefined) {
      const inner = this.parseUnary(evalActive);
      if (inner === undefined) return undefined;
      if (!evalActive) return SKIP_SENTINEL;
      if (castSpec.kind === "pointer") {
        // Pointer cast of integer constant (e.g. `(void *)0`, `(void *)-1`) -> keep numeric address
        if (inner.kind === "int") return { kind: "int", value: inner.value };
        if (inner.kind === "bool") return { kind: "int", value: inner.value ? 1n : 0n };
        return inner;
      }
      if (castSpec.kind === "float") {
        const n = toNum(inner);
        return n === undefined ? undefined : { kind: "float", value: n };
      }
      if (castSpec.kind === "bool") {
        return { kind: "bool", value: isTruthy(inner) };
      }
      // Integer cast: supports int, bool, and finite float truncation
      let rawBig: bigint | undefined;
      if (inner.kind === "int") rawBig = inner.value;
      else if (inner.kind === "bool") rawBig = inner.value ? 1n : 0n;
      else if (inner.kind === "float" && Number.isFinite(inner.value)) {
        rawBig = BigInt(Math.trunc(inner.value));
      }
      if (rawBig === undefined) return undefined;
      return {
        kind: "int",
        value: maskInt(rawBig, castSpec.bits, castSpec.signed),
        bits: castSpec.bits,
        signed: castSpec.signed,
      };
    }

    if (this.matchOp("+")) {
      const v = this.parseUnary(evalActive);
      if (v === undefined) return undefined;
      if (!evalActive) return SKIP_SENTINEL;
      if (v.kind === "int" || v.kind === "float") return v;
      if (v.kind === "bool") return { kind: "int", value: v.value ? 1n : 0n };
      return undefined;
    }
    if (this.matchOp("-")) {
      const v = this.parseUnary(evalActive);
      if (v === undefined) return undefined;
      if (!evalActive) return SKIP_SENTINEL;
      if (v.kind === "int") return wrapIfUnsigned(-v.value, v.bits, v.signed);
      if (v.kind === "float") return { kind: "float", value: -v.value };
      if (v.kind === "bool") return { kind: "int", value: v.value ? -1n : 0n };
      return undefined;
    }
    if (this.matchOp("~")) {
      const v = this.parseUnary(evalActive);
      if (v === undefined) return undefined;
      if (!evalActive) return SKIP_SENTINEL;
      const im = toIntMeta(v);
      if (!im) return undefined;
      return wrapIfUnsigned(~im.value, im.bits, im.signed);
    }
    if (this.matchOp("!")) {
      const v = this.parseUnary(evalActive);
      if (v === undefined) return undefined;
      if (!evalActive) return SKIP_SENTINEL;
      return { kind: "int", value: isTruthy(v) ? 0n : 1n };
    }
    return this.parsePrimary(evalActive);
  }

  private parsePrimary(evalActive: boolean): EvalValue | undefined {
    const tok = this.peek();
    if (!tok) return undefined;

    if (tok.kind === "int") {
      this.pos++;
      return { kind: "int", value: tok.value, bits: tok.bits, signed: tok.signed };
    }
    if (tok.kind === "float") {
      this.pos++;
      return { kind: "float", value: tok.value };
    }
    if (tok.kind === "string") {
      this.pos++;
      let combined = tok.value;
      // C translation phase 6: concatenate adjacent string primaries including macro-expanded strings
      while (this.pos < this.tokens.length) {
        const next = this.peek()!;
        if (next.kind === "string") {
          this.pos++;
          combined += next.value;
          continue;
        }
        if (next.kind === "ident") {
          const resolved = evalActive ? this.resolveIdent(next.value) : undefined;
          if (resolved?.kind === "string") {
            this.pos++;
            combined += resolved.value;
            continue;
          }
        }
        break;
      }
      return { kind: "string", value: combined };
    }
    if (tok.kind === "ident") {
      this.pos++;
      if (!evalActive) return SKIP_SENTINEL;
      if (tok.value === "true") return { kind: "bool", value: true };
      if (tok.value === "false") return { kind: "bool", value: false };
      if (tok.value === "NULL") return { kind: "int", value: 0n };
      const resolved = this.resolveIdent(tok.value);
      if (resolved?.kind === "string") {
        let combined = resolved.value;
        while (this.pos < this.tokens.length) {
          const next = this.peek()!;
          if (next.kind === "string") {
            this.pos++;
            combined += next.value;
            continue;
          }
          if (next.kind === "ident") {
            const nextRes = this.resolveIdent(next.value);
            if (nextRes?.kind === "string") {
              this.pos++;
              combined += nextRes.value;
              continue;
            }
          }
          break;
        }
        return { kind: "string", value: combined };
      }
      return resolved;
    }
    if (tok.kind === "op" && tok.value === "(") {
      this.pos++;
      const inner = this.parseTernary(evalActive);
      if (inner === undefined) return undefined;
      if (!this.matchOp(")")) return undefined;
      return inner;
    }
    return undefined;
  }
}

export interface EvaluateMacrosOptions {
  /** Bit-width of C `long` on the target (32 on Windows/ILP32, 64 on LP64). */
  longBits?: number;
  /** Known AST scalar/pointer typedefs so `(FPDF_DWORD)-1` evaluates with exact signedness/width. */
  knownTypedefs?: ReadonlyMap<string, MacroCastSpec>;
}

/**
 * Evaluates raw `#define` macros using a safe pure-TS C constant expression evaluator
 * with cycle detection, enum constant lookups, unsigned width tracking, and `BigInt` precision.
 */
export function evaluateMacros(
  rawMacros: Map<string, RawMacro>,
  enumConstants: ReadonlyMap<string, bigint> = new Map(),
  opts: EvaluateMacrosOptions = {},
): Map<string, EvaluatedMacro> {
  const longBits = opts.longBits ?? (process.platform === "win32" ? 32 : 64);
  const castTypes = buildCastTypes(longBits);
  const knownTypedefs = opts.knownTypedefs ?? new Map<string, MacroCastSpec>();

  const cache = new Map<string, EvalValue | null>();
  const visiting = new Set<string>();

  const resolveIdent = (name: string): EvalValue | undefined => {
    if (enumConstants.has(name)) {
      return { kind: "int", value: enumConstants.get(name)! };
    }
    if (cache.has(name)) {
      return cache.get(name) ?? undefined;
    }
    const raw = rawMacros.get(name);
    if (!raw || visiting.has(name)) return undefined;

    visiting.add(name);
    const tokens = tokenize(raw.body, longBits);
    const evaluated = tokens
      ? new ExprParser(tokens, resolveIdent, castTypes, knownTypedefs).parse()
      : undefined;
    visiting.delete(name);
    cache.set(name, evaluated ?? null);
    return evaluated;
  };

  const results = new Map<string, EvaluatedMacro>();
  for (const [name, raw] of rawMacros) {
    const val = resolveIdent(name);
    if (!val) continue;

    let jsVal: number | bigint | string | boolean;
    let valueKind: MacroValueKind;
    if (val.kind === "int") {
      if (val.value >= BigInt(Number.MIN_SAFE_INTEGER) && val.value <= BigInt(Number.MAX_SAFE_INTEGER)) {
        jsVal = Number(val.value);
        valueKind = "int";
      } else {
        jsVal = val.value;
        valueKind = "bigint";
      }
    } else if (val.kind === "float") {
      jsVal = val.value;
      valueKind = "float";
    } else if (val.kind === "string") {
      jsVal = val.value;
      valueKind = "string";
    } else {
      jsVal = val.value;
      valueKind = "bool";
    }

    results.set(name, {
      name,
      value: jsVal,
      valueKind,
      raw: raw.body,
      file: raw.file,
      line: raw.line,
      isSystemHeader: raw.isSystemHeader,
    });
  }

  return results;
}
