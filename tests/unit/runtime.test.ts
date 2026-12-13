import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultLibrariesFor } from "../../src/config.ts";
import { openLibrary, resolveLibraryCandidates } from "../../src/runtime/index.ts";

describe("runtime library resolver", () => {
  it("prioritizes explicit path, env var, searchDirs, runtimeLibdirs, and fallback names", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ctypesgen-rt-"));
    const dirA = path.join(tmp, "a");
    const dirB = path.join(tmp, "b");
    fs.mkdirSync(dirA);
    fs.mkdirSync(dirB);

    const platName =
      process.platform === "win32"
        ? "fakefoo.dll"
        : process.platform === "darwin"
          ? "libfakefoo.dylib"
          : "libfakefoo.so";
    const fileA = path.join(dirA, platName);
    const fileB = path.join(dirB, platName);
    fs.writeFileSync(fileA, "");
    fs.writeFileSync(fileB, "");

    const envKey = "CTYPESGEN_TEST_FAKEFOO_PATH";
    const prevEnv = process.env[envKey];
    try {
      const spec = {
        libraryName: "fakefoo",
        libraries: {
          win32: ["fakefoo.dll"],
          darwin: ["libfakefoo.dylib"],
          linux: ["libfakefoo.so"],
        },
        runtimeLibdirs: [dirB],
        libraryEnvVar: envKey,
      };

      // Explicit string or null skips search
      assert.deepEqual(resolveLibraryCandidates(spec, "/explicit/lib.so"), ["/explicit/lib.so"]);
      assert.deepEqual(resolveLibraryCandidates(spec, null), [null]);
      assert.deepEqual(resolveLibraryCandidates(spec, { path: "/opt/custom.so" }), ["/opt/custom.so"]);

      // Env var comes first, then searchDirs, then runtimeLibdirs, then raw filename
      process.env[envKey] = "/env/override.so";
      const candidates = resolveLibraryCandidates(spec, { searchDirs: [dirA] });
      assert.equal(candidates[0], "/env/override.so");
      assert.equal(candidates[1], fileA);
      assert.equal(candidates[2], fileB);
      assert.equal(candidates[candidates.length - 1], platName);

      // openLibrary error lists attempted candidates clearly
      delete process.env[envKey];
      assert.throws(
        () => openLibrary(spec, { path: path.join(tmp, "does-not-exist.so") }),
        /Failed to load native library "fakefoo"/,
      );
    } finally {
      if (prevEnv === undefined) delete process.env[envKey];
      else process.env[envKey] = prevEnv;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("preserves path-based and macOS framework library names without mangling", () => {
    const fwPath = "/System/Library/Frameworks/PCSC.framework/PCSC";
    const fwLibs = defaultLibrariesFor(fwPath);
    assert.deepEqual(fwLibs.darwin, [fwPath]);
    assert.deepEqual(fwLibs.linux, [fwPath]);
    assert.deepEqual(fwLibs.win32, [fwPath]);

    const winPath = "C:\\Windows\\System32\\winscard.dll";
    assert.deepEqual(defaultLibrariesFor(winPath).win32, [winPath]);

    // Explicit versioned SONAME or cross-OS .so keeps explicit name first
    assert.deepEqual(defaultLibrariesFor("libfoo.so.1").linux, ["libfoo.so.1", "libfoo.so", "foo.so"]);
    assert.deepEqual(defaultLibrariesFor("libsofthsm2.so").darwin, [
      "libsofthsm2.so",
      "libsofthsm2.dylib",
      "softhsm2.dylib",
    ]);

    // Bare name retains standard per-platform candidate list
    assert.deepEqual(defaultLibrariesFor("pdfium"), {
      win32: ["pdfium.dll", "libpdfium.dll"],
      darwin: ["libpdfium.dylib", "pdfium.dylib"],
      linux: ["libpdfium.so", "pdfium.so"],
    });

    // resolveLibraryCandidates keeps framework path verbatim even when searchDirs/runtimeLibdirs are set
    const candidates = resolveLibraryCandidates(
      {
        libraryName: fwPath,
        libraries: fwLibs,
        runtimeLibdirs: ["/some/dir"],
      },
      { searchDirs: ["/other/dir"] },
    );
    assert.deepEqual(candidates, [fwPath]);
  });
});
