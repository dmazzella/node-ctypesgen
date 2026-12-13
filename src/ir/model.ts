import type { CallingConvention, SymbolKind } from "../config.ts";
import type { ExtractedComment } from "../clang/comment-extractor.ts";
import type { MacroValueKind } from "../clang/macro-parser.ts";

export type ScalarCType =
  | "c_void"
  | "c_bool"
  | "c_char"
  | "c_wchar"
  | "c_int8"
  | "c_uint8"
  | "c_int16"
  | "c_uint16"
  | "c_int32"
  | "c_uint32"
  | "c_int64"
  | "c_uint64"
  | "c_long"
  | "c_ulong"
  | "c_size_t"
  | "c_ssize_t"
  | "c_float"
  | "c_double"
  | "c_longdouble"
  | "c_void_p"
  | "c_char_p"
  | "c_wchar_p";

export type IrType =
  | { kind: "scalar"; ctype: ScalarCType }
  | { kind: "pointer"; pointee: IrType; isConst?: boolean }
  | { kind: "array"; element: IrType; length: number }
  | { kind: "record"; name: string; tag: "struct" | "union" }
  | { kind: "enum"; name: string; underlying: ScalarCType }
  | { kind: "typedef"; name: string }
  | {
      kind: "function";
      returnType: IrType;
      params: IrFunctionParam[];
      variadic: boolean;
      callingConv: CallingConvention;
    }
  | { kind: "override"; expr: string };

export interface IrFunctionParam {
  name?: string;
  type: IrType;
}

export interface IrField {
  name: string;
  type: IrType;
  bitWidth?: number;
  isAnonymous?: boolean;
  comment?: ExtractedComment;
}

export interface IrSourceLocation {
  file: string;
  line: number;
  isSystemHeader: boolean;
}

export interface IrRecordDecl {
  kind: "struct" | "union";
  /** Exported JS/TS identifier name (e.g. `struct_fpdf_document_t__` or `FPDF_FILEWRITE`). */
  name: string;
  /** Original C tag name if named in C. */
  cTagName?: string;
  isOpaque: boolean;
  fields: IrField[];
  anonymousFields: string[];
  pack?: number;
  align?: number;
  comment?: ExtractedComment;
  loc: IrSourceLocation;
}

export interface IrEnumMember {
  name: string;
  value: number | bigint;
  comment?: ExtractedComment;
}

export interface IrEnumDecl {
  kind: "enum";
  /** Exported enum type/group name (synthetic if anonymous in C). */
  name: string;
  isAnonymous: boolean;
  underlying: ScalarCType;
  members: IrEnumMember[];
  comment?: ExtractedComment;
  loc: IrSourceLocation;
}

export interface IrTypedefDecl {
  kind: "typedef";
  name: string;
  target: IrType;
  comment?: ExtractedComment;
  loc: IrSourceLocation;
}

export interface IrFunctionDecl {
  kind: "function";
  name: string;
  /** C exported symbol name (usually same as `name`). */
  symbolName: string;
  returnType: IrType;
  params: IrFunctionParam[];
  variadic: boolean;
  callingConv: CallingConvention;
  optional: boolean;
  comment?: ExtractedComment;
  loc: IrSourceLocation;
}

export interface IrVariableDecl {
  kind: "variable";
  name: string;
  symbolName: string;
  type: IrType;
  optional: boolean;
  comment?: ExtractedComment;
  loc: IrSourceLocation;
}

export interface IrMacroDecl {
  kind: "macro";
  name: string;
  value: number | bigint | string | boolean;
  valueKind: MacroValueKind;
  raw: string;
  loc: IrSourceLocation;
}

export type IrDecl =
  | IrRecordDecl
  | IrEnumDecl
  | IrTypedefDecl
  | IrFunctionDecl
  | IrVariableDecl
  | IrMacroDecl;

export interface IrModule {
  records: Map<string, IrRecordDecl>;
  enums: Map<string, IrEnumDecl>;
  typedefs: Map<string, IrTypedefDecl>;
  functions: Map<string, IrFunctionDecl>;
  variables: Map<string, IrVariableDecl>;
  macros: Map<string, IrMacroDecl>;
  diagnostics: string[];
}

export interface PlannedModule {
  /** Topologically ordered declarations to emit. */
  orderedDecls: IrDecl[];
  /** Record names that need deferred `_fields_` assignment due to forward/cyclic pointer references. */
  deferredRecords: Set<string>;
  /** Enum constants selected for top-level export. */
  enumConstants: IrEnumMember[];
  /** Functions selected for binding (in deterministic order). */
  functions: IrFunctionDecl[];
  /** Global variables selected for `in_dll` binding. */
  variables: IrVariableDecl[];
  /** Macros selected for top-level export. */
  macros: IrMacroDecl[];
  /** Diagnostics / warnings gathered during lowering and planning. */
  diagnostics: string[];
}

export function declSymbolKind(decl: IrDecl): SymbolKind {
  return decl.kind;
}
