# `@node-ctypes/ctypesgen`

[![npm version](https://img.shields.io/npm/v/@node-ctypes/ctypesgen.svg)](https://www.npmjs.com/package/@node-ctypes/ctypesgen)
[![npm downloads](https://img.shields.io/npm/dm/@node-ctypes/ctypesgen.svg)](https://www.npmjs.com/package/@node-ctypes/ctypesgen)
[![CI](https://github.com/dmazzella/node-ctypesgen/actions/workflows/ci.yml/badge.svg)](https://github.com/dmazzella/node-ctypesgen/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

Clang-AST-based C header binding generator for [`node-ctypes`](https://github.com/dmazzella/node-ctypes), inspired by [`pypdfium2-team/ctypesgen`](https://github.com/pypdfium2-team/ctypesgen).

Generates clean, zero-boilerplate ESM JavaScript (`raw.js` + `raw.d.ts`) or single-file strict TypeScript (`raw.ts`) bindings directly from real C headers using Clang's JSON AST and preprocessor output.

## Highlights

- **Real Clang Frontend**: Parses full C99/C11/GNU/MSVC headers via `clang -Xclang -ast-dump=json` + `-E -dD` — no fragile regex C parser.
- **Dual Output Formats**:
  - `--format js` (default): emits ESM `raw.js` + strict `raw.d.ts`.
  - `--format ts`: emits a single strict `raw.ts` compatible with Node.js native type stripping (`erasableSyntaxOnly`, `verbatimModuleSyntax`).
- **ABI-Exact Layouts**: Preserves `#pragma pack(N)`, `__attribute__((packed))`, `__attribute__((aligned(N)))`, bitfields, C11 anonymous structs/unions (`_anonymous_`), multi-dimensional arrays, and portable types (`c_long`, `c_ulong`, `c_size_t`, `c_ssize_t`, `c_wchar`).
- **Nominal Opaque Handles**: Opaque pointer typedefs (e.g. `FPDF_DOCUMENT`, `FPDF_PAGE`) get distinct nominal TypeScript brands so mixing handles fails at compile time.
- **Cycle-Safe Dependency Graph**: Automatically computes transitive closure across included headers, sorts declarations topologically, and defers `_fields_` for self-referential and mutually recursive structs (e.g. `FPDF_FILEWRITE`, `FPDF_FORMFILLINFO`).
- **Ordered Symbol Rules**: Full `always | if_needed | never | optional` filtering (with optional symbol-kind scope), enabling optional feature builds (e.g. PDFium XFA/V8) without failing on missing exports.
- **Safe Pure-TS Macro Evaluator**: Evaluates `#define` numeric, hex, binary, octal, char/fourcc, float, string, cast, shift, bitmask, and ternary constants with `BigInt` precision — zero `eval()`.
- **Doxygen → JSDoc**: Preserves C doc comments (`@param`, `@return`, `@deprecated`) into generated `.js`, `.d.ts`, and `.ts`.
- **First-Class `Executor` & Mirror Mode Support**: Every bound function exposes `.callAsync(...)` and `.callOn(executor, ...)`, plus `bindings.on(executor)` for dedicated-thread async calls (`PDFium`, thread-affine C APIs). Fully tested under Electron mirror mode (`NODE_CTYPES_NO_EXTERNAL_BUFFERS=1`).
- **Zero Runtime Dependencies**: Generated files with the default embedded preamble depend only on `node-ctypes` and Node.js built-ins.

## Requirements

- **Node.js** `>= 24.0.0`
- **Clang** on `PATH` (or via `--clang <path>` / `CLANG` environment variable)
- **`node-ctypes`** `>= 2.18.0` at runtime

## Installation

```bash
npm install --save-dev @node-ctypes/ctypesgen
npm install node-ctypes
```

## Quick Start

### CLI

Generate ESM `raw.js` + `raw.d.ts`:

```bash
npx ctypesgen \
  -l pdfium \
  -I ./pdfium/include \
  --lib-env PDFIUM_LIB_PATH \
  --symbol-rule "optional:^FPDF_.*(XFA|V8):function" \
  -o ./src/raw.js \
  ./pdfium/include/fpdfview.h \
  ./pdfium/include/fpdf_save.h
```

Generate a single strict TypeScript file `raw.ts`:

```bash
npx ctypesgen -l mylib --format ts -o ./src/raw.ts ./include/mylib.h
```

### Programmatic API

```ts
import { generate } from "@node-ctypes/ctypesgen";

const result = generate({
  libraryName: "mylib",
  headers: ["./include/mylib.h"],
  includeDirs: ["./include"],
  format: "js",
  outFile: "./src/raw.js",
  libraryEnvVar: "MYLIB_PATH",
  symbolRules: [
    { action: "never", pattern: "^_internal_" },
    { action: "optional", pattern: "^mylib_ext_", kind: "function" },
  ],
});

console.log("Generated:", result.writtenFiles);
```

### Using Generated Bindings

```ts
import { Executor, byref } from "node-ctypes";
import { loadLibrary, FS_MATRIX, FPDF_ANNOT } from "./raw.js";

const raw = loadLibrary(); // searches PDFIUM_LIB_PATH, runtimeLibdirs, find_library(), OS loader
const executor = new Executor({ name: "pdfium" });
const pdfium = raw.on(executor);

await pdfium.FPDF_InitLibrary();
const doc = await pdfium.FPDF_LoadDocument("document.pdf", null);
const pageCount = await pdfium.FPDF_GetPageCount(doc);
await pdfium.FPDF_CloseDocument(doc);
await pdfium.FPDF_DestroyLibrary();

await executor.close();
raw.close();
```

## Guides

- [Getting Started](https://github.com/dmazzella/node-ctypesgen/blob/main/guides/getting-started.md) — installation, first binding, JS vs TS output
- [CLI & Configuration Reference](https://github.com/dmazzella/node-ctypesgen/blob/main/guides/cli-and-config.md) — every CLI flag and JSON config option
- [Symbol Rules & Multi-Header Filtering](https://github.com/dmazzella/node-ctypesgen/blob/main/guides/symbol-rules.md) — `always`, `if_needed`, `never`, `optional`, transitive closure
- [Types, Struct Layouts & Macros](https://github.com/dmazzella/node-ctypesgen/blob/main/guides/types-and-macros.md) — `#pragma pack`, bitfields, `_anonymous_`, opaque handles, `#define` evaluation
- [Executor, Async & Mirror Mode](https://github.com/dmazzella/node-ctypesgen/blob/main/guides/executor-and-mirror.md) — `.on(executor)`, `callOn`, Electron/mirror safety, `--no-embed-preamble`
- [Real-World Example: PDFium](https://github.com/dmazzella/node-ctypesgen/blob/main/guides/pdfium-example.md) — multi-header config, callback structs, optional XFA/V8 exports

## License

MIT — Copyright (c) 2026 Damiano Mazzella. See [LICENSE](https://github.com/dmazzella/node-ctypesgen/blob/main/LICENSE).
