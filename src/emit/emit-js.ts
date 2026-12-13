import type { NormalizedOptions } from "../config.ts";
import { formatJsDoc } from "../clang/comment-extractor.ts";
import type { IrField, IrRecordDecl, PlannedModule } from "../ir/model.ts";
import {
  createEmitContext,
  emitCtypesType,
  formatBannerLines,
  formatCtypeImportSpecifier,
  formatLiteralValue,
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
  const baseClass = ctx.ctRef(rec.kind === "union" ? "Union" : "Structure");
  const ident = ctx.identOf(rec.name);
  const lines: string[] = [];

  if (includeComments) {
    const doc = formatJsDoc(rec.comment);
    if (doc) lines.push(doc);
  }

  const statics: string[] = [];
  if (rec.isOpaque) {
    statics.push(`  static _abstract_ = true;`);
  } else {
    if (rec.pack !== undefined) statics.push(`  static _pack_ = ${rec.pack};`);
    if (rec.align !== undefined) statics.push(`  static _align_ = ${rec.align};`);
    if (rec.anonymousFields.length > 0) {
      statics.push(`  static _anonymous_ = [${rec.anonymousFields.map((f) => JSON.stringify(f)).join(", ")}];`);
    }
    if (!deferred) {
      if (rec.fields.length === 0) {
        statics.push(`  static _fields_ = [];`);
      } else {
        statics.push(`  static _fields_ = [`);
        for (const fl of formatFieldEntries(rec.fields, ctx)) {
          statics.push(`  ${fl}`);
        }
        statics.push(`  ];`);
      }
    }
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
      constLines.push(`export const ${ctx.identOf(macro.name)} = ${formatLiteralValue(macro.value)};`);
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
      constLines.push(`export const ${ctx.identOf(member.name)} = ${formatLiteralValue(member.value)};`);
    }
  }
  if (constLines.length > 0) bodySections.push(constLines.join("\n"));

  // 2. Types (Enums, Records, Typedefs)
  const typeLines: string[] = [];

  for (const decl of plan.orderedDecls) {
    if (decl.kind === "enum") {
      const underlyingRef = ctx.ctRef(decl.underlying);
      if (options.comments) {
        const doc = formatJsDoc(decl.comment);
        if (doc) typeLines.push(doc);
      }
      typeLines.push(`export const ${ctx.identOf(decl.name)} = ${underlyingRef};`);
    } else if (decl.kind === "struct" || decl.kind === "union") {
      const isDeferred = plan.deferredRecords.has(decl.name);
      typeLines.push(emitRecordClassJs(decl, isDeferred, ctx, options.comments));
    } else if (decl.kind === "typedef") {
      const expr = emitCtypesType(decl.target, ctx);
      if (options.comments) {
        const doc = formatJsDoc(decl.comment);
        if (doc) typeLines.push(doc);
      }
      typeLines.push(`export const ${ctx.identOf(decl.name)} = ${expr};`);
    }
  }

  // Interleaved deferred `_fields_` assignments & post-deferred typedefs (e.g. `ARRAY(DeferredStruct, N)`)
  if (plan.postDeferredSteps.length > 0) {
    typeLines.push("");
    typeLines.push("// Deferred _fields_ and layout-dependent typedef definitions");
    for (const step of plan.postDeferredSteps) {
      if (step.kind === "fields") {
        typeLines.push(`${ctx.identOf(step.record.name)}._fields_ = [`);
        typeLines.push(...formatFieldEntries(step.record.fields, ctx));
        typeLines.push(`];`);
      } else {
        const expr = emitCtypesType(step.decl.target, ctx);
        if (options.comments) {
          const doc = formatJsDoc(step.decl.comment);
          if (doc) typeLines.push(doc);
        }
        typeLines.push(`export const ${ctx.identOf(step.decl.name)} = ${expr};`);
      }
    }
  }
  if (typeLines.length > 0) bodySections.push(typeLines.join("\n"));

  // 3. Library metadata & loader
  const hasNormalVars = plan.variables.some((v) => !v.isIncompleteArray);
  const hasIncompleteArrayVars = plan.variables.some((v) => v.isIncompleteArray);

  const fnOpen = "__cg_openLibrary";
  const fnBindFn = "__cg_bindFunction";
  const fnBindVar = "__cg_bindVariable";
  const fnBindExtArr = "__cg_bindExternArray";
  const fnDefineLazy = "__cg_defineLazy";
  const fnExecProxy = "__cg_createExecutorProxy";

  const reservedPropNames = new Set(plan.functions.map((f) => f.name));
  for (const v of plan.variables) reservedPropNames.add(v.name);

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
  // Inject `baseDir: import.meta.dirname` so relative `runtimeLibdirs` resolve relative to this module
  const specWithBaseDir = libSpecJson.replace(/\n\}\s*$/, `,\n  "baseDir": import.meta.dirname\n}`);
  loaderLines.push(`export const LIBRARY_SPEC = globalThis.Object.freeze(${specWithBaseDir});`);
  loaderLines.push("");
  if (options.executor && plan.functions.length > 0) {
    loaderLines.push(`const __cg_FUNCTION_NAMES = [${fnNamesList}];`);
    loaderLines.push("");
  }

  loaderLines.push(`/**`);
  loaderLines.push(` * Load "${options.libraryName}" and bind its native symbols.`);
  loaderLines.push(` * @param {string | null | object} [pathOrOptions]`);
  loaderLines.push(` */`);
  loaderLines.push(`export function loadLibrary(pathOrOptions) {`);
  loaderLines.push(`  const lib = ${fnOpen}(LIBRARY_SPEC, pathOrOptions);`);
  loaderLines.push(`  const bindings = globalThis.Object.create(null);`);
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
        ? `(executorTarget) => ${fnExecProxy}(bindings, executorTarget, __cg_FUNCTION_NAMES)`
        : `() => globalThis.Object.create(null)`;
    if (!reservedPropNames.has("on")) setProp("on", onFn);
    if (!reservedPropNames.has("$on")) setProp("$on", onFn);
  }

  for (const fn of plan.functions) {
    const retExpr = emitCtypesType(fn.returnType, ctx);
    const argExprs = fn.params.map((p) => emitCtypesType(p.type, ctx));
    const optParts: string[] = [];
    // Emit explicit abi whenever stdcall is used on the function OR as library default (so cdecl overrides WinDLL!)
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

  loaderLines.push(`  return bindings;`);
  loaderLines.push(`}`);

  bodySections.push(loaderLines.join("\n"));

  // Build preamble now so its `ctRef(...)` calls register CDLL / WinDLL / find_library
  const preambleText = options.embedPreamble
    ? emitEmbeddedPreamble(
        options,
        false,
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

  // Assemble header & imports now that `ctx.usedCtypes` is complete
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
  }

  const sortedCtypes = [...ctx.usedCtypes].sort();
  if (sortedCtypes.length > 0) {
    headerLines.push(`import {`);
    for (const sym of sortedCtypes) {
      headerLines.push(`  ${formatCtypeImportSpecifier(sym, ctx)},`);
    }
    headerLines.push(`} from ${JSON.stringify(options.nodeCtypesImport)};`);
  }

  const parts: string[] = [headerLines.join("\n")];
  if (preambleText !== undefined) {
    parts.push(preambleText);
  }
  parts.push(...bodySections);

  return `${parts.join("\n\n")}\n`;
}
