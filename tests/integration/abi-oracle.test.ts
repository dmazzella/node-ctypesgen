import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CFUNCTYPE,
  Executor,
  POINTER,
  alignment,
  byref,
  c_int32,
  c_ulong,
  c_void_p,
  pointer,
  sizeof,
  string_at,
} from "node-ctypes";
import { generate } from "../../src/index.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const fixturesDir = path.join(repoRoot, "tests", "fixtures");
const oracleHeader = path.join(fixturesDir, "oracle.h");
const oracleSource = path.join(fixturesDir, "oracle.c");
const tscJsPath = path.join(repoRoot, "node_modules", "typescript", "bin", "tsc");

function sharedLibExt(): string {
  if (process.platform === "darwin") return ".dylib";
  if (process.platform === "win32") return ".dll";
  return ".so";
}

function compileOracleSharedLib(outDir: string): string {
  const outLib = path.join(outDir, `liboracle${sharedLibExt()}`);
  const args =
    process.platform === "win32"
      ? ["-shared", "-O2", "-I", fixturesDir, oracleSource, "-o", outLib]
      : ["-shared", "-fPIC", "-O2", "-I", fixturesDir, oracleSource, "-o", outLib];
  execFileSync(process.env.CLANG ?? "clang", args, { stdio: "pipe" });
  return outLib;
}

function runTscStrict(tsconfigPath: string): void {
  try {
    execFileSync(process.execPath, [tscJsPath, "-p", tsconfigPath, "--noEmit"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    assert.fail(`tsc --strict failed for ${tsconfigPath}:\n${e.stdout ?? ""}\n${e.stderr ?? ""}\n${e.message ?? ""}`);
  }
}

describe("ABI oracle integration (JS+d.ts and single-file TS)", () => {
  let tmpDir: string;
  let sharedLibPath: string;
  let jsFile: string;
  let tsFile: string;
  let noPreambleFile: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ctypesgen-oracle-"));
    sharedLibPath = compileOracleSharedLib(tmpDir);

    const commonOpts = {
      libraryName: "oracle",
      headers: [oracleHeader],
      includeDirs: [fixturesDir],
      symbolRules: [
        { action: "optional" as const, pattern: "^oracle_optional_", kind: "function" as const },
        { action: "never" as const, pattern: "^_oracle_internal_" },
      ],
    };

    // 1. Generate JS + d.ts
    jsFile = path.join(tmpDir, "raw.js");
    generate({ ...commonOpts, format: "js", outFile: jsFile, nodeCtypesImport: "node-ctypes" });

    // 2. Generate single-file TS
    tsFile = path.join(tmpDir, "raw.ts");
    generate({ ...commonOpts, format: "ts", outFile: tsFile, nodeCtypesImport: "node-ctypes" });

    // 3. Generate JS with --no-embed-preamble importing dist/runtime/index.js
    noPreambleFile = path.join(tmpDir, "raw-ext-rt.js");
    generate({
      ...commonOpts,
      format: "js",
      outFile: noPreambleFile,
      embedPreamble: false,
      runtimeImport: pathToFileURL(path.join(repoRoot, "dist", "runtime", "index.js")).href,
      nodeCtypesImport: "node-ctypes",
    });

    fs.symlinkSync(path.join(repoRoot, "node_modules"), path.join(tmpDir, "node_modules"), "junction");
    fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({ type: "module" }), "utf8");
  });

  after(() => {
    if (tmpDir) {
      // On Windows a recently loaded DLL can remain mapped until GC finalizes dependent in_dll views.
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of temp directory
      }
    }
  });

  it("passes tsc --strict --noUnusedLocals on both .d.ts consumer and raw.ts (nominal handles, enums, asymmetric fields)", () => {
    const consumerJs = path.join(tmpDir, "consumer-js.ts");
    fs.writeFileSync(
      consumerJs,
      `
      import { Executor, byref } from "node-ctypes";
      import {
        ORACLE_MAGIC,
        ORACLE_FLAGS_ALL,
        ORACLE_VERSION_STR,
        ORACLE_OK,
        OracleAttrPacked,
        OracleRect,
        OracleTaggedValue,
        OracleTransformFn,
        OracleWriter,
        loadLibrary,
        type ORACLE_DOC,
        type ORACLE_PAGE,
        type OracleStatus,
      } from "./raw.js";

      const magic: 0x4f524143 = ORACLE_MAGIC;
      const flags: 9 = ORACLE_FLAGS_ALL;
      const ver: "1.0.0" = ORACLE_VERSION_STR;
      const status: OracleStatus = ORACLE_OK;
      void magic;
      void flags;
      void ver;
      void status;

      export async function verifyTypes(libPath: string): Promise<void> {
        const api = loadLibrary(libPath);
        const doc: ORACLE_DOC | null = api.oracle_doc_create(3);
        const page: ORACLE_PAGE | null = api.oracle_doc_load_page(doc, 0);

        // Nominal opaque handle safety: passing ORACLE_PAGE where ORACLE_DOC is expected MUST fail!
        // @ts-expect-error ORACLE_PAGE is nominally distinct from ORACLE_DOC
        api.oracle_doc_page_count(page);

        const rect = new OracleRect({ left: 0, top: 0, right: 10, bottom: 5 });
        const area: number = api.oracle_rect_area(rect);
        api.oracle_rect_scale(byref(rect), 2.0);
        void area;

        // Asymmetric 64-bit struct field: write number OR bigint, read bigint
        const ap = new OracleAttrPacked();
        ap.payload = 42;
        ap.payload = 42n;
        const payloadRead: bigint = ap.payload;
        void payloadRead;

        // Callback struct field: readable as callable, rejects null on write
        const w = new OracleWriter();
        if (w.WriteBlock) {
          w.WriteBlock(null, null, 0n);
        }
        // @ts-expect-error CFUNCTYPE struct field rejects null in node-ctypes
        w.WriteBlock = null;

        // Non-pointer function typedef param accepts callback directly
        const cb = OracleTransformFn((x) => x * 2);
        const transformed: number = api.oracle_apply_fn(cb, 5);
        cb.release();
        void transformed;

        const tv: OracleTaggedValue = api.oracle_make_tagged_int(42);
        const i32: number = tv.as_i32;
        const f32: number = tv.as_f32;
        void i32;
        void f32;

        // Incomplete extern array is typed as PointerInstance
        const firstElem: number = api.oracle_extern_table[0];
        void firstElem;

        // Optional function must be typed as possibly undefined
        const optResult: number | undefined = api.oracle_optional_missing?.(1);
        void optResult;

        // Executor typed proxy
        const exec = new Executor({ name: "type-check" });
        const asyncApi = api.on(exec);
        const count: number = await asyncApi.oracle_doc_page_count(doc);
        void count;
      }
      `,
      "utf8",
    );

    const consumerTs = path.join(tmpDir, "consumer-ts.ts");
    fs.writeFileSync(
      consumerTs,
      `
      import {
        OracleAttrPacked,
        OracleWriter,
        loadLibrary,
        type ORACLE_DOC,
        type ORACLE_PAGE,
        type OracleStatus,
      } from "./raw.ts";
      export function checkTs(libPath: string): void {
        const api = loadLibrary(libPath);
        const doc: ORACLE_DOC | null = api.oracle_doc_create(2);
        const page: ORACLE_PAGE | null = api.oracle_doc_load_page(doc, 0);
        // @ts-expect-error ORACLE_PAGE cannot be passed as ORACLE_DOC
        api.oracle_doc_close(page);
        api.oracle_page_close(page);
        api.oracle_doc_close(doc);
        const s: OracleStatus = 0;
        void s;
        const ap = new OracleAttrPacked();
        ap.payload = 123;
        const v: bigint = ap.payload;
        void v;
        const w = new OracleWriter();
        if (w.WriteBlock) {
          w.WriteBlock(null, null, 0);
        }
        // @ts-expect-error CFUNCTYPE struct field rejects null
        w.WriteBlock = null;
      }
      `,
      "utf8",
    );

    const tsconfigPath = path.join(tmpDir, "tsconfig.json");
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
          include: ["./raw.ts", "./consumer-js.ts", "./consumer-ts.ts"],
        },
        null,
        2,
      ),
      "utf8",
    );

    runTscStrict(tsconfigPath);
  });

  for (const [label, getFile] of [
    ["JS (embedded preamble)", () => jsFile],
    ["TS (native Node execution)", () => tsFile],
    ["JS (external runtime preamble)", () => noPreambleFile],
  ] as const) {
    it(`matches C sizeof/offsetof byte-for-byte and executes full ABI suite [${label}]`, async () => {
      const mod = await import(pathToFileURL(getFile()).href);

      // Verify constants & opaque abstractness
      assert.equal(mod.ORACLE_MAGIC, 0x4f524143);
      assert.equal(mod.ORACLE_FLAGS_ALL, 9);
      assert.equal(mod.ORACLE_VERSION_STR, "1.0.0");
      assert.equal(mod.ORACLE_OK, 0);
      assert.equal(mod.ORACLE_ERR_INVALID, -1);
      assert.throws(() => new mod.struct_oracle_doc_t__(), /abstract class/);

      const api = mod.loadLibrary(sharedLibPath);
      try {
        assert.equal("_oracle_internal_hidden" in api, false);
        assert.equal(api.oracle_optional_missing, undefined);

        // 1. Byte-for-byte ABI layout oracle checks
        const rInfo = api.oracle_layout_rect();
        assert.equal(sizeof(mod.OracleRect), Number(rInfo.size));
        assert.equal(mod.OracleRect.left.offset, Number(rInfo.off0));
        assert.equal(mod.OracleRect.top.offset, Number(rInfo.off1));
        assert.equal(mod.OracleRect.bottom.offset, Number(rInfo.off2));

        const p1Info = api.oracle_layout_packed1();
        assert.equal(sizeof(mod.OraclePacked1), Number(p1Info.size));
        assert.equal(mod.OraclePacked1.tag.offset, Number(p1Info.off0));
        assert.equal(mod.OraclePacked1.value.offset, Number(p1Info.off1));
        assert.equal(mod.OraclePacked1.flags.offset, Number(p1Info.off2));

        const p2Info = api.oracle_layout_packed2();
        assert.equal(sizeof(mod.OraclePacked2), Number(p2Info.size));
        assert.equal(mod.OraclePacked2.tag.offset, Number(p2Info.off0));
        assert.equal(mod.OraclePacked2.value.offset, Number(p2Info.off1));
        assert.equal(mod.OraclePacked2.tail.offset, Number(p2Info.off2));

        const apInfo = api.oracle_layout_attr_packed();
        assert.equal(sizeof(mod.OracleAttrPacked), Number(apInfo.size));
        assert.equal(mod.OracleAttrPacked.kind.offset, Number(apInfo.off0));
        assert.equal(mod.OracleAttrPacked.payload.offset, Number(apInfo.off1));

        const alInfo = api.oracle_layout_aligned16();
        assert.equal(sizeof(mod.OracleAligned16), Number(alInfo.size));
        assert.equal(alignment(mod.OracleAligned16), Number(alInfo.off2));
        assert.equal(mod.OracleAligned16.x.offset, Number(alInfo.off0));
        assert.equal(mod.OracleAligned16.y.offset, Number(alInfo.off1));

        const bfInfo = api.oracle_layout_bitflags();
        assert.equal(sizeof(mod.OracleBitFlags), Number(bfInfo.size));

        const tvInfo = api.oracle_layout_tagged();
        assert.equal(sizeof(mod.OracleTaggedValue), Number(tvInfo.size));
        assert.equal(mod.OracleTaggedValue.tag.offset, Number(tvInfo.off0));

        const nInfo = api.oracle_layout_node();
        assert.equal(sizeof(mod.OracleNode), Number(nInfo.size));
        assert.equal(mod.OracleNode.value.offset, Number(nInfo.off0));
        assert.equal(mod.OracleNode.next.offset, Number(nInfo.off1));

        // Cyclic struct -> ARRAY typedef -> embedding struct
        const nbInfo = api.oracle_layout_node_box();
        assert.equal(sizeof(mod.OracleNodePair), Number(nbInfo.off2));
        assert.equal(sizeof(mod.OracleNodeBox), Number(nbInfo.size));
        assert.equal(mod.OracleNodeBox.pair.offset, Number(nbInfo.off0));
        assert.equal(mod.OracleNodeBox.count.offset, Number(nbInfo.off1));

        const wInfo = api.oracle_layout_writer();
        assert.equal(sizeof(mod.OracleWriter), Number(wInfo.size));
        assert.equal(mod.OracleWriter.version.offset, Number(wInfo.off0));
        assert.equal(mod.OracleWriter.WriteBlock.offset, Number(wInfo.off1));

        const gInfo = api.oracle_layout_grid();
        assert.equal(sizeof(mod.OracleGrid), Number(gInfo.size));
        assert.equal(mod.OracleGrid.cells.offset, Number(gInfo.off0));
        assert.equal(mod.OracleGrid.label.offset, Number(gInfo.off1));

        // Flexible array member struct: sizeof must match C (4, NOT 16!)
        const flexInfo = api.oracle_layout_flex();
        assert.equal(sizeof(mod.OracleFlex), Number(flexInfo.size));
        assert.equal(mod.OracleFlex.len.offset, Number(flexInfo.off0));
        assert.equal(mod.OracleFlex.data.offset, Number(flexInfo.off1));

        // Clang 16+/21 inline unnamed structs + 2D array of unnamed structs
        const uhInfo = api.oracle_layout_unnamed_holder();
        assert.equal(sizeof(mod.OracleUnnamedHolder), Number(uhInfo.size));
        assert.equal(mod.OracleUnnamedHolder.pair.offset, Number(uhInfo.off0));
        assert.equal(mod.OracleUnnamedHolder.grid.offset, Number(uhInfo.off1));

        // 2. Opaque handles roundtrip
        const doc = api.oracle_doc_create(5);
        assert.ok(doc && !doc.isNull);
        assert.equal(api.oracle_doc_page_count(doc), 5);
        const page = api.oracle_doc_load_page(doc, 3);
        assert.ok(page && !page.isNull);
        assert.equal(api.oracle_page_index(page), 3);
        api.oracle_page_close(page);
        api.oracle_doc_close(doc);

        // 3. Struct by value & by pointer
        const rect = new mod.OracleRect({ left: 1, top: 2, right: 5, bottom: 8 });
        assert.equal(api.oracle_rect_area(rect), 24);
        api.oracle_rect_scale(byref(rect), 2);
        assert.equal(rect.right, 10);
        assert.equal(rect.bottom, 16);

        // 4. Bitfields
        const bf = new mod.OracleBitFlags({ mode: 5, level: 9, enabled: 1, code: 77 });
        assert.equal(api.oracle_pack_bitflags(bf), 5 | (9 << 4) | (1 << 8) | (77 << 9));

        // 5. Anonymous union promoted fields
        const tvInt = api.oracle_make_tagged_int(123456);
        assert.equal(tvInt.tag, 1);
        assert.equal(tvInt.as_i32, 123456);
        const tvFloat = api.oracle_make_tagged_float(2.5);
        assert.equal(tvFloat.tag, 2);
        assert.equal(tvFloat.as_f32, 2.5);

        // 6. Cyclic linked list
        const n3 = new mod.OracleNode({ value: 30, next: null });
        const n2 = new mod.OracleNode({ value: 20, next: pointer(n3) });
        const n1 = new mod.OracleNode({ value: 10, next: pointer(n2) });
        assert.equal(api.oracle_sum_list(byref(n1)), 60);

        // 7. Callback stored in struct + non-pointer function typedef parameter
        const chunks: string[] = [];
        const WriteBlockProto = CFUNCTYPE(c_int32, POINTER(mod.struct__OracleWriter), c_void_p, c_ulong);
        const cb = WriteBlockProto((_pThis, pData, size) => {
          const text = string_at(pData, Number(size));
          if (text !== null) chunks.push(text);
          return 1;
        });
        const transformCb = mod.OracleTransformFn((x: number) => x * 3 + 1);
        try {
          const writer = new mod.OracleWriter({ version: 1, WriteBlock: cb });
          const writeOk = api.oracle_invoke_writer(byref(writer), "Hello PDFium!");
          assert.equal(writeOk, 1);
          assert.deepEqual(chunks, ["Hello PDFium!"]);

          assert.equal(api.oracle_apply_fn(transformCb, 10), 31);
        } finally {
          cb.release();
          transformCb.release();
        }

        // 8. 2D fixed array inside struct
        const grid = new mod.OracleGrid();
        grid.cells[0][0] = 1;
        grid.cells[0][1] = 2;
        grid.cells[0][2] = 3;
        grid.cells[1][0] = 4;
        grid.cells[1][1] = 5;
        grid.cells[1][2] = 6;
        assert.equal(api.oracle_grid_sum(byref(grid)), 21);

        // 9. Global variable via in_dll & incomplete extern array via fromAddress
        const beforeCounter = api.oracle_global_counter.value;
        assert.equal(api.oracle_bump_counter(7), beforeCounter + 7);
        assert.equal(api.oracle_global_counter.value, beforeCounter + 7);
        api.oracle_global_counter.value = beforeCounter;
        assert.equal(api.oracle_global_counter.value, beforeCounter);

        assert.equal(api.oracle_extern_table[0], 11);
        assert.equal(api.oracle_extern_table[1], 22);
        assert.equal(api.oracle_extern_table[2], 33);
        assert.equal(api.oracle_extern_table[3], 44);

        // 10. Variadic function
        assert.equal(api.oracle_sum_varargs(4, 10, 20, 30, 40), 100);

        // 11. Async callAsync & Executor .on(executor)
        const executor = new Executor({ name: "oracle-test" });
        try {
          const execApi = api.on(executor);
          assert.equal(execApi.oracle_optional_missing, undefined);
          const asyncDoc = await execApi.oracle_doc_create(9);
          assert.ok(asyncDoc && !asyncDoc.isNull);
          assert.equal(await execApi.oracle_doc_page_count(asyncDoc), 9);
          await execApi.oracle_doc_close(asyncDoc);
        } finally {
          await executor.close();
        }
      } finally {
        api.close();
      }
    });
  }
});
