import type { NormalizedOptions } from "../config.ts";
import { formatJsDoc } from "../clang/comment-extractor.ts";
import type { IrFunctionDecl, IrRecordDecl, IrVariableDecl, PlannedModule } from "../ir/model.ts";
import {
  RESERVED_INSTANCE_FIELDS,
  RESERVED_STATIC_FIELDS,
  collectEffectiveRecordFields,
  collectReferencedNodeCtypesTypes,
  createEmitContext,
  emitTsDescriptorType,
  emitTsFieldAccessTypes,
  emitTsHelperTypes,
  emitTsParamList,
  emitTsTypedefAlias,
  emitTsValueType,
  formatBannerLines,
  formatCtypeImportSpecifier,
  formatPropKey,
  isVoidType,
  scalarCtypesTag,
  scalarTsReturn,
  unwrapTypedef,
  type EmitContext,
} from "./common.ts";

function emitRecordDts(rec: IrRecordDecl, ctx: EmitContext, includeComments: boolean): string {
  const baseClass = ctx.ctRef(rec.kind === "union" ? "Union" : "Structure");
  const ident = ctx.identOf(rec.name);
  const lines: string[] = [];

  if (includeComments) {
    const doc = formatJsDoc(rec.comment);
    if (doc) lines.push(doc);
  }

  lines.push(`export class ${ident} extends ${baseClass} {`);
  if (rec.isOpaque) {
    lines.push(`  /** Nominal brand distinguishing opaque handle \`${rec.name}\`. */`);
    lines.push(`  readonly __opaque_tag__?: ${JSON.stringify(rec.name)};`);
  } else if (rec.fields.length === 0) {
    lines.push(`  readonly __empty_record_tag__?: ${JSON.stringify(rec.name)};`);
  } else {
    const effectiveFields = collectEffectiveRecordFields(rec, ctx);
    for (const field of effectiveFields) {
      if (RESERVED_INSTANCE_FIELDS.has(field.name)) continue;
      if (includeComments) {
        const fDoc = formatJsDoc(field.comment, "  ");
        if (fDoc) lines.push(fDoc);
      }
      const key = formatPropKey(field.name);
      const { readType, writeType } = emitTsFieldAccessTypes(field, ctx);
      if (readType === writeType) {
        lines.push(`  ${key}: ${readType};`);
      } else {
        lines.push(`  get ${key}(): ${readType};`);
        lines.push(`  set ${key}(value: ${writeType});`);
      }
    }
    for (const field of effectiveFields) {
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
  if (v.isIncompleteArray && unwrapped.kind === "array") {
    varType = `PointerInstance<${emitTsDescriptorType(unwrapped.element, ctx)}>`;
  } else if (unwrapped.kind === "scalar") {
    const tag = scalarCtypesTag(unwrapped.ctype);
    varType = `SimpleCDataInstance<${emitTsValueType(v.type, ctx)}, ${JSON.stringify(tag)}>`;
  } else if (unwrapped.kind === "enum") {
    const en = ctx.enumsByName.get(unwrapped.name);
    const underlying = en?.underlying ?? unwrapped.underlying;
    varType = `SimpleCDataInstance<${emitTsValueType(v.type, ctx)}, ${JSON.stringify(scalarCtypesTag(underlying))}>`;
  } else if (unwrapped.kind === "record") {
    varType = ctx.identOf(unwrapped.name);
  } else if (unwrapped.kind === "array") {
    varType = `ArrayInstance<${emitTsDescriptorType(unwrapped.element, ctx)}>`;
  } else if (unwrapped.kind === "pointer") {
    varType = isVoidType(unwrapped.pointee, ctx)
      ? `SimpleCDataInstance<bigint | null, "pointer">`
      : `PointerInstance<${emitTsDescriptorType(unwrapped.pointee, ctx)}>`;
  } else if (unwrapped.kind === "function") {
    const params = emitTsParamList(unwrapped.params, unwrapped.variadic, ctx);
    const ret = emitTsValueType(unwrapped.returnType, ctx);
    varType = `BoundFFIFunction<[${params}], ${ret}>`;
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

  const cdllTypeRef = ctx.ctRef("CDLL");
  if (!options.embedPreamble) {
    sections.push(`export type { LibrarySpec, LoadLibraryOptions } from ${JSON.stringify(options.runtimeImport)};`);
  }
  sections.push(emitTsHelperTypes(options.embedPreamble, cdllTypeRef));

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
      constLines.push(`export declare const ${ctx.identOf(m.name)}: ${lit};`);
    }
  }
  if (plan.enumConstants.length > 0) {
    for (const member of plan.enumConstants) {
      if (options.comments) {
        const doc = formatJsDoc(member.comment);
        if (doc) constLines.push(doc);
      }
      const lit = typeof member.value === "bigint" ? `${member.value}n` : String(member.value);
      constLines.push(`export declare const ${ctx.identOf(member.name)}: ${lit};`);
    }
  }
  if (constLines.length > 0) sections.push(constLines.join("\n"));

  // 2. Types (Enums, Records, Typedefs + Post-deferred typedefs)
  const typeLines: string[] = [];
  for (const decl of plan.orderedDecls) {
    if (decl.kind === "enum") {
      const underlyingRef = ctx.ctRef(decl.underlying);
      const ident = ctx.identOf(decl.name);
      if (options.comments) {
        const doc = formatJsDoc(decl.comment);
        if (doc) typeLines.push(doc);
      }
      typeLines.push(`export declare const ${ident}: typeof ${underlyingRef};`);
      typeLines.push(`export type ${ident} = ${scalarTsReturn(decl.underlying)};`);
    } else if (decl.kind === "struct" || decl.kind === "union") {
      typeLines.push(emitRecordDts(decl, ctx, options.comments));
    } else if (decl.kind === "typedef") {
      if (options.comments) {
        const doc = formatJsDoc(decl.comment);
        if (doc) typeLines.push(doc);
      }
      const ident = ctx.identOf(decl.name);
      typeLines.push(`export declare const ${ident}: ${emitTsDescriptorType(decl.target, ctx)};`);
      typeLines.push(`export type ${ident} = ${emitTsTypedefAlias(decl, ctx)};`);
    }
  }
  for (const step of plan.postDeferredSteps) {
    if (step.kind === "typedef") {
      if (options.comments) {
        const doc = formatJsDoc(step.decl.comment);
        if (doc) typeLines.push(doc);
      }
      const ident = ctx.identOf(step.decl.name);
      typeLines.push(`export declare const ${ident}: ${emitTsDescriptorType(step.decl.target, ctx)};`);
      typeLines.push(`export type ${ident} = ${emitTsTypedefAlias(step.decl, ctx)};`);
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
  if (!reservedPropNames.has("lib")) bindLines.push(`  readonly lib: ${cdllTypeRef};`);
  if (!reservedPropNames.has("$lib")) bindLines.push(`  readonly $lib: ${cdllTypeRef};`);
  if (!reservedPropNames.has("close")) bindLines.push(`  close(): void;`);
  if (!reservedPropNames.has("$close")) bindLines.push(`  $close(): void;`);
  bindLines.push(`  [Symbol.dispose](): void;`);
  if (options.executor) {
    if (!reservedPropNames.has("on")) bindLines.push(`  on(executorTarget: ExecutorTarget): ExecutorBindings;`);
    if (!reservedPropNames.has("$on")) bindLines.push(`  $on(executorTarget: ExecutorTarget): ExecutorBindings;`);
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
      `export declare const LIBRARY_SPEC: LibrarySpec;`,
      ``,
      `export declare function loadLibrary(pathOrOptions?: string | null | LoadLibraryOptions): LibraryBindings;`,
    ].join("\n"),
  );

  const bodyText = sections.join("\n\n");

  // Only import type symbols that are ACTUALLY referenced in bodyText (noUnusedLocals-clean!)
  const importedTypeNames = new Set<string>(ctx.usedCtypes);
  for (const sym of collectReferencedNodeCtypesTypes(bodyText, importedTypeNames)) {
    importedTypeNames.add(sym);
  }

  const headerLines: string[] = [];
  if (options.banner) {
    headerLines.push(...formatBannerLines(options.banner));
    headerLines.push("");
  }
  if (!options.embedPreamble) {
    headerLines.push(`import type { LibrarySpec, LoadLibraryOptions } from ${JSON.stringify(options.runtimeImport)};`);
  }
  const sortedImports = [...importedTypeNames].sort();
  if (sortedImports.length > 0) {
    headerLines.push(`import type {`);
    for (const sym of sortedImports) {
      headerLines.push(`  ${formatCtypeImportSpecifier(sym, ctx)},`);
    }
    headerLines.push(`} from ${JSON.stringify(options.nodeCtypesImport)};`);
  }

  return `${[headerLines.join("\n"), bodyText].join("\n\n")}\n`;
}
