import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { collectRawMacros, evaluateMacros } from "../../src/clang/macro-parser.ts";

describe("macro-parser", () => {
  it("parses linemarkers, system header flags, and #undef", () => {
    const preprocessed = [
      '# 1 "/usr/include/sys.h" 1 3 4',
      "#define SYS_CONST 999",
      '# 1 "/project/include/api.h" 1',
      "#define API_VERSION 2",
      "#define TEMP_FLAG 1",
      "#undef TEMP_FLAG",
      "#define FUNC_LIKE(x) ((x) + 1)",
      "#define EMPTY_GUARD",
    ].join("\n");

    const raw = collectRawMacros(preprocessed);
    assert.equal(raw.get("SYS_CONST")?.isSystemHeader, true);
    assert.equal(raw.get("API_VERSION")?.isSystemHeader, false);
    assert.equal(raw.get("API_VERSION")?.file, "/project/include/api.h");
    assert.equal(raw.has("TEMP_FLAG"), false);
    assert.equal(raw.has("FUNC_LIKE"), false);
    assert.equal(raw.has("EMPTY_GUARD"), false);
  });

  it("evaluates integer literals, suffixes, floats, chars, strings and expressions", () => {
    const preprocessed = [
      '# 1 "test.h" 1',
      "#define DEC_VAL 42",
      "#define HEX_VAL 0xFFu",
      "#define BIN_VAL 0b101010",
      "#define OCT_VAL 0755",
      "#define NEG_VAL (-10)",
      "#define SHIFT_MASK (1u << 8) | (1u << 2)",
      "#define TERNARY_VAL (DEC_VAL > 10 ? 100 : 200)",
      "#define CAST_U32 ((uint32_t)-1)",
      "#define CAST_I8 ((int8_t)0xFF)",
      "#define FLOAT_VAL 3.5f",
      "#define SCI_VAL 1.25e-2",
      "#define CHAR_A 'A'",
      "#define CHAR_NL '\\n'",
      "#define FOURCC 'ABCD'",
      '#define STR_CONCAT "hello " "world"',
      '#define WIDE_STR L"wide\\tstr"',
      "#define BIG_U64 0x20000000000000ULL",
      "#define FROM_ENUM (MY_ENUM_VAL + 5)",
      "#define REF_CHAIN (DEC_VAL * 2 + HEX_VAL)",
      "#define CYCLE_A CYCLE_B",
      "#define CYCLE_B CYCLE_A",
      "#define UNEVALUABLE sizeof(int)",
    ].join("\n");

    const raw = collectRawMacros(preprocessed);
    const evaluated = evaluateMacros(raw, new Map([["MY_ENUM_VAL", 10n]]));

    assert.equal(evaluated.get("DEC_VAL")?.value, 42);
    assert.equal(evaluated.get("HEX_VAL")?.value, 255);
    assert.equal(evaluated.get("BIN_VAL")?.value, 42);
    assert.equal(evaluated.get("OCT_VAL")?.value, 0o755);
    assert.equal(evaluated.get("NEG_VAL")?.value, -10);
    assert.equal(evaluated.get("SHIFT_MASK")?.value, (1 << 8) | (1 << 2));
    assert.equal(evaluated.get("TERNARY_VAL")?.value, 100);
    assert.equal(evaluated.get("CAST_U32")?.value, 0xffffffff);
    assert.equal(evaluated.get("CAST_I8")?.value, -1);
    assert.equal(evaluated.get("FLOAT_VAL")?.value, 3.5);
    assert.equal(evaluated.get("SCI_VAL")?.value, 0.0125);
    assert.equal(evaluated.get("CHAR_A")?.value, 65);
    assert.equal(evaluated.get("CHAR_NL")?.value, 10);
    assert.equal(evaluated.get("FOURCC")?.value, 0x41424344);
    assert.equal(evaluated.get("STR_CONCAT")?.value, "hello world");
    assert.equal(evaluated.get("WIDE_STR")?.value, "wide\tstr");
    assert.equal(evaluated.get("BIG_U64")?.value, 0x20000000000000n);
    assert.equal(evaluated.get("FROM_ENUM")?.value, 15);
    assert.equal(evaluated.get("REF_CHAIN")?.value, 42 * 2 + 255);
    assert.equal(evaluated.has("CYCLE_A"), false);
    assert.equal(evaluated.has("CYCLE_B"), false);
    assert.equal(evaluated.has("UNEVALUABLE"), false);
  });
});
