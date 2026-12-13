# Types, Struct Layouts & Macros

`@node-ctypes/ctypesgen` maps C types directly to portable `node-ctypes` primitives and preserves exact C ABI layout attributes.

## Portable Scalar Mapping

Instead of hardcoding host sizes (such as assuming `long` is 64-bit on Windows or `size_t` is always `uint64`), ctypesgen preserves `node-ctypes`'s cross-platform types:

| C Type | `node-ctypes` Type | TypeScript Return / Field | TypeScript Parameter |
| --- | --- | --- | --- |
| `void` | `c_void` | `void` | — |
| `bool` / `_Bool` | `c_bool` | `boolean` | `boolean \| number` |
| `char` | `c_char` | `string` | `string \| number \| Uint8Array` |
| `wchar_t` | `c_wchar` | `string` | `string` |
| `int8_t` / `uint8_t` | `c_int8` / `c_uint8` | `number` | `number` |
| `int16_t` / `uint16_t` | `c_int16` / `c_uint16` | `number` | `number` |
| `int32_t` / `uint32_t` | `c_int32` / `c_uint32` | `number` | `number` |
| `int64_t` / `uint64_t` | `c_int64` / `c_uint64` | `bigint` | `bigint \| number` |
| `long` / `unsigned long` | `c_long` / `c_ulong` | `bigint` | `bigint \| number` |
| `size_t` / `ssize_t` | `c_size_t` / `c_ssize_t` | `bigint` | `bigint \| number` |
| `float` / `double` | `c_float` / `c_double` | `number` | `number` |
| `long double` | `c_longdouble` | `number` | `number` |
| `void *` | `c_void_p` | `bigint \| null` | `CPointerInput \| null` |
| `char *` / `const char *` | `c_char_p` (configurable) | `string \| null` | `CStringInput \| null` |
| `wchar_t *` | `c_wchar_p` (configurable) | `string \| null` | `CWStringInput \| null` |

Use `--string-pointer-mode` to control `char *` / `wchar_t *` mapping:
- `string` (default): maps both `const char *` and `char *` to `c_char_p`.
- `const-string`: maps `const char *` to `c_char_p` and mutable `char *` to `POINTER(c_char)`.
- `pointer`: always emits `POINTER(c_char)` and `POINTER(c_wchar)`.

## Struct & Union ABI Features

| C Construct | Emitted `node-ctypes` Code |
| --- | --- |
| `#pragma pack(N)` / `#pragma pack(push, N)` | `static _pack_ = N;` (recovered accurately even though Clang's JSON AST omits the numeric width) |
| `__attribute__((packed))` | `static _pack_ = 1;` |
| `__attribute__((aligned(N)))` | `static _align_ = N;` |
| Bitfields (`uint32_t flags : 4;`) | `["flags", c_uint32, 4]` (zero-width `: 0` alignment markers emit a diagnostic warning) |
| C11 anonymous nested struct/union | `static _anonymous_ = ["_anon_0"];` plus promoted fields declared in TypeScript |
| Multi-dimensional arrays (`int a[2][3]`) | `ARRAY(ARRAY(c_int32, 3), 2)` matching exact C row-major order |
| Function pointers (`int (*cb)(void *)`) | `CFUNCTYPE(c_int32, c_void_p)` or `WINFUNCTYPE(...)` for `__stdcall` |

## Nominal Opaque Handles

Forward-declared opaque handles such as:

```c
typedef struct fpdf_document_t__ *FPDF_DOCUMENT;
typedef struct fpdf_page_t__ *FPDF_PAGE;
```

Emit distinct branded `Structure` classes and exported pointer typedefs:

```ts
export class struct_fpdf_document_t__ extends Structure {
  readonly __opaque_tag__?: "struct_fpdf_document_t__";
}
export const FPDF_DOCUMENT = POINTER(struct_fpdf_document_t__);
export type FPDF_DOCUMENT = PointerInstance<typeof struct_fpdf_document_t__>;
```

Passing an `FPDF_PAGE` to a function expecting `FPDF_DOCUMENT` is caught at compile time by TypeScript with zero runtime cost.

## Safe Macro Constant Evaluator

When `macros: true` (default), ctypesgen runs `clang -E -dD`, tracks header origins via preprocessor linemarkers (`# line "file" flags`), ignores `#undef`d and function-like macros, and evaluates object-like `#define` expressions using a pure-TypeScript recursive-descent evaluator (never `eval()`):

- Decimal, hexadecimal (`0xFFu`), binary (`0b1010`), octal (`0755`), and `BigInt` 64-bit constants exceeding `Number.MAX_SAFE_INTEGER`.
- Floating-point and scientific literals (`3.5f`, `1.25e-2`).
- Character literals (`'A'`, `'\n'`, `'\x1b'`) and multi-character FourCC constants (`'ABCD'`).
- Adjacent string literal concatenation (`"hello " "world"`) and wide strings (`L"wide"`).
- Arithmetic, bitwise (`|`, `&`, `^`, `~`), shifts (`<<`, `>>`), comparisons, logical operators, ternary `? :`, C integer casts (`(uint32_t)-1`), macro-to-macro references, and enum constant references with cycle protection.
