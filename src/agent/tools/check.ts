/**
 * Project check tool.
 *
 * The shell tool can run anything, but diagnosing through it is expensive: the
 * model has to guess the project's command, then wade through a full test log
 * where the useful lines are buried. This tool does two things once:
 *
 *  1. picks the project's own narrowest check (typecheck, tests, lint, build);
 *  2. returns only the failures, relative paths and a one-line verdict.
 *
 * A passing check costs one line. A failing one costs at most
 * {@link MAX_ISSUE_LINES} lines, so a fix loop reads the error and re-runs the
 * same check instead of re-reading the whole suite.
 *
 * It is deliberately conservative: it never installs anything, prefers the
 * local `node_modules/.bin` binary, and reports "unavailable" when no check is
 * configured instead of guessing a command that would fail.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { errorMessage, readCappedStream } from "../../tools/harness-core";

export type CheckKind = "auto" | "types" | "test" | "lint" | "build";

const CHECK_KINDS: readonly CheckKind[] = ["auto", "types", "test", "lint", "build"];

/** Tests and builds can legitimately run for minutes; types/lint are faster. */
const CHECK_TIMEOUT_MS = 180_000;
const CHECK_OUTPUT_CAP = 512_000;
const MAX_ISSUE_LINES = 60;
const MAX_LINE_CHARS = 300;
const MAX_SUMMARY_LINES = 3;
/** Cascade limit for one file (tsc reports dozens of follow-on errors). */
const MAX_PER_FILE_ISSUES = 12;

export interface CheckOptions {
  localDir: string;
  /** auto (default) | types | test | lint | build. */
  kind?: string | null;
  /** Optional file or directory to scope a test run to. */
  scope?: string | null;
  isCancelled?: () => boolean;
  timeoutMs?: number;
}

export interface CheckResult {
  ok: boolean;
  output: string;
  command: string | null;
  kind: CheckKind;
}

type PackageManager = "bun" | "pnpm" | "yarn" | "npm";

interface Project {
  localDir: string;
  pm: PackageManager;
  scripts: Record<string, string>;
  deps: Record<string, string>;
  hasTsconfig: boolean;
  hasBunLock: boolean;
  hasVitest: boolean;
  hasJest: boolean;
  hasPytest: boolean;
  hasCargo: boolean;
  hasGo: boolean;
}

interface Selected {
  kind: CheckKind;
  command: string;
}

/** POSIX single-quote a value so a model-supplied scope cannot break the command. */
const quote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;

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
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") out[key] = entry;
  }
  return out;
};

const detectPackageManager = (localDir: string): PackageManager => {
  if (existsSync(join(localDir, "bun.lock")) || existsSync(join(localDir, "bun.lockb"))) {
    return "bun";
  }
  if (existsSync(join(localDir, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(localDir, "yarn.lock"))) return "yarn";
  return "npm";
};

const detectProject = (localDir: string): Project => {
  const pkg = readJson(join(localDir, "package.json"));
  const deps = {
    ...stringRecord(pkg?.dependencies),
    ...stringRecord(pkg?.devDependencies),
  };
  const hasFile = (...names: string[]): boolean =>
    names.some((name) => existsSync(join(localDir, name)));
  return {
    localDir,
    pm: detectPackageManager(localDir),
    scripts: stringRecord(pkg?.scripts),
    deps,
    hasTsconfig: hasFile("tsconfig.json", "jsconfig.json"),
    hasBunLock: hasFile("bun.lock", "bun.lockb", "bunfig.toml"),
    hasVitest: hasFile(
      "vitest.config.ts",
      "vitest.config.js",
      "vitest.config.mjs",
      "vitest.config.mts",
    ) || "vitest" in deps,
    hasJest:
      hasFile("jest.config.ts", "jest.config.js", "jest.config.mjs", "jest.config.cjs") ||
      "jest" in deps,
    hasPytest: hasFile("pytest.ini", "pyproject.toml", "tox.ini", "conftest.py"),
    hasCargo: hasFile("Cargo.toml"),
    hasGo: hasFile("go.mod"),
  };
};

const localBin = (project: Project, name: string): string | null => {
  const path = join(project.localDir, "node_modules", ".bin", name);
  return existsSync(path) ? quote(path) : null;
};

const runScript = (project: Project, name: string): string => {
  switch (project.pm) {
    case "yarn":
      return `yarn ${name}`;
    case "bun":
      return `bun run ${name}`;
    case "pnpm":
      return `pnpm run ${name}`;
    default:
      return `npm run ${name}`;
  }
};

const firstScript = (project: Project, names: readonly string[]): string | null => {
  for (const name of names) {
    const body = project.scripts[name];
    if (typeof body === "string" && body.trim() !== "") return name;
  }
  return null;
};

/** The scoped test command, using the runner directly so `path` narrows the run. */
const scopedTest = (project: Project, scope: string): string | null => {
  const target = quote(scope);
  if (project.hasVitest) {
    const bin = localBin(project, "vitest");
    if (bin) return `${bin} run ${target}`;
  }
  if (project.hasJest) {
    const bin = localBin(project, "jest");
    if (bin) return `${bin} --ci ${target}`;
  }
  if (project.hasBunLock) return `bun test ${target}`;
  if (project.hasPytest) return `python3 -m pytest ${target}`;
  return null;
};

const selectTypes = (project: Project): string | null => {
  const script = firstScript(project, [
    "typecheck",
    "type-check",
    "types",
    "check-types",
    "tsc",
  ]);
  if (script) return runScript(project, script);
  if (!project.hasTsconfig) return null;
  const tsc = localBin(project, "tsc");
  if (tsc) return `${tsc} --noEmit`;
  // Do not download a compiler just to answer a diagnostic question.
  if ("typescript" in project.deps) return "npx --no-install tsc --noEmit";
  return null;
};

const selectTest = (project: Project, scope: string | null): string | null => {
  if (scope) {
    const scoped = scopedTest(project, scope);
    if (scoped) return scoped;
  }
  const script = firstScript(project, ["test", "tests", "test:unit"]);
  if (script) return runScript(project, script);
  if (project.hasVitest) {
    const bin = localBin(project, "vitest");
    if (bin) return `${bin} run`;
  }
  if (project.hasJest) {
    const bin = localBin(project, "jest");
    if (bin) return `${bin} --ci`;
  }
  if (project.hasBunLock) return "bun test";
  if (project.hasPytest) return "python3 -m pytest -q";
  if (project.hasCargo) return "cargo test";
  if (project.hasGo) return "go test ./...";
  return null;
};

const selectLint = (project: Project): string | null => {
  const script = firstScript(project, ["lint", "check", "lint:ci"]);
  if (script) return runScript(project, script);
  const biome = localBin(project, "biome");
  if (biome) return `${biome} check .`;
  const eslint = localBin(project, "eslint");
  if (eslint) return `${eslint} .`;
  return null;
};

const selectBuild = (project: Project): string | null => {
  const script = firstScript(project, ["build", "compile"]);
  return script ? runScript(project, script) : null;
};

const normalizeKind = (raw: string | null | undefined): CheckKind => {
  const value = (raw ?? "").trim().toLowerCase();
  const aliases: Record<string, CheckKind> = {
    typecheck: "types",
    "type-check": "types",
    type: "types",
    tsc: "types",
    tests: "test",
    unit: "test",
    eslint: "lint",
    compile: "build",
  };
  if (value in aliases) return aliases[value] as CheckKind;
  return (CHECK_KINDS as readonly string[]).includes(value) ? (value as CheckKind) : "auto";
};

const selectCommand = (
  project: Project,
  kind: CheckKind,
  scope: string | null,
): Selected | null => {
  switch (kind) {
    case "types": {
      const command = selectTypes(project);
      return command ? { kind, command } : null;
    }
    case "test": {
      const command = selectTest(project, scope);
      return command ? { kind, command } : null;
    }
    case "lint": {
      const command = selectLint(project);
      return command ? { kind, command } : null;
    }
    case "build": {
      const command = selectBuild(project);
      return command ? { kind, command } : null;
    }
    default: {
      // Auto: the cheapest check that can prove the workspace still builds.
      for (const candidate of ["types", "lint", "test", "build"] as const) {
        const command =
          candidate === "types"
            ? selectTypes(project)
            : candidate === "lint"
              ? selectLint(project)
              : candidate === "test"
                ? selectTest(project, scope)
                : selectBuild(project);
        if (command) return { kind: candidate, command };
      }
      return null;
    }
  }
};

const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const ISSUE_RE =
  /(?:error|fail(?:ed|ure)?|panic|assertion(?:error)?|expected|received|✗|✕|✖|●|FAIL|ERROR|TS\d{4})/i;
const SUMMARY_RE =
  /(?:\b\d+\s+(?:pass(?:ed)?|fail(?:ed)?|error(?:s)?|warning(?:s)?|tests?|suites?|files?|problems?)\b|Tests?:|Test Suites?:|errors? found|warnings? found|Found \d+ error|Build (?:failed|succeeded)|Compiled)/i;
const NOISE_RE =
  /^(?:[>»$]\s|Resolving\b|Downloading\b|Installing\b|Compiling\b|Bundling\b|Transpiling\b|Loaded\b|Starting\b|Waiting\b|✓|✔|ok\b|PASS\b|\.+$)/i;

const cleanLines = (raw: string, localDir: string): string[] => {
  const prefix = localDir.endsWith("/") ? localDir : `${localDir}/`;
  const stripPrefix = (line: string): string =>
    localDir === "/" ? line : line.replaceAll(prefix, "");
  return raw
    .replace(ANSI_RE, "")
    .split("\n")
    .map((line) =>
      stripPrefix(line)
        .replace(/\s+$/u, "")
        .slice(0, MAX_LINE_CHARS),
    )
    .filter((line) => line.trim() !== "");
};

const dedupe = (lines: string[]): string[] => {
  const out: string[] = [];
  for (const line of lines) {
    if (out[out.length - 1] !== line) out.push(line);
  }
  return out;
};

const TSC_LINE_RE = /^(.+?)\(\d+,\d+\):\s+(?:error|warning)\b/;

/**
 * A single syntax error produces a cascade of follow-on errors in the same
 * file. Keep the first few per file (the root cause is almost always first)
 * and collapse the rest into one line, so the model fixes rather than reads.
 */
const trimCascades = (lines: string[]): string[] => {
  const perFile = new Map<string, number>();
  const omitted = new Map<string, number>();
  const kept: string[] = [];
  for (const line of lines) {
    const file = TSC_LINE_RE.exec(line)?.[1];
    if (!file) {
      kept.push(line);
      continue;
    }
    const count = (perFile.get(file) ?? 0) + 1;
    perFile.set(file, count);
    if (count <= MAX_PER_FILE_ISSUES) kept.push(line);
    else omitted.set(file, (omitted.get(file) ?? 0) + 1);
  }
  for (const [file, count] of omitted) {
    kept.push(`${file}: +${count} more errors (fix the first ones, then re-run check)`);
  }
  return kept;
};

const failureLines = (lines: string[]): { kept: string[]; omitted: number } => {
  const issues = dedupe(lines.filter((line) => ISSUE_RE.test(line) && !NOISE_RE.test(line)));
  const summaries = dedupe(lines.filter((line) => SUMMARY_RE.test(line))).slice(
    -MAX_SUMMARY_LINES,
  );
  const kept = trimCascades(
    dedupe([...issues, ...summaries.filter((line) => !issues.includes(line))]),
  );
  if (kept.length > 0) {
    return { kept: kept.slice(0, MAX_ISSUE_LINES), omitted: Math.max(0, kept.length - MAX_ISSUE_LINES) };
  }
  // No recognizable marker: show the tail rather than an empty failure.
  const tail = dedupe(lines).slice(-MAX_ISSUE_LINES);
  return { kept: tail, omitted: 0 };
};

const passLines = (lines: string[]): string[] => {
  const summaries = dedupe(lines.filter((line) => SUMMARY_RE.test(line))).slice(
    -MAX_SUMMARY_LINES,
  );
  return summaries;
};

const formatVerdict = (
  kind: CheckKind,
  command: string,
  passed: boolean,
  durationMs: number,
  extra?: string,
): string => {
  const seconds = (durationMs / 1000).toFixed(1);
  return `check ${kind}: ${passed ? "PASS" : "FAIL"} · \`${command}\` · ${seconds}s${
    extra ? ` · ${extra}` : ""
  }`;
};

/** Run one command and return its combined output plus exit status. */
const runCommand = async (
  command: string,
  localDir: string,
  timeoutMs: number,
  isCancelled: (() => boolean) | undefined,
): Promise<{ code: number; output: string; timedOut: boolean }> => {
  const proc = Bun.spawn(["bash", "-lc", command], {
    cwd: localDir,
    stdout: "pipe",
    stderr: "pipe",
  });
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
      readCappedStream(proc.stdout as ReadableStream<Uint8Array>, CHECK_OUTPUT_CAP),
      readCappedStream(proc.stderr as ReadableStream<Uint8Array>, CHECK_OUTPUT_CAP),
      proc.exited,
    ]);
    return {
      code,
      output: [stdout, stderr].filter(Boolean).join("\n").trim(),
      timedOut,
    };
  } finally {
    clearTimeout(timer);
    if (cancelPoll !== null) clearInterval(cancelPoll);
  }
};

/**
 * Run the narrowest configured project check and return a compact verdict.
 * Never throws: a spawn failure is reported as a failed check.
 */
export const runCheckTool = async (options: CheckOptions): Promise<CheckResult> => {
  const { localDir } = options;
  const kind = normalizeKind(options.kind);
  const scope = options.scope?.trim() || null;

  if (scope && scope.startsWith("-")) {
    return {
      ok: false,
      kind,
      command: null,
      output: `check ${kind}: unavailable · path must be a file or directory, not an option (${scope}).`,
    };
  }

  let project: Project;
  try {
    project = detectProject(localDir);
  } catch (e: unknown) {
    return {
      ok: false,
      kind,
      command: null,
      output: `check ${kind}: unavailable · could not inspect the project: ${errorMessage(e)}`,
    };
  }

  const selected = selectCommand(project, kind, scope);
  if (!selected) {
    return {
      ok: false,
      kind,
      command: null,
      output:
        `check ${kind}: unavailable · no ${kind === "auto" ? "typecheck, lint, test or build" : kind} command is configured. ` +
        `Use shell with the project's own command instead.`,
    };
  }

  const started = Date.now();
  try {
    const result = await runCommand(
      selected.command,
      localDir,
      options.timeoutMs ?? CHECK_TIMEOUT_MS,
      options.isCancelled,
    );
    const durationMs = Date.now() - started;
    const lines = cleanLines(result.output, localDir);

    if (result.timedOut) {
      const { kept } = failureLines(lines);
      return {
        ok: false,
        kind: selected.kind,
        command: selected.command,
        output: [
          formatVerdict(selected.kind, selected.command, false, durationMs, "timed out"),
          ...kept.slice(0, 20),
        ].join("\n"),
      };
    }

    if (result.code === 0) {
      const summaries = passLines(lines);
      return {
        ok: true,
        kind: selected.kind,
        command: selected.command,
        output: [formatVerdict(selected.kind, selected.command, true, durationMs), ...summaries].join(
          "\n",
        ),
      };
    }

    const { kept, omitted } = failureLines(lines);
    const body = [formatVerdict(selected.kind, selected.command, false, durationMs, `exit ${result.code}`)];
    if (kept.length === 0) {
      body.push("(no diagnostic lines captured; re-run with shell for the full log)");
    } else {
      body.push(...kept);
      if (omitted > 0) {
        body.push(
          `…[+${omitted} more lines; scope the check to one path or fix these first]`,
        );
      }
    }
    return {
      ok: false,
      kind: selected.kind,
      command: selected.command,
      output: body.join("\n"),
    };
  } catch (e: unknown) {
    return {
      ok: false,
      kind: selected.kind,
      command: selected.command,
      output: `check ${selected.kind}: FAIL · \`${selected.command}\` · ${errorMessage(e)}`,
    };
  }
};
