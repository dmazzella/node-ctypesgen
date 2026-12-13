import type { NormalizedOptions } from "../config.ts";
import { formatJsDoc } from "../clang/comment-extractor.ts";
import type { IrField, IrFunctionDecl, IrRecordDecl, IrVariableDecl, PlannedModule } from "../ir/model.ts";
import {
  RESERVED_INSTANCE_FIELDS,
  RESERVED_STATIC_FIELDS,
  collectEffectiveRecordFields,
  collectReferencedNodeCtypesTypes,
  createEmitContext,
  emitCtypesType,
  emitTsDescriptorType,
  emitTsFieldAccessTypes,
  emitTsHelperTypes,
  emitTsParamList,
  emitTsTypedefAlias,
  emitTsValueType,
  formatBannerLines,
  formatCtypeImportSpecifier,
  formatLiteralValue,
  formatPropKey,
  isVoidType,
  scalarCtypesTag,
  scalarTsReturn,
  unwrapTypedef,
  type EmitContext,
} from "./common.ts";
import { emitEmbeddedPreamble } from "./preamble.ts";

function formatFieldEntriesTs(fields: readonly IrField[], ctx: EmitContext): string[] {
  const lines: string[] = [];
  for (const field of fields) {
    const typeExpr = emitCtypesType(field.type, ctx);
    if (field.bitWidth !== undefined) {
      lines.push(`  [${JSON.stringify(field.name)}, ${typeExpr}, ${field.bitWidth}],`);
    } else {
      lines.push(`  [${JSON.stringify(field.name)}, ${typeExpr}],`);
    }
  }
  return lines;
}

function emitRecordClassTs(rec: IrRecordDecl, deferred: boolean, ctx: EmitContext, includeComments: boolean): string {
  const baseClass = ctx.ctRef(rec.kind === "union" ? "Union" : "Structure");
  const ident = ctx.identOf(rec.name);
  const lines: string[] = [];

  // For fields with asymmetric getter/setter types (e.g. callbacks, 64-bit ints, c_char arrays),
  // declaration-merge an `export interface` with `get`/`set` accessors (100% erasable syntax, zero runtime cost!).
  const asymmetricAccessors: string[] = [];
  const symmetricDecls: string[] = [];
  const staticCFields: string[] = [];

  if (rec.isOpaque) {
    symmetricDecls.push(`  declare readonly __opaque_tag__?: ${JSON.stringify(rec.name)};`);
  } else if (rec.fields.length === 0) {
    symmetricDecls.push(`  declare readonly __empty_record_tag__?: ${JSON.stringify(rec.name)};`);
  } else {
    const effectiveFields = collectEffectiveRecordFields(rec, ctx);
    for (const field of effectiveFields) {
      if (!RESERVED_INSTANCE_FIELDS.has(field.name)) {
        const key = formatPropKey(field.name);
        const { readType, writeType } = emitTsFieldAccessTypes(field, ctx);
        const fDoc = includeComments ? formatJsDoc(field.comment, "  ") : "";
        if (readType === writeType) {
          if (fDoc) symmetricDecls.push(fDoc);
          symmetricDecls.push(`  declare ${key}: ${readType};`);
        } else {
          if (fDoc) asymmetricAccessors.push(fDoc);
          asymmetricAccessors.push(`  get ${key}(): ${readType};`);
          asymmetricAccessors.push(`  set ${key}(value: ${writeType});`);
        }
      }
      if (!RESERVED_STATIC_FIELDS.has(field.name)) {
        staticCFields.push(`  declare static readonly ${formatPropKey(field.name)}: CField;`);
      }
    }
  }

  if (asymmetricAccessors.length > 0) {
    lines.push(`export interface ${ident} {`);
    lines.push(...asymmetricAccessors);
    lines.push(`}`);
  }

  if (includeComments) {
    const doc = formatJsDoc(rec.comment);
    if (doc) lines.push(doc);
  }

  lines.push(`export class ${ident} extends ${baseClass} {`);
  lines.push(...symmetricDecls);
  lines.push(...staticCFields);

  if (rec.isOpaque) {
    lines.push(`  static _abstract_ = true;`);
  } else {
    if (rec.pack !== undefined) lines.push(`  static _pack_ = ${rec.pack};`);
    if (rec.align !== undefined) lines.push(`  static _align_ = ${rec.align};`);
    if (rec.anonymousFields.length > 0) {
      lines.push(`  static _anonymous_ = [${rec.anonymousFields.map((f) => JSON.stringify(f)).join(", ")}];`);
    }
    if (!deferred) {
      if (rec.fields.length === 0) {
        lines.push(`  static _fields_: ReadonlyArray<FieldEntry> = [];`);
      } else {
        lines.push(`  static _fields_: ReadonlyArray<FieldEntry> = [`);
        for (const fl of formatFieldEntriesTs(rec.fields, ctx)) {
          lines.push(`  ${fl}`);
        }
        lines.push(`  ] as unknown as ReadonlyArray<FieldEntry>;`);
      }
    }
  }

  lines.push(`}`);
  return lines.join("\n");
}

function emitFunctionMemberTs(fn: IrFunctionDecl, ctx: EmitContext, includeComments: boolean): string {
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

function emitExecutorMemberTs(fn: IrFunctionDecl, ctx: EmitContext, includeComments: boolean): string {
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

function emitVariableMemberTs(v: IrVariableDecl, ctx: EmitContext, includeComments: boolean): string {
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

export function emitTypeScript(plan: PlannedModule, options: NormalizedOptions): string {
  const ctx = createEmitContext(plan);
  const bodySections: string[] = [];

  const cdllTypeRef = ctx.claimedExports.has("CDLL") ? "__ct_CDLL" : "CDLL";
  if (!options.embedPreamble) {
    bodySections.push(`export type { LibrarySpec, LoadLibraryOptions } from ${JSON.stringify(options.runtimeImport)};`);
  }
  bodySections.push(emitTsHelperTypes(options.embedPreamble, cdllTypeRef));

  // 1. Constants (Macros + Enum constants)
  const constLines: string[] = [];
  if (plan.macros.length > 0) {
    constLines.push("// #define macro constants");
    for (const macro of plan.macros) {
      constLines.push(`export const ${ctx.identOf(macro.name)} = ${formatLiteralValue(macro.value)} as const;`);
    }
  }
  if (plan.enumConstants.length > 0) {
    if (constLines.length > 0) constLines.push("");
    constLines.push("// Enum constants");
    for (const member of plan.enumConstants) {
      if (options.comments) {
        const doc = formatJsDoc(member.comment);
        if (doc) constLines.push(doc);
      }
      constLines.push(`export const ${ctx.identOf(member.name)} = ${formatLiteralValue(member.value)} as const;`);
    }
  }
  if (constLines.length > 0) bodySections.push(constLines.join("\n"));

  // 2. Types (Enums, Records, Typedefs)
  const typeLines: string[] = [];

  for (const decl of plan.orderedDecls) {
    if (decl.kind === "enum") {
      const underlyingRef = ctx.ctRef(decl.underlying);
      const ident = ctx.identOf(decl.name);
      if (options.comments) {
        const doc = formatJsDoc(decl.comment);
        if (doc) typeLines.push(doc);
      }
      typeLines.push(`export const ${ident} = ${underlyingRef};`);
      typeLines.push(`export type ${ident} = ${scalarTsReturn(decl.underlying)};`);
    } else if (decl.kind === "struct" || decl.kind === "union") {
      const isDeferred = plan.deferredRecords.has(decl.name);
      typeLines.push(emitRecordClassTs(decl, isDeferred, ctx, options.comments));
    } else if (decl.kind === "typedef") {
      const expr = emitCtypesType(decl.target, ctx);
      const ident = ctx.identOf(decl.name);
      if (options.comments) {
        const doc = formatJsDoc(decl.comment);
        if (doc) typeLines.push(doc);
      }
      typeLines.push(`export const ${ident} = ${expr};`);
      typeLines.push(`export type ${ident} = ${emitTsTypedefAlias(decl, ctx)};`);
    }
  }

  if (plan.postDeferredSteps.length > 0) {
    typeLines.push("");
    typeLines.push("// Deferred _fields_ and layout-dependent typedef definitions");
    for (const step of plan.postDeferredSteps) {
      if (step.kind === "fields") {
        typeLines.push(`${ctx.identOf(step.record.name)}._fields_ = [`);
        typeLines.push(...formatFieldEntriesTs(step.record.fields, ctx));
        typeLines.push(`] as unknown as ReadonlyArray<FieldEntry>;`);
      } else {
        const expr = emitCtypesType(step.decl.target, ctx);
        const ident = ctx.identOf(step.decl.name);
        if (options.comments) {
          const doc = formatJsDoc(step.decl.comment);
          if (doc) typeLines.push(doc);
        }
        typeLines.push(`export const ${ident} = ${expr};`);
        typeLines.push(`export type ${ident} = ${emitTsTypedefAlias(step.decl, ctx)};`);
      }
    }
  }
  if (typeLines.length > 0) bodySections.push(typeLines.join("\n"));

  // 3. Bindings & Executor interfaces
  const reservedPropNames = new Set(plan.functions.map((f) => f.name));
  for (const v of plan.variables) reservedPropNames.add(v.name);

  if (options.executor) {
    const execLines: string[] = [`export interface ExecutorBindings {`];
    for (const fn of plan.functions) {
      execLines.push(emitExecutorMemberTs(fn, ctx, options.comments));
    }
    execLines.push(`}`);
    bodySections.push(execLines.join("\n"));
  }

  const bindInterfaceLines: string[] = [`export interface LibraryBindings {`];
  if (!reservedPropNames.has("lib")) bindInterfaceLines.push(`  readonly lib: ${cdllTypeRef};`);
  if (!reservedPropNames.has("$lib")) bindInterfaceLines.push(`  readonly $lib: ${cdllTypeRef};`);
  if (!reservedPropNames.has("close")) bindInterfaceLines.push(`  close(): void;`);
  if (!reservedPropNames.has("$close")) bindInterfaceLines.push(`  $close(): void;`);
  bindInterfaceLines.push(`  [Symbol.dispose](): void;`);
  if (options.executor) {
    if (!reservedPropNames.has("on")) bindInterfaceLines.push(`  on(executorTarget: ExecutorTarget): ExecutorBindings;`);
    if (!reservedPropNames.has("$on")) bindInterfaceLines.push(`  $on(executorTarget: ExecutorTarget): ExecutorBindings;`);
  }
  for (const fn of plan.functions) {
    bindInterfaceLines.push(emitFunctionMemberTs(fn, ctx, options.comments));
  }
  for (const v of plan.variables) {
    bindInterfaceLines.push(emitVariableMemberTs(v, ctx, options.comments));
  }
  bindInterfaceLines.push(`}`);
  bodySections.push(bindInterfaceLines.join("\n"));

  // 4. Library spec & loader
  const hasNormalVars = plan.variables.some((v) => !v.isIncompleteArray);
  const hasIncompleteArrayVars = plan.variables.some((v) => v.isIncompleteArray);

  const fnOpen = "__cg_openLibrary";
  const fnBindFn = "__cg_bindFunction";
  const fnBindVar = "__cg_bindVariable";
  const fnBindExtArr = "__cg_bindExternArray";
  const fnDefineLazy = "__cg_defineLazy";
  const fnExecProxy = "__cg_createExecutorProxy";

  const fnNamesList = plan.functions.map((f) => JSON.stringify(f.name)).join(", ");
  const loaderLines: string[] = [];

  const libSpecJson = JSON.stringify(
    {
      libraryName: options.libraryName,
      libraries: options.libraries,
      runtimeLibdirs: options.runtimeLibdirs,
      ...(options.libraryEnvVar ? { libraryEnvVar: options.libraryEnvVar } : {}),
      callingConv: options.callingConv,
    },
    null,
    2,
  );
  const specWithBaseDir = libSpecJson.replace(/\n\}\s*$/, `,\n  "baseDir": import.meta.dirname\n}`);
  loaderLines.push(`export const LIBRARY_SPEC: LibrarySpec = globalThis.Object.freeze(${specWithBaseDir} as const);`);
  loaderLines.push("");
  if (options.executor && plan.functions.length > 0) {
    loaderLines.push(`const __cg_FUNCTION_NAMES: readonly string[] = [${fnNamesList}];`);
    loaderLines.push("");
  }

  loaderLines.push(`export function loadLibrary(pathOrOptions?: string | null | LoadLibraryOptions): LibraryBindings {`);
  loaderLines.push(`  const lib = ${fnOpen}(LIBRARY_SPEC, pathOrOptions);`);
  loaderLines.push(`  const bindings = globalThis.Object.create(null) as Record<string, unknown>;`);
  loaderLines.push(
    `  globalThis.Object.defineProperty(bindings, globalThis.Symbol.dispose, { value: () => lib.close(), configurable: true });`,
  );
  const setProp = (prop: string, expr: string): void => {
    loaderLines.push(
      `  globalThis.Object.defineProperty(bindings, ${JSON.stringify(prop)}, { value: ${expr}, enumerable: true, configurable: true, writable: false });`,
    );
  };
  if (!reservedPropNames.has("lib")) setProp("lib", "lib");
  if (!reservedPropNames.has("$lib")) setProp("$lib", "lib");
  if (!reservedPropNames.has("close")) setProp("close", "() => lib.close()");
  if (!reservedPropNames.has("$close")) setProp("$close", "() => lib.close()");
  if (options.executor) {
    const onFn =
      plan.functions.length > 0
        ? `(executorTarget: ExecutorTarget) => ${fnExecProxy}(bindings, executorTarget, __cg_FUNCTION_NAMES)`
        : `() => globalThis.Object.create(null)`;
    if (!reservedPropNames.has("on")) setProp("on", onFn);
    if (!reservedPropNames.has("$on")) setProp("$on", onFn);
  }

  for (const fn of plan.functions) {
    const retExpr = emitCtypesType(fn.returnType, ctx);
    const argExprs = fn.params.map((p) => emitCtypesType(p.type, ctx));
    const optParts: string[] = [];
    if (fn.callingConv === "stdcall" || options.callingConv === "stdcall") {
      optParts.push(`abi: ${JSON.stringify(fn.callingConv)}`);
    }
    if (fn.optional) optParts.push(`optional: true`);
    const optArg = optParts.length > 0 ? `, { ${optParts.join(", ")} }` : "";
    const bindCall = `${fnBindFn}(lib, ${JSON.stringify(fn.symbolName)}, ${retExpr}, [${argExprs.join(", ")}]${optArg})`;

    if (options.bindingMode === "lazy") {
      loaderLines.push(`  ${fnDefineLazy}(bindings, ${JSON.stringify(fn.name)}, () => ${bindCall});`);
    } else {
      setProp(fn.name, bindCall);
    }
  }

  for (const variable of plan.variables) {
    const optArg = variable.optional ? ", true" : "";
    let bindCall: string;
    if (variable.isIncompleteArray && variable.type.kind === "array") {
      const ptrTypeExpr = `${ctx.ctRef("POINTER")}(${emitCtypesType(variable.type.element, ctx)})`;
      bindCall = `${fnBindExtArr}(lib, ${JSON.stringify(variable.symbolName)}, ${ptrTypeExpr}${optArg})`;
    } else {
      const typeExpr = emitCtypesType(variable.type, ctx);
      bindCall = `${fnBindVar}(lib, ${JSON.stringify(variable.symbolName)}, ${typeExpr}${optArg})`;
    }
    if (options.bindingMode === "lazy") {
      loaderLines.push(`  ${fnDefineLazy}(bindings, ${JSON.stringify(variable.name)}, () => ${bindCall});`);
    } else {
      setProp(variable.name, bindCall);
    }
  }

  loaderLines.push(`  return bindings as unknown as LibraryBindings;`);
  loaderLines.push(`}`);
  bodySections.push(loaderLines.join("\n"));

  // Build preamble now so its `ctRef(...)` calls register value imports
  const preambleText = options.embedPreamble
    ? emitEmbeddedPreamble(
        options,
        true,
        {
          bindFunction: plan.functions.length > 0,
          bindVariable: hasNormalVars,
          bindExternArray: hasIncompleteArrayVars,
          defineLazy: options.bindingMode === "lazy" && (plan.functions.length > 0 || plan.variables.length > 0),
          executorProxy: options.executor && plan.functions.length > 0,
        },
        ctx,
      )
    : undefined;

  const fullCodeText = [preambleText ?? "", ...bodySections].join("\n\n");

  // Value imports vs type-only imports (strictly filtered so `noUnusedLocals` passes 100%!)
  const valueImports = new Set<string>(ctx.usedCtypes);
  const typeOnlyImports = new Set<string>(collectReferencedNodeCtypesTypes(fullCodeText, valueImports));
  if (!valueImports.has("CDLL") && (fullCodeText.includes(cdllTypeRef) || fullCodeText.includes("CDLL"))) {
    typeOnlyImports.add("CDLL");
  }

  const headerLines: string[] = [];
  if (options.banner) {
    headerLines.push(...formatBannerLines(options.banner));
    headerLines.push("");
  }
  if (options.embedPreamble) {
    headerLines.push(`import __cg_fs from "node:fs";`);
    headerLines.push(`import __cg_path from "node:path";`);
  } else {
    const rtImports = [`openLibrary as ${fnOpen}`];
    if (plan.functions.length > 0) rtImports.push(`bindFunction as ${fnBindFn}`);
    if (hasNormalVars) rtImports.push(`bindVariable as ${fnBindVar}`);
    if (hasIncompleteArrayVars) rtImports.push(`bindExternArray as ${fnBindExtArr}`);
    if (options.bindingMode === "lazy" && (plan.functions.length > 0 || plan.variables.length > 0)) {
      rtImports.push(`defineLazyProperty as ${fnDefineLazy}`);
    }
    if (options.executor && plan.functions.length > 0) {
      rtImports.push(`createExecutorProxy as ${fnExecProxy}`);
    }
    headerLines.push(`import { ${rtImports.join(", ")} } from ${JSON.stringify(options.runtimeImport)};`);
    headerLines.push(`import type { LibrarySpec, LoadLibraryOptions } from ${JSON.stringify(options.runtimeImport)};`);
  }

  const sortedValues = [...valueImports].sort();
  if (sortedValues.length > 0) {
    headerLines.push(`import {`);
    for (const sym of sortedValues) headerLines.push(`  ${formatCtypeImportSpecifier(sym, ctx)},`);
    headerLines.push(`} from ${JSON.stringify(options.nodeCtypesImport)};`);
  }
  const sortedTypes = [...typeOnlyImports].sort();
  if (sortedTypes.length > 0) {
    headerLines.push(`import type {`);
    for (const sym of sortedTypes) headerLines.push(`  ${formatCtypeImportSpecifier(sym, ctx)},`);
    headerLines.push(`} from ${JSON.stringify(options.nodeCtypesImport)};`);
  }

  const parts: string[] = [headerLines.join("\n")];
  if (preambleText !== undefined) {
    parts.push(preambleText);
  }
  parts.push(...bodySections);

  return `${parts.join("\n\n")}\n`;
}
