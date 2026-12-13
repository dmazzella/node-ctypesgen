import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseSymbolRuleArg, runCli } from "../../src/cli.ts";

describe("CLI", () => {
  it("parses --symbol-rule variants cleanly", () => {
    assert.deepEqual(parseSymbolRuleArg("optional:^FPDF_.*XFA:function"), {
      action: "optional",
      pattern: "^FPDF_.*XFA",
      kind: "function",
    });
    assert.deepEqual(parseSymbolRuleArg("never:^_internal_"), {
      action: "never",
      pattern: "^_internal_",
      kind: undefined,
    });
    assert.throws(() => parseSymbolRuleArg("bogus:foo"), /Invalid --symbol-rule action/);
  });

  it("prints help and version cleanly", () => {
    let out = "";
    assert.equal(runCli(["--help"], { stdout: (s) => (out += s) }), 0);
    assert.ok(out.includes("Usage: ctypesgen"));

    let ver = "";
    assert.equal(runCli(["--version"], { stdout: (s) => (ver += s) }), 0);
    assert.match(ver.trim(), /^\d+\.\d+\.\d+/);
  });

  it("generates both JS+d.ts and single-file TS via CLI flags and --config", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ctypesgen-cli-"));
    try {
      const header = path.join(tmp, "sample.h");
      fs.writeFileSync(
        header,
        `
          #define SAMPLE_MAGIC 0x1234
          int sample_add(int a, int b);
          int sample_opt(void);
        `,
        "utf8",
      );

      // 1. JS + d.ts mode with --no-embed-preamble and --symbol-rule
      const outJs = path.join(tmp, "out", "raw.js");
      let errText = "";
      const codeJs = runCli(
        [
          "-l",
          "sample",
          "--format",
          "js",
          "--no-embed-preamble",
          "--binding-mode",
          "eager",
          "--symbol-rule",
          "optional:^sample_opt$:function",
          "-o",
          outJs,
          header,
        ],
        { cwd: tmp, stderr: (s) => (errText += s) },
      );
      assert.equal(codeJs, 0, errText);
      assert.ok(fs.existsSync(outJs));
      assert.ok(fs.existsSync(path.join(tmp, "out", "raw.d.ts")));
      const jsContent = fs.readFileSync(outJs, "utf8");
      assert.ok(jsContent.includes('@node-ctypes/ctypesgen/runtime'));
      assert.ok(jsContent.includes("export const SAMPLE_MAGIC = 4660;"));

      // 2. TS mode auto-inferred from `.ts` extension via --config
      const outTs = path.join(tmp, "out", "raw.ts");
      const cfgPath = path.join(tmp, "ctypesgen.json");
      fs.writeFileSync(
        cfgPath,
        JSON.stringify({
          libraryName: "sample",
          headers: ["sample.h"],
          outFile: "out/raw.ts",
          libraryEnvVar: "SAMPLE_LIB_PATH",
        }),
        "utf8",
      );
      const codeTs = runCli(["-c", cfgPath], { cwd: tmp, stderr: (s) => (errText += s) });
      assert.equal(codeTs, 0, errText);
      assert.ok(fs.existsSync(outTs));
      const tsContent = fs.readFileSync(outTs, "utf8");
      assert.ok(tsContent.includes("export interface LibraryBindings"));
      assert.ok(tsContent.includes('"libraryEnvVar": "SAMPLE_LIB_PATH"'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
