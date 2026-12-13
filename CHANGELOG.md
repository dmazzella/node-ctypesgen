# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0] - 2026-12-13

### Added
- Clang AST frontend (`clang -Xclang -ast-dump=json`, selective text `-ast-dump`
  recovery for `#pragma pack(N)` alignment values, `-E -dD` macro extraction
  with linemarker origin tracking, and Doxygen comment extraction).
- Safe pure-TypeScript C constant macro evaluator supporting integer bases,
  suffixes, `BigInt` 64-bit precision, floats, character/fourcc literals,
  concatenated strings, casts, bitmasks, shifts, ternary operators, enum
  references, and cycle protection.
- Canonical IR and Clang `qualType` parser preserving portable `node-ctypes`
  types (`c_long`, `c_ulong`, `c_size_t`, `c_ssize_t`, `c_wchar`), CVR
  qualifiers, multi-dimensional arrays, function pointers, calling conventions
  (`cdecl` / `stdcall`), bitfields, and C11 anonymous nested records.
- Ordered symbol-rules engine (`always`, `if_needed`, `never`, `optional` with
  optional kind filter) and Tarjan-SCC dependency graph with automatic
  topological sorting and deferred `_fields_` emission for cyclic structs.
- Dual code emitters: `--format js` (`raw.js` + strict `raw.d.ts`) and
  `--format ts` (single-file strict `raw.ts` compatible with Node native type
  stripping, `erasableSyntaxOnly`, and `verbatimModuleSyntax`).
- Nominal opaque handle typing in generated `.d.ts` and `.ts`, promoted
  `_anonymous_` struct fields, and `BoundFFIFunction` typing with `callAsync`
  and `callOn`.
- Cross-platform runtime library loader (`@node-ctypes/ctypesgen/runtime` and
  embeddable preamble) with env var override, `runtimeLibdirs`, `find_library`,
  lazy/eager binding modes, optional symbols, `in_dll` global variables,
  `Symbol.dispose`, and `.on(executor)` typed proxy.
- `ctypesgen` CLI binary with full flags and `--config <json>` support.
- Unit tests, compiled C ABI oracle tests (byte-for-byte `sizeof`/`offsetof`
  verification in default and `NODE_CTYPES_NO_EXTERNAL_BUFFERS=1` mirror modes),
  multi-header PDFium-like stress test, and live system `<zlib.h>` test.

[Unreleased]: https://github.com/dmazzella/node-ctypesgen/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/dmazzella/node-ctypesgen/releases/tag/v0.1.0
