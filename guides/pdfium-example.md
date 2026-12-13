# Real-World Example: Generating PDFium Bindings

This guide shows how to generate production bindings for Google PDFium — the exact use case that motivated `pypdfium2-team/ctypesgen` and `@node-ctypes/ctypesgen`.

## Configuration (`ctypesgen.pdfium.json`)

```json
{
  "libraryName": "pdfium",
  "headers": [
    "vendor/pdfium/include/fpdfview.h",
    "vendor/pdfium/include/fpdf_doc.h",
    "vendor/pdfium/include/fpdf_edit.h",
    "vendor/pdfium/include/fpdf_formfill.h",
    "vendor/pdfium/include/fpdf_save.h",
    "vendor/pdfium/include/fpdf_text.h",
    "vendor/pdfium/include/fpdf_annot.h"
  ],
  "includeDirs": ["vendor/pdfium/include"],
  "defines": ["PDF_ENABLE_XFA", "PDF_ENABLE_V8"],
  "libraryEnvVar": "PDFIUM_LIB_PATH",
  "libraries": {
    "win32": ["pdfium.dll"],
    "darwin": ["libpdfium.dylib"],
    "linux": ["libpdfium.so"]
  },
  "format": "js",
  "outFile": "src/raw.js",
  "bindingMode": "lazy",
  "executor": true,
  "symbolRules": [
    { "action": "optional", "pattern": "^FPDF_.*(XFA|V8)", "kind": "function" },
    { "action": "optional", "pattern": "^FORM_.*XFA", "kind": "function" }
  ]
}
```

Generate `src/raw.js` and `src/raw.d.ts`:

```bash
npx ctypesgen -c ctypesgen.pdfium.json
```

## Why This Works Seamlessly for PDFium

1. **Nominal Opaque Handles**: `FPDF_DOCUMENT`, `FPDF_PAGE`, `FPDF_BITMAP`, `FPDF_TEXTPAGE`, and `FPDF_FORMHANDLE` are all opaque struct pointers in `fpdfview.h`. Generated TypeScript brands prevent mixing up a `FPDF_PAGE` and an `FPDF_DOCUMENT`.
2. **Self-Referential Callback Structs**: `FPDF_FILEWRITE` (`WriteBlock(struct FPDF_FILEWRITE_* pThis, ...)`) and `FPDF_FORMFILLINFO` (20+ callbacks taking `struct _FPDF_FORMFILLINFO* pThis`) are automatically detected as cyclic and emitted with deferred `_fields_`.
3. **Optional Feature Exports**: Standard prebuilt PDFium binaries (without V8/XFA) load cleanly because `FPDF_LoadXFA` is marked `optional` and resolves to `undefined` when absent.
4. **Thread-Affine Dedicated Worker**: PDFium must be driven from a single thread (or serialized with a mutex). Wrapping `raw.on(new Executor({ name: "pdfium" }))` isolates every PDFium call onto one dedicated OS thread with full async TypeScript ergonomics.

## Example: Saving a PDF via `FPDF_FILEWRITE` Callback

```ts
import { CFUNCTYPE, Executor, POINTER, byref, c_int32, c_ulong, c_void_p, memoryview_at } from "node-ctypes";
import {
  FPDF_FILEWRITE,
  FPDF_INCREMENTAL,
  loadLibrary,
  struct_FPDF_FILEWRITE_,
} from "./raw.js";

const raw = loadLibrary();
const executor = new Executor({ name: "pdfium" });
const pdfium = raw.on(executor);

await pdfium.FPDF_InitLibrary();
const doc = await pdfium.FPDF_LoadDocument("input.pdf", null);

const chunks: Buffer[] = [];
const WriteBlockProto = CFUNCTYPE(c_int32, POINTER(struct_FPDF_FILEWRITE_), c_void_p, c_ulong);
const writeCb = WriteBlockProto((_pThis, pData, size) => {
  if (pData) {
    chunks.push(Buffer.from(memoryview_at(pData, Number(size), true)));
  }
  return 1;
});

try {
  const writer = new FPDF_FILEWRITE({ version: 1, WriteBlock: writeCb });
  // Note: call synchronously on main thread when using a main-thread CFUNCTYPE callback,
  // or use threadSafeCallback() when invoking from an Executor thread!
  raw.FPDF_SaveAsCopy(doc, byref(writer), FPDF_INCREMENTAL);
} finally {
  writeCb.release();
}

const savedPdf = Buffer.concat(chunks);
console.log("Saved bytes:", savedPdf.length);

await pdfium.FPDF_CloseDocument(doc);
await pdfium.FPDF_DestroyLibrary();
await executor.close();
raw.close();
```
