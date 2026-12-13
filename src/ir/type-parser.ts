import type { CallingConvention, StringPointerMode } from "../config.ts";
import type { IrFunctionParam, IrType, ScalarCType } from "./model.ts";

export interface TypeResolveContext {
  defaultCallingConv: CallingConvention;
  stringPointerMode: StringPointerMode;
  typeOverrides: Record<string, string>;
  /** Lookup for known C tag (`struct foo` / `union bar`) -> IR record name. */
  resolveRecordName: (tag: "struct" | "union", cName: string) => string | undefined;
  /** Lookup for known C enum (`enum baz`) -> IR enum name + underlying type. */
  resolveEnum: (cName: string) => { name: string; underlying: ScalarCType } | undefined;
  /** Lookup for known typedef name -> whether it exists as an IR typedef or record. */
  hasTypedef: (name: string) => boolean;
  /** Lookup for desugared type string when a typedef is filtered/internal. */
  resolveRecordAlias?: (name: string) => { name: string; tag: "struct" | "union" } | undefined;
  resolveEnumAlias?: (name: string) => { name: string; underlying: ScalarCType } | undefined;
}

const PORTABLE_TYPEDEFS: Record<string, ScalarCType> = {
  int8_t: "c_int8",
  uint8_t: "c_uint8",
  int16_t: "c_int16",
  uint16_t: "c_uint16",
  int32_t: "c_int32",
  uint32_t: "c_uint32",
  int64_t: "c_int64",
  uint64_t: "c_uint64",
  size_t: "c_size_t",
  ssize_t: "c_ssize_t",
  ptrdiff_t: "c_ssize_t",
  intptr_t: "c_ssize_t",
  uintptr_t: "c_size_t",
  wchar_t: "c_wchar",
  bool: "c_bool",
  _Bool: "c_bool",
  __int8: "c_int8",
  __int16: "c_int16",
  __int32: "c_int32",
  __int64: "c_int64",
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
};

export function mapBuiltinScalar(raw: string): ScalarCType | undefined {
  const normalized = stripTypeQualifiers(raw);
  return PORTABLE_TYPEDEFS[normalized] ?? BUILTIN_SCALARS[normalized];
}

function stripAttributes(input: string): { text: string; callingConv?: CallingConvention } {
  let callingConv: CallingConvention | undefined;
  let out = input;
  // Detect __attribute__((stdcall)) / __stdcall / __cdecl
  if (/\b(__stdcall|stdcall)\b/.test(out)) {
    callingConv = "stdcall";
  } else if (/\b(__cdecl|cdecl)\b/.test(out)) {
    callingConv = "cdecl";
  }
  // Remove balanced __attribute__((...))
  while (true) {
    const idx = out.indexOf("__attribute__");
    if (idx === -1) break;
    let i = idx + "__attribute__".length;
    while (i < out.length && /\s/.test(out[i])) i++;
    if (out[i] !== "(") break;
    let depth = 0;
    while (i < out.length) {
      if (out[i] === "(") depth++;
      else if (out[i] === ")") {
        depth--;
        if (depth === 0) {
          i++;
          break;
        }
      }
      i++;
    }
    out = `${out.slice(0, idx)} ${out.slice(i)}`;
  }
  out = out.replace(/\b(__stdcall|__cdecl|__fastcall|__thiscall|__restrict__|__restrict|restrict|_Nullable|_Nonnull|_Null_unspecified)\b/g, " ");
  return { text: out.replace(/\s+/g, " ").trim(), callingConv };
}

export function stripTypeQualifiers(raw: string): string {
  return raw
    .replace(/\b(const|volatile|restrict|__restrict__|__restrict|_Nullable|_Nonnull|_Null_unspecified|_Atomic)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function splitTopLevelParams(text: string): string[] {
  const result: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth--;
    else if (ch === "," && depth === 0) {
      result.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail) result.push(tail);
  return result;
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

function findMatchingParenBackward(str: string, closeIdx: number): number {
  let depth = 0;
  for (let i = closeIdx; i >= 0; i--) {
    if (str[i] === ")") depth++;
    else if (str[i] === "(") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function makePointer(pointee: IrType, isConst: boolean, mode: StringPointerMode): IrType {
  if (pointee.kind === "scalar") {
    if (pointee.ctype === "c_void") {
      return { kind: "scalar", ctype: "c_void_p" };
    }
    if (pointee.ctype === "c_char") {
      if (mode === "string" || (mode === "const-string" && isConst)) {
        return { kind: "scalar", ctype: "c_char_p" };
      }
      return { kind: "pointer", pointee, isConst };
    }
    if (pointee.ctype === "c_wchar") {
      if (mode === "string" || (mode === "const-string" && isConst)) {
        return { kind: "scalar", ctype: "c_wchar_p" };
      }
      return { kind: "pointer", pointee, isConst };
    }
  }
  return { kind: "pointer", pointee, isConst };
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
  const { text, callingConv } = stripAttributes(qualType);
  const cc = callingConv ?? ctx.defaultCallingConv;

  // 1. Check explicit typeOverrides first on bare identifier
  const bare = stripTypeQualifiers(text);
  if (Object.hasOwn(ctx.typeOverrides, bare)) {
    return { kind: "override", expr: ctx.typeOverrides[bare] };
  }

  // 2. Check portable typedefs (`size_t`, `uint32_t`, `wchar_t`, ...) before desugaring
  if (Object.hasOwn(PORTABLE_TYPEDEFS, bare)) {
    return { kind: "scalar", ctype: PORTABLE_TYPEDEFS[bare] };
  }

  // 3. Direct built-in scalar
  if (Object.hasOwn(BUILTIN_SCALARS, bare)) {
    return { kind: "scalar", ctype: BUILTIN_SCALARS[bare] };
  }

  // 4. Function pointer / pointer-to-array / function type with parenthesized declarator:
  //    e.g. `int (*)(int, const char *)`, `int (*[4])(int)`, `int (*)[4]`, `void (int, ...)`
  const parsedComplex = tryParseFunctionOrGrouped(text, ctx, cc);
  if (parsedComplex) return parsedComplex;

  // 5. Trailing array dimensions: `T[10]`, `T[2][3]` -> ARRAY(ARRAY(T, 3), 2), `T[]`
  const arrMatch = /^(.+?)((?:\s*\[\d*\])+)$/.exec(text);
  if (arrMatch) {
    const elemStr = arrMatch[1].trim();
    const dimsStr = arrMatch[2];
    const dims: string[] = [];
    const dimRe = /\[(\d*)\]/g;
    let dm: RegExpExecArray | null;
    while ((dm = dimRe.exec(dimsStr)) !== null) {
      dims.push(dm[1]);
    }
    let result = parseClangTypeString(elemStr, ctx);
    for (let i = dims.length - 1; i >= 0; i--) {
      const lenStr = dims[i];
      if (lenStr === "") {
        // Incomplete outermost array (`T[]` in parameter or flexible array member)
        result = makePointer(result, i === dims.length - 1 && /\bconst\b/.test(elemStr), ctx.stringPointerMode);
      } else {
        result = { kind: "array", element: result, length: Number(lenStr) };
      }
    }
    return result;
  }

  // 6. Trailing pointer `*` (with optional `const`/`volatile` after `*`)
  const ptrMatch = /^(.+?)\s*\*\s*(?:(?:const|volatile)\s*)*$/.exec(text);
  if (ptrMatch) {
    const pointeeStr = ptrMatch[1].trim();
    const isConstPointee = /\bconst\b/.test(pointeeStr) && !pointeeStr.includes("*");
    // Propagate desugared pointee when pointer points to an unknown typedef
    let desugaredPointee: string | undefined;
    if (desugaredQualType) {
      const dm = /^(.+?)\s*\*\s*(?:(?:const|volatile)\s*)*$/.exec(stripAttributes(desugaredQualType).text);
      if (dm) desugaredPointee = dm[1].trim();
    }
    const pointee = parseClangTypeString(pointeeStr, ctx, desugaredPointee);
    return makePointer(pointee, isConstPointee, ctx.stringPointerMode);
  }

  // 7. Elaborated struct/union/enum: `struct Foo`, `union Bar`, `enum Baz`
  const tagMatch = /^(struct|union|enum)\s+(.+)$/.exec(bare);
  if (tagMatch) {
    const tag = tagMatch[1] as "struct" | "union" | "enum";
    const tagName = tagMatch[2].trim();
    if (tag === "enum") {
      const resolved = ctx.resolveEnum(tagName);
      if (resolved) return { kind: "enum", name: resolved.name, underlying: resolved.underlying };
      return { kind: "scalar", ctype: "c_int32" };
    }
    const resolvedName = ctx.resolveRecordName(tag, tagName);
    if (resolvedName) {
      return { kind: "record", name: resolvedName, tag };
    }
    // Synthesize opaque record name if Clang referenced a tag directly
    const cleanTag = tagName.replace(/[^A-Za-z0-9_]/g, "_");
    return { kind: "record", name: `${tag}_${cleanTag}`, tag };
  }

  // 8. Known user typedef, record alias, or enum alias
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

  // 9. Fallback to Clang's desugaredQualType (e.g. internal SDK typedefs like `__uint32_t`, `FILE`, etc.)
  if (desugaredQualType && desugaredQualType !== qualType) {
    return parseClangTypeString(desugaredQualType, ctx);
  }

  // Last resort: unknown opaque pointer-sized / int fallback
  if (bare.includes("int") || bare.includes("long")) {
    return { kind: "scalar", ctype: "c_int32" };
  }
  return { kind: "scalar", ctype: "c_void_p" };
}

function tryParseFunctionOrGrouped(
  text: string,
  ctx: TypeResolveContext,
  cc: CallingConvention,
): IrType | undefined {
  // Case A: Function pointer or array of function pointers:
  //   `<ret> (*)(<params>)`
  //   `<ret> (*[N])(<params>)`
  //   `<ret> (**)(<params>)`
  //   `<ret> (*const)(<params>)`
  if (text.endsWith(")")) {
    const paramsOpen = findMatchingParenBackward(text, text.length - 1);
    if (paramsOpen > 0) {
      const beforeParams = text.slice(0, paramsOpen).trim();
      const paramsRaw = text.slice(paramsOpen + 1, -1).trim();

      // Check if beforeParams ends with `(*...)` — function pointer / array of fn ptrs
      if (beforeParams.endsWith(")")) {
        const declOpen = findMatchingParenBackward(beforeParams, beforeParams.length - 1);
        if (declOpen >= 0) {
          const innerDecl = beforeParams.slice(declOpen + 1, -1).trim();
          const retStr = beforeParams.slice(0, declOpen).trim();

          // Function pointer: `(*)` or `(* const)` or `(**)` or `(*[N])`
          if (innerDecl.startsWith("*")) {
            const retType = parseClangTypeString(retStr, ctx);
            const { params, variadic } = parseParamList(paramsRaw, ctx);
            const fnType: IrType = { kind: "function", returnType: retType, params, variadic, callingConv: cc };

            // Count stars and optional array dimensions inside `innerDecl`
            const arrInDecl = /^(\*+)\s*(?:const|volatile)?\s*\[(\d+)\]$/.exec(innerDecl);
            if (arrInDecl) {
              let wrapped: IrType = fnType;
              for (let s = 1; s < arrInDecl[1].length; s++) {
                wrapped = { kind: "pointer", pointee: wrapped };
              }
              return { kind: "array", element: wrapped, length: Number(arrInDecl[2]) };
            }
            const stars = (innerDecl.match(/\*/g) ?? []).length;
            let wrapped: IrType = fnType;
            // In ctypes, CFUNCTYPE(...) IS already a function pointer (1 star);
            // extra stars (`**`) wrap in POINTER(CFUNCTYPE(...)).
            for (let s = 1; s < stars; s++) {
              wrapped = { kind: "pointer", pointee: wrapped };
            }
            return wrapped;
          }
        }
      }

      // Plain function prototype type (on FunctionDecl or typedef `typedef int Fn(int);`):
      // Exclude `struct (unnamed at ...)` which also ends with `)`!
      if (!beforeParams.endsWith("struct") && !beforeParams.endsWith("union") && !beforeParams.endsWith("enum")) {
        const retType = parseClangTypeString(beforeParams, ctx);
        const { params, variadic } = parseParamList(paramsRaw, ctx);
        return { kind: "function", returnType: retType, params, variadic, callingConv: cc };
      }
    }
  }

  // Case B: Pointer to fixed-size array: `int (*)[4]`
  const ptrToArr = /^(.+?)\s*\(\s*\*\s*(?:const|volatile)?\s*\)\s*\[(\d+)\]$/.exec(text);
  if (ptrToArr) {
    const elemType = parseClangTypeString(ptrToArr[1].trim(), ctx);
    return {
      kind: "pointer",
      pointee: { kind: "array", element: elemType, length: Number(ptrToArr[2]) },
    };
  }

  return undefined;
}

function parseParamList(paramsRaw: string, ctx: TypeResolveContext): { params: IrFunctionParam[]; variadic: boolean } {
  if (!paramsRaw || paramsRaw === "void") {
    return { params: [], variadic: false };
  }
  const parts = splitTopLevelParams(paramsRaw);
  const params: IrFunctionParam[] = [];
  let variadic = false;
  for (const part of parts) {
    if (part === "...") {
      variadic = true;
      continue;
    }
    params.push({ type: parseClangTypeString(part, ctx) });
  }
  return { params, variadic };
}

export function findOpenParen(str: string, start = 0): number {
  const idx = str.indexOf("(", start);
  return idx === -1 ? -1 : findMatchingParen(str, idx);
}
