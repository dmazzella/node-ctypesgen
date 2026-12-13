# Executor, Async Calls & Mirror Mode

Generated bindings integrate natively with `node-ctypes`'s `Executor` (dedicated OS worker thread) and Electron-compatible mirror mode (`NODE_CTYPES_NO_EXTERNAL_BUFFERS=1`).

## Dedicated Thread Execution with `.on(executor)`

Many native C libraries (such as **PDFium**, SQLite in single-thread mode, or graphics/crypto SDKs with thread-local state) are **not thread-safe** for concurrent calls, yet running them synchronously on the Node.js event loop blocks I/O and UI rendering.

Every generated binding exposes `bindings.on(executor)` (disable with `--no-executor`), which returns a lazily bound async view dispatching every call via `fn.callOn(executor, ...args)`:

```ts
import { Executor } from "node-ctypes";
import { loadLibrary } from "./raw.js";

const raw = loadLibrary();
const executor = new Executor({ name: "native-worker" });
const api = raw.on(executor);

try {
  // All calls run FIFO on the same dedicated OS thread without blocking Node's event loop or libuv pool:
  await api.init_library();
  const handle = await api.open_resource("data.bin");
  const result = await api.process_resource(handle);
  await api.close_resource(handle);
} finally {
  await executor.close();
  raw.close();
}
```

You can also pass an `AbortSignal` to cancel queued calls before they start:

```ts
const controller = new AbortController();
const abortable = raw.on({ executor, signal: controller.signal });
const promise = abortable.slow_operation(handle);
controller.abort(); // rejects if still queued
```

And every individual bound function on `raw` also exposes `.callAsync(...)` (libuv thread pool) and `.callOn(executor, ...)` directly.

## Electron & Mirror Mode Compatibility

In Electron (or when `NODE_CTYPES_NO_EXTERNAL_BUFFERS=1` is set), V8 forbids Buffers backed directly by foreign native memory. `node-ctypes` transparently switches pointer dereferences, `from_address()`, and `in_dll()` to synchronized mirror buffers.

All generated structs, pointers, `in_dll()` global variables, callbacks, and `Executor` proxies work identically in both default mode and mirror mode. Verify your project under mirror mode in CI with:

```bash
NODE_CTYPES_NO_EXTERNAL_BUFFERS=1 npm test
```

## Embedded Preamble vs Shared Runtime (`--no-embed-preamble`)

- **Default (`embedPreamble: true`)**: Generated files inline a compact ~90-line loader (`_openLibrary`, `_bindFunction`, `_bindVariable`, `_defineLazy`, `_createExecutorProxy`) — only including helpers actually used by your header. Your consumer package has **zero dependency** on `@node-ctypes/ctypesgen` at runtime.
- **External runtime (`--no-embed-preamble`)**: Imports helpers from `@node-ctypes/ctypesgen/runtime` (or a custom module via `--runtime-import`). Useful in monorepos generating dozens of bindings that want to share one runtime module.

## Runtime Library Resolution Order

When `loadLibrary()` is called without an explicit string path, it probes candidates in deterministic order:

1. `options.path` (if provided — skips all search)
2. `process.env[libraryEnvVar]` (if configured via `--lib-env`)
3. `options.searchDirs` + embedded `runtimeLibdirs` joined with platform library names (only paths existing on disk)
4. `node-ctypes`'s `find_library(libraryName)`
5. Bare platform filenames (letting the OS dynamic linker search `PATH`, `LD_LIBRARY_PATH`, `DYLD_LIBRARY_PATH`, rpath)

If all candidates fail, `loadLibrary()` throws a single `Error` listing every attempted path and its underlying OS loader error.
