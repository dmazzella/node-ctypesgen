# CLI & Configuration Reference

`@node-ctypes/ctypesgen` can be driven either via the `ctypesgen` CLI binary, a JSON configuration file (`--config`), or the programmatic `generate()` API.

## CLI Usage

```bash
ctypesgen [options] <header1.h> [header2.h ...]
```

### Required Inputs

| Flag | Description |
| --- | --- |
| `-l, --library <name>` | Logical library name (e.g. `pdfium`, `sqlite3`, `z`). Used to derive default platform filenames (`foo.dll`, `libfoo.dylib`, `libfoo.so`) and passed to `find_library()`. |
| `<headers...>` | One or more C header paths (relative to `cwd` or searchable via `-I`). |

### Output Options

| Flag | Default | Description |
| --- | --- | --- |
| `-o, --out <file>` | stdout | Output `.js` or `.ts` path. |
| `--out-dts <file>` | `<out>.d.ts` | Explicit `.d.ts` path when `--format js`. |
| `--format <js\|ts>` | `js` (or `ts` if `-o *.ts`) | Emit ESM `.js` + `.d.ts` (`js`) or single-file `.ts` (`ts`). |
| `--banner <text>` | Auto-generated header | Top comment line in generated files. |

### Library Resolution & Runtime

| Flag | Default | Description |
| --- | --- | --- |
| `--runtime-libdir <dir>` | `[]` | Directory searched at runtime before `find_library()` (repeatable). |
| `--lib-env <ENV_VAR>` | — | Environment variable checked first at runtime for an explicit library path. |
| `--win-lib <name>` | `<name>.dll`, `lib<name>.dll` | Windows library filename candidate (repeatable). |
| `--darwin-lib <name>` | `lib<name>.dylib`, `<name>.dylib` | macOS library filename candidate (repeatable). |
| `--linux-lib <name>` | `lib<name>.so`, `<name>.so` | Linux library filename candidate (repeatable). |
| `--binding-mode <lazy\|eager>` | `lazy` | `lazy` binds each function on first property access; `eager` binds all symbols inside `loadLibrary()`. |
| `--calling-conv <cdecl\|stdcall>` | `cdecl` | Default calling convention when not annotated in headers. |
| `--no-embed-preamble` | embedded | Import helpers from `--runtime-import` instead of embedding them inline. |
| `--runtime-import <spec>` | `@node-ctypes/ctypesgen/runtime` | Runtime import specifier used with `--no-embed-preamble`. |
| `--node-ctypes-import <spec>` | `node-ctypes` | Module specifier used for `node-ctypes` imports. |
| `--no-executor` | enabled | Omit `.on(executor)` typed proxy generation. |

### Clang & Preprocessing

| Flag | Description |
| --- | --- |
| `-I, --include <dir>` | Add C include directory (repeatable, `-Idir` also accepted). |
| `-D, --define <NAME[=VAL]>` | Define preprocessor macro (repeatable, `-DFLAG` also accepted). |
| `-U, --undef <NAME>` | Undefine preprocessor macro (repeatable). |
| `--target <triple>` | Pass `--target=<triple>` to Clang for cross-target AST generation (e.g. `x86_64-pc-windows-msvc`). |
| `--clang <path>` | Override Clang executable (default: `$CLANG` or `clang`). |
| `--clang-arg <arg>` | Forward an extra raw flag directly to Clang (repeatable). |

### Filtering & Code Generation

| Flag | Default | Description |
| --- | --- | --- |
| `--symbol-rule <action>:<regex>[:kind]` | — | Ordered inclusion rule (`always`, `if_needed`, `never`, `optional`). See [Symbol Rules](symbol-rules.md). |
| `--all-headers` | `false` | Emit symbols from all non-system included headers, not only entry headers. |
| `--header-pattern <regex>` | `[]` | Treat included headers whose path matches regex as primary headers. |
| `--include-system` | `false` | Also emit declarations originating in system SDK headers. |
| `--string-pointer-mode <mode>` | `string` | `string` (`c_char_p`), `const-string` (`const char*` -> `c_char_p`, `char*` -> `POINTER(c_char)`), or `pointer` (`POINTER(c_char)`). |
| `--type-override <name>=<expr>` | — | Map a C typedef name to a custom `node-ctypes` expression (repeatable). |
| `--no-macros` | macros on | Skip `#define` constant extraction. |
| `--no-comments` | comments on | Skip C/Doxygen JSDoc extraction. |
| `-c, --config <file.json>` | — | Load a JSON config file; CLI flags override or append to config values. |
| `-q, --quiet` | `false` | Suppress diagnostic warnings on stderr. |

## JSON Configuration File

For multi-header libraries, keep a checked-in `ctypesgen.json`:

```json
{
  "libraryName": "pdfium",
  "headers": [
    "vendor/pdfium/include/fpdfview.h",
    "vendor/pdfium/include/fpdf_save.h",
    "vendor/pdfium/include/fpdf_text.h"
  ],
  "includeDirs": ["vendor/pdfium/include"],
  "defines": ["PDF_ENABLE_XFA"],
  "libraryEnvVar": "PDFIUM_LIB_PATH",
  "format": "js",
  "outFile": "src/raw.js",
  "bindingMode": "lazy",
  "symbolRules": [
    { "action": "never", "pattern": "^_internal_" },
    { "action": "optional", "pattern": "^FPDF_.*(XFA|V8)", "kind": "function" }
  ]
}
```

Run it with:

```bash
npx ctypesgen -c ctypesgen.json
```

Paths inside `ctypesgen.json` are resolved relative to the config file's directory.
