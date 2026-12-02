/**
 * Runtime platform detection, with first-class support for Termux/Android.
 *
 * Termux is not "just Linux": it runs on bionic libc, reports
 * `process.platform === "android"` (Node and Bun both do), and keeps its
 * userland under `$PREFIX` (`/data/data/com.termux/files/usr`) instead of the
 * normal Linux layout. Native Android builds of CLIs are installed there, and
 * sometimes only in per-user bins (`~/.local/bin`, `~/.opencode/bin`) that are
 * not on PATH when a process is launched outside an interactive shell.
 *
 * Detecting this lets Tensor prefer a working native Android port over an
 * upstream glibc/musl Linux binary, which bionic cannot execute.
 */

import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type PlatformEnv = Record<string, string | undefined>;

/** The canonical Termux prefix, used when `$PREFIX` is missing. */
export const TERMUX_DEFAULT_PREFIX = "/data/data/com.termux/files/usr";

/**
 * Remember that this process started on Android.
 *
 * To use OpenTUI on Termux we temporarily report `process.platform` as
 * `"linux"`: OpenTUI refuses `android` before it ever consults
 * `OTUI_ASSET_ROOT`. Without this sticky flag, every later platform check
 * (OpenCode command resolution, PATH setup, diagnostics) would forget that it
 * is really Termux. Environment markers still cover the common case, but the
 * flag makes detection independent of which variables the launcher kept.
 */
let androidRuntime = false;

/** True once the process has observed itself running on Android. */
export function isAndroidRuntime(): boolean {
  return androidRuntime;
}

/** Test-only: forget the cached Android marker so a test can simulate a platform. */
export function resetPlatformCacheForTests(): void {
  androidRuntime = false;
}

/**
 * True when the current process is running inside Termux (or any Android
 * userland). The checks are intentionally broad: `PREFIX` alone is not unique
 * to Termux, so it is only trusted when it looks like Termux or actually
 * contains its `bin` directory.
 */
export function isTermux(
  env: PlatformEnv = process.env,
  platform: NodeJS.Platform | string = process.platform,
): boolean {
  if (platform === "android") {
    // Only the real runtime is sticky. A caller passing `"android"` explicitly
    // (tests, a synthetic probe) must not change how this process detects
    // itself later.
    if (process.platform === "android") androidRuntime = true;
    return true;
  }
  if (androidRuntime) return true;
  if (
    env.TERMUX_VERSION ||
    env.TERMUX_APP_PID ||
    env.TERMUX__PREFIX ||
    env.TERMUX_APP__PACKAGE_NAME
  ) {
    return true;
  }
  const prefix = env.PREFIX?.trim();
  // Do not treat a generic Linux `$PREFIX` (e.g. `/usr` in some build shells)
  // as Termux. Only the Android app data layout is a reliable signal.
  if (
    prefix &&
    (prefix.includes("com.termux") || /^\/data\/data\/[^/]+\/files\/usr\/?$/.test(prefix))
  ) {
    return true;
  }
  return existsSync(join(TERMUX_DEFAULT_PREFIX, "bin"));
}

/** The active Termux prefix (`$PREFIX`), or its usual default. */
export function termuxPrefix(env: PlatformEnv = process.env): string {
  const prefix = env.PREFIX?.trim();
  if (prefix) return prefix;
  return TERMUX_DEFAULT_PREFIX;
}

/**
 * Directories where native Termux builds are commonly installed. Ordered by how
 * likely a package manager / installer put a runnable binary there.
 */
export function termuxSearchDirs(env: PlatformEnv = process.env): string[] {
  const dirs: string[] = [];
  const prefix =
    env.PREFIX?.trim() ||
    (existsSync(join(TERMUX_DEFAULT_PREFIX, "bin")) ? TERMUX_DEFAULT_PREFIX : "");
  if (prefix) dirs.push(join(prefix, "bin"));
  // Prefer `$HOME` from the environment so callers (and tests) can point the
  // lookup at a specific Termux home; fall back to the OS value.
  const home = env.HOME?.trim() || homedir();
  dirs.push(
    join(home, ".local", "bin"),
    join(home, ".opencode", "bin"),
    join(home, "bin"),
    join(home, ".bun", "bin"),
  );
  return [...new Set(dirs)];
}

/** True when `path` is an executable regular file (not a directory or dead symlink). */
export function isExecutableFile(path: string): boolean {
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return false;
    // Windows has no executable bit; existence is the best signal there.
    if (process.platform === "win32") return true;
    return (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/**
 * Find the first runnable executable for any of `names` in `dirs`.
 * Returns the full path so the caller can spawn it without relying on PATH.
 */
export function findExecutable(names: readonly string[], dirs: readonly string[]): string | null {
  for (const name of names) {
    for (const dir of dirs) {
      const candidate = join(dir, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}
