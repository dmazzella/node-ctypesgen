import type { CallingConvention, StringPointerMode } from "../config.ts";
import type { IrFunctionParam, IrType, ScalarCType } from "./model.ts";

export interface TypeResolveContext {
  defaultCallingConv: CallingConvention;
  stringPointerMode: StringPointerMode;
  typeOverrides: Record<string, string>;
  resolveRecordName: (tag: "struct" | "union", cName: string) => string | undefined;
  resolveEnum: (cName: string) => { name: string; underlying: ScalarCType } | undefined;
  hasTypedef: (name: string) => boolean;
  resolveRecordAlias?: (name: string) => { name: string; tag: "struct" | "union" } | undefined;
  resolveEnumAlias?: (name: string) => { name: string; underlying: ScalarCType } | undefined;
  isNonPointerFunctionTypedef?: (name: string) => boolean;
  onDiagnostic?: (message: string) => void;
}

/**
 * Standard C/POSIX portable typedefs preserved as portable `node-ctypes` primitives
 * rather than desugaring to host-specific bit widths (e.g. LP64 vs LLP64).
 */
const PORTABLE_TYPEDEFS: Record<string, ScalarCType> = {
  size_t: "c_size_t",
  ssize_t: "c_ssize_t",
  ptrdiff_t: "c_ssize_t",
  intptr_t: "c_ssize_t",
  uintptr_t: "c_size_t",
  wchar_t: "c_wchar",
  char8_t: "c_uint8",
  char16_t: "c_uint16",
  char32_t: "c_uint32",
  bool: "c_bool",
  _Bool: "c_bool",
  int8_t: "c_int8",
  uint8_t: "c_uint8",
  int16_t: "c_int16",
  uint16_t: "c_uint16",
  int32_t: "c_int32",
  uint32_t: "c_uint32",
  int64_t: "c_int64",
  uint64_t: "c_uint64",
  intmax_t: "c_int64",
  uintmax_t: "c_uint64",
};

const BUILTIN_SCALARS: Record<string, ScalarCType> = {
  void: "c_void",
  _Bool: "c_bool",
  bool: "c_bool",
  char: "c_char",
  "signed char": "c_int8",
  "unsigned char": "c_uint8",
  short: "c_int16",
  "short int": "c_int16",
  "signed short": "c_int16",
  "signed short int": "c_int16",
  "unsigned short": "c_uint16",
  "unsigned short int": "c_uint16",
  int: "c_int32",
  signed: "c_int32",
  "signed int": "c_int32",
  unsigned: "c_uint32",
  "unsigned int": "c_uint32",
  long: "c_long",
  "long int": "c_long",
  "signed long": "c_long",
  "signed long int": "c_long",
  "unsigned long": "c_ulong",
  "unsigned long int": "c_ulong",
  "long unsigned": "c_ulong",
  "long unsigned int": "c_ulong",
  "long long": "c_int64",
  "long long int": "c_int64",
  "signed long long": "c_int64",
  "signed long long int": "c_int64",
  "unsigned long long": "c_uint64",
  "unsigned long long int": "c_uint64",
  float: "c_float",
  double: "c_double",
  "long double": "c_longdouble",
  wchar_t: "c_wchar",
  __int8: "c_int8",
  "signed __int8": "c_int8",
  "unsigned __int8": "c_uint8",
  __int16: "c_int16",
  "signed __int16": "c_int16",
  "unsigned __int16": "c_uint16",
  __int32: "c_int32",
  "signed __int32": "c_int32",
  "unsigned __int32": "c_uint32",
  __int64: "c_int64",
  "signed __int64": "c_int64",
  "unsigned __int64": "c_uint64",
};

const SPECIFIER_WORDS = new Set([
  "void",
  "_Bool",
  "bool",
  "char",
  "signed",
  "unsigned",
  "short",
  "int",
  "long",
  "float",
  "double",
  "wchar_t",
  "__int8",
  "__int16",
  "__int32",
  "__int64",
  "__int128",
  "_Complex",
  "__complex__",
  "_Float16",
  "__fp16",
]);

const CVR_QUALIFIERS = new Set([
  "const",
  "volatile",
  "restrict",
  "__restrict",
  "__restrict__",
  "_Nullable",
  "_Nonnull",
  "_Null_unspecified",
  "__nullable",
  "__nonnull",
  "__ptr32",
  "__ptr64",
  "__unaligned",
]);

const CALLING_CONV_KEYWORDS = new Set([
  "__stdcall",
  "_stdcall",
  "stdcall",
  "__cdecl",
  "_cdecl",
  "cdecl",
  "__fastcall",
  "_fastcall",
  "fastcall",
  "__thiscall",
  "thiscall",
  "__vectorcall",
]);

export function mapBuiltinScalar(raw: string): ScalarCType | undefined {
  const cleaned = raw
    .replace(/\b(const|volatile|restrict|__restrict|__restrict__|signed\s+(?=char\b))\b/g, (m) =>
      m.startsWith("signed") ? m : "",
    )
    .replace(/\s+/g, " ")
    .trim();
  return PORTABLE_TYPEDEFS[cleaned] ?? BUILTIN_SCALARS[cleaned];
}

function findMatchingParen(str: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < str.length; i++) {
    if (str[i] === "(") depth++;
    else if (str[i] === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Extract calling convention ONLY from depth-0 attributes/keywords (never from nested callback params).
 */
export function extractTopLevelCallingConv(qualType: string): CallingConvention | undefined {
  let depth = 0;
  let i = 0;
  let found: CallingConvention | undefined;
  while (i < qualType.length) {
    const ch = qualType[i];
    if (depth === 0) {
      if (qualType.startsWith("__attribute__", i)) {
        const open1 = qualType.indexOf("(", i + 13);
        if (open1 !== -1) {
          const close1 = findMatchingParen(qualType, open1);
          if (close1 !== -1) {
            const attrBody = qualType.slice(open1, close1 + 1);
            if (/\b(__stdcall|stdcall)\b/.test(attrBody)) found = "stdcall";
            else if (/\b(__cdecl|cdecl)\b/.test(attrBody)) found = "cdecl";
            i = close1 + 1;
            continue;
          }
        }
      }
      if (/[A-Za-z_]/.test(ch)) {
        let j = i + 1;
        while (j < qualType.length && /[A-Za-z0-9_]/.test(qualType[j])) j++;
        const word = qualType.slice(i, j);
        if (word === "__stdcall" || word === "_stdcall" || word === "stdcall") found = "stdcall";
        else if (word === "__cdecl" || word === "_cdecl" || word === "cdecl") found = "cdecl";
        i = j;
        continue;
      }
    }
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    i++;
  }
  return found;
}

/** Unwrap `_Atomic(T)` -> `T` cleanly while keeping balanced parentheses intact. */
function unwrapAtomic(input: string): string {
  let out = input;
  let idx = out.indexOf("_Atomic");
  while (idx !== -1) {
    const beforeOk = idx === 0 || !/[A-Za-z0-9_]/.test(out[idx - 1]);
    let after = idx + 7;
    if (beforeOk && (after === out.length || !/[A-Za-z0-9_]/.test(out[after]))) {
      while (after < out.length && /\s/.test(out[after])) after++;
      if (out[after] === "(") {
        const close = findMatchingParen(out, after);
        if (close !== -1) {
          const inner = out.slice(after + 1, close).trim();
          out = `${out.slice(0, idx)} ${inner} ${out.slice(close + 1)}`;
          idx = out.indexOf("_Atomic");
          continue;
        }
      } else {
        out = `${out.slice(0, idx)} ${out.slice(idx + 7)}`;
        idx = out.indexOf("_Atomic");
        continue;
      }
    }
    idx = out.indexOf("_Atomic", idx + 7);
  }
  return out;
}

function splitTopLevelParams(paramsStr: string): string[] {
  const trimmed = paramsStr.trim();
  if (!trimmed || trimmed === "void") return [];
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth--;
    else if (ch === "," && depth === 0) {
      parts.push(trimmed.slice(start, i).trim());
      start = i + 1;
    }
  }
  const last = trimmed.slice(start).trim();
  if (last) parts.push(last);
  return parts;
}

function makePointer(pointee: IrType, isConst: boolean, ctx: TypeResolveContext): IrType {
  // Collapse `Fn(isPointer: false) *` into `Fn(isPointer: true)` (function pointer)
  if (pointee.kind === "function" && !pointee.isPointer) {
    return { ...pointee, isPointer: true };
  }
  // Collapse pointer to a non-pointer function typedef (`typedef int Fn(int); Fn *cb;` -> `Fn`)
  if (pointee.kind === "typedef" && ctx.isNonPointerFunctionTypedef?.(pointee.name)) {
    return pointee;
  }
  if (pointee.kind === "scalar") {
    if (pointee.ctype === "c_void") {
      return { kind: "scalar", ctype: "c_void_p" };
    }
    if (pointee.ctype === "c_char") {
      if (ctx.stringPointerMode === "string" || (ctx.stringPointerMode === "const-string" && isConst)) {
        return { kind: "scalar", ctype: "c_char_p" };
      }
      return { kind: "pointer", pointee, isConst };
    }
    if (pointee.ctype === "c_wchar") {
      if (ctx.stringPointerMode === "string" || (ctx.stringPointerMode === "const-string" && isConst)) {
        return { kind: "scalar", ctype: "c_wchar_p" };
      }
      return { kind: "pointer", pointee, isConst };
    }
  }
  return { kind: "pointer", pointee, isConst };
}

// ============================================================================
// Recursive-descent C abstract declarator parser
// ============================================================================

interface PtrOp {
  isConstAfter: boolean;
  cc?: CallingConvention;
}

type PostfixOp =
  | { kind: "array"; length: number }
  | { kind: "fn"; paramsRaw: string; cc?: CallingConvention };

interface AbstractDeclAst {
  ptrs: PtrOp[];
  grouped?: AbstractDeclAst;
  postfixes: PostfixOp[];
}

class CTypeParser {
  private readonly src: string;
  private pos = 0;

  constructor(src: string) {
    this.src = src;
  }

  private skipWs(): void {
    while (this.pos < this.src.length && /\s/.test(this.src[this.pos])) this.pos++;
  }

  private peekChar(): string {
    this.skipWs();
    return this.src[this.pos] ?? "";
  }

  private readWord(): string | undefined {
    this.skipWs();
    const start = this.pos;
    if (start >= this.src.length || !/[A-Za-z_]/.test(this.src[start])) return undefined;
    let i = start + 1;
    while (i < this.src.length && /[A-Za-z0-9_]/.test(this.src[i])) i++;
    this.pos = i;
    return this.src.slice(start, i);
  }

  /** Consume any `__attribute__((...))`, calling-conv keywords, or CVR qualifiers at the current position. */
  private consumeQualsAndAttrs(): { isConst: boolean; cc?: CallingConvention } {
    let isConst = false;
    let cc: CallingConvention | undefined;

    while (true) {
      this.skipWs();
      const save = this.pos;
      if (this.src.startsWith("__attribute__", this.pos)) {
        const open = this.src.indexOf("(", this.pos + 13);
        if (open !== -1) {
          const close = findMatchingParen(this.src, open);
          if (close !== -1) {
            const body = this.src.slice(open, close + 1);
            if (/\b(__stdcall|stdcall)\b/.test(body)) cc = "stdcall";
            else if (/\b(__cdecl|cdecl)\b/.test(body)) cc = "cdecl";
            this.pos = close + 1;
            continue;
          }
        }
      }
      if (this.src.startsWith("__declspec", this.pos)) {
        const open = this.src.indexOf("(", this.pos + 10);
        if (open !== -1) {
          const close = findMatchingParen(this.src, open);
          if (close !== -1) {
            this.pos = close + 1;
            continue;
          }
        }
      }
      const w = this.readWord();
      if (!w) {
        this.pos = save;
        break;
      }
      if (CVR_QUALIFIERS.has(w)) {
        if (w === "const") isConst = true;
        continue;
      }
      if (CALLING_CONV_KEYWORDS.has(w)) {
        if (w.includes("stdcall")) cc = "stdcall";
        else if (w.includes("cdecl")) cc = "cdecl";
        continue;
      }
      this.pos = save;
      break;
    }
    return { isConst, cc };
  }

  parseBaseSpecifiers(): {
    baseText: string;
    tag?: "struct" | "union" | "enum";
    tagName?: string;
    isConst: boolean;
    cc?: CallingConvention;
  } {
    let isConst = false;
    let cc: CallingConvention | undefined;
    const words: string[] = [];

    const mergeMeta = (m: { isConst: boolean; cc?: CallingConvention }): void => {
      if (m.isConst) isConst = true;
      if (m.cc) cc = m.cc;
    };

    mergeMeta(this.consumeQualsAndAttrs());

    // Check `struct`/`union`/`enum` elaborated specifier
    const saveTag = this.pos;
    const firstWord = this.readWord();
    if (firstWord === "struct" || firstWord === "union" || firstWord === "enum") {
      this.skipWs();
      // Read tag name (may include `Parent::(anonymous at ...)` or `(unnamed struct at ...)` or plain ident)
      let tagName = "";
      while (this.pos < this.src.length) {
        const ch = this.src[this.pos];
        if (ch === "(") {
          // Only part of tag name if `(unnamed...` or `(anonymous...`
          const rest = this.src.slice(this.pos);
          if (/^\((?:unnamed|anonymous)\b/.test(rest)) {
            const close = findMatchingParen(this.src, this.pos);
            if (close !== -1) {
              tagName += this.src.slice(this.pos, close + 1);
              this.pos = close + 1;
              continue;
            }
          }
          break;
        }
        if (ch === ":" && this.src[this.pos + 1] === ":") {
          tagName += "::";
          this.pos += 2;
          continue;
        }
        if (/[A-Za-z0-9_$]/.test(ch)) {
          const wStart = this.pos;
          while (this.pos < this.src.length && /[A-Za-z0-9_$]/.test(this.src[this.pos])) this.pos++;
          const w = this.src.slice(wStart, this.pos);
          if (tagName.length > 0 && !tagName.endsWith("::")) {
            // Rewind — this word is a trailing qualifier like `const` after `struct Foo`
            this.pos = wStart;
            break;
          }
          tagName += w;
          continue;
        }
        if (/\s/.test(ch)) {
          // Look ahead to see if `::` or `(unnamed` continues the tag
          const wsSave = this.pos;
          this.skipWs();
          if (
            tagName.length === 0 ||
            this.src.startsWith("::", this.pos) ||
            /^\((?:unnamed|anonymous)\b/.test(this.src.slice(this.pos))
          ) {
            continue;
          }
          this.pos = wsSave;
          break;
        }
        break;
      }
      mergeMeta(this.consumeQualsAndAttrs());
      return { baseText: `${firstWord} ${tagName}`.trim(), tag: firstWord, tagName: tagName.trim(), isConst, cc };
    }
    this.pos = saveTag;

    // Collect built-in type specifiers (`unsigned long long int`) OR a single typedef identifier
    while (true) {
      mergeMeta(this.consumeQualsAndAttrs());
      const save = this.pos;
      const w = this.readWord();
      if (!w) {
        this.pos = save;
        break;
      }
      if (words.length === 0) {
        words.push(w);
        if (!SPECIFIER_WORDS.has(w)) {
          // Single typedef identifier — stop consuming base words, consume trailing qualifiers
          mergeMeta(this.consumeQualsAndAttrs());
          break;
        }
      } else if (SPECIFIER_WORDS.has(w)) {
        words.push(w);
      } else {
        this.pos = save;
        break;
      }
    }
    mergeMeta(this.consumeQualsAndAttrs());

    return { baseText: words.join(" "), isConst, cc };
  }

  /**
   * Peek inside `(...)` at current position to determine whether it is a grouped abstract
   * declarator (e.g. `(*)`, `(*[4])`, `(**)`, `(*(int))`, `(__stdcall *)`) vs a parameter list.
   */
  private isGroupedDeclaratorAt(openPos: number): boolean {
    const closePos = findMatchingParen(this.src, openPos);
    if (closePos === -1) return false;
    const inner = this.src.slice(openPos + 1, closePos).trim();
    if (!inner) return false;
    // Strip leading calling-conv / attributes / CVR qualifiers inside parens
    const sub = new CTypeParser(inner);
    sub.consumeQualsAndAttrs();
    const ch = sub.peekChar();
    if (ch === "*" || ch === "[") return true;
    if (ch === "(") {
      return sub.isGroupedDeclaratorAt(sub.pos);
    }
    return false;
  }

  parseAbstractDeclarator(): AbstractDeclAst {
    const ptrs: PtrOp[] = [];
    while (this.peekChar() === "*") {
      this.pos++; // consume `*`
      const meta = this.consumeQualsAndAttrs();
      ptrs.push({ isConstAfter: meta.isConst, cc: meta.cc });
    }

    let grouped: AbstractDeclAst | undefined;
    if (this.peekChar() === "(" && this.isGroupedDeclaratorAt(this.pos)) {
      const open = this.pos;
      const close = findMatchingParen(this.src, open);
      const innerStr = this.src.slice(open + 1, close);
      this.pos = close + 1;
      const innerParser = new CTypeParser(innerStr);
      const preMeta = innerParser.consumeQualsAndAttrs();
      grouped = innerParser.parseAbstractDeclarator();
      if (preMeta.cc && grouped.ptrs.length > 0 && !grouped.ptrs[0].cc) {
        grouped.ptrs[0].cc = preMeta.cc;
      }
    }

    const postfixes: PostfixOp[] = [];
    while (true) {
      const ch = this.peekChar();
      if (ch === "[") {
        const close = this.src.indexOf("]", this.pos + 1);
        if (close === -1) break;
        const inner = this.src.slice(this.pos + 1, close).trim();
        this.pos = close + 1;
        // Incomplete array `[]` -> length 0 (flexible array member)
        const len = inner === "" ? 0 : Number.parseInt(inner, 10);
        postfixes.push({ kind: "array", length: Number.isFinite(len) && len >= 0 ? len : 0 });
        continue;
      }
      if (ch === "(") {
        const close = findMatchingParen(this.src, this.pos);
        if (close === -1) break;
        const paramsRaw = this.src.slice(this.pos + 1, close);
        this.pos = close + 1;
        const postMeta = this.consumeQualsAndAttrs();
        postfixes.push({ kind: "fn", paramsRaw, cc: postMeta.cc });
        continue;
      }
      break;
    }

    return { ptrs, grouped, postfixes };
  }

  isAtEnd(): boolean {
    this.consumeQualsAndAttrs();
    this.skipWs();
    return this.pos >= this.src.length;
  }
}

function parseParamList(paramsRaw: string, ctx: TypeResolveContext): { params: IrFunctionParam[]; variadic: boolean } {
  const parts = splitTopLevelParams(paramsRaw);
  const params: IrFunctionParam[] = [];
  let variadic = false;
  for (const part of parts) {
    if (part === "...") {
      variadic = true;
      continue;
    }
    // Strip trailing parameter name if present in raw prototype strings (Clang normalized types omit names)
    const pType = parseClangTypeString(part, ctx);
    // C ABI parameter decay: `T[]` -> pointer
    if (pType.kind === "array" && pType.length === 0) {
      params.push({ type: makePointer(pType.element, false, ctx) });
    } else {
      params.push({ type: pType });
    }
  }
  return { params, variadic };
}

function unwindDeclarator(
  decl: AbstractDeclAst,
  baseType: IrType,
  baseIsConst: boolean,
  inheritedCc: CallingConvention | undefined,
  ctx: TypeResolveContext,
): IrType {
  // 1. Apply outer PointerPrefix* to baseType (first pointer receives `baseIsConst`)
  let cur = baseType;
  let pointeeConst = baseIsConst;
  let pendingCc = inheritedCc;

  for (const ptr of decl.ptrs) {
    if (ptr.cc) pendingCc = ptr.cc;
    cur = makePointer(cur, pointeeConst, ctx);
    if (cur.kind === "function" && pendingCc) {
      cur = { ...cur, callingConv: pendingCc };
    }
    pointeeConst = ptr.isConstAfter;
  }

  // 2. Apply postfixes right-to-left (so `[2][3]` builds `ARRAY(ARRAY(T, 3), 2)`!)
  for (let i = decl.postfixes.length - 1; i >= 0; i--) {
    const pf = decl.postfixes[i];
    if (pf.kind === "array") {
      cur = { kind: "array", element: cur, length: pf.length };
    } else {
      const { params, variadic } = parseParamList(pf.paramsRaw, ctx);
      const cc = variadic ? "cdecl" : (pf.cc ?? pendingCc ?? ctx.defaultCallingConv);
      cur = {
        kind: "function",
        returnType: cur,
        params,
        variadic,
        callingConv: cc,
        isPointer: false,
      };
    }
  }

  // 3. Recurse into grouped inner declarator (if any), passing `cur` as its target type
  if (decl.grouped) {
    cur = unwindDeclarator(decl.grouped, cur, false, pendingCc, ctx);
  }

  return cur;
}

function resolveBaseType(
  base: { baseText: string; tag?: "struct" | "union" | "enum"; tagName?: string },
  fullQualType: string,
  desugaredQualType: string | undefined,
  hasDeclarator: boolean,
  ctx: TypeResolveContext,
): IrType {
  const bare = base.baseText.replace(/\s+/g, " ").trim();

  // 1. Explicit typeOverrides
  if (!hasDeclarator && Object.hasOwn(ctx.typeOverrides, bare)) {
    return { kind: "override", expr: ctx.typeOverrides[bare] };
  }
  if (Object.hasOwn(ctx.typeOverrides, bare)) {
    return { kind: "override", expr: ctx.typeOverrides[bare] };
  }

  // 2. Portable typedefs (`size_t`, `uint32_t`, `wchar_t`, `intmax_t`, ...)
  if (Object.hasOwn(PORTABLE_TYPEDEFS, bare)) {
    return { kind: "scalar", ctype: PORTABLE_TYPEDEFS[bare] };
  }

  // 3. Built-in scalars
  if (Object.hasOwn(BUILTIN_SCALARS, bare)) {
    return { kind: "scalar", ctype: BUILTIN_SCALARS[bare] };
  }

  // 4. Unsupported ABI primitives (emit diagnostic instead of silent wrong type)
  if (bare.includes("_Complex") || bare.includes("__complex__")) {
    ctx.onDiagnostic?.(`Unsupported C complex type "${fullQualType}"; falling back to c_void_p.`);
    return { kind: "scalar", ctype: "c_void_p" };
  }
  if (bare.includes("__int128")) {
    ctx.onDiagnostic?.(`Unsupported 128-bit integer type "${fullQualType}"; falling back to c_void_p.`);
    return { kind: "scalar", ctype: "c_void_p" };
  }
  if (bare === "_Float16" || bare === "__fp16") {
    ctx.onDiagnostic?.(`Unsupported half-precision float "${fullQualType}"; falling back to c_uint16.`);
    return { kind: "scalar", ctype: "c_uint16" };
  }

  // 5. Elaborated `struct`/`union`/`enum`
  if (base.tag && base.tagName) {
    if (base.tag === "enum") {
      const resolved = ctx.resolveEnum(base.tagName);
      if (resolved) return { kind: "enum", name: resolved.name, underlying: resolved.underlying };
      return { kind: "scalar", ctype: "c_int32" };
    }
    const resolvedName = ctx.resolveRecordName(base.tag, base.tagName);
    if (resolvedName) {
      return { kind: "record", name: resolvedName, tag: base.tag };
    }
    const cleanTag = base.tagName.replace(/[^A-Za-z0-9_]/g, "_");
    return { kind: "record", name: `${base.tag}_${cleanTag}`, tag: base.tag };
  }

  // 6. Known user typedef, record alias, or enum alias
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(bare)) {
    const recordAlias = ctx.resolveRecordAlias?.(bare);
    if (recordAlias) {
      return { kind: "record", name: recordAlias.name, tag: recordAlias.tag };
    }
    const enumAlias = ctx.resolveEnumAlias?.(bare);
    if (enumAlias) {
      return { kind: "enum", name: enumAlias.name, underlying: enumAlias.underlying };
    }
    if (ctx.hasTypedef(bare)) {
      return { kind: "typedef", name: bare };
    }
  }

  // 7. Fallback to Clang's desugaredQualType when resolving the full type
  if (!hasDeclarator && desugaredQualType && desugaredQualType !== fullQualType) {
    return parseClangTypeString(desugaredQualType, ctx);
  }

  ctx.onDiagnostic?.(`Could not resolve C type "${fullQualType}" (base "${bare}"); falling back to c_void_p.`);
  return { kind: "scalar", ctype: "c_void_p" };
}

/**
 * Parses a Clang normalized `qualType` string (optionally falling back to
 * `desugaredQualType` for unexposed system typedefs) into a portable `IrType`.
 */
export function parseClangTypeString(
  qualType: string,
  ctx: TypeResolveContext,
  desugaredQualType?: string,
): IrType {
  const cleaned = unwrapAtomic(qualType).trim();
  if (!cleaned) {
    return { kind: "scalar", ctype: "c_void_p" };
  }

  const parser = new CTypeParser(cleaned);
  const base = parser.parseBaseSpecifiers();
  const decl = parser.parseAbstractDeclarator();
  const hasDeclarator = decl.ptrs.length > 0 || decl.grouped !== undefined || decl.postfixes.length > 0;

  // If the base type is an unknown system typedef AND we have a desugaredQualType,
  // prefer parsing `desugaredQualType` directly so wrappers (pointers/arrays) stay intact!
  const bare = base.baseText.replace(/\s+/g, " ").trim();
  const isKnownBase =
    Object.hasOwn(ctx.typeOverrides, bare) ||
    Object.hasOwn(PORTABLE_TYPEDEFS, bare) ||
    Object.hasOwn(BUILTIN_SCALARS, bare) ||
    base.tag !== undefined ||
    ctx.resolveRecordAlias?.(bare) !== undefined ||
    ctx.resolveEnumAlias?.(bare) !== undefined ||
    ctx.hasTypedef(bare);

  if (!isKnownBase && desugaredQualType && desugaredQualType !== qualType) {
    return parseClangTypeString(desugaredQualType, ctx);
  }

  const baseType = resolveBaseType(base, qualType, desugaredQualType, hasDeclarator, ctx);
  if (!hasDeclarator) {
    return baseType;
  }

  return unwindDeclarator(decl, baseType, base.isConst, base.cc, ctx);
}
