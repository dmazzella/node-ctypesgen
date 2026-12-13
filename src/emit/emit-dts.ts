import type { NormalizedOptions } from "../config.ts";
import { formatJsDoc } from "../clang/comment-extractor.ts";
import type { IrFunctionDecl, IrRecordDecl, IrVariableDecl, PlannedModule } from "../ir/model.ts";
import {
  RESERVED_INSTANCE_FIELDS,
  RESERVED_STATIC_FIELDS,
  TS_HELPER_TYPES,
  collectEffectiveRecordFields,
  createEmitContext,
  emitTsDescriptorType,
  emitTsFieldType,
  emitTsParamList,
  emitTsTypedefAlias,
  emitTsValueType,
  formatPropKey,
  safeIdent,
  unwrapTypedef,
  type EmitContext,
} from "./common.ts";

function emitRecordDts(rec: IrRecordDecl, ctx: EmitContext, includeComments: boolean): string {
  const baseClass = rec.kind === "union" ? "Union" : "Structure";
  ctx.usedCtypes.add(baseClass);
  const ident = safeIdent(rec.name);
  const lines: string[] = [];

  if (includeComments) {
    const doc = formatJsDoc(rec.comment);
    if (doc) lines.push(doc);
  }

  lines.push(`export class ${ident} extends ${baseClass} {`);
  if (rec.isOpaque) {
    lines.push(`  /** Nominal brand distinguishing opaque handle \`${rec.name}\`. */`);
    lines.push(`  readonly __opaque_tag__?: ${JSON.stringify(rec.name)};`);
  } else {
    const effectiveFields = collectEffectiveRecordFields(rec, ctx);
    for (const field of effectiveFields) {
      if (RESERVED_INSTANCE_FIELDS.has(field.name)) continue;
      if (includeComments) {
        const fDoc = formatJsDoc(field.comment, "  ");
        if (fDoc) lines.push(fDoc);
      }
      lines.push(`  ${formatPropKey(field.name)}: ${emitTsFieldType(field, ctx)};`);
    }
    for (const field of rec.fields) {
      if (RESERVED_STATIC_FIELDS.has(field.name)) continue;
      lines.push(`  static readonly ${formatPropKey(field.name)}: CField;`);
    }
  }
  lines.push(`}`);
  return lines.join("\n");
}

function emitFunctionMemberDts(fn: IrFunctionDecl, ctx: EmitContext, includeComments: boolean): string {
  const lines: string[] = [];
  if (includeComments) {
    const doc = formatJsDoc(fn.comment, "  ");
    if (doc) lines.push(doc);
  }
  const params = emitTsParamList(fn.params, fn.variadic, ctx);
  const ret = emitTsValueType(fn.returnType, ctx);
  const boundType = `BoundFFIFunction<[${params}], ${ret}>`;
  const finalType = fn.optional ? `${boundType} | undefined` : boundType;
  lines.push(`  readonly ${formatPropKey(fn.name)}: ${finalType};`);
  return lines.join("\n");
}

function emitExecutorMemberDts(fn: IrFunctionDecl, ctx: EmitContext, includeComments: boolean): string {
  const lines: string[] = [];
  if (includeComments) {
    const doc = formatJsDoc(fn.comment, "  ");
    if (doc) lines.push(doc);
  }
  const params = emitTsParamList(fn.params, fn.variadic, ctx);
  const ret = emitTsValueType(fn.returnType, ctx);
  const asyncFn = `((${params}) => Promise<${ret}>)`;
  const finalType = fn.optional ? `${asyncFn} | undefined` : asyncFn;
  lines.push(`  readonly ${formatPropKey(fn.name)}: ${finalType};`);
  return lines.join("\n");
}

function emitVariableMemberDts(v: IrVariableDecl, ctx: EmitContext, includeComments: boolean): string {
  const lines: string[] = [];
  if (includeComments) {
    const doc = formatJsDoc(v.comment, "  ");
    if (doc) lines.push(doc);
  }
  const unwrapped = unwrapTypedef(v.type, ctx);
  let varType: string;
  if (unwrapped.kind === "scalar") {
    varType = `SimpleCDataInstance<${emitTsValueType(v.type, ctx)}>`;
  } else if (unwrapped.kind === "record") {
    varType = safeIdent(unwrapped.name);
  } else if (unwrapped.kind === "array") {
    varType = `ArrayInstance<${emitTsDescriptorType(unwrapped.element, ctx)}>`;
  } else if (unwrapped.kind === "pointer") {
    varType =
      unwrapped.pointee.kind === "scalar" && unwrapped.pointee.ctype === "c_void"
        ? `SimpleCDataInstance<bigint | null, "pointer">`
        : `PointerInstance<${emitTsDescriptorType(unwrapped.pointee, ctx)}>`;
  } else {
    varType = `SimpleCDataInstance<${emitTsValueType(v.type, ctx)}>`;
  }
  const finalType = v.optional ? `${varType} | undefined` : varType;
  lines.push(`  readonly ${formatPropKey(v.name)}: ${finalType};`);
  return lines.join("\n");
}

export function emitDts(plan: PlannedModule, options: NormalizedOptions): string {
  const ctx = createEmitContext(plan);
  const sections: string[] = [];

  sections.push(TS_HELPER_TYPES);

  // 1. Constants (Macros + Enum constants)
  const constLines: string[] = [];
  if (plan.macros.length > 0) {
    for (const m of plan.macros) {
      const lit =
        typeof m.value === "bigint"
          ? `${m.value}n`
          : typeof m.value === "string"
            ? JSON.stringify(m.value)
            : typeof m.value === "boolean"
              ? String(m.value)
              : Number.isFinite(m.value)
                ? String(m.value)
                : "number";
      constLines.push(`export declare const ${safeIdent(m.name)}: ${lit};`);
    }
  }
  if (plan.enumConstants.length > 0) {
    for (const member of plan.enumConstants) {
      if (options.comments) {
        const doc = formatJsDoc(member.comment);
        if (doc) constLines.push(doc);
      }
      const lit = typeof member.value === "bigint" ? `${member.value}n` : String(member.value);
      constLines.push(`export declare const ${safeIdent(member.name)}: ${lit};`);
    }
  }
  if (constLines.length > 0) sections.push(constLines.join("\n"));

  // 2. Types (Enums, Records, Typedefs)
  const typeLines: string[] = [];
  for (const decl of plan.orderedDecls) {
    if (decl.kind === "enum") {
      ctx.usedCtypes.add(decl.underlying);
      if (options.comments) {
        const doc = formatJsDoc(decl.comment);
        if (doc) typeLines.push(doc);
      }
      typeLines.push(`export declare const ${safeIdent(decl.name)}: typeof ${decl.underlying};`);
    } else if (decl.kind === "struct" || decl.kind === "union") {
      typeLines.push(emitRecordDts(decl, ctx, options.comments));
    } else if (decl.kind === "typedef") {
      if (options.comments) {
        const doc = formatJsDoc(decl.comment);
        if (doc) typeLines.push(doc);
      }
      const ident = safeIdent(decl.name);
      typeLines.push(`export declare const ${ident}: ${emitTsDescriptorType(decl.target, ctx)};`);
      typeLines.push(`export type ${ident} = ${emitTsTypedefAlias(decl, ctx)};`);
    }
  }
  if (typeLines.length > 0) sections.push(typeLines.join("\n"));

  // 3. Bindings & Executor interfaces
  const reservedPropNames = new Set(plan.functions.map((f) => f.name));
  for (const v of plan.variables) reservedPropNames.add(v.name);

  if (options.executor) {
    const execLines: string[] = [`export interface ExecutorBindings {`];
    for (const fn of plan.functions) {
      execLines.push(emitExecutorMemberDts(fn, ctx, options.comments));
    }
    execLines.push(`}`);
    sections.push(execLines.join("\n"));
  }

  const bindLines: string[] = [`export interface LibraryBindings {`];
  if (!reservedPropNames.has("lib")) bindLines.push(`  readonly lib: CDLL;`);
  bindLines.push(`  readonly $lib: CDLL;`);
  if (!reservedPropNames.has("close")) bindLines.push(`  close(): void;`);
  bindLines.push(`  $close(): void;`);
  bindLines.push(`  [Symbol.dispose](): void;`);
  if (options.executor) {
    if (!reservedPropNames.has("on")) bindLines.push(`  on(executorTarget: ExecutorTarget): ExecutorBindings;`);
    bindLines.push(`  $on(executorTarget: ExecutorTarget): ExecutorBindings;`);
  }
  for (const fn of plan.functions) {
    bindLines.push(emitFunctionMemberDts(fn, ctx, options.comments));
  }
  for (const v of plan.variables) {
    bindLines.push(emitVariableMemberDts(v, ctx, options.comments));
  }
  bindLines.push(`}`);
  sections.push(bindLines.join("\n"));

  sections.push(
    [
      `export declare const LIBRARY_SPEC: {`,
      `  readonly libraryName: string;`,
      `  readonly libraries: {`,
      `    readonly win32: readonly string[];`,
      `    readonly darwin: readonly string[];`,
      `    readonly linux: readonly string[];`,
      `  };`,
      `  readonly runtimeLibdirs: readonly string[];`,
      `  readonly libraryEnvVar?: string;`,
      `  readonly callingConv: "cdecl" | "stdcall";`,
      `};`,
      ``,
      `export declare function loadLibrary(pathOrOptions?: string | null | LoadLibraryOptions): LibraryBindings;`,
    ].join("\n"),
  );

  // Assemble imports
  const typeImports = new Set<string>([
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
  ]);
  for (const sym of ctx.usedCtypes) typeImports.add(sym);

  const headerLines: string[] = [];
  if (options.banner) {
    headerLines.push(`// ${options.banner}`);
    headerLines.push("");
  }
  headerLines.push(`import type {`);
  for (const sym of [...typeImports].sort()) {
    headerLines.push(`  ${sym},`);
  }
  headerLines.push(`} from ${JSON.stringify(options.nodeCtypesImport)};`);

  return `${[headerLines.join("\n"), ...sections].join("\n\n")}\n`;
}
