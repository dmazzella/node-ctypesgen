import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { collectRawMacros, evaluateMacros } from "../../src/clang/macro-parser.ts";
import { parseCliArgs, parseSymbolRuleArg } from "../../src/cli.ts";
import { deriveDtsPath, normalizeOptions } from "../../src/config.ts";
import { generate, parseHeaders } from "../../src/index.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const tscJsPath = path.join(repoRoot, "node_modules", "typescript", "bin", "tsc");

describe("audit regression suite — frontend & macro evaluator", () => {
  it("never discards parenthesized multiplications or unknown expressions as pointer casts", () => {
    const raw = collectRawMacros(
      [
        '# 1 "test.h" 1',
        "#define WIDTH 10",
        "#define HEIGHT 20",
        "#define TOTAL ((WIDTH * HEIGHT) + 1)",
        "#define DIFF ((WIDTH * HEIGHT) - 1)",
        "#define UNEVAL sizeof(int)",
        "#define BROKEN_OFFSET ((UNEVAL) + 16)",
        "#define BROKEN_MINUS ((UNEVAL) - 1)",
        "#define VALID_PTR ((void *)0)",
      ].join("\n"),
    );
    const ev = evaluateMacros(raw);
    assert.equal(ev.get("TOTAL")?.value, 201);
    assert.equal(ev.get("DIFF")?.value, 199);
    assert.equal(ev.has("BROKEN_OFFSET"), false);
    assert.equal(ev.has("BROKEN_MINUS"), false);
    assert.equal(ev.get("VALID_PTR")?.value, 0);
  });

  it("handles unsigned widths, floats, hex floats, MSVC suffixes, short-circuit, string concat, escapes & non-ASCII paths", () => {
    const raw = collectRawMacros(
      [
        '# 1 "/tmp/caf\\303\\251/test.h" 1',
        "#define BIT_NOT_U (~0u)",
        "#define RSHIFT_U ((~0u) >> 1)",
        "#define NEG_U32 (-(uint32_t)1)",
        "#define LSHIFT_U32 (((uint32_t)-1) << 1)",
        "#define ULONG_NEG ((unsigned long)-1)",
        "#define TRAILING_DOT (1. + 2.)",
        "#define HEX_FLT 0x1.5p+3",
        "#define MSVC_I64 9223372036854775807i64",
        "#define MSVC_UI32 0xffffffffui32",
        "#define SC_TERNARY (0 ? (1 / 0) : 42)",
        "#define SC_AND (0 && (1 / 0))",
        "#define SC_OR (1 || UNEVAL_SYM)",
        '#define MAJOR "2"',
        '#define MINOR "5"',
        '#define VER MAJOR "." MINOR',
        '#define ANSI_ESC "\\e[31m"',
        "#define FLOAT_CAST ((int)3.7)",
        "#define BOOL_CAST ((bool)5)",
        "#define STALE 123",
        "#define STALE",
        "#define STALE2 456",
        "#define STALE2(x) (x)",
        '#line 100 "alt.h"',
        "#define AFTER_LINE 77",
      ].join("\n"),
    );

    assert.equal(raw.get("BIT_NOT_U")?.file, "/tmp/café/test.h");
    assert.equal(raw.has("STALE"), false);
    assert.equal(raw.has("STALE2"), false);
    assert.equal(raw.get("AFTER_LINE")?.file, "alt.h");

    const ev = evaluateMacros(raw, new Map(), {
      longBits: 64,
      knownTypedefs: new Map([["FPDF_DWORD", { kind: "int", bits: 32, signed: false }]]),
    });
    assert.equal(ev.get("BIT_NOT_U")?.value, 0xffffffff);
    assert.equal(ev.get("RSHIFT_U")?.value, 0x7fffffff);
    assert.equal(ev.get("NEG_U32")?.value, 0xffffffff);
    assert.equal(ev.get("LSHIFT_U32")?.value, 0xfffffffe);
    assert.equal(ev.get("ULONG_NEG")?.value, 0xffffffffffffffffn);
    assert.equal(ev.get("TRAILING_DOT")?.value, 3);
    assert.equal(ev.get("HEX_FLT")?.value, 10.5);
    assert.equal(ev.get("MSVC_I64")?.value, 9223372036854775807n);
    assert.equal(ev.get("MSVC_UI32")?.value, 0xffffffff);
    assert.equal(ev.get("SC_TERNARY")?.value, 42);
    assert.equal(ev.get("SC_AND")?.value, 0);
    assert.equal(ev.get("SC_OR")?.value, 1);
    assert.equal(ev.get("VER")?.value, "2.5");
    assert.equal(ev.get("ANSI_ESC")?.value, "\x1b[31m");
    assert.equal(ev.get("FLOAT_CAST")?.value, 3);
    assert.equal(ev.get("BOOL_CAST")?.value, true);
    assert.equal(ev.get("AFTER_LINE")?.value, 77);
  });

  it("evaluates typedef casts like (FPDF_DWORD)-1 using resolved AST typedefs", () => {
    const res = generate({
      libraryName: "casttd",
      source: `
        #include <stdint.h>
        typedef uint32_t MY_DWORD;
        #define INVALID_DWORD ((MY_DWORD)-1)
      `,
    });
    assert.equal(res.plan.macros.find((m) => m.name === "INVALID_DWORD")?.value, 0xffffffff);
  });

  it("extracts Doxygen \\c/\\p args, @retval codes, preserves *ptr, and escapes broken @tags", () => {
    const res = generate({
      libraryName: "docfix",
      source: `
        /**
         * Processes \\c foo and *ptr safely.
         * @param buf Buffer to fill.
         * @retval 0 Success
         * @retval -1 Failure
         */
        int do_work(void *buf);
      `,
      macros: false,
      comments: true,
    });
    const dts = res.dts!;
    assert.ok(dts.includes("`foo`"), "Inline \\c arg must be preserved");
    assert.ok(dts.includes("*ptr"), "Content `*` must not be stripped");
    assert.ok(dts.includes("`0` — Success"), "@retval code 0 must be preserved");
    assert.ok(dts.includes("`-1` — Failure"), "@retval code -1 must be preserved");
    // No blank line between `*/` and member declaration
    assert.ok(!dts.includes("*/\n\n  readonly do_work"), "formatJsDoc must not add extra trailing blank line");
  });

  it("handles forward-declared & nested #pragma pack(N) without misattributing to enclosing unpacked struct", () => {
    const { ir } = parseHeaders({
      libraryName: "packfix",
      source: `
        struct FwdPacked;
        #pragma pack(push, 1)
        struct FwdPacked {
          char a;
          int b;
        };
        #pragma pack(pop)

        struct OuterUnpacked {
          int x;
          #pragma pack(push, 1)
          struct InnerPacked {
            char c;
            int d;
          } inner;
          #pragma pack(pop)
        };
      `,
      macros: false,
    });

    assert.equal(ir.records.get("struct_FwdPacked")?.pack, 1);
    assert.equal(ir.records.get("struct_OuterUnpacked")?.pack, undefined);
    assert.equal(ir.records.get("struct_InnerPacked")?.pack, 1);
  });
});

describe("audit regression suite — IR, declarators, lowering & dependency graph", () => {
  it("tracks expansionLoc across macro-expanded declarations in secondary vs primary headers", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ctypesgen-delta-"));
    try {
      const commonH = path.join(tmp, "common.h");
      const entryH = path.join(tmp, "entry.h");
      fs.writeFileSync(
        commonH,
        `
        #define API_EXPORT
        #define DECLARE_API(nm) API_EXPORT void nm(void)
        API_EXPORT void common_only_fn(void);
        `,
        "utf8",
      );
      fs.writeFileSync(
        entryH,
        `
        #include "common.h"
        DECLARE_API(entry_macro_fn);
        API_EXPORT void entry_after_macro_fn(void);
        void entry_plain_fn(void);
        `,
        "utf8",
      );

      const res = generate({
        libraryName: "delta",
        headers: [entryH],
        includeDirs: [tmp],
        macros: false,
      });
      const fnNames = new Set(res.plan.functions.map((f) => f.name));
      assert.equal(fnNames.has("entry_macro_fn"), true);
      assert.equal(fnNames.has("entry_after_macro_fn"), true);
      assert.equal(fnNames.has("entry_plain_fn"), true);
      assert.equal(fnNames.has("common_only_fn"), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("parses complex C declarators (signal, fn returning ptr-to-array, 2D array of fn ptrs, _Atomic, calling conv)", () => {
    const { ir } = parseHeaders({
      libraryName: "complex",
      source: `
        #include <stdint.h>
        void (*my_signal(int sig, void (*handler)(int)))(int);
        int (*get_arr(int x))[4];
        typedef struct {
          int (*ptr_to_2d)[2][3];
          void (*handlers[2][3])(int);
          _Atomic(int64_t) atomic_i64;
          _Atomic(double) atomic_dbl;
          intmax_t imax;
          char bit_c : 3;
        } ComplexHolder;
        typedef void MyVoid;
        void take_my_void(MyVoid *p);
      `,
      macros: false,
    });

    const sigFn = ir.functions.get("my_signal");
    assert.ok(sigFn, "signal-style function returning function pointer must be lowered");
    assert.equal(sigFn.params.length, 2);
    assert.equal(sigFn.returnType.kind, "function");
    assert.equal(sigFn.returnType.isPointer, true);

    const arrFn = ir.functions.get("get_arr");
    assert.ok(arrFn, "function returning pointer-to-array must be lowered");
    assert.equal(arrFn.returnType.kind, "pointer");
    assert.equal(arrFn.returnType.pointee.kind, "array");

    const holder = ir.records.get("ComplexHolder")!;
    const fieldMap = new Map(holder.fields.map((f) => [f.name, f]));
    assert.deepEqual(fieldMap.get("atomic_i64")?.type, { kind: "scalar", ctype: "c_int64" });
    assert.deepEqual(fieldMap.get("atomic_dbl")?.type, { kind: "scalar", ctype: "c_double" });
    assert.deepEqual(fieldMap.get("imax")?.type, { kind: "scalar", ctype: "c_int64" });
    assert.deepEqual(fieldMap.get("bit_c")?.type, { kind: "scalar", ctype: "c_int8" });

    // handlers[2][3] must be ARRAY(ARRAY(CFUNCTYPE, 3), 2)
    const hType = fieldMap.get("handlers")!.type;
    assert.equal(hType.kind, "array");
    assert.equal(hType.length, 2);
    assert.equal(hType.element.kind, "array");
    assert.equal(hType.element.length, 3);
    assert.equal(hType.element.element.kind, "function");

    // typedef void MyVoid; MyVoid * -> emits c_void_p (NOT POINTER(MyVoid))
    const gen = generate({
      libraryName: "myvoid",
      source: `typedef void MyVoid; void take_my_void(MyVoid *p);`,
      macros: false,
    });
    assert.ok(gen.js?.includes("[c_void_p]"), "MyVoid* must emit c_void_p, not POINTER(MyVoid)");
  });

  it("handles struct Context; typedef struct Context *Context; and typedef struct { int x; } A, B; and negative 64-bit enums", () => {
    const res = generate({
      libraryName: "edge",
      source: `
        struct Context;
        typedef struct Context *Context;
        void destroy_ctx(Context ctx);

        struct SameTag { int x; };
        typedef int SameTag;
        void take_int_tag(SameTag n);

        typedef struct { int x; } AnonA, AnonB;
        void take_anons(AnonA a, AnonB b);

        enum Neg64 { N64_LO = -2147483649LL, N64_HI = 1 };
        enum Mixed64 { MIX_NEG = -1, MIX_HIGH = 0x80000000LL };
        enum SecretEnum { SECRET_VAL = 99 };

        typedef uint32_t HiddenFlags;
        void use_flags(HiddenFlags f);

        struct EmptyComplete {};
        struct ForwardOpaque;
        void use_empty(struct EmptyComplete *a, struct ForwardOpaque *b);
      `,
      defines: [],
      macros: false,
      clangArgs: ["-include", "stdint.h"],
      symbolRules: [
        { action: "never", pattern: "^SecretEnum$", kind: "enum" },
        { action: "never", pattern: "^HiddenFlags$", kind: "typedef" },
      ],
    });

    const js = res.js!;
    assert.ok(js.includes("export class struct_Context extends Structure"));
    assert.ok(js.includes("export const Context = POINTER(struct_Context);"));
    assert.ok(js.includes("export const SameTag = c_int32;"));
    assert.ok(js.includes("export class AnonA extends Structure"));
    assert.ok(js.includes("export const AnonB = AnonA;"));
    assert.ok(js.includes("export const enum_Neg64 = c_int64;"));
    assert.ok(js.includes("export const enum_Mixed64 = c_int64;"));
    assert.ok(!js.includes("SECRET_VAL"), "Constants of a never-excluded enum must NOT be emitted");
    assert.ok(js.includes('bindFunction(lib, "use_flags", c_void, [c_uint32])') || js.includes('"use_flags", c_void, [c_uint32]'), "Excluded typedef must desugar to c_uint32, not c_void_p");
    assert.ok(js.includes("static _fields_ = [];"), "Complete empty struct must emit static _fields_ = []");
    assert.ok(js.includes("static _abstract_ = true;"), "Opaque forward struct must emit static _abstract_ = true");
  });

  it("handles LinkageSpecDecl (extern \"C\") and never leaks <built-in> macros under allHeaders: true", () => {
    const res = generate({
      libraryName: "externc",
      clangArgs: ["-x", "c++"],
      allHeaders: true,
      source: `
        #define USER_CONST 123
        extern "C" {
          int cpp_exported_fn(int a);
        }
      `,
    });
    assert.equal(res.plan.functions.some((f) => f.name === "cpp_exported_fn"), true);
    assert.equal(res.plan.macros.some((m) => m.name === "USER_CONST"), true);
    assert.equal(res.plan.macros.some((m) => m.name === "__clang__"), false);
    assert.equal(res.plan.macros.some((m) => m.name === "__GNUC__"), false);
  });

  it("preserves explicit cdecl abi on WinDLL / stdcall libraries and forces variadic to cdecl", () => {
    const res = generate({
      libraryName: "winapi",
      callingConv: "stdcall",
      source: `
        int normal_fn(int a);
        int variadic_fn(const char *fmt, ...);
      `,
      macros: false,
    });
    assert.ok(res.js?.includes('"normal_fn", c_int32, [c_int32], { abi: "stdcall" }'));
    assert.ok(res.js?.includes('"variadic_fn", c_int32, [c_char_p], { abi: "cdecl" }'));
  });
});

describe("audit regression suite — emitter collision safety, TS strictness & CLI/config", () => {
  it("compiles cleanly under tsc --strict --noUnusedLocals even with hostile C identifier collisions", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ctypesgen-hostile-"));
    try {
      const tsOut = path.join(tmp, "hostile.ts");
      const jsOut = path.join(tmp, "hostile.js");
      const source = `
        typedef unsigned char boolean;
        typedef struct { int id; } object;
        typedef struct { int code; } Object;
        typedef int Error;
        typedef int Set;
        typedef struct { int s; } Structure;
        typedef int POINTER;
        typedef enum { class = 1, class_ = 2 } Mode;
        #define Mode 99
        #define CDLL 42
        struct tm_like { int sec; long gmtoff; };
        void register_localtime(struct tm_like *(*fn)(const long *));
        int mylog(const char *args, ...);
        void take_hostile(boolean b, object o, Object O, Error e, Set s, Structure st, POINTER p);
      `;
      const banner = "Line 1 of banner\nLine 2 of banner";
      const tsRes = generate({ libraryName: "hostile", source, format: "ts", outFile: tsOut, banner });
      const jsRes = generate({ libraryName: "hostile", source, format: "js", outFile: jsOut, banner });
      assert.ok(!tsRes.ts!.includes("\n,\n"), "LIBRARY_SPEC must not emit an orphan comma line");
      assert.ok(!jsRes.js!.includes("\n,\n"), "LIBRARY_SPEC must not emit an orphan comma line");

      fs.symlinkSync(path.join(repoRoot, "node_modules"), path.join(tmp, "node_modules"), "junction");
      fs.writeFileSync(path.join(tmp, "package.json"), JSON.stringify({ type: "module" }), "utf8");

      const tsconfig = path.join(tmp, "tsconfig.json");
      fs.writeFileSync(
        tsconfig,
        JSON.stringify({
          compilerOptions: {
            target: "ES2024",
            module: "NodeNext",
            moduleResolution: "NodeNext",
            strict: true,
            noUnusedLocals: true,
            noUnusedParameters: true,
            noEmit: true,
            erasableSyntaxOnly: true,
            verbatimModuleSyntax: true,
            skipLibCheck: true,
            types: ["node"],
          },
          include: ["./hostile.ts"],
        }),
        "utf8",
      );

      execFileSync(process.execPath, [tscJsPath, "-p", tsconfig, "--noEmit"], {
        cwd: tmp,
        stdio: "pipe",
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("derives .d.mts / .d.cts / safe .d.ts paths and validates config/CLI options cleanly", () => {
    assert.equal(deriveDtsPath("raw.js"), "raw.d.ts");
    assert.equal(deriveDtsPath("raw.mjs"), "raw.d.mts");
    assert.equal(deriveDtsPath("raw.cjs"), "raw.d.cts");
    assert.equal(deriveDtsPath("bindings"), "bindings.d.ts");

    // Stateful /g flag stripped from RegExp
    const norm = normalizeOptions({
      libraryName: "x",
      source: "int a(void);",
      symbolRules: [{ action: "never", pattern: /^a$/g }],
    });
    assert.equal(norm.symbolRules[0].pattern.flags.includes("g"), false);

    // CLI `--flag=value` and `--config` relative path separation
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ctypesgen-clipaths-"));
    try {
      const cfgDir = path.join(tmp, "configs");
      const incDir = path.join(tmp, "inc");
      fs.mkdirSync(cfgDir);
      fs.mkdirSync(incDir);
      fs.writeFileSync(path.join(incDir, "a.h"), "int f(void);", "utf8");
      const cfgPath = path.join(cfgDir, "cfg.json");
      fs.writeFileSync(cfgPath, JSON.stringify({ libraryName: "demo", embedPreamble: false }), "utf8");

      const parsed = parseCliArgs(
        ["--config=configs/cfg.json", "--embed-preamble", "--format=ts", "-I", "./inc", "-o", "./out/raw.ts", "./inc/a.h"],
        tmp,
      );
      assert.equal(parsed.options.embedPreamble, true);
      assert.equal(parsed.options.outFile, path.join(tmp, "out", "raw.ts"));
      assert.equal(parsed.options.includeDirs?.[0], path.join(tmp, "inc"));
      assert.equal(parsed.options.headers?.[0], path.join(tmp, "inc", "a.h"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }

    assert.throws(() => parseSymbolRuleArg("never:^foo:func"), /Invalid --symbol-rule kind/);
    assert.throws(() => parseSymbolRuleArg("never::function"), /empty regex pattern/);
    assert.throws(() => parseCliArgs(["-l", "x", "--type-override", "FOO=", "a.h"]), /Invalid --type-override/);
    assert.throws(() => parseCliArgs(["-l", "x", "--out-dts", "a.d.ts", "a.h"]), /--out-dts requires/);
  });
});
