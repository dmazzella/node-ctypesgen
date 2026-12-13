import type { NormalizedOptions } from "../config.ts";
import { formatJsDoc } from "../clang/comment-extractor.ts";
import type { IrField, IrRecordDecl, PlannedModule } from "../ir/model.ts";
import {
  createEmitContext,
  emitCtypesType,
  formatLiteralValue,
  safeIdent,
  type EmitContext,
} from "./common.ts";
import { emitEmbeddedPreamble } from "./preamble.ts";

function formatFieldEntries(fields: readonly IrField[], ctx: EmitContext): string[] {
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

function emitRecordClassJs(rec: IrRecordDecl, deferred: boolean, ctx: EmitContext, includeComments: boolean): string {
  const baseClass = rec.kind === "union" ? "Union" : "Structure";
  ctx.usedCtypes.add(baseClass);
  const ident = safeIdent(rec.name);
  const lines: string[] = [];

  if (includeComments) {
    const doc = formatJsDoc(rec.comment);
    if (doc) lines.push(doc);
  }

  const statics: string[] = [];
  if (rec.pack !== undefined) statics.push(`  static _pack_ = ${rec.pack};`);
  if (rec.align !== undefined) statics.push(`  static _align_ = ${rec.align};`);
  if (rec.anonymousFields.length > 0) {
    statics.push(`  static _anonymous_ = [${rec.anonymousFields.map((f) => JSON.stringify(f)).join(", ")}];`);
  }
  if (!deferred && !rec.isOpaque && rec.fields.length > 0) {
    statics.push(`  static _fields_ = [`);
    for (const fl of formatFieldEntries(rec.fields, ctx)) {
      statics.push(`  ${fl}`);
    }
    statics.push(`  ];`);
  }

  if (statics.length === 0) {
    lines.push(`export class ${ident} extends ${baseClass} {}`);
  } else {
    lines.push(`export class ${ident} extends ${baseClass} {`);
    lines.push(...statics);
    lines.push(`}`);
  }
  return lines.join("\n");
}

export function emitJavaScript(plan: PlannedModule, options: NormalizedOptions): string {
  const ctx = createEmitContext(plan);
  const bodySections: string[] = [];

  // 1. Constants (Macros + Enum constants)
  const constLines: string[] = [];
  if (plan.macros.length > 0) {
    constLines.push("// #define macro constants");
    for (const macro of plan.macros) {
      constLines.push(`export const ${safeIdent(macro.name)} = ${formatLiteralValue(macro.value)};`);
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
      constLines.push(`export const ${safeIdent(member.name)} = ${formatLiteralValue(member.value)};`);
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
      typeLines.push(emitRecordClassJs(decl, isDeferred, ctx, options.comments));
    } else if (decl.kind === "typedef") {
      const expr = emitCtypesType(decl.target, ctx);
      if (options.comments) {
        const doc = formatJsDoc(decl.comment);
        if (doc) typeLines.push(doc);
      }
      typeLines.push(`export const ${safeIdent(decl.name)} = ${expr};`);
    }
  }

  // Deferred `_fields_` assignments (breaks forward/cyclic pointer dependencies)
  if (deferredRecList.length > 0) {
    typeLines.push("");
    typeLines.push("// Deferred _fields_ definitions for cyclic / self-referential records");
    for (const rec of deferredRecList) {
      typeLines.push(`${safeIdent(rec.name)}._fields_ = [`);
      typeLines.push(...formatFieldEntries(rec.fields, ctx));
      typeLines.push(`];`);
    }
  }
  if (typeLines.length > 0) bodySections.push(typeLines.join("\n"));

  // 3. Library metadata & loader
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

  const reservedPropNames = new Set(plan.functions.map((f) => f.name));
  for (const v of plan.variables) reservedPropNames.add(v.name);

  const fnNamesList = plan.functions.map((f) => JSON.stringify(f.name)).join(", ");
  const loaderLines: string[] = [];
  loaderLines.push(`export const LIBRARY_SPEC = Object.freeze(${JSON.stringify(libSpec, null, 2)});`);
  loaderLines.push("");
  if (options.executor && plan.functions.length > 0) {
    loaderLines.push(`const _FUNCTION_NAMES = [${fnNamesList}];`);
    loaderLines.push("");
  }

  loaderLines.push(`/**`);
  loaderLines.push(` * Load "${options.libraryName}" and bind its native symbols.`);
  loaderLines.push(` * @param {string | null | object} [pathOrOptions]`);
  loaderLines.push(` */`);
  loaderLines.push(`export function loadLibrary(pathOrOptions) {`);
  loaderLines.push(`  const lib = ${fnOpen}(LIBRARY_SPEC, pathOrOptions);`);
  loaderLines.push(`  const bindings = {};`);
  loaderLines.push(`  Object.defineProperty(bindings, Symbol.dispose, { value: () => lib.close(), configurable: true });`);
  if (!reservedPropNames.has("lib")) {
    loaderLines.push(`  bindings.lib = lib;`);
  }
  loaderLines.push(`  bindings.$lib = lib;`);
  if (!reservedPropNames.has("close")) {
    loaderLines.push(`  bindings.close = () => lib.close();`);
  }
  loaderLines.push(`  bindings.$close = () => lib.close();`);
  if (options.executor) {
    const onFn =
      plan.functions.length > 0
        ? `(executorTarget) => ${fnExecProxy}(bindings, executorTarget, _FUNCTION_NAMES)`
        : `() => ({})`;
    if (!reservedPropNames.has("on")) {
      loaderLines.push(`  bindings.on = ${onFn};`);
    }
    loaderLines.push(`  bindings.$on = ${onFn};`);
  }

  // Bind functions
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

  // Bind global variables via `in_dll`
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

  loaderLines.push(`  return bindings;`);
  loaderLines.push(`}`);

  bodySections.push(loaderLines.join("\n"));

  // Assemble header & imports now that `ctx.usedCtypes` is complete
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

  const sortedCtypes = [...ctx.usedCtypes].sort();
  if (sortedCtypes.length > 0) {
    headerLines.push(`import {`);
    for (const sym of sortedCtypes) {
      headerLines.push(`  ${sym},`);
    }
    headerLines.push(`} from ${JSON.stringify(options.nodeCtypesImport)};`);
  }

  const parts: string[] = [headerLines.join("\n")];
  if (options.embedPreamble) {
    parts.push(
      emitEmbeddedPreamble(options, false, {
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
