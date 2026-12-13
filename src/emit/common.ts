import type {
  IrEnumDecl,
  IrField,
  IrRecordDecl,
  IrType,
  IrTypedefDecl,
  PlannedModule,
  ScalarCType,
} from "../ir/model.ts";

/** JavaScript / TypeScript reserved keywords that cannot be used directly as binding identifiers. */
export const JS_RESERVED_WORDS = new Set([
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "implements",
  "import",
  "in",
  "instanceof",
  "interface",
  "let",
  "new",
  "null",
  "package",
  "private",
  "protected",
  "public",
  "return",
  "static",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield",
  "arguments",
  "eval",
]);

/** Static names reserved by Function.prototype, Object.prototype, or node-ctypes Structure/Union. */
export const RESERVED_STATIC_FIELDS = new Set([
  "name",
  "length",
  "prototype",
  "caller",
  "callee",
  "arguments",
  "apply",
  "bind",
  "call",
  "toString",
  "valueOf",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toLocaleString",
  "constructor",
  "__proto__",
  "size",
  "alignment",
  "fields",
  "create",
  "toObject",
  "fromObject",
  "from_buffer",
  "from_buffer_copy",
  "from_address",
  "in_dll",
  "from_param",
  "_fields_",
  "_anonymous_",
  "_pack_",
  "_align_",
  "_layout_",
  "_swapped_",
  "_swappedbytes_",
  "_structDef",
  "_buildStruct",
  "_finalizeFields",
  "_baseLayoutClass",
  "_fieldMap",
  "_layoutOptions",
  "_isUnion",
  "_abstract_",
  "__pointer_type__",
  "then",
  "_type",
  "_type_",
  "_size",
  "_length_",
  "_pointerTo",
  "_pointerType",
  "_isSimpleCData",
  "_isSimpleCDataInstance",
  "_isPointerValued",
  "_isFuncPtr",
  "_isFuncPtrField",
  "_isArrayType",
  "_isStructType",
  "_isBitField",
  "_isBoolean",
  "_isHResult",
  "_charKind",
  "_cEquivalent",
  "_acceptsPointerValues",
  "_signed",
  "_reader",
  "_writer",
  "_readerBE",
  "_writerBE",
  "_fromSlot",
  "_native",
  "_buffer",
  "_objects",
  "_arrayType",
  "_swappedType",
  "_as_parameter_",
  "_check_retval_",
  "__ctype_be__",
  "__ctype_le__",
  "elementType",
  "getSize",
  "getLength",
  "getAlignment",
]);

/** Instance property names already on Structure/Union prototype (avoid clashing field declarations). */
export const RESERVED_INSTANCE_FIELDS = new Set([
  "constructor",
  "_buffer",
  "_structDef",
  "get",
  "set",
  "toObject",
  "toJSON",
  "toString",
  "valueOf",
]);

const VALID_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

export function safeIdent(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9_$]/g, "_");
  const prefixed = /^[0-9]/.test(cleaned) ? `_${cleaned}` : cleaned;
  return JS_RESERVED_WORDS.has(prefixed) ? `${prefixed}_` : prefixed;
}

export function safeParamName(name: string | undefined, index: number): string {
  if (!name) return `arg${index}`;
  return safeIdent(name);
}

export function formatPropKey(name: string): string {
  return VALID_IDENT_RE.test(name) ? name : JSON.stringify(name);
}

export function formatLiteralValue(value: number | bigint | string | boolean): string {
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (Object.is(value, -0)) return "-0";
  if (!Number.isFinite(value)) {
    if (Number.isNaN(value)) return "Number.NaN";
    return value > 0 ? "Number.POSITIVE_INFINITY" : "Number.NEGATIVE_INFINITY";
  }
  return String(value);
}

export interface EmitContext {
  recordsByName: Map<string, IrRecordDecl>;
  enumsByName: Map<string, IrEnumDecl>;
  typedefsByName: Map<string, IrTypedefDecl>;
  usedCtypes: Set<string>;
}

export function createEmitContext(plan: PlannedModule): EmitContext {
  const recordsByName = new Map<string, IrRecordDecl>();
  const enumsByName = new Map<string, IrEnumDecl>();
  const typedefsByName = new Map<string, IrTypedefDecl>();
  for (const decl of plan.orderedDecls) {
    if (decl.kind === "struct" || decl.kind === "union") recordsByName.set(decl.name, decl);
    else if (decl.kind === "enum") enumsByName.set(decl.name, decl);
    else if (decl.kind === "typedef") typedefsByName.set(decl.name, decl);
  }
  return {
    recordsByName,
    enumsByName,
    typedefsByName,
    usedCtypes: new Set<string>(),
  };
}

const KNOWN_CTYPES_IDENT_RE =
  /\b(c_void|c_bool|c_char|c_wchar|c_int8|c_uint8|c_int16|c_uint16|c_int32|c_uint32|c_int64|c_uint64|c_long|c_ulong|c_size_t|c_ssize_t|c_float|c_double|c_longdouble|c_void_p|c_char_p|c_wchar_p|c_int|c_uint|c_short|c_ushort|c_byte|c_ubyte|c_longlong|c_ulonglong|POINTER|ARRAY|CFUNCTYPE|WINFUNCTYPE|Structure|Union)\b/g;

/** Emit a runtime `node-ctypes` type expression and record all imported `node-ctypes` identifiers. */
export function emitCtypesType(type: IrType, ctx: EmitContext): string {
  switch (type.kind) {
    case "scalar":
      ctx.usedCtypes.add(type.ctype);
      return type.ctype;
    case "pointer":
      if (type.pointee.kind === "scalar" && type.pointee.ctype === "c_void") {
        ctx.usedCtypes.add("c_void_p");
        return "c_void_p";
      }
      ctx.usedCtypes.add("POINTER");
      return `POINTER(${emitCtypesType(type.pointee, ctx)})`;
    case "array":
      ctx.usedCtypes.add("ARRAY");
      return `ARRAY(${emitCtypesType(type.element, ctx)}, ${type.length})`;
    case "record":
      return safeIdent(type.name);
    case "enum":
      if (ctx.enumsByName.has(type.name)) {
        return safeIdent(type.name);
      }
      ctx.usedCtypes.add(type.underlying);
      return type.underlying;
    case "typedef":
      return safeIdent(type.name);
    case "function": {
      const factory = type.callingConv === "stdcall" ? "WINFUNCTYPE" : "CFUNCTYPE";
      ctx.usedCtypes.add(factory);
      const retExpr = emitCtypesType(type.returnType, ctx);
      if (type.params.length === 0) return `${factory}(${retExpr})`;
      const paramExprs = type.params.map((p) => emitCtypesType(p.type, ctx));
      return `${factory}(${retExpr}, ${paramExprs.join(", ")})`;
    }
    case "override": {
      let match: RegExpExecArray | null;
      KNOWN_CTYPES_IDENT_RE.lastIndex = 0;
      while ((match = KNOWN_CTYPES_IDENT_RE.exec(type.expr)) !== null) {
        ctx.usedCtypes.add(match[1]);
      }
      return type.expr;
    }
  }
}

/** Resolve through typedefs (with cycle guard) to inspect the underlying IrType. */
export function unwrapTypedef(type: IrType, ctx: EmitContext): IrType {
  const seen = new Set<string>();
  let cur = type;
  while (cur.kind === "typedef") {
    if (seen.has(cur.name)) break;
    seen.add(cur.name);
    const td = ctx.typedefsByName.get(cur.name);
    if (!td) break;
    cur = td.target;
  }
  return cur;
}

/** Emit the TypeScript `typeof` descriptor type for a ctypes runtime type expression (for PointerInstance<T>, etc.). */
export function emitTsDescriptorType(type: IrType, ctx: EmitContext): string {
  switch (type.kind) {
    case "scalar":
      ctx.usedCtypes.add(type.ctype);
      return `typeof ${type.ctype}`;
    case "pointer":
      if (type.pointee.kind === "scalar" && type.pointee.ctype === "c_void") {
        ctx.usedCtypes.add("c_void_p");
        return "typeof c_void_p";
      }
      return `PointerTypeDef<${emitTsDescriptorType(type.pointee, ctx)}>`;
    case "array":
      return `ArrayTypeDef<${emitTsDescriptorType(type.element, ctx)}>`;
    case "record":
      return `typeof ${safeIdent(type.name)}`;
    case "enum":
      if (ctx.enumsByName.has(type.name)) {
        return `typeof ${safeIdent(type.name)}`;
      }
      ctx.usedCtypes.add(type.underlying);
      return `typeof ${type.underlying}`;
    case "typedef":
      return `typeof ${safeIdent(type.name)}`;
    case "function":
      return `FuncPtrFactory<${emitTsDescriptorType(type.returnType, ctx)}, [${type.params.map((p) => emitTsDescriptorType(p.type, ctx)).join(", ")}]>`;
    case "override":
      return "FFIType";
  }
}

function scalarTsReturn(c: ScalarCType): string {
  switch (c) {
    case "c_void":
      return "void";
    case "c_bool":
      return "boolean";
    case "c_char":
    case "c_wchar":
      return "string";
    case "c_int8":
    case "c_uint8":
    case "c_int16":
    case "c_uint16":
    case "c_int32":
    case "c_uint32":
    case "c_float":
    case "c_double":
    case "c_longdouble":
      return "number";
    case "c_int64":
    case "c_uint64":
    case "c_size_t":
    case "c_ssize_t":
    case "c_long":
    case "c_ulong":
      return "bigint";
    case "c_char_p":
    case "c_wchar_p":
      return "string | null";
    case "c_void_p":
      return "bigint | null";
  }
}

function scalarTsParam(c: ScalarCType): string {
  switch (c) {
    case "c_void":
      return "never";
    case "c_bool":
      return "boolean | number";
    case "c_char":
      return "string | number | Uint8Array";
    case "c_wchar":
      return "string";
    case "c_int8":
    case "c_uint8":
    case "c_int16":
    case "c_uint16":
    case "c_int32":
    case "c_uint32":
    case "c_float":
    case "c_double":
    case "c_longdouble":
      return "number";
    case "c_int64":
    case "c_uint64":
    case "c_size_t":
    case "c_ssize_t":
    case "c_long":
    case "c_ulong":
      return "bigint | number";
    case "c_char_p":
      return "CStringInput | null";
    case "c_wchar_p":
      return "CWStringInput | null";
    case "c_void_p":
      return "CPointerInput | null";
  }
}

/** Check whether a pointer type directly points to an opaque record (nominal handle). */
export function getOpaquePointee(type: IrType, ctx: EmitContext): IrRecordDecl | undefined {
  const unwrapped = unwrapTypedef(type, ctx);
  if (unwrapped.kind !== "pointer") return undefined;
  const pointee = unwrapTypedef(unwrapped.pointee, ctx);
  if (pointee.kind === "record") {
    const rec = ctx.recordsByName.get(pointee.name);
    if (rec?.isOpaque) return rec;
  }
  return undefined;
}

/** Emit the TypeScript **value / return** type for an `IrType`. */
export function emitTsValueType(type: IrType, ctx: EmitContext, forField = false): string {
  switch (type.kind) {
    case "scalar":
      return scalarTsReturn(type.ctype);
    case "pointer": {
      if (type.pointee.kind === "scalar" && type.pointee.ctype === "c_void") {
        return "bigint | null";
      }
      return `PointerInstance<${emitTsDescriptorType(type.pointee, ctx)}> | null`;
    }
    case "array": {
      const elemUnwrapped = unwrapTypedef(type.element, ctx);
      if (forField && elemUnwrapped.kind === "scalar" && (elemUnwrapped.ctype === "c_char" || elemUnwrapped.ctype === "c_wchar")) {
        return "string";
      }
      return `ArrayInstance<${emitTsDescriptorType(type.element, ctx)}>`;
    }
    case "record":
      return safeIdent(type.name);
    case "enum":
      return scalarTsReturn(type.underlying);
    case "typedef": {
      const underlying = unwrapTypedef(type, ctx);
      if (underlying.kind === "pointer") {
        // Exported typedef type is the non-null pointer instance (e.g. `FPDF_DOCUMENT`),
        // so return/field positions allow `| null`.
        if (underlying.pointee.kind === "scalar" && underlying.pointee.ctype === "c_void") {
          return `${safeIdent(type.name)} | null`;
        }
        return `${safeIdent(type.name)} | null`;
      }
      if (underlying.kind === "scalar" && (underlying.ctype === "c_void_p" || underlying.ctype === "c_char_p" || underlying.ctype === "c_wchar_p")) {
        return `${safeIdent(type.name)} | null`;
      }
      if (underlying.kind === "function") {
        return `${safeIdent(type.name)} | null`;
      }
      if (forField && underlying.kind === "array") {
        return emitTsValueType(underlying, ctx, true);
      }
      return safeIdent(type.name);
    }
    case "function": {
      const params = emitTsParamList(type.params, type.variadic, ctx);
      const ret = emitTsValueType(type.returnType, ctx);
      return `((${params}) => ${ret}) | null`;
    }
    case "override":
      return "unknown";
  }
}

/** Emit the non-null TypeScript alias target for `export type <TypedefName> = ...`. */
export function emitTsTypedefAlias(td: IrTypedefDecl, ctx: EmitContext): string {
  const t = td.target;
  switch (t.kind) {
    case "scalar":
      if (t.ctype === "c_void_p") return "bigint";
      if (t.ctype === "c_char_p" || t.ctype === "c_wchar_p") return "string";
      return scalarTsReturn(t.ctype);
    case "pointer":
      if (t.pointee.kind === "scalar" && t.pointee.ctype === "c_void") {
        return "bigint";
      }
      return `PointerInstance<${emitTsDescriptorType(t.pointee, ctx)}>`;
    case "array":
      return `ArrayInstance<${emitTsDescriptorType(t.element, ctx)}>`;
    case "record":
      return safeIdent(t.name);
    case "enum":
      return scalarTsReturn(t.underlying);
    case "typedef":
      return safeIdent(t.name);
    case "function": {
      const params = emitTsParamList(t.params, t.variadic, ctx);
      const ret = emitTsValueType(t.returnType, ctx);
      return `(${params}) => ${ret}`;
    }
    case "override":
      return "unknown";
  }
}

/** Emit the TypeScript **parameter (input)** type for an `IrType`. */
export function emitTsParamType(type: IrType, ctx: EmitContext): string {
  switch (type.kind) {
    case "scalar":
      return scalarTsParam(type.ctype);
    case "pointer": {
      if (type.pointee.kind === "scalar" && type.pointee.ctype === "c_void") {
        return "CPointerInput | null";
      }
      const opaque = getOpaquePointee(type, ctx);
      if (opaque) {
        return `PointerInstance<typeof ${safeIdent(opaque.name)}> | { readonly _as_parameter_: unknown } | null`;
      }
      return `CTypedPointerInput<${emitTsDescriptorType(type.pointee, ctx)}> | null`;
    }
    case "array":
      return `ArrayInstance<${emitTsDescriptorType(type.element, ctx)}> | ArrayBufferView | ArrayBuffer`;
    case "record":
      return `${safeIdent(type.name)} | Record<string, unknown>`;
    case "enum":
      return scalarTsParam(type.underlying);
    case "typedef": {
      const unwrapped = unwrapTypedef(type, ctx);
      const opaque = getOpaquePointee(type, ctx);
      if (opaque) {
        return `${safeIdent(type.name)} | { readonly _as_parameter_: unknown } | null`;
      }
      if (unwrapped.kind === "scalar") {
        const p = scalarTsParam(unwrapped.ctype);
        if (p === "number") return safeIdent(type.name);
        if (p === "bigint | number") return `${safeIdent(type.name)} | number`;
        if (p === "boolean | number") return `${safeIdent(type.name)} | number`;
        return p;
      }
      if (unwrapped.kind === "pointer") {
        if (unwrapped.pointee.kind === "scalar" && unwrapped.pointee.ctype === "c_void") {
          return "CPointerInput | null";
        }
        return `${safeIdent(type.name)} | CTypedPointerInput<${emitTsDescriptorType(unwrapped.pointee, ctx)}> | null`;
      }
      if (unwrapped.kind === "function") {
        return "CCallbackInput | null";
      }
      if (unwrapped.kind === "record") {
        return `${safeIdent(type.name)} | Record<string, unknown>`;
      }
      return emitTsParamType(unwrapped, ctx);
    }
    case "function":
      return "CCallbackInput | null";
    case "override":
      return "unknown";
  }
}

/** Emit the TypeScript **struct/union field** type (readable + writable property type). */
export function emitTsFieldType(field: IrField, ctx: EmitContext): string {
  const unwrapped = unwrapTypedef(field.type, ctx);
  if (unwrapped.kind === "function") {
    return "CCallbackInput | null";
  }
  return emitTsValueType(field.type, ctx, true);
}

/** Emit formatted TS parameter list with deduplicated safe parameter names. */
export function emitTsParamList(
  params: readonly { name?: string; type: IrType }[],
  variadic: boolean,
  ctx: EmitContext,
): string {
  const used = new Set<string>();
  const parts: string[] = [];
  for (let i = 0; i < params.length; i++) {
    let pName = safeParamName(params[i].name, i);
    while (used.has(pName)) pName = `${pName}_${i}`;
    used.add(pName);
    parts.push(`${pName}: ${emitTsParamType(params[i].type, ctx)}`);
  }
  if (variadic) {
    parts.push("...args: unknown[]");
  }
  return parts.join(", ");
}

/** Collect all fields including promoted fields from `_anonymous_` nested structs/unions. */
export function collectEffectiveRecordFields(
  rec: IrRecordDecl,
  ctx: EmitContext,
  seen = new Set<string>(),
): IrField[] {
  if (seen.has(rec.name)) return [];
  seen.add(rec.name);

  const result: IrField[] = [];
  const emittedNames = new Set<string>();
  for (const field of rec.fields) {
    if (!emittedNames.has(field.name)) {
      emittedNames.add(field.name);
      result.push(field);
    }
    if (field.isAnonymous && field.type.kind === "record") {
      const nested = ctx.recordsByName.get(field.type.name);
      if (nested) {
        for (const promoted of collectEffectiveRecordFields(nested, ctx, seen)) {
          if (!emittedNames.has(promoted.name)) {
            emittedNames.add(promoted.name);
            result.push(promoted);
          }
        }
      }
    }
  }
  return result;
}

/** Shared TypeScript helper type definitions emitted in `.d.ts` and `.ts` outputs. */
export const TS_HELPER_TYPES = `
export type CStringInput =
  | string
  | Buffer
  | Uint8Array
  | ArrayBuffer
  | PointerInstance<SimpleCDataConstructor<"char">>
  | ArrayInstance<SimpleCDataConstructor<"char">>
  | SimpleCDataInstance<string | null, "string">
  | CArgObject
  | { readonly _as_parameter_: unknown };

export type CWStringInput =
  | string
  | WideBuffer
  | PointerInstance<SimpleCDataConstructor<"wchar">>
  | ArrayInstance<SimpleCDataConstructor<"wchar">>
  | SimpleCDataInstance<string | null, "wstring">
  | CArgObject<"wchar">
  | { readonly _as_parameter_: unknown };

export type CPointerInput =
  | bigint
  | number
  | boolean
  | string
  | Buffer
  | ArrayBufferView
  | ArrayBuffer
  | PointerInstance<any>
  | ArrayInstance<any>
  | SimpleCDataInstance<any, any>
  | CArgObject<any>
  | ByRefAddress
  | CallbackWrapper
  | { readonly _buffer: Buffer }
  | { readonly _as_parameter_: unknown };

export type CTypedPointerInput<T> =
  | PointerInstance<T>
  | ArrayInstance<any>
  | ArrayBufferView
  | ArrayBuffer
  | CArgObject<any>
  | ByRefAddress
  | { readonly _buffer: Buffer }
  | { readonly _as_parameter_: unknown };

export type CCallbackInput =
  | CallbackWrapper
  | TypedFFIFunction<any, any>
  | FFIFunction
  | { readonly _as_parameter_: unknown };

export interface BoundFFIFunction<TArgs extends unknown[], TRet> {
  (...args: TArgs): TRet;
  callAsync(...args: TArgs): Promise<TRet>;
  callOn(target: ExecutorTarget, ...args: TArgs): Promise<TRet>;
  readonly funcName: string;
  readonly address: bigint;
  readonly _as_parameter_: bigint;
  readonly restype: FFIType | null;
  readonly argtypes: readonly FFIType[];
  errcheck: ErrcheckCallback | null;
}

export interface LoadLibraryOptions {
  path?: string | null;
  searchDirs?: string[];
  libraryOptions?: number | LibraryOptions;
  dllClass?: typeof CDLL;
}
`.trim();
