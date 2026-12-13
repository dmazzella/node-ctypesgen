# Getting Started

This guide walks through installing `@node-ctypes/ctypesgen`, generating your first binding from a C header, and calling the native library from JavaScript or TypeScript.

## Prerequisites

1. **Node.js 24+** (ESM + native TypeScript support).
2. **Clang** available on `PATH` (or via `--clang /path/to/clang` / `CLANG` env var):
   - **macOS**: Xcode Command Line Tools (`xcode-select --install`)
   - **Linux**: `sudo apt install clang` (or distro equivalent)
   - **Windows**: LLVM (`winget install LLVM.LLVM` or Visual Studio Clang component)
3. **`node-ctypes >= 2.18.0`** installed in the project consuming the generated bindings.

## Installation

Install `@node-ctypes/ctypesgen` as a development dependency (you only need it when regenerating bindings) and `node-ctypes` as a runtime dependency:

```bash
npm install --save-dev @node-ctypes/ctypesgen
npm install node-ctypes
```

> **Tip:** By default (`embedPreamble: true`), generated files embed a tiny self-contained loader, so your published package does **not** need `@node-ctypes/ctypesgen` in `dependencies` — only `node-ctypes`.

## Generating Your First Binding

Given a C header `include/mathlib.h`:

```c
#ifndef MATHLIB_H
#define MATHLIB_H

#define MATHLIB_VERSION 1

typedef struct {
  double x;
  double y;
} Vec2;

/** Compute Euclidean length of a 2D vector. */
double vec2_length(const Vec2 *v);

#endif
```

### Option A: JavaScript + TypeScript Declarations (`--format js`, default)

```bash
npx ctypesgen -l mathlib -I ./include -o ./src/raw.js ./include/mathlib.h
```

This creates two files:
- `src/raw.js` — clean ESM JavaScript ready for Node.js with zero build step.
- `src/raw.d.ts` — full strict TypeScript declarations with JSDoc comments, `Vec2` typed properties, and `BoundFFIFunction` signatures.

### Option B: Single-File TypeScript (`--format ts`)

```bash
npx ctypesgen -l mathlib -I ./include --format ts -o ./src/raw.ts ./include/mathlib.h
```

When `-o` ends with `.ts`, `--format ts` is also inferred automatically. The emitted `raw.ts` uses only erasable TypeScript syntax (`erasableSyntaxOnly: true`, `verbatimModuleSyntax: true`) and runs directly in Node.js 24+ or compiles cleanly with `tsc --strict`.

## Calling the Generated Binding

```ts
import { byref } from "node-ctypes";
import { loadLibrary, Vec2, MATHLIB_VERSION } from "./raw.js";

console.log("Header version:", MATHLIB_VERSION);

const api = loadLibrary(); // or loadLibrary("/explicit/path/to/libmathlib.dylib")
try {
  const v = new Vec2({ x: 3, y: 4 });
  const len = api.vec2_length(byref(v));
  console.log("Length:", len); // 5
} finally {
  api.close();
}
```

You can also use Explicit Resource Management (`using`) in Node.js 24+:

```ts
using api = loadLibrary();
// Automatically calls api.close() at the end of the scope.
```
