/**
 * Shared helpers for launching subscription ACP servers.
 *
 * The adapters are ordinary commands, but users configure them as strings. A
 * JSON argv array is accepted for paths with spaces; otherwise the string is
 * split with quote awareness. The same helpers are used to run a provider's
 * login/status command, so every subscription provider behaves consistently.
 */

import { spawn } from "node:child_process";
import { delimiter, join } from "node:path";
import { isExecutableFile, isTermux, termuxSearchDirs } from "../../platform";

/** Split a configured command into argv. */
export function parseCommand(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed) && parsed.every((part) => typeof part === "string")) {
        return parsed.map((part) => part.trim()).filter(Boolean);
      }
    } catch {
      // Fall through to shell-like splitting.
    }
  }

  const parts: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (const char of trimmed) {
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current) {
        parts.push(current);
        current = "";
      }
      continue;
    }
    current += char;
  }
  if (current) parts.push(current);
  return parts;
}

/** First argv token of a configured command, used for PATH probes. */
export function firstCommandToken(command: string): string {
  return parseCommand(command)[0] ?? "";
}

/**
 * Directories searched for bare command names.
 *
 * On Termux the native userland lives under `$PREFIX/bin`, and some installers
 * put binaries in `~/.local/bin` / `~/.opencode/bin`. Those dirs are not always
 * on PATH when Tensor is launched outside an interactive login shell, so add
 * them explicitly instead of reporting a working binary as missing.
 */
export function commandSearchDirs(): string[] {
  const dirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  if (!isTermux()) return dirs;
  for (const dir of termuxSearchDirs()) {
    if (!dirs.includes(dir)) dirs.push(dir);
  }
  return dirs;
}

/**
 * Resolve a command to an existing path.
 *
 * Absolute/relative paths are checked directly. Bare names are looked up on
 * PATH (plus Termux's extra bins); the resolved path is returned so a caller
 * can spawn it without depending on PATH again.
 */
export function resolveCommand(command: string): string | null {
  if (!command) return null;
  if (command.includes("/") || command.includes("\\")) {
    return isExecutableFile(command) ? command : null;
  }
  const extensions =
    process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";") : [""];
  for (const dir of commandSearchDirs()) {
    for (const ext of extensions) {
      const candidate = join(dir, `${command}${ext}`);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

/** True when a command resolves on PATH (or is an existing path). */
export function commandExists(command: string): boolean {
  return resolveCommand(command) !== null;
}

export interface CapturedCommand {
  code: number | null;
  stdout: string;
  stderr: string;
  spawnError?: string;
}

/** Run a command with piped stdio, bounded by `timeoutMs`. */
export function runCommandCapture(
  argv: readonly string[],
  cwd: string,
  timeoutMs = 15_000,
): Promise<CapturedCommand> {
  const [command, ...args] = argv;
  if (!command) {
    return Promise.resolve({ code: null, stdout: "", stderr: "", spawnError: "Command is empty" });
  }

  return new Promise<CapturedCommand>((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result: CapturedCommand) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const child = spawn(command, args, {
      cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout = `${stdout}${chunk}`.slice(-16_000);
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-16_000);
    });
    child.on("error", (error) => {
      finish({ code: null, stdout, stderr, spawnError: error.message });
    });
    child.on("exit", (code) => {
      finish({ code, stdout, stderr });
    });

    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      finish({ code: null, stdout, stderr, spawnError: `Timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    timer.unref?.();
  });
}

export interface InheritedCommand {
  code: number | null;
  error?: string;
}

/**
 * Run a command attached to the caller's terminal. Used for interactive
 * sign-ins, where the CLI owns the browser/code-paste flow.
 */
export function runCommandInherit(argv: readonly string[], cwd: string): Promise<InheritedCommand> {
  const [command, ...args] = argv;
  if (!command) return Promise.resolve({ code: null, error: "Command is empty" });

  return new Promise<InheritedCommand>((resolve) => {
    const child = spawn(command, args, {
      cwd,
      env: process.env,
      stdio: "inherit",
    });
    child.on("error", (error) => resolve({ code: null, error: error.message }));
    child.on("exit", (code) => resolve({ code }));
  });
}

/** Default package runner for the published ACP adapters. */
export function packageRunnerCommand(pkg: string): string {
  if (commandExists("npx")) return `npx -y ${pkg}`;
  if (commandExists("bunx")) return `bunx ${pkg}`;
  return `npx -y ${pkg}`;
}
