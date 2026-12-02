/**
 * OpenTUI bootstrap for native Termux/Android.
 *
 * OpenTUI's loader only knows `darwin`, `linux` and `win32`: it rejects
 * `process.platform === "android"` *before* it looks at `OTUI_ASSET_ROOT`, so a
 * native Termux build of Tensor cannot start its TUI out of the box. The
 * runtime itself is fine — the missing piece is a `libopentui.so` built against
 * bionic libc instead of glibc/musl.
 *
 * When such a library is available (see `TENSOR_OPENTUI_LIB`), this module:
 *
 *   1. reports the platform as `linux` for the OpenTUI loader,
 *   2. builds a relocatable asset root that exposes both the Android library
 *      and the JS/WASM assets OpenTUI normally finds inside its npm package,
 *   3. points `OTUI_ASSET_ROOT` at it.
 *
 * Only an explicitly supplied/marked library is used. Auto-picking a random
 * `libopentui.so` from `$PREFIX/lib` would be worse than failing: a library
 * built for a different `@opentui/core` version has an incompatible ABI.
 */

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isAndroidRuntime, isTermux } from "./platform";

export type OpenTuiPreparation =
  | { mode: "native" }
  | { mode: "staged"; lib: string; assetRoot: string }
  | { mode: "unavailable"; reason: string };

const require = createRequire(import.meta.url);

/** Walk up from a resolved entry until the package.json with the matching name. */
function resolvePackageDir(name: string): string | null {
  try {
    let dir = dirname(require.resolve(name));
    for (let i = 0; i < 8; i += 1) {
      const manifest = join(dir, "package.json");
      if (existsSync(manifest)) {
        try {
          const parsed = JSON.parse(readFileSync(manifest, "utf8")) as { name?: string };
          if (parsed.name === name) return dir;
        } catch {
          // Keep walking: a malformed manifest higher up is not the package.
        }
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // Not installed (or not resolvable from the bundle); the caller reports it.
  }
  return null;
}

/** The installed `@opentui/core` version, used to match a native library. */
export function openTuiVersion(): string | null {
  const dir = resolvePackageDir("@opentui/core");
  if (!dir) return null;
  try {
    const parsed = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
      version?: string;
    };
    return parsed.version ?? null;
  } catch {
    return null;
  }
}

/**
 * Where a bionic `libopentui.so` is expected.
 *
 * The version-scoped paths are deliberate: OpenTUI loads the library through
 * FFI, and a build from another release is not ABI-compatible. A user who drops
 * the library in the matching directory gets it picked up automatically; anyone
 * else can still point `TENSOR_OPENTUI_LIB` at a custom location.
 */
export function termuxOpenTuiLibCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  const explicit = env.TENSOR_OPENTUI_LIB?.trim();
  if (explicit) out.push(explicit);

  const home = env.HOME?.trim() || homedir();
  const version = openTuiVersion();
  if (version) {
    out.push(join(home, ".tensor", "opentui", version, "libopentui.so"));
    const prefix = env.PREFIX?.trim();
    if (prefix) out.push(join(prefix, "lib", "opentui", version, "libopentui.so"));
  }
  out.push(join(home, ".tensor", "opentui", "libopentui.so"));
  return [...new Set(out)];
}

/** The first candidate that is a regular file. */
export function findTermuxOpenTuiLib(env: NodeJS.ProcessEnv = process.env): string | null {
  for (const candidate of termuxOpenTuiLibCandidates(env)) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Missing/unreadable: try the next location.
    }
  }
  return null;
}

/** Replace `linkPath` with a symlink to `target` (idempotently). */
function linkTo(target: string, linkPath: string): void {
  try {
    if (lstatSync(linkPath).isSymbolicLink() && readlinkSync(linkPath) === target) return;
    rmSync(linkPath, { force: true });
  } catch {
    // Nothing there yet.
  }
  mkdirSync(dirname(linkPath), { recursive: true });
  symlinkSync(target, linkPath);
}

/**
 * Build the asset root OpenTUI expects.
 *
 * OpenTUI resolves *every* asset through `OTUI_ASSET_ROOT` once it is set:
 * the native library, the parser worker, tree-sitter queries and
 * `web-tree-sitter/tree-sitter.wasm`. A root containing only `libopentui.so`
 * therefore breaks syntax highlighting. Mirror the packages with symlinks so
 * the root stays tiny and follows package updates.
 */
export function stageOpenTuiAssets(input: {
  coreDir: string;
  treeSitterDir: string | null;
  libPath: string;
  assetRoot: string;
  arch?: string;
}): void {
  const arch = input.arch ?? process.arch;
  const scope = join(input.assetRoot, "@opentui");
  mkdirSync(scope, { recursive: true });
  linkTo(input.coreDir, join(scope, "core"));
  const nativeDir = join(scope, `core-linux-${arch}`);
  mkdirSync(nativeDir, { recursive: true });
  linkTo(input.libPath, join(nativeDir, "libopentui.so"));
  if (input.treeSitterDir) linkTo(input.treeSitterDir, join(input.assetRoot, "web-tree-sitter"));
}

/**
 * Prepare OpenTUI for the current process.
 *
 * Native Termux is the only platform that needs this. Termux-in-proot reports
 * `platform === "linux"`, where the normal glibc/musl asset works already.
 * Without a matching native library the result is `unavailable`, which lets the
 * caller fall back to the text-mode UI instead of throwing at import time.
 */
export async function prepareTermuxOpenTui(
  env: NodeJS.ProcessEnv = process.env,
  options: { android?: boolean } = {},
): Promise<OpenTuiPreparation> {
  // Detect first so `isTermux` records the Android runtime before any coercion.
  isTermux(env);
  const android = options.android ?? (process.platform === "android" || isAndroidRuntime());
  if (!android) return { mode: "native" };

  const lib = findTermuxOpenTuiLib(env);
  if (!lib) {
    const version = openTuiVersion() ?? "<version>";
    return {
      mode: "unavailable",
      reason:
        `Full TUI unavailable on native Termux: missing Android/bionic libopentui.so for @opentui/core ${version}. ` +
        `Tensor is running in text mode. To enable the graphical TUI, install a matching bionic build:\n` +
        `  mkdir -p ~/.tensor/opentui/${version}\n` +
        `  # place libopentui.so (built for aarch64-linux-android, matching @opentui/core ${version}) there\n` +
        `  # or: export TENSOR_OPENTUI_LIB=/path/to/libopentui.so\n` +
        `  # or: place it at $PREFIX/lib/opentui/${version}/libopentui.so\n` +
        `Then run: tensor   (or TENSOR_TUI=opentui tensor to force it).\n` +
        `Note: npm does not ship this Android build. In Termux proot (Linux), install Tensor normally and the full TUI works.`,
    };
  }

  const coreDir = resolvePackageDir("@opentui/core");
  if (!coreDir) return { mode: "unavailable", reason: "@opentui/core is not installed" };

  const version = openTuiVersion() ?? "unknown";
  const assetRoot = join(env.HOME?.trim() || homedir(), ".tensor", "opentui", `assets-${version}`);
  const treeSitter =
    resolvePackageDir("web-tree-sitter") ??
    [
      join(dirname(coreDir), "web-tree-sitter"),
      join(coreDir, "node_modules", "web-tree-sitter"),
    ].find((candidate) => existsSync(join(candidate, "tree-sitter.wasm"))) ??
    null;

  try {
    stageOpenTuiAssets({ coreDir, treeSitterDir: treeSitter, libPath: lib, assetRoot });
  } catch (error) {
    return {
      mode: "unavailable",
      reason: `could not stage OpenTUI assets: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  env.OTUI_ASSET_ROOT = assetRoot;
  // OpenTUI's loader reads `process.platform`; make it see the target it
  // understands. The process is still Termux (see `isTermux`).
  try {
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
  } catch {
    return { mode: "unavailable", reason: "could not switch the OpenTUI platform check to linux" };
  }

  // A bundled CLI hoists `@opentui/core` to the top of the file, so its
  // platform check can already have failed by the time this runs. The library
  // path it captured at import time is therefore unusable; register ours
  // explicitly. This must happen before the first renderer is created.
  try {
    const core = await import("@opentui/core");
    const setPath = (core as { setRenderLibPath?: (path: string) => void }).setRenderLibPath;
    if (setPath) setPath(lib);
  } catch (error) {
    return {
      mode: "unavailable",
      reason: `could not register the Android OpenTUI library: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }

  return { mode: "staged", lib, assetRoot };
}
