import { afterEach, describe, expect, test } from "bun:test";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  findTermuxOpenTuiLib,
  openTuiVersion,
  prepareTermuxOpenTui,
  stageOpenTuiAssets,
  termuxOpenTuiLibCandidates,
} from "./termux-opentui";

const dirs: string[] = [];

const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "tensor-opentui-"));
  dirs.push(dir);
  return dir;
};

const file = (path: string, content = "x"): string => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
  return path;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Termux OpenTUI library discovery", () => {
  test("accepts an explicit path first", () => {
    const candidates = termuxOpenTuiLibCandidates({
      HOME: "/home/mobile",
      TENSOR_OPENTUI_LIB: "/custom/libopentui.so",
    });
    expect(candidates[0]).toBe("/custom/libopentui.so");
  });

  test("offers version-scoped and unversioned fallbacks", () => {
    const version = openTuiVersion();
    if (!version) return; // package not installed in this checkout
    const candidates = termuxOpenTuiLibCandidates({
      HOME: "/home/mobile",
      PREFIX: "/data/data/com.termux/files/usr",
    });
    expect(candidates).toContain(`/home/mobile/.tensor/opentui/${version}/libopentui.so`);
    expect(candidates).toContain(
      `/data/data/com.termux/files/usr/lib/opentui/${version}/libopentui.so`,
    );
    expect(candidates).toContain("/home/mobile/.tensor/opentui/libopentui.so");
  });

  test("finds the first existing file", () => {
    const dir = tempDir();
    const lib = file(join(dir, "libopentui.so"));
    expect(findTermuxOpenTuiLib({ TENSOR_OPENTUI_LIB: lib })).toBe(lib);
    expect(findTermuxOpenTuiLib({ TENSOR_OPENTUI_LIB: join(dir, "missing.so") })).toBeNull();
  });

  test("ignores a directory named like the library", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "libopentui.so"));
    expect(findTermuxOpenTuiLib({ TENSOR_OPENTUI_LIB: join(dir, "libopentui.so") })).toBeNull();
  });
});

describe("staging the OpenTUI asset root", () => {
  test("mirrors the native library, core package and web-tree-sitter", () => {
    const dir = tempDir();
    const coreDir = join(dir, "node_modules", "@opentui", "core");
    mkdirSync(coreDir, { recursive: true });
    writeFileSync(join(coreDir, "package.json"), JSON.stringify({ name: "@opentui/core" }));
    const treeSitter = join(dir, "node_modules", "web-tree-sitter");
    mkdirSync(treeSitter, { recursive: true });
    writeFileSync(join(treeSitter, "tree-sitter.wasm"), "wasm");
    const lib = file(join(dir, "android", "libopentui.so"));
    const assetRoot = join(dir, "assets");

    stageOpenTuiAssets({ coreDir, treeSitterDir: treeSitter, libPath: lib, assetRoot });

    // The loader looks for `@opentui/core-linux-<arch>/libopentui.so`.
    expect(
      statSync(join(assetRoot, "@opentui", `core-linux-${process.arch}`, "libopentui.so")).isFile(),
    ).toBe(true);
    // Other assets are resolved through the same root.
    expect(lstatSync(join(assetRoot, "@opentui", "core")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(assetRoot, "@opentui", "core"))).toBe(coreDir);
    expect(readlinkSync(join(assetRoot, "web-tree-sitter"))).toBe(treeSitter);
  });

  test("can be re-run without duplicating links", () => {
    const dir = tempDir();
    const coreDir = join(dir, "core");
    mkdirSync(coreDir, { recursive: true });
    const lib = file(join(dir, "libopentui.so"));
    const assetRoot = join(dir, "assets");

    stageOpenTuiAssets({ coreDir, treeSitterDir: null, libPath: lib, assetRoot });
    stageOpenTuiAssets({ coreDir, treeSitterDir: null, libPath: lib, assetRoot });

    expect(readlinkSync(join(assetRoot, "@opentui", "core"))).toBe(coreDir);
  });
});

describe("prepareTermuxOpenTui", () => {
  test("is a no-op on desktop platforms", async () => {
    expect((await prepareTermuxOpenTui({ HOME: "/home/desktop" })).mode).toBe("native");
  });

  test("explains the missing library on native Android", async () => {
    const result = await prepareTermuxOpenTui(
      {
        HOME: tempDir(),
        TENSOR_OPENTUI_LIB: "",
        PREFIX: "/data/data/com.termux/files/usr",
        TERMUX_VERSION: "0.118",
      },
      { android: true },
    );
    expect(result.mode).toBe("unavailable");
    if (result.mode === "unavailable") {
      expect(result.reason).toContain("libopentui.so");
    }
  });
});
