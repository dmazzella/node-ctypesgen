import fs from "node:fs";
import path from "node:path";
import { normalizeOptions, type GenerateOptions, type NormalizedOptions } from "./config.ts";
import { invokeClang, type ClangInvocationResult } from "./clang/runner.ts";
import { lowerClangToIr } from "./ir/lower.ts";
import { planModule } from "./ir/dependency-graph.ts";
import type { IrModule, PlannedModule } from "./ir/model.ts";
import { emitJavaScript } from "./emit/emit-js.ts";
import { emitDts } from "./emit/emit-dts.ts";
import { emitTypeScript } from "./emit/emit-ts.ts";

export * from "./config.ts";
export type {
  IrDecl,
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
  PlannedModule,
  ScalarCType,
} from "./ir/model.ts";
export type { ExtractedComment } from "./clang/comment-extractor.ts";
export type { ClangInvocationResult } from "./clang/runner.ts";
export { invokeClang } from "./clang/runner.ts";
export { lowerClangToIr } from "./ir/lower.ts";
export { planModule } from "./ir/dependency-graph.ts";
export { emitJavaScript } from "./emit/emit-js.ts";
export { emitDts } from "./emit/emit-dts.ts";
export { emitTypeScript } from "./emit/emit-ts.ts";

export interface ParseResult {
  clang: ClangInvocationResult;
  ir: IrModule;
  options: NormalizedOptions;
}

export interface EmitResult {
  js?: string;
  dts?: string;
  ts?: string;
}

export interface GenerateResult extends EmitResult {
  ir: IrModule;
  plan: PlannedModule;
  diagnostics: string[];
  writtenFiles: string[];
}

/**
 * Invoke Clang on the configured headers and lower the AST + macros into the canonical IR.
 */
export function parseHeaders(options: GenerateOptions): ParseResult {
  const normalized = normalizeOptions(options);
  const clang = invokeClang(normalized);
  const ir = lowerClangToIr(clang.ast, clang.pragmaPacks, clang.preprocessedMacros, normalized);
  return { clang, ir, options: normalized };
}

/**
 * Emit JS (+ `.d.ts`) or single-file TS bindings from an already-planned module.
 */
export function emitBindings(plan: PlannedModule, options: NormalizedOptions): EmitResult {
  if (options.format === "ts") {
    return { ts: emitTypeScript(plan, options) };
  }
  return {
    js: emitJavaScript(plan, options),
    dts: emitDts(plan, options),
  };
}

/**
 * End-to-end binding generation: Clang AST -> IR -> Symbol Rules & Dependency Graph -> JS/d.ts or TS.
 * Writes files to disk when `options.outFile` is set.
 */
export function generate(options: GenerateOptions): GenerateResult {
  const { clang, ir, options: normalized } = parseHeaders(options);
  const plan = planModule(ir, clang.entryHeaderPaths, normalized);
  const emitted = emitBindings(plan, normalized);
  const writtenFiles: string[] = [];

  if (normalized.outFile !== undefined) {
    const outPath = path.resolve(normalized.cwd, normalized.outFile);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    if (normalized.format === "ts" && emitted.ts !== undefined) {
      fs.writeFileSync(outPath, emitted.ts, "utf8");
      writtenFiles.push(outPath);
    } else if (emitted.js !== undefined) {
      fs.writeFileSync(outPath, emitted.js, "utf8");
      writtenFiles.push(outPath);
      if (emitted.dts !== undefined && normalized.outDtsFile !== undefined) {
        const dtsPath = path.resolve(normalized.cwd, normalized.outDtsFile);
        if (dtsPath === outPath) {
          throw new Error(`outDtsFile ("${dtsPath}") must not be identical to outFile ("${outPath}")`);
        }
        fs.mkdirSync(path.dirname(dtsPath), { recursive: true });
        fs.writeFileSync(dtsPath, emitted.dts, "utf8");
        writtenFiles.push(dtsPath);
      }
    }
  }

  return {
    ...emitted,
    ir,
    plan,
    diagnostics: plan.diagnostics,
    writtenFiles,
  };
}
