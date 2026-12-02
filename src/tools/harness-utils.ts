import fs from "node:fs";
import os from "node:os";
import path, { isAbsolute, join, relative } from "node:path";
import type Cencori from "cencori";
import { encode } from "gpt-tokenizer";
import {
  readFileContent,
  scanRepositoryNames,
  searchRepository,
  writeFileContent,
} from "./fileHandler";
import { PROMPT_CLEANER_SYSTEM_PROMPT } from "./harness-prompts";
import { actionPlanSchema, fileActionSchema, toolDecisionSchema } from "./harness-schemas";

export const countTokens = (text: string): number => encode(text).length;

export const extractJson = (raw: string): string =>
  raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();

export const pickWord = (words: string[]): string => {
  const word = words[Math.floor(Math.random() * words.length)];
  if (word === undefined) throw new Error("pickWord: words array is empty");
  return word;
};

export const isValidDecision = (value: unknown): boolean => {
  const result = toolDecisionSchema.safeParse(value);
  return result.success;
};

export const isValidFileAction = (value: unknown): boolean => {
  const result = fileActionSchema.safeParse(value);
  return result.success;
};

export const isValidActionPlan = (value: unknown): boolean => {
  const result = actionPlanSchema.safeParse(value);
  return result.success;
};

export const BASECODE_FILE = process.env.BASECODE_README_ID || "TENSOR.md";

/** Project-guide files Tensor looks for, in preference order. */
export const REPO_GUIDE_FILES = ["TENSOR.md", "AGENTS.md"] as const;

/**
 * Candidate guide names: an explicit `BASECODE_README_ID` override first, then
 * the defaults. `searchRepository` matches case-insensitively, so `agents.md`
 * and `AGENTS.md` both count.
 */
export const repoGuideFileNames = (): string[] => {
  const names = [BASECODE_FILE, ...REPO_GUIDE_FILES];
  return [...new Set(names.map((name) => name.trim()).filter(Boolean))];
};

export type RepoGuide = {
  /** Basename as it appears on disk (preserves the file's case). */
  name: string;
  /** Path relative to the workspace root. */
  path: string;
  content: string;
};

/**
 * Locate the project guide for a workspace. A root-level guide wins over a
 * nested one; within the same level, `TENSOR.md` wins over `AGENTS.md`.
 */
export const findRepoGuide = async (localDir: string): Promise<RepoGuide | null> => {
  const candidates = repoGuideFileNames();

  // Root first: a repo-level guide is the intended convention, so it beats a
  // copy that happens to live in a nested package. One readdir handles the
  // common case without walking the whole tree twice.
  let rootFiles: string[] = [];
  try {
    const entries = await fs.promises.readdir(localDir, { withFileTypes: true });
    rootFiles = entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
  } catch {
    rootFiles = [];
  }
  for (const candidate of candidates) {
    const name = rootFiles.find((file) => file.toLowerCase() === candidate.toLowerCase());
    if (name) {
      return {
        name,
        path: name,
        content: await readFileContent(join(localDir, name)),
      };
    }
  }

  // Fallback: recursive search. Candidate order still decides, and the
  // shallowest match within one candidate wins.
  for (const candidate of candidates) {
    const matches = await searchRepository(localDir, candidate, { matchType: "exact" });
    const files = matches.filter((match) => match.type === "file");
    if (files.length === 0) continue;
    files.sort((a, b) => a.path.split(/[\\/]/).length - b.path.split(/[\\/]/).length);
    const relativePath = files[0]?.path;
    if (!relativePath) continue;
    return {
      name: path.basename(relativePath),
      path: relativePath,
      content: await readFileContent(join(localDir, relativePath)),
    };
  }
  return null;
};

/** Generates a unique REPO_MAP.json path under ~/.basecode/<folder-name>/ */
export const getRepoMapFile = (localDir: string = process.cwd()): string => {
  const normalizedDir = path.resolve(localDir);
  const folderName = path.basename(normalizedDir);
  return path.join(os.homedir(), ".tensor", folderName, "REPO_MAP.json");
};

export const getMemoryMapFile = (localDir: string = process.cwd()): string => {
  const normalizedDir = path.resolve(localDir);
  const folderName = path.basename(normalizedDir);
  return path.join(os.homedir(), ".tensor", folderName, "MEMORY.MD");
};

export const updatePathData = async (localDir: string = process.cwd()) => {
  const repoMapPath = getRepoMapFile(localDir);
  const repoMap = await scanRepositoryNames(localDir);
  await fs.promises.mkdir(path.dirname(repoMapPath), { recursive: true });
  await writeFileContent(repoMapPath, JSON.stringify(repoMap), {
    overwrite: true,
  });
};

/** Rescan the tree, persist to ~/.basecode/<folder-name>/REPO_MAP.json, return the serialized map. */
export const refreshRepoMap = async (localDir: string): Promise<string> => {
  const repoMapPath = getRepoMapFile(localDir);
  const repoMap = JSON.stringify(await scanRepositoryNames(localDir));
  await fs.promises.mkdir(path.dirname(repoMapPath), { recursive: true });
  await writeFileContent(repoMapPath, repoMap, { overwrite: true });
  return repoMap;
};

export const loadRepoContext = async (
  localDir: string,
): Promise<{
  repoMap: string;
  repoContextString: string;
  hasBasecode: boolean;
  basecodeFile: RepoGuide | null;
}> => {
  const repoMapPath = getRepoMapFile(localDir);

  let repoMap: string;
  try {
    repoMap = await refreshRepoMap(localDir);
  } catch (scanErr) {
    if (!fs.existsSync(repoMapPath)) throw scanErr;
    repoMap = await readFileContent(repoMapPath);
  }

  const basecodeFile = await findRepoGuide(localDir);
  const hasBasecode = basecodeFile !== null;
  const repoContextString = basecodeFile
    ? basecodeFile.content
    : `### REPO FILE PATHS\n${repoMap}\n\nAsk the user to run /init to get started.`;

  return { repoMap, repoContextString, hasBasecode, basecodeFile };
};

export const resolveWorkspacePath = (
  localDir: string,
  targetFile: string,
): { fullPath: string; displayPath: string } => {
  const fullPath = targetFile.startsWith(localDir)
    ? targetFile
    : isAbsolute(targetFile)
      ? join(localDir, targetFile.replace(/^\/+/, ""))
      : join(localDir, targetFile);

  const displayPath = relative(localDir, fullPath) || targetFile;
  return { fullPath, displayPath };
};

type cencoriObjectType = InstanceType<typeof Cencori>;

export const cleanUserPrompt = async (
  rawPrompt: string,
  modelId: string,
  cencoriInstance: cencoriObjectType,
  repoMap?: string,
  repoContextString?: string,
): Promise<string> => {
  const trimmedRaw = rawPrompt.trim();
  if (!trimmedRaw) return rawPrompt;

  try {
    const res = await cencoriInstance.ai.chat({
      model: modelId,
      messages: [
        { role: "system", content: PROMPT_CLEANER_SYSTEM_PROMPT },
        {
          role: "user",
          content:
            `REPO MAP:\n${repoMap ?? "(none)"}\n\n` +
            `REPO CONTEXT:\n${repoContextString ?? "(none)"}\n\n` +
            `RAW USER TASK:\n${trimmedRaw}`,
        },
      ],
      temperature: 0.1,
      maxTokens: 300,
    });
    const cleaned = res.content.trim();
    return cleaned || rawPrompt;
  } catch {
    return rawPrompt;
  }
};

interface RepoMapNode {
  path: string;
  type: "file" | "directory";
  children?: RepoMapNode[];
}

export const flattenRepoMap = (raw: string): string[] => {
  const paths: string[] = [];

  const isEnvFile = (path: string): boolean => {
    const filename = path.split("/").pop() ?? "";
    return filename === ".env" || filename.startsWith(".env.");
  };

  const walk = (nodes: unknown): void => {
    if (!Array.isArray(nodes)) return;
    for (const node of nodes) {
      if (!node || typeof node !== "object") continue;
      const n = node as RepoMapNode;
      if (n.type === "file" && typeof n.path === "string") {
        if (!isEnvFile(n.path)) paths.push(n.path);
      } else if (n.type === "directory" && Array.isArray(n.children)) {
        walk(n.children);
      }
    }
  };

  try {
    const parsed: unknown = JSON.parse(raw);
    walk(parsed);
  } catch {
    /* malformed JSON — return whatever was collected, likely empty */
  }

  return paths;
};

export const getCurrentGitBranch = () => {
  const result = Bun.spawnSync(["git", "branch", "--show-current"]);
  const branch = result.stdout.toString().trim();

  return `${branch}`;
};

export type DiffStats = {
  files: number;
  additions: number;
  deletions: number;
  /** True when `git diff` failed and the line counts are incomplete. */
  partial?: boolean;
  /** Short human-readable reason for `partial`, e.g. "corrupt git object". */
  reason?: string;
};

const emptyDiffStats = (): DiffStats => ({ files: 0, additions: 0, deletions: 0 });

type GitRun = { ok: boolean; out: string; err: string };

/** Run git with captured output, including stderr for diagnostics. */
const runGitDetailed = (args: string[]): GitRun => {
  try {
    const result = Bun.spawnSync(["git", ...args]);
    return {
      ok: result.exitCode === 0,
      out: result.stdout.toString(),
      err: result.stderr.toString(),
    };
  } catch (err) {
    return {
      ok: false,
      out: "",
      err: err instanceof Error ? err.message : String(err),
    };
  }
};

/** Run git with captured output; null when git is missing or exits non-zero. */
const runGit = (args: string[]): string | null => {
  const result = runGitDetailed(args);
  return result.ok ? result.out : null;
};

/** Turn the raw git stderr into something that fits in the status bar. */
export const diffFailureReason = (stderr: string): string => {
  const text = stderr.toLowerCase();
  if (text.includes("unable to read") || text.includes("loose object")) {
    return "corrupt git object";
  }
  if (
    text.includes("unknown revision") ||
    text.includes("bad revision") ||
    text.includes("needed a single revision")
  ) {
    return "no commits yet";
  }
  if (text.includes("not a git repository")) return "not a git repo";
  if (text.includes("not found") || text.includes("enoent")) return "git unavailable";
  return "git diff failed";
};

/** Sum `--numstat` lines. Binary entries use "-" and count as zero lines. */
export const sumNumstat = (output: string | null): DiffStats => {
  const totals = emptyDiffStats();
  if (!output) return totals;
  for (const line of output.split("\n")) {
    if (!line.trim()) continue;
    const [add, del] = line.split("\t");
    totals.additions += Number(add) || 0;
    totals.deletions += Number(del) || 0;
    totals.files++;
  }
  return totals;
};

/** One status line per changed path, including untracked files. */
const statusFileCount = (): number => {
  const output = runGit(["status", "--porcelain=v1"]);
  if (!output) return 0;
  return output.split("\n").filter((line) => line.trim().length > 0).length;
};

/**
 * New files never appear in `git diff HEAD`. Count their lines as additions so
 * a turn that only creates files still moves the status bar. Bounded so a big
 * untracked directory cannot stall the UI thread.
 */
const untrackedAdditions = (): { files: number; additions: number } => {
  const output = runGit(["ls-files", "--others", "--exclude-standard", "-z"]);
  if (!output) return { files: 0, additions: 0 };
  const paths = output.split("\0").filter(Boolean).slice(0, 200);
  let additions = 0;
  for (const p of paths) {
    try {
      const stat = fs.statSync(p);
      if (!stat.isFile() || stat.size > 512 * 1024) continue;
      const text = fs.readFileSync(p, "utf8");
      if (text.includes("\0")) continue;
      if (text.length > 0) {
        additions += text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
      }
    } catch {
      // A file can disappear between `ls-files` and the read; ignore it.
    }
  }
  return { files: paths.length, additions };
};

/**
 * Change counters for the status bar.
 *
 * `git diff HEAD` is the fast path for line counts, but it omits untracked
 * files and fails outright when HEAD cannot be read (unborn branch, shallow
 * clone, corrupt object). `git status` is the source of truth for the file
 * count, so a dirty tree never renders as "0 changes".
 */
export const getDiffStats = (ref: string = "HEAD"): DiffStats => {
  const diff = runGitDetailed(["diff", "--numstat", ref]);
  const tracked = sumNumstat(diff.ok ? diff.out : null);
  const untracked = untrackedAdditions();
  const files = statusFileCount() || tracked.files + untracked.files;

  return {
    files,
    additions: tracked.additions + untracked.additions,
    deletions: tracked.deletions,
    // The file count still comes from `git status`; only the line counters are
    // incomplete, so the UI can avoid presenting them as an exact zero.
    partial: !diff.ok && files > 0,
    reason: diff.ok ? undefined : diffFailureReason(diff.err),
  };
};

export const getDetailedDiff = (ref: string = "HEAD"): string => {
  const logResult = Bun.spawnSync(["git", "log", "-n", "2", ref]);
  const logOutput = logResult.stdout.toString().trim();

  const diffResult = Bun.spawnSync(["git", "diff", `${ref}~2`]);
  const diffOutput = diffResult.stdout.toString().trim();

  if (!logOutput && !diffOutput) return "No changes or history found.";

  return `=== RECENT COMMITS ===\n${logOutput}\n\n=== CHANGES (Since ${ref}~2) ===\n${diffOutput}`.slice(
    0,
    100_000,
  );
};

/**
 * Compact, non-git-task view of the working tree.
 *
 * A full `git diff HEAD~2` can be 100k chars and is paid on every turn even
 * when the task has nothing to do with git. Status + diffstat + recent commit
 * subjects keep the agent aware of user changes (so it does not overwrite them)
 * while staying small; the agent can still run `git diff` itself when it needs
 * the exact hunks. Git-intent tasks keep using {@link getDetailedDiff}.
 */
export const getWorkingTreeSummary = (ref: string = "HEAD"): string => {
  const status = Bun.spawnSync(["git", "status", "--short"]);
  const log = Bun.spawnSync(["git", "log", "-n", "3", "--oneline", ref]);
  const stat = Bun.spawnSync(["git", "diff", "--stat", ref]);

  const statusText = status.stdout.toString().trim();
  const logText = log.stdout.toString().trim();
  const statText = stat.stdout.toString().trim();
  if (!statusText && !logText && !statText) return "No changes or history found.";

  return (
    `=== RECENT COMMITS ===\n${logText || "(none)"}\n\n` +
    `=== CHANGED FILES ===\n${statusText || "(clean)"}\n\n` +
    `=== DIFF STAT ===\n${statText || "(none)"}`
  ).slice(0, 4_000);
};
export const getLatestDiff = (ref: string = "HEAD"): string => {
  const result = Bun.spawnSync(["git", "show", "--format=", "--no-color", ref]);

  if (result.exitCode !== 0) {
    return `Could not diff "${ref}": ${result.stderr.toString().trim()}`;
  }

  const diff = result.stdout.toString().replace(/\r\n/g, "\n");

  return diff.trim() ? diff : "No changes found.";
};
export const getUncommittedDiff = (color: boolean = false): string => {
  const result = Bun.spawnSync(["git", "diff", "HEAD", color ? "--color=always" : "--no-color"]);

  if (result.exitCode !== 0) {
    return `Could not diff working tree: ${result.stderr.toString().trim()}`;
  }

  const diff = result.stdout.toString().replace(/\r\n/g, "\n");

  return diff.trim() ? diff : "No uncommitted changes found.";
};
export type ProviderData = { api_key: string; status_active: boolean };
export type ProviderKeyStore = Record<string, ProviderData>;

export const PROVIDER_KEY_STORE = process.env.PROVIDER_KEY_STORE || "PROVIDERS.json";
export const getProviderStoragePath = () =>
  path.join(os.homedir(), ".tensor", PROVIDER_KEY_STORE as string);

export const readProviderStore = (): ProviderKeyStore => {
  const storagePath = getProviderStoragePath();
  if (!fs.existsSync(storagePath)) return {};

  try {
    const fileContent = fs.readFileSync(storagePath, "utf-8");
    return JSON.parse(fileContent);
  } catch {
    return {};
  }
};
export const writeProviderStore = (store: ProviderKeyStore): void => {
  const storagePath = getProviderStoragePath();
  try {
    fs.mkdirSync(path.dirname(storagePath), { recursive: true });
    fs.writeFileSync(storagePath, JSON.stringify(store, null, 2), "utf-8");
  } catch (error) {
    console.error("Failed to write provider store:", error);
  }
};
