import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { generate } from "../../src/index.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const pdfiumDir = path.join(repoRoot, "tests", "fixtures", "pdfium_like");
const tscJsPath = path.join(repoRoot, "node_modules", "typescript", "bin", "tsc");

describe("real-world PDFium-like multi-header generation", () => {
  it("generates strict JS+d.ts and TS bindings for multi-header PDFium API with zero tsc errors", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ctypesgen-pdfium-"));
    try {
      const headers = [
        path.join(pdfiumDir, "fpdfview.h"),
        path.join(pdfiumDir, "fpdf_save.h"),
        path.join(pdfiumDir, "fpdf_formfill.h"),
        path.join(pdfiumDir, "fpdf_text.h"),
      ];

      const baseOpts = {
        libraryName: "pdfium",
        headers,
        includeDirs: [pdfiumDir],
        defines: ["PDF_ENABLE_XFA"],
        libraryEnvVar: "PDFIUM_LIB_PATH",
        symbolRules: [
          { action: "never" as const, pattern: "^_fpdf_internal_" },
          { action: "optional" as const, pattern: "^FPDF_.*XFA", kind: "function" as const },
        ],
      };

      const jsPath = path.join(tmp, "raw.js");
      const jsRes = generate({ ...baseOpts, format: "js", outFile: jsPath });

      const tsPath = path.join(tmp, "raw.ts");
      const tsRes = generate({ ...baseOpts, format: "ts", outFile: tsPath });

      assert.ok(jsRes.plan.functions.length >= 25, `Expected >=25 functions, got ${jsRes.plan.functions.length}`);
      assert.ok(jsRes.plan.deferredRecords.has("struct_FPDF_FILEWRITE_"));
      assert.ok(jsRes.plan.deferredRecords.has("struct__FPDF_FORMFILLINFO"));
      assert.equal(jsRes.plan.functions.some((f) => f.name === "_fpdf_internal_debug_hook"), false);
      assert.equal(jsRes.plan.functions.find((f) => f.name === "FPDF_LoadXFA")?.optional, true);
      assert.equal(tsRes.plan.macros.find((m) => m.name === "FPDF_ANNOT")?.value, 1);
      assert.equal(tsRes.plan.macros.find((m) => m.name === "FPDF_INCREMENTAL")?.value, 1);
      assert.equal(tsRes.plan.macros.find((m) => m.name === "FPDFBitmap_BGRA")?.value, 4);

      fs.symlinkSync(path.join(repoRoot, "node_modules"), path.join(tmp, "node_modules"), "junction");
      fs.writeFileSync(path.join(tmp, "package.json"), JSON.stringify({ type: "module" }), "utf8");

      fs.writeFileSync(
        path.join(tmp, "consumer.ts"),
        `
        import { CFUNCTYPE, Executor, POINTER, byref, c_int32, c_ulong, c_void, c_void_p } from "node-ctypes";
        import {
          FPDF_ANNOT,
          FPDF_INCREMENTAL,
          FPDFBitmap_BGRA,
          FPDF_FILEWRITE,
          FPDF_FORMFILLINFO,
          FS_MATRIX,
          FS_RECTF,
          loadLibrary,
          struct_FPDF_FILEWRITE_,
          struct__FPDF_FORMFILLINFO,
          type FPDF_DOCUMENT,
          type FPDF_PAGE,
          type FPDF_BITMAP,
        } from "./raw.js";

        export async function smoke(): Promise<void> {
          const raw = loadLibrary();
          const exec = new Executor({ name: "pdfium" });
          const pdfium = raw.on(exec);

          await pdfium.FPDF_InitLibrary();
          const doc: FPDF_DOCUMENT | null = await pdfium.FPDF_LoadDocument("sample.pdf", null);
          const page: FPDF_PAGE | null = await pdfium.FPDF_LoadPage(doc, 0);

          // Nominal safety across PDFium handles
          // @ts-expect-error FPDF_PAGE is not assignable to FPDF_DOCUMENT
          await pdfium.FPDF_GetPageCount(page);

          const bmp: FPDF_BITMAP | null = await pdfium.FPDFBitmap_CreateEx(800, 600, FPDFBitmap_BGRA, null, 0);
          const matrix = new FS_MATRIX({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
          const clip = new FS_RECTF({ left: 0, top: 0, right: 800, bottom: 600 });
          await pdfium.FPDF_RenderPageBitmapWithMatrix(bmp, page, byref(matrix), byref(clip), FPDF_ANNOT);

          const WriteProto = CFUNCTYPE(c_int32, POINTER(struct_FPDF_FILEWRITE_), c_void_p, c_ulong);
          const writer = new FPDF_FILEWRITE({ version: 1, WriteBlock: WriteProto(0n) });
          // @ts-expect-error CFUNCTYPE struct field does not accept null
          writer.WriteBlock = null;
          await pdfium.FPDF_SaveAsCopy(doc, byref(writer), FPDF_INCREMENTAL);

          const ReleaseProto = CFUNCTYPE(c_void, POINTER(struct__FPDF_FORMFILLINFO));
          const ffi = new FPDF_FORMFILLINFO({ version: 1, Release: ReleaseProto(0n) });
          const form = await pdfium.FPDFDOC_InitFormFillEnvironment(doc, byref(ffi));
          await pdfium.FPDFDOC_ExitFormFillEnvironment(form);

          if (pdfium.FPDF_LoadXFA) {
            await pdfium.FPDF_LoadXFA(doc);
          }

          await pdfium.FPDFBitmap_Destroy(bmp);
          await pdfium.FPDF_ClosePage(page);
          await pdfium.FPDF_CloseDocument(doc);
          await pdfium.FPDF_DestroyLibrary();
          await exec.close();
          raw.close();
        }
        `,
        "utf8",
      );

      const tsconfigPath = path.join(tmp, "tsconfig.json");
      fs.writeFileSync(
        tsconfigPath,
        JSON.stringify(
          {
            compilerOptions: {
              target: "ES2024",
              module: "NodeNext",
              moduleResolution: "NodeNext",
              strict: true,
              noUnusedLocals: true,
              noUnusedParameters: true,
              noEmit: true,
              allowImportingTsExtensions: true,
              erasableSyntaxOnly: true,
              verbatimModuleSyntax: true,
              skipLibCheck: true,
              types: ["node"],
            },
            include: ["./raw.ts", "./consumer.ts"],
          },
          null,
          2,
        ),
        "utf8",
      );

      try {
        execFileSync(process.execPath, [tscJsPath, "-p", tsconfigPath, "--noEmit"], {
          cwd: repoRoot,
          encoding: "utf8",
          stdio: ["pipe", "pipe", "pipe"],
        });
      } catch (err) {
        const e = err as { stdout?: string; stderr?: string; message?: string };
        assert.fail(`tsc --strict failed on PDFium-like bindings:\n${e.stdout ?? ""}\n${e.stderr ?? ""}\n${e.message ?? ""}`);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("generates, typechecks, and calls live system zlib (<zlib.h>) when installed", async (t) => {
    const candidates = [
      "/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk/usr/include/zlib.h",
      "/usr/include/zlib.h",
    ];
    const zlibHeader = candidates.find((p) => fs.existsSync(p));
    if (!zlibHeader) {
      t.skip("system zlib.h not found on this host");
      return;
    }

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ctypesgen-zlib-"));
    try {
      const outTs = path.join(tmp, "zlib.ts");
      generate({
        libraryName: "z",
        headers: [zlibHeader],
        includeSystemHeaders: true,
        format: "ts",
        outFile: outTs,
      });

      fs.symlinkSync(path.join(repoRoot, "node_modules"), path.join(tmp, "node_modules"), "junction");
      fs.writeFileSync(path.join(tmp, "package.json"), JSON.stringify({ type: "module" }), "utf8");

      execFileSync(
        process.execPath,
        [
          tscJsPath,
          "--ignoreConfig",
          "--noEmit",
          "--strict",
          "--noUnusedLocals",
          "--noUnusedParameters",
          "--target",
          "ES2024",
          "--module",
          "NodeNext",
          "--moduleResolution",
          "NodeNext",
          "--skipLibCheck",
          "--erasableSyntaxOnly",
          "--verbatimModuleSyntax",
          outTs,
        ],
        { cwd: tmp, stdio: "pipe" },
      );

      const mod = await import(pathToFileURL(outTs).href);
      const z = mod.loadLibrary();
      try {
        const ver = z.zlibVersion();
        assert.equal(typeof ver, "string");
        assert.ok(ver.length > 0);
        const crc = z.crc32(0n, Buffer.from("hello"), 5);
        assert.equal(Number(crc) >>> 0, 0x3610a686);
      } finally {
        z.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
