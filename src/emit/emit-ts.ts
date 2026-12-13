import type { NormalizedOptions } from "../config.ts";
import { formatJsDoc } from "../clang/comment-extractor.ts";
import type { IrField, IrFunctionDecl, IrRecordDecl, IrVariableDecl, PlannedModule } from "../ir/model.ts";
import {
  RESERVED_INSTANCE_FIELDS,
  RESERVED_STATIC_FIELDS,
  TS_HELPER_TYPES,
  collectEffectiveRecordFields,
  createEmitContext,
  emitCtypesType,
  emitTsDescriptorType,
  emitTsFieldType,
  emitTsParamList,
  emitTsTypedefAlias,
  emitTsValueType,
  formatLiteralValue,
  formatPropKey,
  safeIdent,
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
  const baseClass = rec.kind === "union" ? "Union" : "Structure";
  ctx.usedCtypes.add(baseClass);
  const ident = safeIdent(rec.name);
  const lines: string[] = [];

  if (includeComments) {
    const doc = formatJsDoc(rec.comment);
    if (doc) lines.push(doc);
  }

  lines.push(`export class ${ident} extends ${baseClass} {`);

  // Ambient field declarations (`declare` emits ZERO runtime code so Structure getters/setters are never shadowed!)
  if (rec.isOpaque) {
    lines.push(`  declare readonly __opaque_tag__?: ${JSON.stringify(rec.name)};`);
  } else {
    const effectiveFields = collectEffectiveRecordFields(rec, ctx);
    for (const field of effectiveFields) {
      if (RESERVED_INSTANCE_FIELDS.has(field.name)) continue;
      if (includeComments) {
        const fDoc = formatJsDoc(field.comment, "  ");
        if (fDoc) lines.push(fDoc);
      }
      lines.push(`  declare ${formatPropKey(field.name)}: ${emitTsFieldType(field, ctx)};`);
    }
    for (const field of rec.fields) {
      if (RESERVED_STATIC_FIELDS.has(field.name)) continue;
      lines.push(`  declare static readonly ${formatPropKey(field.name)}: CField;`);
    }
  }

  if (rec.pack !== undefined) lines.push(`  static _pack_ = ${rec.pack};`);
  if (rec.align !== undefined) lines.push(`  static _align_ = ${rec.align};`);
  if (rec.anonymousFields.length > 0) {
    lines.push(`  static _anonymous_ = [${rec.anonymousFields.map((f) => JSON.stringify(f)).join(", ")}];`);
  }
  if (!deferred && !rec.isOpaque && rec.fields.length > 0) {
    lines.push(`  static _fields_: ReadonlyArray<FieldEntry> = [`);
    for (const fl of formatFieldEntriesTs(rec.fields, ctx)) {
      lines.push(`  ${fl}`);
    }
    lines.push(`  ] as unknown as ReadonlyArray<FieldEntry>;`);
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

export function emitTypeScript(plan: PlannedModule, options: NormalizedOptions): string {
  const ctx = createEmitContext(plan);
  const bodySections: string[] = [];

  bodySections.push(TS_HELPER_TYPES);

  // 1. Constants (Macros + Enum constants)
  const constLines: string[] = [];
  if (plan.macros.length > 0) {
    constLines.push("// #define macro constants");
    for (const macro of plan.macros) {
      constLines.push(`export const ${safeIdent(macro.name)} = ${formatLiteralValue(macro.value)} as const;`);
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
      constLines.push(`export const ${safeIdent(member.name)} = ${formatLiteralValue(member.value)} as const;`);
    }
  }
  if (constLines.length > 0) bodySections.push(constLines.join("\n"));

  // 2. Types (Enums, Records, Typedefs)
  const typeLines: string[] = [];
  const deferredRecList: IrRecordDecl[] = [];

  for (const decl of plan.orderedDecls) {
    if (decl.kind === "enum") {
      ctx.usedCtypes.add(decl.underlying);
      if (options.comments) {
        const doc = formatJsDoc(decl.comment);
        if (doc) typeLines.push(doc);
      }
      typeLines.push(`export const ${safeIdent(decl.name)} = ${decl.underlying};`);
    } else if (decl.kind === "struct" || decl.kind === "union") {
      const isDeferred = plan.deferredRecords.has(decl.name);
      if (isDeferred) deferredRecList.push(decl);
      typeLines.push(emitRecordClassTs(decl, isDeferred, ctx, options.comments));
    } else if (decl.kind === "typedef") {
      const expr = emitCtypesType(decl.target, ctx);
      const ident = safeIdent(decl.name);
      if (options.comments) {
        const doc = formatJsDoc(decl.comment);
        if (doc) typeLines.push(doc);
      }
      typeLines.push(`export const ${ident} = ${expr};`);
      typeLines.push(`export type ${ident} = ${emitTsTypedefAlias(decl, ctx)};`);
    }
  }

  if (deferredRecList.length > 0) {
    typeLines.push("");
    typeLines.push("// Deferred _fields_ definitions for cyclic / self-referential records");
    for (const rec of deferredRecList) {
      typeLines.push(`${safeIdent(rec.name)}._fields_ = [`);
      typeLines.push(...formatFieldEntriesTs(rec.fields, ctx));
      typeLines.push(`] as unknown as ReadonlyArray<FieldEntry>;`);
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
  if (!reservedPropNames.has("lib")) bindInterfaceLines.push(`  readonly lib: CDLL;`);
  bindInterfaceLines.push(`  readonly $lib: CDLL;`);
  if (!reservedPropNames.has("close")) bindInterfaceLines.push(`  close(): void;`);
  bindInterfaceLines.push(`  $close(): void;`);
  bindInterfaceLines.push(`  [Symbol.dispose](): void;`);
  if (options.executor) {
    if (!reservedPropNames.has("on")) bindInterfaceLines.push(`  on(executorTarget: ExecutorTarget): ExecutorBindings;`);
    bindInterfaceLines.push(`  $on(executorTarget: ExecutorTarget): ExecutorBindings;`);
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
  const libSpec = {
    libraryName: options.libraryName,
    libraries: options.libraries,
    runtimeLibdirs: options.runtimeLibdirs,
    ...(options.libraryEnvVar ? { libraryEnvVar: options.libraryEnvVar } : {}),
    callingConv: options.callingConv,
  };

  if (options.embedPreamble) {
    ctx.usedCtypes.add("CDLL");
    ctx.usedCtypes.add("find_library");
    if (options.callingConv === "stdcall") ctx.usedCtypes.add("WinDLL");
  }

  const fnOpen = options.embedPreamble ? "_openLibrary" : "openLibrary";
  const fnBindFn = options.embedPreamble ? "_bindFunction" : "bindFunction";
  const fnBindVar = options.embedPreamble ? "_bindVariable" : "bindVariable";
  const fnDefineLazy = options.embedPreamble ? "_defineLazy" : "defineLazyProperty";
  const fnExecProxy = options.embedPreamble ? "_createExecutorProxy" : "createExecutorProxy";

  const fnNamesList = plan.functions.map((f) => JSON.stringify(f.name)).join(", ");
  const loaderLines: string[] = [];
  loaderLines.push(`export const LIBRARY_SPEC = Object.freeze(${JSON.stringify(libSpec, null, 2)} as const);`);
  loaderLines.push("");
  if (options.executor && plan.functions.length > 0) {
    loaderLines.push(`const _FUNCTION_NAMES: readonly string[] = [${fnNamesList}];`);
    loaderLines.push("");
  }

  loaderLines.push(`export function loadLibrary(pathOrOptions?: string | null | LoadLibraryOptions): LibraryBindings {`);
  loaderLines.push(`  const lib = ${fnOpen}(LIBRARY_SPEC, pathOrOptions);`);
  loaderLines.push(`  const bindings: Record<string, unknown> = {};`);
  loaderLines.push(`  Object.defineProperty(bindings, Symbol.dispose, { value: () => lib.close(), configurable: true });`);
  if (!reservedPropNames.has("lib")) loaderLines.push(`  bindings.lib = lib;`);
  loaderLines.push(`  bindings.$lib = lib;`);
  if (!reservedPropNames.has("close")) loaderLines.push(`  bindings.close = () => lib.close();`);
  loaderLines.push(`  bindings.$close = () => lib.close();`);
  if (options.executor) {
    const onFn =
      plan.functions.length > 0
        ? `(executorTarget: ExecutorTarget) => ${fnExecProxy}(bindings, executorTarget, _FUNCTION_NAMES)`
        : `() => ({})`;
    if (!reservedPropNames.has("on")) loaderLines.push(`  bindings.on = ${onFn};`);
    loaderLines.push(`  bindings.$on = ${onFn};`);
  }

  for (const fn of plan.functions) {
    const retExpr = emitCtypesType(fn.returnType, ctx);
    const argExprs = fn.params.map((p) => emitCtypesType(p.type, ctx));
    const optParts: string[] = [];
    if (fn.callingConv === "stdcall") optParts.push(`abi: "stdcall"`);
    if (fn.optional) optParts.push(`optional: true`);
    const optArg = optParts.length > 0 ? `, { ${optParts.join(", ")} }` : "";
    const bindCall = `${fnBindFn}(lib, ${JSON.stringify(fn.symbolName)}, ${retExpr}, [${argExprs.join(", ")}]${optArg})`;

    if (options.bindingMode === "lazy") {
      loaderLines.push(`  ${fnDefineLazy}(bindings, ${JSON.stringify(fn.name)}, () => ${bindCall});`);
    } else {
      loaderLines.push(`  bindings[${JSON.stringify(fn.name)}] = ${bindCall};`);
    }
  }

  for (const variable of plan.variables) {
    const typeExpr = emitCtypesType(variable.type, ctx);
    const optArg = variable.optional ? ", true" : "";
    const bindCall = `${fnBindVar}(lib, ${JSON.stringify(variable.symbolName)}, ${typeExpr}${optArg})`;
    if (options.bindingMode === "lazy") {
      loaderLines.push(`  ${fnDefineLazy}(bindings, ${JSON.stringify(variable.name)}, () => ${bindCall});`);
    } else {
      loaderLines.push(`  bindings[${JSON.stringify(variable.name)}] = ${bindCall};`);
    }
  }

  loaderLines.push(`  return bindings as unknown as LibraryBindings;`);
  loaderLines.push(`}`);
  bodySections.push(loaderLines.join("\n"));

  // Assemble imports (value vs type-only cleanly separated for verbatimModuleSyntax!)
  const valueImports = new Set<string>(ctx.usedCtypes);
  const typeOnlyImports = new Set<string>([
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
    "TypedFFIFunction",
    "WideBuffer",
  ]);
  // Any symbol already imported as a value does NOT need to be duplicated as `type`
  for (const val of valueImports) typeOnlyImports.delete(val);

  const headerLines: string[] = [];
  if (options.banner) {
    headerLines.push(`// ${options.banner}`);
    headerLines.push("");
  }
  if (options.embedPreamble) {
    headerLines.push(`import _fs from "node:fs";`);
    headerLines.push(`import _path from "node:path";`);
  } else {
    const rtImports = ["openLibrary"];
    if (plan.functions.length > 0) rtImports.push("bindFunction");
    if (plan.variables.length > 0) rtImports.push("bindVariable");
    if (options.bindingMode === "lazy" && (plan.functions.length > 0 || plan.variables.length > 0)) {
      rtImports.push("defineLazyProperty");
    }
    if (options.executor && plan.functions.length > 0) rtImports.push("createExecutorProxy");
    headerLines.push(`import { ${rtImports.join(", ")} } from ${JSON.stringify(options.runtimeImport)};`);
  }

  const sortedValues = [...valueImports].sort();
  if (sortedValues.length > 0) {
    headerLines.push(`import {`);
    for (const sym of sortedValues) headerLines.push(`  ${sym},`);
    headerLines.push(`} from ${JSON.stringify(options.nodeCtypesImport)};`);
  }
  const sortedTypes = [...typeOnlyImports].sort();
  if (sortedTypes.length > 0) {
    headerLines.push(`import type {`);
    for (const sym of sortedTypes) headerLines.push(`  ${sym},`);
    headerLines.push(`} from ${JSON.stringify(options.nodeCtypesImport)};`);
  }

  const parts: string[] = [headerLines.join("\n")];
  if (options.embedPreamble) {
    parts.push(
      emitEmbeddedPreamble(options, true, {
        bindFunction: plan.functions.length > 0,
        bindVariable: plan.variables.length > 0,
        defineLazy: options.bindingMode === "lazy" && (plan.functions.length > 0 || plan.variables.length > 0),
        executorProxy: options.executor && plan.functions.length > 0,
      }),
    );
  }
  parts.push(...bodySections);

  return `${parts.join("\n\n")}\n`;
}
