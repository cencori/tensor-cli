/**
 * File-scoped linter diagnostics.
 *
 * LSP diagnostics cover many lint rules when a language server is running, but
 * not every workspace has a linter LSP installed or healthy. This module runs the
 * project's own linter on a single file and returns compact diagnostics so the
 * agent loop can fix issues before claiming a long-running task is done.
 *
 * It is deliberately conservative: never installs anything, prefers local
 * binaries, uses file-scoped commands when possible, and returns null when no
 * linter is configured or the linter cannot run.
 */

import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { readCappedStream } from "../../tools/harness-core";

export interface LintDiagnosticOptions {
  root: string;
  file: string;
  displayPath: string;
  timeoutMs?: number;
  isCancelled?: () => boolean;
}

interface LintCommand {
  name: string;
  cmd: string[];
  cwd: string;
}

const DEFAULT_TIMEOUT_MS = 20_000;
const OUTPUT_CAP = 256_000;
const MAX_LINES = 40;
const MAX_LINE_CHARS = 280;

const readJson = (path: string): Record<string, unknown> | null => {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
};

const stringRecord = (value: unknown): Record<string, string> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
};

const localBin = (root: string, name: string): string | null => {
  const p = join(root, "node_modules", ".bin", name);
  return existsSync(p) ? p : null;
};

const hasDep = (deps: Record<string, string>, name: string): boolean => name in deps;

const fileArg = (root: string, file: string): string => {
  const rel = relative(root, file);
  return rel && !rel.startsWith("..") ? rel : file;
};

const biomeCommand = (
  root: string,
  file: string,
  deps: Record<string, string>,
): LintCommand | null => {
  const hasConfig =
    existsSync(join(root, "biome.json")) ||
    existsSync(join(root, "biome.jsonc")) ||
    hasDep(deps, "@biomejs/biome");
  if (!hasConfig) return null;
  const bin = localBin(root, "biome");
  const target = fileArg(root, file);
  if (bin) {
    return {
      name: "biome",
      cmd: [bin, "lint", "--reporter=github", "--no-errors-on-unmatched", target],
      cwd: root,
    };
  }
  if (hasDep(deps, "@biomejs/biome")) {
    return {
      name: "biome",
      cmd: [
        "npx",
        "--no-install",
        "biome",
        "lint",
        "--reporter=github",
        "--no-errors-on-unmatched",
        target,
      ],
      cwd: root,
    };
  }
  return null;
};

const eslintCommand = (
  root: string,
  file: string,
  deps: Record<string, string>,
): LintCommand | null => {
  const hasConfig =
    [
      "eslint.config.js",
      "eslint.config.mjs",
      "eslint.config.cjs",
      "eslint.config.ts",
      ".eslintrc",
      ".eslintrc.js",
      ".eslintrc.cjs",
      ".eslintrc.json",
      ".eslintrc.yml",
      ".eslintrc.yaml",
    ].some((n) => existsSync(join(root, n))) || hasDep(deps, "eslint");
  if (!hasConfig) return null;
  const bin = localBin(root, "eslint");
  const target = fileArg(root, file);
  if (bin)
    return {
      name: "eslint",
      cmd: [bin, "--format", "unix", "--no-error-on-unmatched-pattern", target],
      cwd: root,
    };
  if (hasDep(deps, "eslint")) {
    return {
      name: "eslint",
      cmd: [
        "npx",
        "--no-install",
        "eslint",
        "--format",
        "unix",
        "--no-error-on-unmatched-pattern",
        target,
      ],
      cwd: root,
    };
  }
  return null;
};

const oxlintCommand = (
  root: string,
  file: string,
  deps: Record<string, string>,
): LintCommand | null => {
  const hasConfig = existsSync(join(root, ".oxlintrc.json")) || hasDep(deps, "oxlint");
  if (!hasConfig) return null;
  const bin = localBin(root, "oxlint");
  const target = fileArg(root, file);
  if (bin) return { name: "oxlint", cmd: [bin, "-f", "unix", target], cwd: root };
  if (hasDep(deps, "oxlint")) {
    return {
      name: "oxlint",
      cmd: ["npx", "--no-install", "oxlint", "-f", "unix", target],
      cwd: root,
    };
  }
  return null;
};

const ruffCommand = (root: string, file: string): LintCommand | null => {
  const hasConfig =
    existsSync(join(root, "ruff.toml")) ||
    existsSync(join(root, ".ruff.toml")) ||
    existsSync(join(root, "pyproject.toml"));
  if (!hasConfig) return null;
  const target = fileArg(root, file);
  return { name: "ruff", cmd: ["ruff", "check", "--output-format=concise", target], cwd: root };
};

const selectLintCommand = (root: string, file: string): LintCommand | null => {
  const pkg = readJson(join(root, "package.json"));
  const deps = {
    ...stringRecord(pkg?.dependencies),
    ...stringRecord(pkg?.devDependencies),
  };
  const ext = file.toLowerCase();

  // JS/TS/web files: prefer biome, then oxlint, then eslint.
  if (/\.(?:[cm]?[jt]sx?|jsonc?|css|graphql|gql)$/.test(ext)) {
    return (
      biomeCommand(root, file, deps) ??
      oxlintCommand(root, file, deps) ??
      eslintCommand(root, file, deps)
    );
  }
  if (/\.py$/.test(ext)) return ruffCommand(root, file);
  return (
    biomeCommand(root, file, deps) ??
    oxlintCommand(root, file, deps) ??
    eslintCommand(root, file, deps)
  );
};

// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape stripping requires matching ESC.
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

const normalizeOutput = (raw: string, root: string): string[] => {
  const prefix = root.endsWith("/") ? root : `${root}/`;
  return raw
    .replace(ANSI_RE, "")
    .split("\n")
    .map((line) => line.replaceAll(prefix, "").replace(/\s+$/u, "").slice(0, MAX_LINE_CHARS))
    .filter((line) => line.trim() !== "");
};

const isDiagnosticLine = (line: string): boolean =>
  /(?:error|warning|::error|::warning|\bERROR\b|\bWARN\b|\bE\d{3,}\b|\bW\d{3,}\b)/i.test(line) &&
  !/^(?:Found \d+ error|Checked \d+ file|✖ \d+ problem)/i.test(line.trim());

const summaryLine = (line: string): boolean =>
  /(?:Found \d+|✖ \d+|problems?|errors?|warnings?|Checked \d+ file)/i.test(line);

const formatDiagnostics = (name: string, displayPath: string, lines: string[]): string | null => {
  const diagnostics = lines.filter(isDiagnosticLine);
  if (diagnostics.length === 0) return null;
  const summaries = lines.filter((l) => summaryLine(l) && !diagnostics.includes(l));
  const picked = [...diagnostics, ...summaries].slice(0, MAX_LINES);
  const more =
    diagnostics.length > MAX_LINES
      ? [
          `…[+${diagnostics.length - MAX_LINES} more lint diagnostics; run check kind=lint for full output]`,
        ]
      : [];
  return [`Lint (${name}) issues in ${displayPath}:`, ...picked, ...more].join("\n");
};

const runCommand = async (
  cmd: string[],
  cwd: string,
  timeoutMs: number,
  isCancelled?: () => boolean,
): Promise<{ code: number; output: string; timedOut: boolean } | null> => {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  } catch {
    return null;
  }

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {}
  }, timeoutMs);
  const cancelPoll = isCancelled
    ? setInterval(() => {
        if (isCancelled()) {
          try {
            proc.kill();
          } catch {}
        }
      }, 100)
    : null;
  try {
    const [stdout, stderr, code] = await Promise.all([
      readCappedStream(proc.stdout as ReadableStream<Uint8Array>, OUTPUT_CAP),
      readCappedStream(proc.stderr as ReadableStream<Uint8Array>, OUTPUT_CAP),
      proc.exited,
    ]);
    return {
      code,
      output: [stdout, stderr].filter(Boolean).join("\n"),
      timedOut,
    };
  } finally {
    clearTimeout(timer);
    if (cancelPoll !== null) clearInterval(cancelPoll);
  }
};

/**
 * Run the project's configured linter on one file. Returns a compact diagnostic
 * block, or null when no linter is configured / file is clean / lint cannot run.
 */
export async function lintDiagnosticsForFile(
  options: LintDiagnosticOptions,
): Promise<string | null> {
  const root = resolve(options.root);
  const file = resolve(root, options.file);
  if (!existsSync(file)) return null;

  const selected = selectLintCommand(root, file);
  if (!selected) return null;

  const result = await runCommand(
    selected.cmd,
    selected.cwd,
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    options.isCancelled,
  );
  if (!result || result.timedOut) return null;

  // Exit 0 usually means clean; some linters still emit warnings, so check output.
  const lines = normalizeOutput(result.output, root);
  if (result.code === 0 && !lines.some(isDiagnosticLine)) return null;
  return formatDiagnostics(selected.name, options.displayPath, lines);
}
