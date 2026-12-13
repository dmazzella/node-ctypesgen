import type {
  IrEnumDecl,
  IrField,
  IrRecordDecl,
  IrType,
  IrTypedefDecl,
  PlannedModule,
  ScalarCType,
} from "../ir/model.ts";

/** JavaScript & TypeScript reserved keywords / type keywords illegal as binding or type alias names. */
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
  // TypeScript built-in type keywords (illegal as `export type <name>` / `export class <name>`)
  "any",
  "unknown",
  "never",
  "number",
  "string",
  "boolean",
  "bigint",
  "symbol",
  "object",
  "undefined",
]);

/** Exported module-level names & JS/TS ambient globals that C declarations must never shadow. */
export const MODULE_RESERVED_EXPORTS = new Set([
  "loadLibrary",
  "LIBRARY_SPEC",
  "LibraryBindings",
  "ExecutorBindings",
  "LibrarySpec",
  "LoadLibraryOptions",
  "CStringInput",
  "CWStringInput",
  "CPointerInput",
  "CTypedPointerInput",
  "CCallbackInput",
  "BoundFFIFunction",
  // JS / Node / TS ambient globals referenced in generated code and helper types
  "Object",
  "Error",
  "Set",
  "Array",
  "Promise",
  "Record",
  "Buffer",
  "Uint8Array",
  "ArrayBuffer",
  "ArrayBufferView",
  "Symbol",
  "Number",
  "BigInt",
  "String",
  "Boolean",
  "Function",
  "process",
  "globalThis",
  "ReadonlyArray",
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
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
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
  "__buffer",
  "__structDef",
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
    if (Number.isNaN(value)) return "globalThis.Number.NaN";
    return value > 0 ? "globalThis.Number.POSITIVE_INFINITY" : "globalThis.Number.NEGATIVE_INFINITY";
  }
  return String(value);
}

export function formatBannerLines(banner: string): string[] {
  if (!banner) return [];
  return banner.split(/\r?\n/).map((line) => `// ${line}`);
}

export interface EmitContext {
  recordsByName: Map<string, IrRecordDecl>;
  enumsByName: Map<string, IrEnumDecl>;
  typedefsByName: Map<string, IrTypedefDecl>;
  /** Raw `node-ctypes` runtime symbols used by the module. */
  usedCtypes: Set<string>;
  /** Map from raw C export name (macros, enums, records, typedefs) -> unique disambiguated JS/TS identifier. */
  exportNames: Map<string, string>;
  /** Claimed top-level exported identifiers (used to auto-alias colliding `node-ctypes` imports as `__ct_<sym>`). */
  claimedExports: Set<string>;
  /** Return the local identifier to reference a `node-ctypes` runtime symbol (`sym` or `__ct_${sym}` if shadowed). */
  ctRef: (sym: string) => string;
  /** Return the unique exported identifier for a C declaration / constant name. */
  identOf: (rawName: string) => string;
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
  for (const step of plan.postDeferredSteps) {
    if (step.kind === "typedef") typedefsByName.set(step.decl.name, step.decl);
  }

  // Deterministic collision-free export identifier registry
  const claimedExports = new Set<string>(MODULE_RESERVED_EXPORTS);
  const exportNames = new Map<string, string>();

  const registerExport = (rawName: string): string => {
    const existing = exportNames.get(rawName);
    if (existing !== undefined) return existing;
    let candidate = safeIdent(rawName);
    if (claimedExports.has(candidate)) {
      let suffix = 1;
      let next = `${candidate}_`;
      while (claimedExports.has(next)) {
        next = `${candidate}_${++suffix}`;
      }
      candidate = next;
    }
    claimedExports.add(candidate);
    exportNames.set(rawName, candidate);
    return candidate;
  };

  // Allocate identifiers in deterministic priority order: types -> postDeferred typedefs -> enumConstants -> macros
  for (const decl of plan.orderedDecls) registerExport(decl.name);
  for (const step of plan.postDeferredSteps) {
    if (step.kind === "typedef") registerExport(step.decl.name);
  }
  for (const member of plan.enumConstants) registerExport(member.name);
  for (const macro of plan.macros) registerExport(macro.name);

  const usedCtypes = new Set<string>();

  const ctRef = (sym: string): string => {
    usedCtypes.add(sym);
    return claimedExports.has(sym) ? `__ct_${sym}` : sym;
  };

  const identOf = (rawName: string): string => {
    return exportNames.get(rawName) ?? safeIdent(rawName);
  };

  return {
    recordsByName,
    enumsByName,
    typedefsByName,
    usedCtypes,
    exportNames,
    claimedExports,
    ctRef,
    identOf,
  };
}

/** Format a single `node-ctypes` import entry, aliasing to `__ct_<sym>` only when shadowed by a C export. */
export function formatCtypeImportSpecifier(sym: string, ctx: EmitContext): string {
  return ctx.claimedExports.has(sym) ? `${sym} as __ct_${sym}` : sym;
}

const KNOWN_CTYPES_IDENT_RE =
  /\b(c_void|c_bool|c_char|c_wchar|c_int8|c_uint8|c_int16|c_uint16|c_int32|c_uint32|c_int64|c_uint64|c_long|c_ulong|c_size_t|c_ssize_t|c_float|c_double|c_longdouble|c_void_p|c_voidp|c_char_p|c_wchar_p|c_time_t|c_int|c_uint|c_short|c_ushort|c_byte|c_ubyte|c_longlong|c_ulonglong|HRESULT|POINTER|ARRAY|CFUNCTYPE|WINFUNCTYPE|Structure|Union|BigEndianStructure|LittleEndianStructure|BigEndianUnion|LittleEndianUnion|bitfield|wintypes)\b/g;

const SCALAR_OVERRIDE_MAP: Record<string, ScalarCType> = {
  c_void: "c_void",
  c_bool: "c_bool",
  c_char: "c_char",
  c_wchar: "c_wchar",
  c_int8: "c_int8",
  c_byte: "c_int8",
  c_uint8: "c_uint8",
  c_ubyte: "c_uint8",
  c_int16: "c_int16",
  c_short: "c_int16",
  c_uint16: "c_uint16",
  c_ushort: "c_uint16",
  c_int32: "c_int32",
  c_int: "c_int32",
  HRESULT: "c_int32",
  c_uint32: "c_uint32",
  c_uint: "c_uint32",
  c_int64: "c_int64",
  c_longlong: "c_int64",
  c_time_t: "c_int64",
  c_uint64: "c_uint64",
  c_ulonglong: "c_uint64",
  c_long: "c_long",
  c_ulong: "c_ulong",
  c_size_t: "c_size_t",
  c_ssize_t: "c_ssize_t",
  c_float: "c_float",
  c_double: "c_double",
  c_longdouble: "c_longdouble",
  c_void_p: "c_void_p",
  c_voidp: "c_void_p",
  c_char_p: "c_char_p",
  c_wchar_p: "c_wchar_p",
};

/** Resolve through typedefs (with cycle guard) to inspect the underlying `IrType`. */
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

/** Check whether a type (possibly behind typedefs like `typedef void VOID;`) resolves to `c_void`. */
export function isVoidType(type: IrType, ctx: EmitContext): boolean {
  const unwrapped = unwrapTypedef(type, ctx);
  return unwrapped.kind === "scalar" && unwrapped.ctype === "c_void";
}

/** Emit a runtime `node-ctypes` type expression and record all imported `node-ctypes` identifiers. */
export function emitCtypesType(type: IrType, ctx: EmitContext): string {
  switch (type.kind) {
    case "scalar":
      return ctx.ctRef(type.ctype);
    case "pointer":
      if (isVoidType(type.pointee, ctx)) {
        return ctx.ctRef("c_void_p");
      }
      // Collapse pointer to a non-pointer function typedef (`typedef int Fn(int); Fn *p;` -> `Fn`)
      if (type.pointee.kind === "typedef") {
        const target = unwrapTypedef(type.pointee, ctx);
        if (target.kind === "function" && !target.isPointer) {
          return ctx.identOf(type.pointee.name);
        }
      }
      return `${ctx.ctRef("POINTER")}(${emitCtypesType(type.pointee, ctx)})`;
    case "array":
      return `${ctx.ctRef("ARRAY")}(${emitCtypesType(type.element, ctx)}, ${type.length})`;
    case "record":
      return ctx.identOf(type.name);
    case "enum":
      if (ctx.enumsByName.has(type.name)) {
        return ctx.identOf(type.name);
      }
      return ctx.ctRef(type.underlying);
    case "typedef":
      return ctx.identOf(type.name);
    case "function": {
      const factory = ctx.ctRef(type.callingConv === "stdcall" ? "WINFUNCTYPE" : "CFUNCTYPE");
      const retExpr = emitCtypesType(type.returnType, ctx);
      if (type.params.length === 0) return `${factory}(${retExpr})`;
      const paramExprs = type.params.map((p) => emitCtypesType(p.type, ctx));
      return `${factory}(${retExpr}, ${paramExprs.join(", ")})`;
    }
    case "override": {
      const trimmed = type.expr.trim();
      return trimmed.replace(KNOWN_CTYPES_IDENT_RE, (m) => ctx.ctRef(m));
    }
  }
}

/** Map a `ScalarCType` to its `node-ctypes` SimpleCData phantom tag string. */
export function scalarCtypesTag(c: ScalarCType): string {
  switch (c) {
    case "c_void": return "void";
    case "c_bool": return "bool";
    case "c_char": return "char";
    case "c_wchar": return "wchar";
    case "c_int8": return "int8";
    case "c_uint8": return "uint8";
    case "c_int16": return "int16";
    case "c_uint16": return "uint16";
    case "c_int32": return "int32";
    case "c_uint32": return "uint32";
    case "c_int64": return "int64";
    case "c_uint64": return "uint64";
    case "c_long": return "long";
    case "c_ulong": return "ulong";
    case "c_size_t": return "size_t";
    case "c_ssize_t": return "ssize_t";
    case "c_float": return "float";
    case "c_double": return "double";
    case "c_longdouble": return "longdouble";
    case "c_void_p": return "pointer";
    case "c_char_p": return "string";
    case "c_wchar_p": return "wstring";
  }
}

/** Emit the TypeScript `typeof` descriptor type for a ctypes runtime type expression. */
export function emitTsDescriptorType(type: IrType, ctx: EmitContext): string {
  switch (type.kind) {
    case "scalar":
      return `typeof ${ctx.ctRef(type.ctype)}`;
    case "pointer":
      if (isVoidType(type.pointee, ctx)) {
        return `typeof ${ctx.ctRef("c_void_p")}`;
      }
      if (type.pointee.kind === "typedef") {
        const target = unwrapTypedef(type.pointee, ctx);
        if (target.kind === "function" && !target.isPointer) {
          return `typeof ${ctx.identOf(type.pointee.name)}`;
        }
      }
      return `PointerTypeDef<${emitTsDescriptorType(type.pointee, ctx)}>`;
    case "array":
      return `ArrayTypeDef<${emitTsDescriptorType(type.element, ctx)}>`;
    case "record":
      return `typeof ${ctx.identOf(type.name)}`;
    case "enum":
      if (ctx.enumsByName.has(type.name)) {
        return `typeof ${ctx.identOf(type.name)}`;
      }
      return `typeof ${ctx.ctRef(type.underlying)}`;
    case "typedef":
      return `typeof ${ctx.identOf(type.name)}`;
    case "function":
      return `FuncPtrFactory<${emitTsDescriptorType(type.returnType, ctx)}, [${type.params.map((p) => emitTsDescriptorType(p.type, ctx)).join(", ")}]>`;
    case "override": {
      const scalar = SCALAR_OVERRIDE_MAP[type.expr.trim()];
      if (scalar) return `typeof ${ctx.ctRef(type.expr.trim())}`;
      return "FFIType";
    }
  }
}

export function scalarTsReturn(c: ScalarCType): string {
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

function scalarTsFieldWrite(c: ScalarCType): string {
  switch (c) {
    case "c_void": return "never";
    case "c_bool": return "boolean | number";
    case "c_char": return "string | number | Uint8Array";
    case "c_wchar": return "string";
    case "c_int64":
    case "c_uint64":
    case "c_size_t":
    case "c_ssize_t":
    case "c_long":
    case "c_ulong":
      return "bigint | number";
    case "c_char_p":
      return "string | Buffer | bigint | number | null";
    case "c_wchar_p":
      return "string | bigint | number | null";
    case "c_void_p":
      return "bigint | number | null";
    default:
      return scalarTsReturn(c);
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
      if (isVoidType(type.pointee, ctx)) {
        return "bigint | null";
      }
      if (type.pointee.kind === "typedef") {
        const target = unwrapTypedef(type.pointee, ctx);
        if (target.kind === "function" && !target.isPointer) {
          return `${ctx.identOf(type.pointee.name)} | null`;
        }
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
      return ctx.identOf(type.name);
    case "enum": {
      const en = ctx.enumsByName.get(type.name);
      if (en && !en.isAnonymous) return ctx.identOf(en.name);
      return scalarTsReturn(en?.underlying ?? type.underlying);
    }
    case "typedef": {
      const underlying = unwrapTypedef(type, ctx);
      const ident = ctx.identOf(type.name);
      if (
        underlying.kind === "pointer" ||
        underlying.kind === "function" ||
        (underlying.kind === "scalar" &&
          (underlying.ctype === "c_void_p" || underlying.ctype === "c_char_p" || underlying.ctype === "c_wchar_p"))
      ) {
        return `${ident} | null`;
      }
      if (forField && underlying.kind === "array") {
        return emitTsValueType(underlying, ctx, true);
      }
      return ident;
    }
    case "function": {
      const params = emitTsParamList(type.params, type.variadic, ctx);
      const ret = emitTsValueType(type.returnType, ctx);
      return `((${params}) => ${ret}) | null`;
    }
    case "override": {
      const scalar = SCALAR_OVERRIDE_MAP[type.expr.trim()];
      if (scalar) return scalarTsReturn(scalar);
      return "unknown";
    }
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
      if (isVoidType(t.pointee, ctx)) {
        return "bigint";
      }
      if (t.pointee.kind === "typedef") {
        const target = unwrapTypedef(t.pointee, ctx);
        if (target.kind === "function" && !target.isPointer) {
          return ctx.identOf(t.pointee.name);
        }
      }
      return `PointerInstance<${emitTsDescriptorType(t.pointee, ctx)}>`;
    case "array":
      return `ArrayInstance<${emitTsDescriptorType(t.element, ctx)}>`;
    case "record":
      return ctx.identOf(t.name);
    case "enum": {
      const en = ctx.enumsByName.get(t.name);
      if (en && !en.isAnonymous) return ctx.identOf(en.name);
      return scalarTsReturn(en?.underlying ?? t.underlying);
    }
    case "typedef":
      return ctx.identOf(t.name);
    case "function": {
      const params = emitTsParamList(t.params, t.variadic, ctx);
      const ret = emitTsValueType(t.returnType, ctx);
      return `(${params}) => ${ret}`;
    }
    case "override": {
      const scalar = SCALAR_OVERRIDE_MAP[t.expr.trim()];
      if (scalar) {
        if (scalar === "c_void_p") return "bigint";
        if (scalar === "c_char_p" || scalar === "c_wchar_p") return "string";
        return scalarTsReturn(scalar);
      }
      return "unknown";
    }
  }
}

/** Emit the TypeScript **parameter (input)** type for an `IrType`. */
export function emitTsParamType(type: IrType, ctx: EmitContext): string {
  switch (type.kind) {
    case "scalar":
      return scalarTsParam(type.ctype);
    case "pointer": {
      if (isVoidType(type.pointee, ctx)) {
        return "CPointerInput | null";
      }
      if (type.pointee.kind === "typedef") {
        const target = unwrapTypedef(type.pointee, ctx);
        if (target.kind === "function" && !target.isPointer) {
          return "CCallbackInput";
        }
      }
      const opaque = getOpaquePointee(type, ctx);
      if (opaque) {
        return `PointerInstance<typeof ${ctx.identOf(opaque.name)}> | { readonly _as_parameter_: unknown } | null`;
      }
      return `CTypedPointerInput<${emitTsDescriptorType(type.pointee, ctx)}> | null`;
    }
    case "array":
      return `ArrayInstance<${emitTsDescriptorType(type.element, ctx)}> | ArrayBufferView | ArrayBuffer | CArgObject<any> | { readonly _as_parameter_: unknown }`;
    case "record":
      return `${ctx.identOf(type.name)} | Record<string, unknown>`;
    case "enum": {
      const en = ctx.enumsByName.get(type.name);
      const underlying = en?.underlying ?? type.underlying;
      const p = scalarTsParam(underlying);
      if (en && !en.isAnonymous && p === "number") return ctx.identOf(en.name);
      if (en && !en.isAnonymous && p === "bigint | number") return `${ctx.identOf(en.name)} | number`;
      return p;
    }
    case "typedef": {
      const unwrapped = unwrapTypedef(type, ctx);
      const ident = ctx.identOf(type.name);
      const opaque = getOpaquePointee(type, ctx);
      if (opaque) {
        return `${ident} | { readonly _as_parameter_: unknown } | null`;
      }
      if (unwrapped.kind === "scalar") {
        const p = scalarTsParam(unwrapped.ctype);
        if (p === "number") return ident;
        if (p === "bigint | number") return `${ident} | number`;
        if (p === "boolean | number") return `${ident} | number`;
        return p;
      }
      if (unwrapped.kind === "pointer") {
        if (isVoidType(unwrapped.pointee, ctx)) {
          return "CPointerInput | null";
        }
        return `${ident} | CTypedPointerInput<${emitTsDescriptorType(unwrapped.pointee, ctx)}> | null`;
      }
      if (unwrapped.kind === "function") {
        // node-ctypes CFUNCTYPE params reject `null` (use Proto() / Proto(0n) for NULL callback)
        return "CCallbackInput";
      }
      if (unwrapped.kind === "record") {
        return `${ident} | Record<string, unknown>`;
      }
      return emitTsParamType(unwrapped, ctx);
    }
    case "function":
      return "CCallbackInput";
    case "override": {
      const scalar = SCALAR_OVERRIDE_MAP[type.expr.trim()];
      if (scalar) return scalarTsParam(scalar);
      return "unknown";
    }
  }
}

/**
 * Emit distinct getter (read) and setter (write) types for a struct/union field.
 * Matches `node-ctypes` runtime behavior accurately (callable callback reads, non-null callback writes,
 * `bigint | number` writes for 64-bit fields, `string | Uint8Array` writes for `c_char` arrays).
 */
export function emitTsFieldAccessTypes(
  field: IrField,
  ctx: EmitContext,
): { readType: string; writeType: string } {
  const unwrapped = unwrapTypedef(field.type, ctx);
  const readType = emitTsValueType(field.type, ctx, true);

  if (unwrapped.kind === "function") {
    return { readType, writeType: "CCallbackInput" };
  }
  if (unwrapped.kind === "scalar") {
    return { readType, writeType: scalarTsFieldWrite(unwrapped.ctype) };
  }
  if (unwrapped.kind === "array") {
    const elemUnwrapped = unwrapTypedef(unwrapped.element, ctx);
    if (elemUnwrapped.kind === "scalar" && elemUnwrapped.ctype === "c_char") {
      return { readType: "string", writeType: "string | Uint8Array" };
    }
    if (elemUnwrapped.kind === "scalar" && elemUnwrapped.ctype === "c_wchar") {
      return { readType: "string", writeType: "string" };
    }
    return { readType, writeType: `${readType} | readonly unknown[]` };
  }
  if (unwrapped.kind === "pointer") {
    if (isVoidType(unwrapped.pointee, ctx)) {
      return { readType: "bigint | null", writeType: "bigint | number | null" };
    }
    if (unwrapped.pointee.kind === "typedef") {
      const target = unwrapTypedef(unwrapped.pointee, ctx);
      if (target.kind === "function" && !target.isPointer) {
        return { readType, writeType: "CCallbackInput" };
      }
    }
    const opaque = getOpaquePointee(unwrapped, ctx);
    if (opaque) {
      return { readType, writeType: readType };
    }
    return { readType, writeType: `${readType} | ArrayInstance<any>` };
  }
  if (unwrapped.kind === "record") {
    return { readType, writeType: `${readType} | Record<string, unknown> | readonly unknown[]` };
  }
  return { readType, writeType: readType };
}

/** Emit formatted TS parameter list with deduplicated safe parameter names (including variadic rest param). */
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
    let restName = "args";
    while (used.has(restName)) restName = `_${restName}`;
    parts.push(`...${restName}: unknown[]`);
  }
  return parts.join(", ");
}

/**
 * Collect all effective fields of a record including promoted fields from `_anonymous_` nested records.
 * Later-promoted anonymous fields override earlier outer fields of the same name (matching node-ctypes).
 */
export function collectEffectiveRecordFields(
  rec: IrRecordDecl,
  ctx: EmitContext,
  seen = new Set<string>(),
): IrField[] {
  if (seen.has(rec.name)) return [];
  seen.add(rec.name);

  const byName = new Map<string, IrField>();
  for (const field of rec.fields) {
    byName.set(field.name, field);
    if (field.isAnonymous && field.type.kind === "record") {
      const nested = ctx.recordsByName.get(field.type.name);
      if (nested) {
        for (const promoted of collectEffectiveRecordFields(nested, ctx, seen)) {
          byName.set(promoted.name, promoted);
        }
      }
    }
  }
  return [...byName.values()];
}

/** All `node-ctypes` type-only symbols that generated `.d.ts` / `.ts` files may reference. */
export const NODE_CTYPES_TYPE_SYMBOLS = [
  "ArrayInstance",
  "ArrayTypeDef",
  "ByRefAddress",
  "CallbackWrapper",
  "CArgObject",
  "CDLL",
  "CField",
  "ErrcheckCallback",
  "ExecutorTarget",
  "FFIFunction",
  "FFIType",
  "FieldEntry",
  "FuncPtrFactory",
  "LibraryOptions",
  "PointerInstance",
  "PointerTypeDef",
  "SimpleCDataConstructor",
  "SimpleCDataInstance",
  "Structure",
  "TypedFFIFunction",
  "Union",
  "WideBuffer",
] as const;

/** Filter `NODE_CTYPES_TYPE_SYMBOLS` to ONLY those actually referenced in the emitted text (`noUnusedLocals`-clean). */
export function collectReferencedNodeCtypesTypes(emittedBody: string, exclude: ReadonlySet<string>): string[] {
  const referenced: string[] = [];
  for (const sym of NODE_CTYPES_TYPE_SYMBOLS) {
    if (exclude.has(sym)) continue;
    const re = new RegExp(`\\b${sym}\\b`);
    if (re.test(emittedBody)) {
      referenced.push(sym);
    }
  }
  return referenced.sort();
}

/** Build shared TypeScript helper type definitions emitted in `.d.ts` and `.ts` outputs. */
export function emitTsHelperTypes(includeLocalLoaderTypes: boolean, cdllTypeRef = "CDLL"): string {
  const blocks: string[] = [
    `export type CStringInput =
  | string
  | Buffer
  | Uint8Array
  | ArrayBuffer
  | PointerInstance<SimpleCDataConstructor<"char">>
  | ArrayInstance<SimpleCDataConstructor<"char">>
  | SimpleCDataInstance<string | null, "string">
  | CArgObject<"char">
  | { readonly _as_parameter_: unknown };`,
    `export type CWStringInput =
  | string
  | WideBuffer
  | PointerInstance<SimpleCDataConstructor<"wchar">>
  | ArrayInstance<SimpleCDataConstructor<"wchar">>
  | SimpleCDataInstance<string | null, "wstring">
  | CArgObject<"wchar">
  | { readonly _as_parameter_: unknown };`,
    `export type CPointerInput =
  | bigint
  | number
  | boolean
  | string
  | Buffer
  | ArrayBufferView
  | ArrayBuffer
  | PointerInstance<any>
  | ArrayInstance<any>
  | SimpleCDataInstance<bigint | string | null, "pointer" | "string" | "wstring">
  | CArgObject<any>
  | ByRefAddress
  | CallbackWrapper
  | { readonly _buffer: Buffer; readonly value?: never }
  | { readonly _as_parameter_: unknown };`,
    `export type CTypedPointerInput<T> =
  | PointerInstance<T>
  | (T extends new (...args: any[]) => infer I ? I : never)
  | ArrayInstance<any>
  | ArrayBufferView
  | ArrayBuffer
  | CArgObject<any>
  | ByRefAddress
  | { readonly _as_parameter_: unknown };`,
    `export type CCallbackInput =
  | TypedFFIFunction<any, any>
  | CallbackWrapper
  | { readonly _as_parameter_: unknown };`,
    `export interface BoundFFIFunction<TArgs extends unknown[], TRet> {
  (...args: TArgs): TRet;
  callAsync(...args: TArgs): Promise<TRet>;
  callOn(target: ExecutorTarget, ...args: TArgs): Promise<TRet>;
  readonly funcName: string;
  readonly address: bigint;
  readonly _as_parameter_: bigint;
  readonly restype: FFIType | null;
  readonly argtypes: readonly FFIType[];
  errcheck: ErrcheckCallback | null;
}`,
  ];

  if (includeLocalLoaderTypes) {
    blocks.push(`export interface LibrarySpec {
  readonly libraryName: string;
  readonly libraries: {
    readonly win32: readonly string[];
    readonly darwin: readonly string[];
    readonly linux: readonly string[];
  };
  readonly runtimeLibdirs?: readonly string[];
  readonly libraryEnvVar?: string;
  readonly callingConv?: "cdecl" | "stdcall";
  readonly baseDir?: string;
}`);
    blocks.push(`export interface LoadLibraryOptions {
  path?: string | null;
  searchDirs?: string[];
  libraryOptions?: number | LibraryOptions;
  dllClass?: typeof ${cdllTypeRef};
}`);
  }

  return blocks.join("\n\n");
}
