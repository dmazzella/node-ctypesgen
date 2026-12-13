import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { generate, parseHeaders } from "../../src/index.ts";

describe("Clang AST lowering & type parser", () => {
  it("preserves portable C scalar types (c_long, c_ulong, c_size_t, c_wchar)", () => {
    const source = `
      #include <stddef.h>
      #include <stdint.h>
      #include <stdbool.h>
      typedef struct {
        long l;
        unsigned long ul;
        size_t sz;
        wchar_t wc;
        bool flag;
        int16_t i16;
        uint64_t u64;
      } PortableTypes;
      size_t compute_len(const char *s, long n);
    `;
    const { ir } = parseHeaders({ libraryName: "portable", source, macros: false });
    const rec = ir.records.get("PortableTypes");
    assert.ok(rec, "PortableTypes record should exist");
    const byName = new Map(rec.fields.map((f) => [f.name, f.type]));
    assert.deepEqual(byName.get("l"), { kind: "scalar", ctype: "c_long" });
    assert.deepEqual(byName.get("ul"), { kind: "scalar", ctype: "c_ulong" });
    assert.deepEqual(byName.get("sz"), { kind: "scalar", ctype: "c_size_t" });
    assert.deepEqual(byName.get("wc"), { kind: "scalar", ctype: "c_wchar" });
    assert.deepEqual(byName.get("flag"), { kind: "scalar", ctype: "c_bool" });
    assert.deepEqual(byName.get("i16"), { kind: "scalar", ctype: "c_int16" });
    assert.deepEqual(byName.get("u64"), { kind: "scalar", ctype: "c_uint64" });

    const fn = ir.functions.get("compute_len");
    assert.ok(fn);
    assert.deepEqual(fn.returnType, { kind: "scalar", ctype: "c_size_t" });
    assert.deepEqual(fn.params[0], { name: "s", type: { kind: "scalar", ctype: "c_char_p" } });
    assert.deepEqual(fn.params[1], { name: "n", type: { kind: "scalar", ctype: "c_long" } });
  });

  it("respects stringPointerMode: string | const-string | pointer", () => {
    const source = `
      void take_strings(const char *ro, char *rw);
    `;
    const modeString = parseHeaders({ libraryName: "s", source, stringPointerMode: "string", macros: false });
    assert.deepEqual(modeString.ir.functions.get("take_strings")?.params[0].type, { kind: "scalar", ctype: "c_char_p" });
    assert.deepEqual(modeString.ir.functions.get("take_strings")?.params[1].type, { kind: "scalar", ctype: "c_char_p" });

    const modeConst = parseHeaders({ libraryName: "s", source, stringPointerMode: "const-string", macros: false });
    assert.deepEqual(modeConst.ir.functions.get("take_strings")?.params[0].type, { kind: "scalar", ctype: "c_char_p" });
    assert.deepEqual(modeConst.ir.functions.get("take_strings")?.params[1].type, {
      kind: "pointer",
      pointee: { kind: "scalar", ctype: "c_char" },
      isConst: false,
    });

    const modePtr = parseHeaders({ libraryName: "s", source, stringPointerMode: "pointer", macros: false });
    assert.deepEqual(modePtr.ir.functions.get("take_strings")?.params[0].type, {
      kind: "pointer",
      pointee: { kind: "scalar", ctype: "c_char" },
      isConst: true,
    });
  });

  it("extracts #pragma pack(1/2/4), __attribute__((packed)), __attribute__((aligned(16))), bitfields, and _anonymous_", () => {
    const source = `
      #pragma pack(push, 1)
      typedef struct {
        char tag;
        int value;
      } PackedOne;
      #pragma pack(pop)

      #pragma pack(push, 2)
      struct PackedTwo {
        char a;
        int b;
      };
      #pragma pack(pop)

      struct __attribute__((packed)) AttrPacked {
        char c;
        double d;
      };

      struct __attribute__((aligned(16))) AlignedStruct {
        int x;
      };

      typedef struct {
        unsigned int a : 3;
        unsigned int b : 5;
        unsigned int : 0;
        unsigned int c : 8;
      } BitfieldStruct;

      typedef struct {
        int tag;
        union {
          int as_int;
          float as_float;
        };
      } AnonUnionStruct;
    `;
    const { ir } = parseHeaders({ libraryName: "layout", source, macros: false });

    assert.equal(ir.records.get("PackedOne")?.pack, 1);
    assert.equal(ir.records.get("struct_PackedTwo")?.pack, 2);
    assert.equal(ir.records.get("struct_AttrPacked")?.pack, 1);
    assert.equal(ir.records.get("struct_AlignedStruct")?.align, 16);

    const bf = ir.records.get("BitfieldStruct");
    assert.ok(bf);
    assert.deepEqual(
      bf.fields.map((f) => [f.name, f.bitWidth]),
      [
        ["a", 3],
        ["b", 5],
        ["c", 8],
      ],
    );
    assert.ok(ir.diagnostics.some((d) => d.includes("zero-width alignment bitfield")));

    const au = ir.records.get("AnonUnionStruct");
    assert.ok(au);
    assert.equal(au.anonymousFields.length, 1);
    assert.equal(au.fields[1].isAnonymous, true);
  });

  it("extracts Doxygen comments, variadic functions, function pointer structs, and typeOverrides", () => {
    const source = `
      typedef void *custom_handle_t;
      /**
       * Format a message into buffer.
       * @param buf Destination buffer.
       * @param fmt Format string.
       * @return Number of bytes written.
       */
      int my_printf(char *buf, const char *fmt, ...);

      /** Callback container. */
      typedef struct _Writer {
        int version;
        int (*write_cb)(struct _Writer *self, const void *data, unsigned long size);
      } Writer;

      void use_custom(custom_handle_t h);
    `;
    const res = generate({
      libraryName: "docs",
      source,
      macros: false,
      comments: true,
      typeOverrides: { custom_handle_t: "c_void_p" },
    });

    const fn = res.ir.functions.get("my_printf");
    assert.ok(fn);
    assert.equal(fn.variadic, true);
    assert.ok(fn.comment?.summary.includes("Format a message"));
    assert.equal(fn.comment?.params.get("buf"), "Destination buffer.");
    assert.equal(fn.comment?.returns, "Number of bytes written.");

    assert.ok(res.plan.deferredRecords.has("struct__Writer"), "Self-referential callback struct should be deferred");
    assert.ok(res.js?.includes("struct__Writer._fields_ = ["));
    assert.ok(res.js?.includes("export const Writer = struct__Writer;"));
    assert.ok(res.js?.includes("CFUNCTYPE(c_int32, POINTER(struct__Writer), c_void_p, c_ulong)"));
    assert.ok(res.dts?.includes("@param buf Destination buffer."));
    assert.ok(res.dts?.includes("...args: unknown[]"));
  });
});
