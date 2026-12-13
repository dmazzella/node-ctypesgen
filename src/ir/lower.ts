import path from "node:path";
import type { CallingConvention, NormalizedOptions } from "../config.ts";
import type { ClangNode, ClangSourceLoc, ClangTranslationUnit } from "../clang/ast-types.ts";
import { extractComment } from "../clang/comment-extractor.ts";
import {
  collectRawMacros,
  evaluateMacros,
  type MacroCastSpec,
} from "../clang/macro-parser.ts";
import { buildMaxFieldAlignmentMap, type PragmaPackIndex } from "../clang/pragma-pack.ts";
import type {
  IrEnumDecl,
  IrEnumMember,
  IrField,
  IrFunctionDecl,
  IrFunctionParam,
  IrMacroDecl,
  IrModule,
  IrRecordDecl,
  IrSourceLocation,
  IrType,
  IrTypedefDecl,
  IrVariableDecl,
  ScalarCType,
} from "./model.ts";
import {
  extractTopLevelCallingConv,
  mapBuiltinScalar,
  parseClangTypeString,
  type TypeResolveContext,
} from "./type-parser.ts";

const SYNTHETIC_PSEUDO_FILES = new Set(["<built-in>", "<command line>", "<scratch space>"]);

export function isPseudoHeaderPath(file: string): boolean {
  return !file || SYNTHETIC_PSEUDO_FILES.has(file);
}

function isSystemHeaderPath(file: string): boolean {
  if (!file || file === "<stdin>" || isPseudoHeaderPath(file)) return false;
  const slash = file.replace(/\\/g, "/");
  return (
    slash.includes("/SDKs/") ||
    slash.startsWith("/usr/include/") ||
    slash.includes("/lib/clang/") ||
    slash.includes("/lib/gcc/") ||
    slash.startsWith("/Library/Developer/CommandLineTools/") ||
    slash.startsWith("/Applications/Xcode.app/") ||
    /(?:^|\/)(Windows Kits|Microsoft Visual Studio|LLVM\/lib\/clang|mingw\d*\/include)\//i.test(slash)
  );
}

function normalizeLocFile(file: string): string {
  if (!file || file === "<stdin>" || isPseudoHeaderPath(file)) return file || "<stdin>";
  return path.normalize(file);
}

// ============================================================================
// Clang JSONNodeDumper pre-order delta-encoded SourceLocation decoder
// ============================================================================

interface DecodedLoc {
  file: string;
  line: number;
  col?: number;
}

/**
 * Replays Clang's `JSONNodeDumper` pre-order delta-encoding across the entire AST
 * (loc -> range.begin -> range.end -> inner, never mutating state on `includedFrom`).
 */
function decodeAstLocations(ast: ClangTranslationUnit): WeakMap<ClangSourceLoc, DecodedLoc> {
  const decoded = new WeakMap<ClangSourceLoc, DecodedLoc>();
  let curFile = "<stdin>";
  let curLine = 1;

  const decodeSingleLoc = (sloc: ClangSourceLoc | undefined): void => {
    if (!sloc) return;
    if (sloc.spellingLoc || sloc.expansionLoc) {
      decodeSingleLoc(sloc.spellingLoc);
      decodeSingleLoc(sloc.expansionLoc);
      // Prefer expansionLoc (where the macro was invoked) over spellingLoc (macro definition / <scratch space>)
      const exp = sloc.expansionLoc ? decoded.get(sloc.expansionLoc) : undefined;
      const spell = sloc.spellingLoc ? decoded.get(sloc.spellingLoc) : undefined;
      const chosen =
        exp && !isPseudoHeaderPath(exp.file)
          ? exp
          : spell && !isPseudoHeaderPath(spell.file)
            ? spell
            : (exp ?? spell ?? { file: curFile, line: curLine, col: sloc.col });
      decoded.set(sloc, chosen);
      return;
    }
    if (sloc.file !== undefined) curFile = sloc.file;
    if (sloc.line !== undefined) curLine = sloc.line;
    decoded.set(sloc, { file: curFile, line: curLine, col: sloc.col });
  };

  const walk = (node: ClangNode): void => {
    decodeSingleLoc(node.loc);
    decodeSingleLoc(node.range?.begin);
    decodeSingleLoc(node.range?.end);
    if (node.inner) {
      for (const child of node.inner) walk(child);
    }
  };

  walk(ast);
  return decoded;
}

function getNodeLocation(
  node: ClangNode,
  decodedLocs: WeakMap<ClangSourceLoc, DecodedLoc>,
  fallback: IrSourceLocation,
): IrSourceLocation {
  const raw =
    (node.loc ? decodedLocs.get(node.loc) : undefined) ??
    (node.range?.begin ? decodedLocs.get(node.range.begin) : undefined);
  if (!raw) return fallback;
  const file = normalizeLocFile(raw.file);
  return {
    file,
    line: raw.line,
    col: raw.col,
    isSystemHeader: isSystemHeaderPath(file),
  };
}

/** Recursively flatten `LinkageSpecDecl` (`extern "C" { ... }`) blocks into top-level decls. */
function flattenTopDecls(nodes: readonly ClangNode[] | undefined, out: ClangNode[] = []): ClangNode[] {
  if (!nodes) return out;
  for (const node of nodes) {
    if (node.kind === "LinkageSpecDecl") {
      flattenTopDecls(node.inner, out);
    } else {
      out.push(node);
    }
  }
  return out;
}

function getAlignedAttrValue(node: ClangNode): number | undefined {
  const attr = node.inner?.find((c) => c.kind === "AlignedAttr");
  if (!attr) return undefined;
  const findConstVal = (n: ClangNode): number | undefined => {
    if ((n.kind === "ConstantExpr" || n.kind === "IntegerLiteral") && n.value !== undefined) {
      const parsed = Number(n.value);
      if (Number.isInteger(parsed) && parsed > 0) return parsed;
    }
    if (n.inner) {
      for (const ch of n.inner) {
        const found = findConstVal(ch);
        if (found !== undefined) return found;
      }
    }
    return undefined;
  };
  return findConstVal(attr);
}

function getAsmLabelSymbol(node: ClangNode): string | undefined {
  const attr = node.inner?.find((c) => c.kind === "AsmLabelAttr");
  if (!attr) return undefined;
  // Clang prints the raw label in `value` or `name` if available; strip leading `_` on Darwin Mach-O only when needed
  const raw = typeof attr.value === "string" ? attr.value : attr.name;
  if (!raw) return undefined;
  return raw;
}

function getBitfieldWidth(field: ClangNode): number | undefined {
  if (!field.isBitfield || !field.inner) return undefined;
  const findWidth = (n: ClangNode): number | undefined => {
    if ((n.kind === "ConstantExpr" || n.kind === "IntegerLiteral") && n.value !== undefined) {
      const width = Number(n.value);
      if (Number.isInteger(width) && width >= 0) return width;
    }
    if (n.inner) {
      for (const sub of n.inner) {
        const w = findWidth(sub);
        if (w !== undefined) return w;
      }
    }
    return undefined;
  };
  for (const child of field.inner) {
    const w = findWidth(child);
    if (w !== undefined) return w;
  }
  return undefined;
}

function extractEnumValue(decl: ClangNode, nextImplicit: bigint): bigint {
  const findEvaluated = (n: ClangNode): bigint | undefined => {
    if (n.kind === "ConstantExpr" && n.value !== undefined) {
      try {
        return BigInt(String(n.value));
      } catch {
        return undefined;
      }
    }
    if (n.kind === "UnaryOperator" && n.inner?.length === 1) {
      const innerVal = findEvaluated(n.inner[0]);
      if (innerVal !== undefined) {
        switch (n.opcode) {
          case "-": return -innerVal;
          case "~": return ~innerVal;
          case "!": return innerVal === 0n ? 1n : 0n;
          case "+":
          default: return innerVal;
        }
      }
    }
    if (n.kind === "IntegerLiteral" && n.value !== undefined) {
      try {
        return BigInt(String(n.value));
      } catch {
        return undefined;
      }
    }
    if (n.inner) {
      for (const ch of n.inner) {
        const v = findEvaluated(ch);
        if (v !== undefined) return v;
      }
    }
    return undefined;
  };
  return findEvaluated(decl) ?? nextImplicit;
}

function computeEnumMembersAndUnderlying(
  node: ClangNode,
  includeComments: boolean,
): { members: IrEnumMember[]; rawValues: Map<string, bigint>; underlying: ScalarCType } {
  const members: IrEnumMember[] = [];
  const rawValues = new Map<string, bigint>();
  let nextValue = 0n;
  let minVal = 0n;
  let maxVal = 0n;
  let hasAny = false;

  for (const child of node.inner ?? []) {
    if (child.kind !== "EnumConstantDecl" || !child.name) continue;
    const val = extractEnumValue(child, nextValue);
    nextValue = val + 1n;
    if (!hasAny) {
      minVal = val;
      maxVal = val;
      hasAny = true;
    } else {
      if (val < minVal) minVal = val;
      if (val > maxVal) maxVal = val;
    }
    rawValues.set(child.name, val);
    const safeVal =
      val >= BigInt(Number.MIN_SAFE_INTEGER) && val <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(val) : val;
    members.push({
      name: child.name,
      value: safeVal,
      comment: includeComments ? extractComment(child) : undefined,
    });
  }

  let underlying: ScalarCType =
    (node.fixedUnderlyingType ? mapBuiltinScalar(node.fixedUnderlyingType.qualType) : undefined) ?? "c_int32";

  if (!node.fixedUnderlyingType && hasAny) {
    const hasNegative = minVal < 0n;
    if (minVal < -0x80000000n || (hasNegative && maxVal > 0x7fffffffn)) {
      underlying = "c_int64";
    } else if (maxVal > 0xffffffffn) {
      underlying = "c_uint64";
    } else if (maxVal > 0x7fffffffn) {
      underlying = "c_uint32";
    }
  }

  return { members, rawValues, underlying };
}

function detectCallingConv(node: ClangNode, fallback: CallingConvention): CallingConvention {
  if (node.inner?.some((c) => c.kind === "StdCallAttr")) return "stdcall";
  if (node.inner?.some((c) => c.kind === "CDeclAttr")) return "cdecl";
  const qt = node.type?.qualType ?? "";
  const topCc = extractTopLevelCallingConv(qt);
  return topCc ?? fallback;
}

function isNonPointerFunctionTypedefNode(node: ClangNode): boolean {
  const walk = (n: ClangNode): boolean => {
    if (n.kind === "PointerType" || n.kind === "ConstantArrayType" || n.kind === "IncompleteArrayType") {
      return false;
    }
    if (n.kind === "FunctionProtoType" || n.kind === "FunctionNoProtoType") {
      return true;
    }
    if (n.inner) {
      for (const ch of n.inner) {
        if (walk(ch)) return true;
      }
    }
    return false;
  };
  return walk(node);
}

/** Match Clang unnamed/anonymous record reference inside a FieldDecl or TypedefDecl qualType. */
const UNNAMED_RECORD_REF_RE =
  /(struct|union)\s+(?:[A-Za-z0-9_]+::)*\((?:unnamed(?:\s+(?:struct|union))?|anonymous(?:\s+(?:struct|union))?)\s+at\s+(.+):(\d+):(\d+)\)/;

function scalarToMacroCastSpec(ctype: ScalarCType, longBits: number): MacroCastSpec | undefined {
  switch (ctype) {
    case "c_bool": return { kind: "bool" };
    case "c_char": return { kind: "int", bits: 8, signed: true };
    case "c_int8": return { kind: "int", bits: 8, signed: true };
    case "c_uint8": return { kind: "int", bits: 8, signed: false };
    case "c_int16": return { kind: "int", bits: 16, signed: true };
    case "c_uint16": return { kind: "int", bits: 16, signed: false };
    case "c_int32": return { kind: "int", bits: 32, signed: true };
    case "c_uint32": return { kind: "int", bits: 32, signed: false };
    case "c_int64": return { kind: "int", bits: 64, signed: true };
    case "c_uint64": return { kind: "int", bits: 64, signed: false };
    case "c_long": return { kind: "int", bits: longBits, signed: true };
    case "c_ulong": return { kind: "int", bits: longBits, signed: false };
    case "c_size_t": return { kind: "int", bits: 64, signed: false };
    case "c_ssize_t": return { kind: "int", bits: 64, signed: true };
    case "c_float":
    case "c_double":
    case "c_longdouble":
      return { kind: "float" };
    case "c_void_p":
    case "c_char_p":
    case "c_wchar_p":
      return { kind: "pointer" };
    default:
      return undefined;
  }
}

function inferTargetLongBits(target: string | undefined): number {
  if (!target) return process.platform === "win32" ? 32 : 64;
  if (/windows|win32|mingw|msvc|i[3-6]86|arm32/i.test(target)) return 32;
  return 64;
}

export function lowerClangToIr(
  ast: ClangTranslationUnit,
  pragmaPacks: PragmaPackIndex,
  preprocessedMacros: string | undefined,
  options: NormalizedOptions,
): IrModule {
  const records = new Map<string, IrRecordDecl>();
  const enums = new Map<string, IrEnumDecl>();
  const typedefs = new Map<string, IrTypedefDecl>();
  const functions = new Map<string, IrFunctionDecl>();
  const variables = new Map<string, IrVariableDecl>();
  const macros = new Map<string, IrMacroDecl>();
  const diagnostics: string[] = [];

  // Pre-order decode of ALL Clang JSON SourceLocations + 1-to-1 MaxFieldAlignmentAttr pairing
  const decodedLocs = decodeAstLocations(ast);
  const maxAlignByAttrId = buildMaxFieldAlignmentMap(ast, pragmaPacks);
  const topNodes = flattenTopDecls(ast.inner);

  const recordIdToName = new Map<string, { name: string; tag: "struct" | "union" }>();
  const recordTagToName = new Map<string, string>(); // `${tag} ${cName}` -> IR name
  const topUnnamedRecordsByLoc = new Map<string, { name: string; tag: "struct" | "union" }>();
  const enumIdToName = new Map<string, { name: string; underlying: ScalarCType }>();
  const enumTagToName = new Map<string, { name: string; underlying: ScalarCType }>();
  const allTypedefNames = new Set<string>();
  const nonPointerFunctionTypedefs = new Set<string>();
  const typedefNamedRecordIds = new Map<string, string>(); // RecordDecl.id -> primary typedef name
  const typedefNamedEnumIds = new Map<string, string>(); // EnumDecl.id -> primary typedef name
  const sameNameDirectRecordTags = new Set<string>(); // `${tag} ${name}` when `typedef struct Name Name;`
  const sameNameDirectEnumTags = new Set<string>(); // `${name}` when `typedef enum Name Name;`
  const absorbedRecordTypedefs = new Set<string>(); // typedef names absorbed directly as RecordDecl primary name
  const absorbedEnumTypedefs = new Set<string>(); // typedef names absorbed directly as EnumDecl primary name
  const recordAliases = new Map<string, { name: string; tag: "struct" | "union" }>();
  const enumAliases = new Map<string, { name: string; underlying: ScalarCType }>();
  const allEnumConstants = new Map<string, bigint>();

  const defaultLoc: IrSourceLocation = { file: "<stdin>", line: 1, isSystemHeader: false };

  // --------------------------------------------------------------------------
  // Pass 0: Detect direct `typedef struct { ... } Foo;` / `typedef struct Foo Foo;`
  //         and non-pointer function typedefs (`typedef int MyFn(int);`)
  // --------------------------------------------------------------------------
  for (const node of topNodes) {
    if (node.isImplicit) continue;
    if (node.kind === "TypedefDecl" && node.name) {
      allTypedefNames.add(node.name);
      if (isNonPointerFunctionTypedefNode(node)) {
        nonPointerFunctionTypedefs.add(node.name);
      }

      const findDirectOwnedDecl = (
        n: ClangNode,
      ): { kind: string; id: string; name?: string; tagUsed?: string } | undefined => {
        if ((n.kind === "RecordType" || n.kind === "EnumType") && n.decl?.id) {
          return { kind: n.decl.kind ?? n.kind, id: n.decl.id, name: n.decl.name, tagUsed: n.decl.tagUsed };
        }
        if (n.inner) {
          for (const ch of n.inner) {
            if (
              ch.kind === "PointerType" ||
              ch.kind === "ConstantArrayType" ||
              ch.kind === "IncompleteArrayType" ||
              ch.kind === "FunctionProtoType" ||
              ch.kind === "FunctionNoProtoType"
            ) {
              return undefined;
            }
            const found = findDirectOwnedDecl(ch);
            if (found) return found;
          }
        }
        return undefined;
      };

      const owned = findDirectOwnedDecl(node);
      if (owned) {
        const isRecord = owned.kind === "RecordDecl" || owned.kind === "RecordType";
        const isEnum = owned.kind === "EnumDecl" || owned.kind === "EnumType";
        if (!owned.name) {
          // Only the FIRST typedef of an anonymous record/enum adopts its name (`typedef struct { ... } A, B;`)
          if (isRecord && !typedefNamedRecordIds.has(owned.id)) {
            typedefNamedRecordIds.set(owned.id, node.name);
            absorbedRecordTypedefs.add(node.name);
          } else if (isEnum && !typedefNamedEnumIds.has(owned.id)) {
            typedefNamedEnumIds.set(owned.id, node.name);
            absorbedEnumTypedefs.add(node.name);
          }
        } else if (owned.name === node.name) {
          if (isRecord) {
            typedefNamedRecordIds.set(owned.id, node.name);
            absorbedRecordTypedefs.add(node.name);
            const qt = node.type?.qualType ?? "";
            const tag = qt.startsWith("union ") ? "union" : "struct";
            sameNameDirectRecordTags.add(`${tag} ${node.name}`);
          } else if (isEnum) {
            typedefNamedEnumIds.set(owned.id, node.name);
            absorbedEnumTypedefs.add(node.name);
            sameNameDirectEnumTags.add(node.name);
          }
        }
      }
    }
  }

  // --------------------------------------------------------------------------
  // Pass 1: Pre-register all RecordDecls & EnumDecls (including named nested records
  //         and exact enum underlying widths so forward pointers resolve cleanly)
  // --------------------------------------------------------------------------
  let anonRecordCounter = 0;
  let anonEnumCounter = 0;

  function assignRecordName(
    node: ClangNode,
    loc?: IrSourceLocation,
    parentPrefix?: string,
  ): { name: string; tag: "struct" | "union" } {
    const tag = node.tagUsed === "union" ? "union" : "struct";
    if (node.id && recordIdToName.has(node.id)) {
      return recordIdToName.get(node.id)!;
    }
    const tdName = node.id ? typedefNamedRecordIds.get(node.id) : undefined;
    let name: string;
    if (tdName) {
      name = tdName;
    } else if (node.name) {
      const tagKey = `${tag} ${node.name}`;
      const existing = recordTagToName.get(tagKey);
      if (existing) {
        name = existing;
      } else if (sameNameDirectRecordTags.has(tagKey)) {
        name = node.name;
      } else {
        name = `${tag}_${node.name}`;
      }
    } else if (parentPrefix) {
      name = `${tag}_${parentPrefix}_anon_${anonRecordCounter++}`;
    } else {
      name = `${tag}_anon_${anonRecordCounter++}`;
    }

    const entry = { name, tag } as const;
    if (node.id) recordIdToName.set(node.id, entry);
    if (node.name) recordTagToName.set(`${tag} ${node.name}`, name);
    if (tdName) {
      recordAliases.set(tdName, entry);
      // Register Clang's synthetic tag name (`struct Anon1`) so secondary aliases `Anon2` resolve to `Anon1`
      recordTagToName.set(`${tag} ${tdName}`, name);
    }
    if (!node.name && !parentPrefix && loc && loc.col !== undefined) {
      topUnnamedRecordsByLoc.set(`${loc.file}:${loc.line}:${loc.col}`, entry);
      topUnnamedRecordsByLoc.set(`${loc.line}:${loc.col}`, entry);
    }
    return entry;
  }

  function preRegisterEnum(node: ClangNode): { name: string; underlying: ScalarCType } {
    if (node.id && enumIdToName.has(node.id)) {
      return enumIdToName.get(node.id)!;
    }
    const tdName = node.id ? typedefNamedEnumIds.get(node.id) : undefined;
    const isSameNameDirect = node.name !== undefined && sameNameDirectEnumTags.has(node.name);
    const existing = node.name ? enumTagToName.get(node.name) : undefined;
    const name =
      tdName ??
      existing?.name ??
      (node.name ? (isSameNameDirect ? node.name : `enum_${node.name}`) : `enum_anon_${anonEnumCounter++}`);

    const hasConstants = node.inner?.some((c) => c.kind === "EnumConstantDecl") ?? false;
    const underlying = hasConstants
      ? computeEnumMembersAndUnderlying(node, false).underlying
      : ((node.fixedUnderlyingType ? mapBuiltinScalar(node.fixedUnderlyingType.qualType) : undefined) ??
        existing?.underlying ??
        "c_int32");

    const info = { name, underlying };
    if (node.id) enumIdToName.set(node.id, info);
    if (node.name) enumTagToName.set(node.name, info);
    if (tdName) {
      enumAliases.set(tdName, info);
      enumTagToName.set(tdName, info);
    } else if (isSameNameDirect && node.name) {
      enumAliases.set(node.name, info);
    }
    return info;
  }

  function preRegisterNestedDecls(parent: ClangNode): void {
    for (const child of parent.inner ?? []) {
      if (child.isImplicit) continue;
      if (child.kind === "RecordDecl" && (child.tagUsed === "struct" || child.tagUsed === "union")) {
        if (child.name) {
          assignRecordName(child);
        }
        preRegisterNestedDecls(child);
      } else if (child.kind === "EnumDecl") {
        preRegisterEnum(child);
      }
    }
  }

  for (const node of topNodes) {
    if (node.isImplicit) continue;
    const loc = getNodeLocation(node, decodedLocs, defaultLoc);
    if (node.kind === "RecordDecl" && (node.tagUsed === "struct" || node.tagUsed === "union")) {
      assignRecordName(node, loc);
      preRegisterNestedDecls(node);
    } else if (node.kind === "EnumDecl") {
      preRegisterEnum(node);
    }
  }

  const resolveCtx: TypeResolveContext = {
    defaultCallingConv: options.callingConv,
    stringPointerMode: options.stringPointerMode,
    typeOverrides: options.typeOverrides,
    resolveRecordName: (tag, cName) => recordTagToName.get(`${tag} ${cName}`),
    resolveEnum: (cName) => enumTagToName.get(cName),
    hasTypedef: (name) => allTypedefNames.has(name),
    resolveRecordAlias: (name) => recordAliases.get(name),
    resolveEnumAlias: (name) => enumAliases.get(name),
    isNonPointerFunctionTypedef: (name) => nonPointerFunctionTypedefs.has(name),
    onDiagnostic: (msg) => diagnostics.push(msg),
  };

  function mergeLoc(existing: { loc: IrSourceLocation; extraLocs?: IrSourceLocation[] }, loc: IrSourceLocation): void {
    if (existing.loc.file === loc.file && existing.loc.line === loc.line) return;
    if (!existing.extraLocs) existing.extraLocs = [];
    if (!existing.extraLocs.some((l) => l.file === loc.file && l.line === loc.line)) {
      existing.extraLocs.push(loc);
    }
  }

  function lowerEnumDecl(node: ClangNode, loc: IrSourceLocation): IrEnumDecl {
    const info = preRegisterEnum(node);
    const { members, rawValues, underlying } = computeEnumMembersAndUnderlying(node, options.comments);
    for (const [k, v] of rawValues) allEnumConstants.set(k, v);

    const existing = enums.get(info.name);
    const isAnonymous = !node.name && !(node.id && typedefNamedEnumIds.has(node.id));
    const enumDecl: IrEnumDecl = {
      kind: "enum",
      name: info.name,
      cTagName: node.name ?? existing?.cTagName,
      isAnonymous,
      underlying,
      members: members.length > 0 ? members : (existing?.members ?? []),
      comment: options.comments ? (extractComment(node) ?? existing?.comment) : undefined,
      loc: existing?.loc ?? loc,
      extraLocs: existing?.extraLocs,
    };
    if (existing) mergeLoc(enumDecl, loc);
    enums.set(enumDecl.name, enumDecl);
    if (node.name) enumTagToName.set(node.name, { name: enumDecl.name, underlying });
    if (enumAliases.has(enumDecl.name)) {
      enumAliases.set(enumDecl.name, { name: enumDecl.name, underlying });
    }
    return enumDecl;
  }

  function resolveUnnamedRefsInQualType(
    qt: string,
    localUnnamedByLoc: Map<string, IrRecordDecl>,
    localUnnamedQueue: IrRecordDecl[],
  ): string {
    const match = UNNAMED_RECORD_REF_RE.exec(qt);
    if (!match) return qt;
    const refFile = normalizeLocFile(match[2]);
    const refLine = match[3];
    const refCol = match[4];
    const matched =
      localUnnamedByLoc.get(`${refFile}:${refLine}:${refCol}`) ??
      localUnnamedByLoc.get(`${refLine}:${refCol}`) ??
      topUnnamedRecordsByLoc.get(`${refFile}:${refLine}:${refCol}`) ??
      topUnnamedRecordsByLoc.get(`${refLine}:${refCol}`) ??
      localUnnamedQueue.shift();
    if (!matched) return qt;
    const tag = "kind" in matched ? matched.kind : matched.tag;
    // Register so parseClangTypeString resolves `${tag} ${matched.name}` directly to `matched.name`
    recordTagToName.set(`${tag} ${matched.name}`, matched.name);
    return qt.replace(match[0], `${tag} ${matched.name}`);
  }

  // --------------------------------------------------------------------------
  // Lower RecordDecl (recursively handles nested records & nested enums)
  // --------------------------------------------------------------------------
  function lowerRecordDecl(node: ClangNode, loc: IrSourceLocation, parentPrefix?: string): IrRecordDecl {
    const { name, tag } = assignRecordName(node, loc, parentPrefix);
    const existing = records.get(name);
    if (!node.completeDefinition) {
      if (existing) {
        mergeLoc(existing, loc);
        if (!existing.comment && options.comments) existing.comment = extractComment(node);
        return existing;
      }
      const opaque: IrRecordDecl = {
        kind: tag,
        name,
        cTagName: node.name,
        isOpaque: true,
        fields: [],
        anonymousFields: [],
        comment: options.comments ? extractComment(node) : undefined,
        loc,
      };
      records.set(name, opaque);
      return opaque;
    }

    // Determine pack (prefer pre-order 1-to-1 MaxFieldAlignmentAttr pairing, then locKey/name fallback)
    let pack: number | undefined;
    if (node.inner?.some((c) => c.kind === "PackedAttr")) {
      pack = 1;
    } else {
      const maxAlignAttr = node.inner?.find((c) => c.kind === "MaxFieldAlignmentAttr");
      if (maxAlignAttr) {
        pack =
          (maxAlignAttr.id ? maxAlignByAttrId.get(maxAlignAttr.id) : undefined) ??
          (loc.col !== undefined ? pragmaPacks.byLocKey.get(`${loc.file}:${loc.line}:${loc.col}:${tag}`) : undefined) ??
          pragmaPacks.byLocKey.get(`${loc.file}:${loc.line}:${tag}`) ??
          (node.name ? pragmaPacks.byName.get(node.name) : undefined);
        if (pack === undefined) {
          diagnostics.push(
            `Could not determine #pragma pack alignment for ${tag} ${name} at ${loc.file}:${loc.line}; defaulting to natural alignment.`,
          );
        }
      }
    }
    const align = getAlignedAttrValue(node);

    const nestedUnnamedByLoc = new Map<string, IrRecordDecl>();
    const nestedUnnamedQueue: IrRecordDecl[] = [];
    const fields: IrField[] = [];
    const anonymousFields: string[] = [];
    let localAnonFieldCounter = 0;
    let localPadCounter = 0;

    for (const child of node.inner ?? []) {
      const childLoc = getNodeLocation(child, decodedLocs, loc);

      if (child.kind === "RecordDecl" && (child.tagUsed === "struct" || child.tagUsed === "union")) {
        const nested = lowerRecordDecl(child, childLoc, name);
        if (!child.name) {
          nestedUnnamedQueue.push(nested);
          if (childLoc.col !== undefined) {
            nestedUnnamedByLoc.set(`${childLoc.file}:${childLoc.line}:${childLoc.col}`, nested);
            nestedUnnamedByLoc.set(`${childLoc.line}:${childLoc.col}`, nested);
          }
          // Also index by range.begin if different from decl loc
          const begin = child.range?.begin ? decodedLocs.get(child.range.begin) : undefined;
          if (begin && begin.col !== undefined) {
            const bf = normalizeLocFile(begin.file);
            nestedUnnamedByLoc.set(`${bf}:${begin.line}:${begin.col}`, nested);
            nestedUnnamedByLoc.set(`${begin.line}:${begin.col}`, nested);
          }
        }
        continue;
      }

      if (
        child.kind === "EnumDecl" &&
        (child.completeDefinition || (child.inner?.some((c) => c.kind === "EnumConstantDecl") ?? false))
      ) {
        lowerEnumDecl(child, childLoc);
        continue;
      }

      if (child.kind === "FieldDecl") {
        const rawQt = child.type?.qualType ?? "";
        const dqt = child.type?.desugaredQualType;
        const bitWidth = getBitfieldWidth(child);

        if (bitWidth === 0) {
          diagnostics.push(
            `Skipped zero-width alignment bitfield in ${name} at ${childLoc.file}:${childLoc.line}; verify struct bitfield alignment if followed by additional bitfields.`,
          );
          continue;
        }

        const rewrittenQt = resolveUnnamedRefsInQualType(rawQt, nestedUnnamedByLoc, nestedUnnamedQueue);
        let fieldType = parseClangTypeString(rewrittenQt, resolveCtx, dqt);

        // node-ctypes disallows bitfields on c_char / c_wchar; remap to integer types of matching width
        if (bitWidth !== undefined && fieldType.kind === "scalar") {
          if (fieldType.ctype === "c_char") {
            fieldType = { kind: "scalar", ctype: "c_int8" };
          } else if (fieldType.ctype === "c_wchar") {
            fieldType = { kind: "scalar", ctype: process.platform === "win32" ? "c_uint16" : "c_uint32" };
          }
        }

        const isAnonymousRecordField = !child.name && bitWidth === undefined && fieldType.kind === "record";
        let fieldName = child.name;
        if (!fieldName) {
          if (isAnonymousRecordField) {
            fieldName = `_anon_${localAnonFieldCounter++}`;
            anonymousFields.push(fieldName);
          } else {
            fieldName = `_pad_${localPadCounter++}`;
          }
        }

        fields.push({
          name: fieldName,
          type: fieldType,
          bitWidth,
          isAnonymous: isAnonymousRecordField || undefined,
          comment: options.comments ? extractComment(child) : undefined,
        });
      }
    }

    if (pack !== undefined && fields.some((f) => f.bitWidth !== undefined)) {
      diagnostics.push(
        `Record "${name}" combines packing (_pack_ = ${pack}) with bitfields; note that node-ctypes applies MSVC bitfield packing rules when _pack_ is set, which can differ from GCC/Clang SysV layout on POSIX.`,
      );
    }

    const complete: IrRecordDecl = {
      kind: tag,
      name,
      cTagName: node.name ?? existing?.cTagName,
      isOpaque: false,
      fields,
      anonymousFields,
      pack,
      align,
      comment: options.comments ? (extractComment(node) ?? existing?.comment) : undefined,
      loc: existing?.loc ?? loc,
      extraLocs: existing?.extraLocs,
    };
    if (existing) mergeLoc(complete, loc);
    records.set(name, complete);
    return complete;
  }

  // --------------------------------------------------------------------------
  // Pass 2: Lower all top-level declarations
  // --------------------------------------------------------------------------
  const emptyUnnamedMap = new Map<string, IrRecordDecl>();
  const emptyUnnamedQueue: IrRecordDecl[] = [];

  for (const node of topNodes) {
    if (node.isImplicit) continue;
    const loc = getNodeLocation(node, decodedLocs, defaultLoc);

    if (node.kind === "RecordDecl" && (node.tagUsed === "struct" || node.tagUsed === "union")) {
      lowerRecordDecl(node, loc);
      continue;
    }

    if (
      node.kind === "EnumDecl" &&
      (node.completeDefinition || (node.inner?.some((c) => c.kind === "EnumConstantDecl") ?? false))
    ) {
      lowerEnumDecl(node, loc);
      continue;
    }

    if (node.kind === "TypedefDecl" && node.name) {
      const name = node.name;
      // Skip ONLY typedefs explicitly absorbed as the primary name of a RecordDecl or EnumDecl
      if (absorbedRecordTypedefs.has(name) && records.has(name)) {
        const rec = records.get(name)!;
        mergeLoc(rec, loc);
        if (!rec.comment && options.comments) rec.comment = extractComment(node);
        continue;
      }
      if (absorbedEnumTypedefs.has(name) && enums.has(name)) {
        const en = enums.get(name)!;
        mergeLoc(en, loc);
        if (!en.comment && options.comments) en.comment = extractComment(node);
        continue;
      }

      const rawQt = node.type?.qualType ?? "";
      const rewrittenQt = resolveUnnamedRefsInQualType(rawQt, emptyUnnamedMap, emptyUnnamedQueue);
      const dqt = node.type?.desugaredQualType;
      const tdCc = detectCallingConv(node, options.callingConv);
      const target = parseClangTypeString(rewrittenQt, { ...resolveCtx, defaultCallingConv: tdCc }, dqt);

      if (
        (target.kind === "typedef" && target.name === name) ||
        (target.kind === "record" && target.name === name) ||
        (target.kind === "enum" && target.name === name)
      ) {
        continue;
      }

      const existingTd = typedefs.get(name);
      const td: IrTypedefDecl = {
        kind: "typedef",
        name,
        target,
        comment: options.comments ? (extractComment(node) ?? existingTd?.comment) : undefined,
        loc: existingTd?.loc ?? loc,
        extraLocs: existingTd?.extraLocs,
      };
      if (existingTd) mergeLoc(td, loc);
      typedefs.set(name, td);
      continue;
    }

    if (node.kind === "FunctionDecl" && node.name) {
      const hasBody = node.inner?.some((c) => c.kind === "CompoundStmt") ?? false;
      if (hasBody || node.storageClass === "static" || node.inline) {
        continue;
      }

      const qt = node.type?.qualType ?? "";
      const dqt = node.type?.desugaredQualType;
      const detectedCc = detectCallingConv(node, options.callingConv);
      const fnParsed = parseClangTypeString(qt, { ...resolveCtx, defaultCallingConv: detectedCc }, dqt);
      if (fnParsed.kind !== "function") {
        diagnostics.push(`Skipping function ${node.name}: could not parse prototype "${qt}".`);
        continue;
      }

      const variadic = Boolean(node.variadic || fnParsed.variadic);
      // C/Win32 variadic functions always use cdecl calling convention
      const callingConv: CallingConvention = variadic ? "cdecl" : detectedCc;

      const parmNodes = (node.inner ?? []).filter((c) => c.kind === "ParmVarDecl");
      const rawParams: IrFunctionParam[] =
        parmNodes.length > 0
          ? parmNodes.map((parm, idx) => {
              const pType = parm.type
                ? parseClangTypeString(parm.type.qualType, resolveCtx, parm.type.desugaredQualType)
                : (fnParsed.params[idx]?.type ?? { kind: "scalar", ctype: "c_void_p" });
              return { name: parm.name || undefined, type: pType };
            })
          : fnParsed.params;

      const asmLabel = getAsmLabelSymbol(node);
      const existingFn = functions.get(node.name);
      const mergedParams: IrFunctionParam[] = rawParams.map((p, idx) => ({
        name: p.name ?? existingFn?.params[idx]?.name,
        type: p.type,
      }));

      const fnDecl: IrFunctionDecl = {
        kind: "function",
        name: node.name,
        symbolName: asmLabel ?? existingFn?.symbolName ?? node.name,
        returnType: fnParsed.returnType,
        params: mergedParams,
        variadic,
        callingConv,
        optional: false,
        comment: options.comments ? (extractComment(node) ?? existingFn?.comment) : undefined,
        loc: existingFn?.loc ?? loc,
        extraLocs: existingFn?.extraLocs,
      };
      if (existingFn) mergeLoc(fnDecl, loc);
      functions.set(fnDecl.name, fnDecl);
      continue;
    }

    if (node.kind === "VarDecl" && node.name && node.storageClass === "extern") {
      const qt = node.type?.qualType ?? "";
      const dqt = node.type?.desugaredQualType;
      const varType = parseClangTypeString(qt, resolveCtx, dqt);
      const isIncompleteArray = varType.kind === "array" && varType.length === 0;
      const asmLabel = getAsmLabelSymbol(node);
      const existingVar = variables.get(node.name);
      const varDecl: IrVariableDecl = {
        kind: "variable",
        name: node.name,
        symbolName: asmLabel ?? existingVar?.symbolName ?? node.name,
        type: varType,
        isIncompleteArray: isIncompleteArray || undefined,
        optional: false,
        comment: options.comments ? (extractComment(node) ?? existingVar?.comment) : undefined,
        loc: existingVar?.loc ?? loc,
        extraLocs: existingVar?.extraLocs,
      };
      if (existingVar) mergeLoc(varDecl, loc);
      variables.set(varDecl.name, varDecl);
    }
  }

  // --------------------------------------------------------------------------
  // Pass 3: Collect & evaluate `#define` macros (with resolved AST typedef specs)
  // --------------------------------------------------------------------------
  if (options.macros && preprocessedMacros !== undefined) {
    const longBits = inferTargetLongBits(options.target);
    const knownTypedefs = new Map<string, MacroCastSpec>();

    const resolveTypedefToCastSpec = (t: IrType, seen = new Set<string>()): MacroCastSpec | undefined => {
      if (t.kind === "scalar") return scalarToMacroCastSpec(t.ctype, longBits);
      if (t.kind === "pointer" || t.kind === "function") return { kind: "pointer" };
      if (t.kind === "enum") return scalarToMacroCastSpec(t.underlying, longBits);
      if (t.kind === "typedef") {
        if (seen.has(t.name)) return undefined;
        seen.add(t.name);
        const td = typedefs.get(t.name);
        return td ? resolveTypedefToCastSpec(td.target, seen) : undefined;
      }
      return undefined;
    };

    for (const [tdName, td] of typedefs) {
      const spec = resolveTypedefToCastSpec(td.target);
      if (spec) knownTypedefs.set(tdName, spec);
    }
    for (const [enName, en] of enums) {
      const spec = scalarToMacroCastSpec(en.underlying, longBits);
      if (spec) knownTypedefs.set(enName, spec);
    }

    const rawMacros = collectRawMacros(preprocessedMacros);
    const evaluated = evaluateMacros(rawMacros, allEnumConstants, { longBits, knownTypedefs });
    for (const [name, macro] of evaluated) {
      const file = normalizeLocFile(macro.file);
      macros.set(name, {
        kind: "macro",
        name,
        value: macro.value,
        valueKind: macro.valueKind,
        raw: macro.raw,
        loc: {
          file,
          line: macro.line,
          isSystemHeader: macro.isSystemHeader || isSystemHeaderPath(file),
        },
      });
    }
  }

  return { records, enums, typedefs, functions, variables, macros, diagnostics };
}
