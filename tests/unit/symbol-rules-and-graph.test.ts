import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { generate } from "../../src/index.ts";

describe("symbol rules & dependency graph", () => {
  it("pulls in transitive types from secondary headers while honoring always/if_needed/never/optional rules", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ctypesgen-rules-"));
    try {
      const typesHeader = path.join(tmp, "types.h");
      const mainHeader = path.join(tmp, "main.h");

      fs.writeFileSync(
        typesHeader,
        `
          typedef struct { int x; int y; } UsedPoint;
          typedef struct { double unused; } UnusedPoint;
          typedef enum { ERR_OK = 0, ERR_FAIL = 1 } UsedErr;
          typedef enum { UNUSED_A = 10 } UnusedEnum;
          void secondary_fn(void);
        `,
        "utf8",
      );

      fs.writeFileSync(
        mainHeader,
        `
          #include "types.h"
          typedef struct _OpaqueHandle *OpaqueHandle;
          UsedErr public_api(OpaqueHandle h, const UsedPoint *pt);
          void internal_secret(void);
          int optional_xfa_init(OpaqueHandle h);
        `,
        "utf8",
      );

      const res = generate({
        libraryName: "mytest",
        headers: [mainHeader],
        includeDirs: [tmp],
        macros: false,
        symbolRules: [
          { action: "never", pattern: "^internal_" },
          { action: "optional", pattern: "^optional_xfa_", kind: "function" },
        ],
      });

      const declNames = new Set(res.plan.orderedDecls.map((d) => d.name));
      assert.ok(declNames.has("UsedPoint"), "Transitive struct from secondary header must be included");
      assert.ok(!declNames.has("UnusedPoint"), "Unreferenced struct from secondary header must be excluded");
      assert.ok(declNames.has("UsedErr"), "Transitive enum must be included");
      assert.ok(!declNames.has("UnusedEnum"), "Unreferenced secondary enum must be excluded");
      assert.ok(declNames.has("OpaqueHandle"));
      assert.ok(declNames.has("struct__OpaqueHandle"));

      const fnNames = new Map(res.plan.functions.map((f) => [f.name, f]));
      assert.equal(fnNames.has("public_api"), true);
      assert.equal(fnNames.get("public_api")?.optional, false);
      assert.equal(fnNames.has("optional_xfa_init"), true);
      assert.equal(fnNames.get("optional_xfa_init")?.optional, true);
      assert.equal(fnNames.has("internal_secret"), false);
      assert.equal(fnNames.has("secondary_fn"), false);

      assert.ok(res.dts?.includes("readonly optional_xfa_init: BoundFFIFunction<"));
      assert.ok(res.dts?.includes("| undefined;"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("breaks mutual pointer cycles and preserves by-value ordering among deferred records", () => {
    const source = `
      typedef struct NodeA *NodeAPtr;
      struct NodeB;
      struct NodeA {
        int a;
        struct NodeB *b;
      };
      struct NodeB {
        int b;
        NodeAPtr a;
      };
      struct Wrapper {
        struct NodeA embedded;
      };
      void inspect(struct Wrapper *w);
    `;
    const res = generate({ libraryName: "cycles", source, macros: false });
    assert.ok(res.plan.deferredRecords.has("struct_NodeA"));
    assert.ok(res.plan.deferredRecords.has("struct_NodeB"));
    assert.ok(res.plan.deferredRecords.has("struct_Wrapper"), "By-value embedder of deferred record must also defer");

    const js = res.js!;
    const idxShellA = js.indexOf("export class struct_NodeA extends Structure {}");
    const idxShellB = js.indexOf("export class struct_NodeB extends Structure {}");
    const idxTd = js.indexOf("export const NodeAPtr = POINTER(struct_NodeA);");
    const idxFieldsA = js.indexOf("struct_NodeA._fields_ = [");
    const idxFieldsW = js.indexOf("struct_Wrapper._fields_ = [");

    assert.ok(idxShellA >= 0 && idxShellB >= 0 && idxTd > idxShellA);
    assert.ok(idxFieldsA > idxTd, "Deferred _fields_ must appear after pointer typedef");
    assert.ok(idxFieldsW > idxFieldsA, "Wrapper._fields_ must appear after embedded NodeA._fields_");
  });

  it("handles references to never-excluded records with diagnostic and c_void_p fallback", () => {
    const source = `
      struct Secret { int x; };
      void take_secret(struct Secret *s);
    `;
    const res = generate({
      libraryName: "secret",
      source,
      macros: false,
      symbolRules: [{ action: "never", pattern: "Secret" }],
    });
    assert.ok(res.diagnostics.some((d) => d.includes("excluded record")));
    assert.ok(res.js?.includes("[c_void_p]"));
  });
});
