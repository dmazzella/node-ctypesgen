import path from "node:path";
import type { CallingConvention, NormalizedOptions } from "../config.ts";
import type { ClangNode, ClangSourceLoc, ClangTranslationUnit } from "../clang/ast-types.ts";
import { extractComment } from "../clang/comment-extractor.ts";
import { collectRawMacros, evaluateMacros } from "../clang/macro-parser.ts";
import type { PragmaPackIndex } from "../clang/pragma-pack.ts";
import type {
  IrEnumDecl,
  IrEnumMember,
  IrField,
  IrFunctionDecl,
  IrFunctionParam,
  IrModule,
  IrRecordDecl,
  IrSourceLocation,
  IrType,
  IrTypedefDecl,
  IrVariableDecl,
  ScalarCType,
} from "./model.ts";
import { mapBuiltinScalar, parseClangTypeString, type TypeResolveContext } from "./type-parser.ts";

function isSystemHeaderPath(file: string): boolean {
  if (!file || file === "<stdin>" || file === "<built-in>" || file === "<command line>") return false;
  return (
    file.includes("/SDKs/") ||
    file.startsWith("/usr/include/") ||
    file.startsWith("/usr/lib/clang/") ||
    file.startsWith("/Library/Developer/CommandLineTools/") ||
    file.startsWith("/Applications/Xcode.app/") ||
    /[\\/](Windows Kits|Microsoft Visual Studio)[\\/]/i.test(file)
  );
}

function resolveLoc(loc: ClangSourceLoc | undefined, fallbackFile: string, fallbackLine: number): { file: string; line: number } {
  const effective = loc?.spellingLoc ?? loc?.expansionLoc ?? loc;
  const file = effective?.file ?? fallbackFile;
  const line = effective?.line ?? fallbackLine;
  return { file, line };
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

function getBitfieldWidth(field: ClangNode): number | undefined {
  if (!field.isBitfield || !field.inner) return undefined;
  for (const child of field.inner) {
    if ((child.kind === "ConstantExpr" || child.kind === "IntegerLiteral") && child.value !== undefined) {
      const width = Number(child.value);
      if (Number.isInteger(width) && width >= 0) return width;
    }
    if (child.inner) {
      for (const sub of child.inner) {
        if ((sub.kind === "ConstantExpr" || sub.kind === "IntegerLiteral") && sub.value !== undefined) {
          const width = Number(sub.value);
          if (Number.isInteger(width) && width >= 0) return width;
        }
      }
    }
  }
  return undefined;
}

function extractEnumValue(decl: ClangNode, nextImplicit: bigint): bigint {
  // Clang JSON AST puts ConstantExpr with evaluated `.value` inside EnumConstantDecl.inner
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
        // Clang's ConstantExpr usually wraps UnaryOperator, so this is fallback only.
        return innerVal;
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

function detectCallingConv(node: ClangNode, fallback: CallingConvention): CallingConvention {
  if (node.inner?.some((c) => c.kind === "StdCallAttr")) return "stdcall";
  if (node.inner?.some((c) => c.kind === "CDeclAttr")) return "cdecl";
  const qt = node.type?.qualType ?? "";
  if (/\b(__stdcall|stdcall)\b/.test(qt)) return "stdcall";
  if (/\b(__cdecl|cdecl)\b/.test(qt)) return "cdecl";
  return fallback;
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
  const macros = new Map<string, IrModule["macros"] extends Map<string, infer V> ? V : never>();
  const diagnostics: string[] = [];

  const topNodes = ast.inner ?? [];

  // Map Clang AST node ID -> resolved IR name (crucial for anonymous typedef'd structs/enums!)
  const recordIdToName = new Map<string, { name: string; tag: "struct" | "union" }>();
  const recordTagToName = new Map<string, string>(); // `${tag} ${cName}` -> IR name
  const enumIdToName = new Map<string, { name: string; underlying: ScalarCType }>();
  const enumTagToName = new Map<string, { name: string; underlying: ScalarCType }>();
  const allTypedefNames = new Set<string>();
  const typedefNamedRecordIds = new Map<string, string>(); // RecordDecl.id -> typedef name for `typedef struct { ... } Foo;`
  const typedefNamedEnumIds = new Map<string, string>(); // EnumDecl.id -> typedef name for `typedef enum { ... } Bar;`
  const recordAliases = new Map<string, { name: string; tag: "struct" | "union" }>();
  const enumAliases = new Map<string, { name: string; underlying: ScalarCType }>();
  const allEnumConstants = new Map<string, bigint>();

  // --------------------------------------------------------------------------
  // Pass 0: Index top-level files (delta-encoded loc.file) and detect
  //         `typedef struct { ... } Name;` and `typedef enum { ... } Name;`
  // --------------------------------------------------------------------------
  const nodeLocs = new Map<ClangNode, IrSourceLocation>();
  let curFile = "<stdin>";
  let curLine = 1;
  for (const node of topNodes) {
    if (node.loc?.file) curFile = node.loc.file;
    else if (node.range?.begin?.file) curFile = node.range.begin.file;
    if (node.loc?.line !== undefined) curLine = node.loc.line;
    const { file, line } = resolveLoc(node.loc, curFile, curLine);
    const normalizedFile = file === "<stdin>" ? "<stdin>" : path.normalize(file);
    nodeLocs.set(node, {
      file: normalizedFile,
      line,
      isSystemHeader: isSystemHeaderPath(normalizedFile),
    });

    if (node.isImplicit) continue;

    if (node.kind === "TypedefDecl" && node.name) {
      allTypedefNames.add(node.name);
      // Detect `typedef struct { ... } Foo;` where inner ElaboratedType -> RecordType -> decl.id
      const findOwnedDecl = (n: ClangNode): { kind: string; id: string; name?: string } | undefined => {
        if ((n.kind === "RecordType" || n.kind === "EnumType") && n.decl?.id) {
          return { kind: n.decl.kind ?? n.kind, id: n.decl.id, name: n.decl.name };
        }
        if (n.inner) {
          for (const ch of n.inner) {
            if (ch.kind === "PointerType" || ch.kind === "ConstantArrayType" || ch.kind === "FunctionProtoType") {
              return undefined;
            }
            const found = findOwnedDecl(ch);
            if (found) return found;
          }
        }
        return undefined;
      };
      const owned = findOwnedDecl(node);
      if (owned && !owned.name) {
        if (owned.kind === "RecordDecl" || owned.kind === "RecordType") {
          typedefNamedRecordIds.set(owned.id, node.name);
        } else if (owned.kind === "EnumDecl" || owned.kind === "EnumType") {
          typedefNamedEnumIds.set(owned.id, node.name);
        }
      } else if (owned && owned.name === node.name) {
        if (owned.kind === "RecordDecl" || owned.kind === "RecordType") {
          typedefNamedRecordIds.set(owned.id, node.name);
        } else if (owned.kind === "EnumDecl" || owned.kind === "EnumType") {
          typedefNamedEnumIds.set(owned.id, node.name);
        }
      }
    }
  }

  // Pass 1: Pre-register all RecordDecl and EnumDecl names so forward pointers resolve cleanly.
  let anonRecordCounter = 0;
  let anonEnumCounter = 0;

  function assignRecordName(node: ClangNode, parentPrefix?: string): { name: string; tag: "struct" | "union" } {
    const tag = node.tagUsed === "union" ? "union" : "struct";
    if (node.id && recordIdToName.has(node.id)) {
      return recordIdToName.get(node.id)!;
    }
    const tdName = node.id ? typedefNamedRecordIds.get(node.id) : undefined;
    let name: string;
    if (tdName) {
      name = tdName;
    } else if (node.name) {
      // If a typedef has the exact same name as the struct tag, use the clean name directly.
      const existing = recordTagToName.get(`${tag} ${node.name}`);
      if (existing) {
        name = existing;
      } else if (allTypedefNames.has(node.name)) {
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
    if (tdName) recordAliases.set(tdName, entry);
    return entry;
  }

  for (const node of topNodes) {
    if (node.isImplicit) continue;
    if (node.kind === "RecordDecl" && (node.tagUsed === "struct" || node.tagUsed === "union")) {
      assignRecordName(node);
    } else if (node.kind === "EnumDecl") {
      const tdName = node.id ? typedefNamedEnumIds.get(node.id) : undefined;
      const isAnonymous = !node.name && !tdName;
      const name = tdName ?? (node.name ? `enum_${node.name}` : `enum_anon_${anonEnumCounter++}`);
      const underlying =
        (node.fixedUnderlyingType ? mapBuiltinScalar(node.fixedUnderlyingType.qualType) : undefined) ?? "c_int32";
      const info = { name, underlying };
      if (node.id) enumIdToName.set(node.id, info);
      if (node.name) enumTagToName.set(node.name, info);
      if (tdName) {
        enumAliases.set(tdName, info);
      }
      if (isAnonymous && tdName) {
        enumTagToName.set(tdName, info);
      }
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
  };

  // --------------------------------------------------------------------------
  // Lower RecordDecl (recursively handles nested anonymous/named structs/unions)
  // --------------------------------------------------------------------------
  function lowerRecordDecl(node: ClangNode, loc: IrSourceLocation, parentPrefix?: string): IrRecordDecl {
    const { name, tag } = assignRecordName(node, parentPrefix);
    const existing = records.get(name);
    if (!node.completeDefinition) {
      if (existing) return existing;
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

    // Determine pack & align
    let pack: number | undefined;
    if (node.inner?.some((c) => c.kind === "PackedAttr")) {
      pack = 1;
    } else if (node.inner?.some((c) => c.kind === "MaxFieldAlignmentAttr")) {
      const locKey = `${loc.file}:${loc.line}:${tag}`;
      pack = pragmaPacks.byLocKey.get(locKey) ?? (node.name ? pragmaPacks.byName.get(node.name) : undefined);
      if (pack === undefined) {
        diagnostics.push(`Could not determine #pragma pack alignment for ${tag} ${name} at ${loc.file}:${loc.line}; defaulting to natural alignment.`);
      }
    }
    const align = getAlignedAttrValue(node);

    // Track nested inline unnamed RecordDecl children by their location string & order
    const nestedRecordsByLoc = new Map<string, IrRecordDecl>();
    const nestedRecordQueue: IrRecordDecl[] = [];
    const fields: IrField[] = [];
    const anonymousFields: string[] = [];
    let localAnonFieldCounter = 0;
    let localPadCounter = 0;
    let innerLine = loc.line;

    for (const child of node.inner ?? []) {
      if (child.loc?.line !== undefined) innerLine = child.loc.line;
      const childLoc: IrSourceLocation = {
        file: child.loc?.file ? path.normalize(child.loc.file) : loc.file,
        line: innerLine,
        isSystemHeader: loc.isSystemHeader,
      };

      if (child.kind === "RecordDecl" && (child.tagUsed === "struct" || child.tagUsed === "union")) {
        const nested = lowerRecordDecl(child, childLoc, name);
        nestedRecordQueue.push(nested);
        if (child.loc?.line !== undefined && child.loc?.col !== undefined) {
          nestedRecordsByLoc.set(`${childLoc.file}:${child.loc.line}:${child.loc.col}`, nested);
          nestedRecordsByLoc.set(`${child.loc.line}:${child.loc.col}`, nested);
        }
        continue;
      }

      if (child.kind === "FieldDecl") {
        const qt = child.type?.qualType ?? "";
        const dqt = child.type?.desugaredQualType;
        const bitWidth = getBitfieldWidth(child);

        // Zero-width unnamed bitfield (`int : 0;`) forces storage unit alignment — skip with diagnostic
        if (bitWidth === 0) {
          diagnostics.push(`Skipped zero-width alignment bitfield in ${name} at ${childLoc.file}:${childLoc.line}.`);
          continue;
        }

        let fieldType: IrType | undefined;
        // Match nested unnamed/anonymous record reference like
        // `union (unnamed at /path/a.h:12:3)` or `union Parent::(anonymous at <stdin>:3:3)`
        const unnamedRef =
          /(?:struct|union)\s+(?:[A-Za-z0-9_]+::)*\((?:unnamed|anonymous)\s+at\s+(.+):(\d+):(\d+)\)/.exec(qt);
        if (unnamedRef) {
          const refFile = unnamedRef[1] === "<stdin>" ? "<stdin>" : path.normalize(unnamedRef[1]);
          const matched =
            nestedRecordsByLoc.get(`${refFile}:${unnamedRef[2]}:${unnamedRef[3]}`) ??
            nestedRecordsByLoc.get(`${unnamedRef[2]}:${unnamedRef[3]}`) ??
            nestedRecordQueue.shift();
          if (matched) {
            // Check if the field is an array or pointer to that anonymous record
            const trailingArr = /\[(\d+)\]$/.exec(qt);
            const trailingPtr = /\*\s*(?:const|volatile)?$/.exec(qt);
            const recRef: IrType = { kind: "record", name: matched.name, tag: matched.kind };
            if (trailingArr) {
              fieldType = { kind: "array", element: recRef, length: Number(trailingArr[1]) };
            } else if (trailingPtr) {
              fieldType = { kind: "pointer", pointee: recRef };
            } else {
              fieldType = recRef;
            }
          }
        }

        if (!fieldType) {
          fieldType = parseClangTypeString(qt, resolveCtx, dqt);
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

    const complete: IrRecordDecl = {
      kind: tag,
      name,
      cTagName: node.name,
      isOpaque: false,
      fields,
      anonymousFields,
      pack,
      align,
      comment: options.comments ? (extractComment(node) ?? existing?.comment) : undefined,
      loc,
    };
    records.set(name, complete);
    return complete;
  }

  // --------------------------------------------------------------------------
  // Pass 2: Lower all top-level declarations
  // --------------------------------------------------------------------------
  for (const node of topNodes) {
    if (node.isImplicit) continue;
    const loc = nodeLocs.get(node) ?? { file: "<stdin>", line: 1, isSystemHeader: false };

    if (node.kind === "RecordDecl" && (node.tagUsed === "struct" || node.tagUsed === "union")) {
      lowerRecordDecl(node, loc);
      continue;
    }

    if (
      node.kind === "EnumDecl" &&
      (node.completeDefinition || (node.inner?.some((c) => c.kind === "EnumConstantDecl") ?? false))
    ) {
      const info =
        (node.id ? enumIdToName.get(node.id) : undefined) ??
        (node.name ? enumTagToName.get(node.name) : undefined) ?? {
          name: `enum_anon_${anonEnumCounter++}`,
          underlying: "c_int32" as ScalarCType,
        };
      const members: IrEnumMember[] = [];
      let nextValue = 0n;
      let hasNegative = false;
      let maxVal = 0n;
      for (const child of node.inner ?? []) {
        if (child.kind !== "EnumConstantDecl" || !child.name) continue;
        const val = extractEnumValue(child, nextValue);
        nextValue = val + 1n;
        if (val < 0n) hasNegative = true;
        if (val > maxVal) maxVal = val;
        allEnumConstants.set(child.name, val);
        const safeVal =
          val >= BigInt(Number.MIN_SAFE_INTEGER) && val <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(val) : val;
        members.push({
          name: child.name,
          value: safeVal,
          comment: options.comments ? extractComment(child) : undefined,
        });
      }
      let underlying = info.underlying;
      if (!node.fixedUnderlyingType) {
        if (maxVal > 0xffffffffn) underlying = hasNegative ? "c_int64" : "c_uint64";
        else if (maxVal > 0x7fffffffn && !hasNegative) underlying = "c_uint32";
      }
      const enumDecl: IrEnumDecl = {
        kind: "enum",
        name: info.name,
        isAnonymous: !node.name && !(node.id && typedefNamedEnumIds.has(node.id)),
        underlying,
        members,
        comment: options.comments ? extractComment(node) : undefined,
        loc,
      };
      enums.set(enumDecl.name, enumDecl);
      if (node.name) enumTagToName.set(node.name, { name: enumDecl.name, underlying });
      if (enumAliases.has(enumDecl.name)) {
        enumAliases.set(enumDecl.name, { name: enumDecl.name, underlying });
      }
      continue;
    }

    if (node.kind === "TypedefDecl" && node.name) {
      const name = node.name;
      // Skip self-referential typedef already absorbed as primary RecordDecl / EnumDecl name
      if (records.has(name) || enums.has(name)) {
        // Attach comment from typedef if the underlying record/enum had none
        const rec = records.get(name);
        if (rec && !rec.comment && options.comments) rec.comment = extractComment(node);
        const en = enums.get(name);
        if (en && !en.comment && options.comments) en.comment = extractComment(node);
        continue;
      }

      const qt = node.type?.qualType ?? "";
      const dqt = node.type?.desugaredQualType;
      const target = parseClangTypeString(qt, resolveCtx, dqt);

      // Avoid emitting trivial `export const Foo = Foo;`
      if (
        (target.kind === "typedef" && target.name === name) ||
        (target.kind === "record" && target.name === name) ||
        (target.kind === "enum" && target.name === name)
      ) {
        continue;
      }

      const td: IrTypedefDecl = {
        kind: "typedef",
        name,
        target,
        comment: options.comments ? extractComment(node) : undefined,
        loc,
      };
      typedefs.set(name, td);
      continue;
    }

    if (node.kind === "FunctionDecl" && node.name) {
      // Skip static inline / header-defined helper functions (not exported library symbols)
      const hasBody = node.inner?.some((c) => c.kind === "CompoundStmt") ?? false;
      if (hasBody || node.storageClass === "static" || node.inline) {
        continue;
      }

      const qt = node.type?.qualType ?? "";
      const dqt = node.type?.desugaredQualType;
      const callingConv = detectCallingConv(node, options.callingConv);
      const fnParsed = parseClangTypeString(qt, { ...resolveCtx, defaultCallingConv: callingConv }, dqt);
      if (fnParsed.kind !== "function") {
        diagnostics.push(`Skipping function ${node.name}: could not parse prototype "${qt}".`);
        continue;
      }

      // Enrich parameters with real ParmVarDecl names & exact types
      const parmNodes = (node.inner ?? []).filter((c) => c.kind === "ParmVarDecl");
      const params: IrFunctionParam[] =
        parmNodes.length > 0
          ? parmNodes.map((parm, idx) => {
              const pType = parm.type
                ? parseClangTypeString(parm.type.qualType, resolveCtx, parm.type.desugaredQualType)
                : (fnParsed.params[idx]?.type ?? { kind: "scalar", ctype: "c_void_p" });
              return { name: parm.name || undefined, type: pType };
            })
          : fnParsed.params;

      const fnDecl: IrFunctionDecl = {
        kind: "function",
        name: node.name,
        symbolName: node.name,
        returnType: fnParsed.returnType,
        params,
        variadic: Boolean(node.variadic || fnParsed.variadic),
        callingConv,
        optional: false,
        comment: options.comments ? extractComment(node) : undefined,
        loc,
      };
      functions.set(fnDecl.name, fnDecl);
      continue;
    }

    if (node.kind === "VarDecl" && node.name && node.storageClass === "extern") {
      const qt = node.type?.qualType ?? "";
      const dqt = node.type?.desugaredQualType;
      const varType = parseClangTypeString(qt, resolveCtx, dqt);
      const varDecl: IrVariableDecl = {
        kind: "variable",
        name: node.name,
        symbolName: node.name,
        type: varType,
        optional: false,
        comment: options.comments ? extractComment(node) : undefined,
        loc,
      };
      variables.set(varDecl.name, varDecl);
    }
  }

  // --------------------------------------------------------------------------
  // Pass 3: Collect & evaluate `#define` macros
  // --------------------------------------------------------------------------
  if (options.macros && preprocessedMacros !== undefined) {
    const rawMacros = collectRawMacros(preprocessedMacros);
    const evaluated = evaluateMacros(rawMacros, allEnumConstants);
    for (const [name, macro] of evaluated) {
      // Do not shadow a declared enum constant, typedef, function, or record of the same name.
      if (
        allEnumConstants.has(name) ||
        records.has(name) ||
        typedefs.has(name) ||
        functions.has(name) ||
        variables.has(name)
      ) {
        continue;
      }
      macros.set(name, {
        kind: "macro",
        name,
        value: macro.value,
        valueKind: macro.valueKind,
        raw: macro.raw,
        loc: {
          file: macro.file === "<stdin>" ? "<stdin>" : path.normalize(macro.file),
          line: macro.line,
          isSystemHeader: macro.isSystemHeader || isSystemHeaderPath(macro.file),
        },
      });
    }
  }

  return { records, enums, typedefs, functions, variables, macros, diagnostics };
}
