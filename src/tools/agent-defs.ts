// Saved sub-agents: agents/<name>.md in the working directory.
//
//   ---
//   name: reviewer
//   description: Reviews diffs for bugs and style problems
//   role: review          # explore | review | work   (default explore, the least privilege)
//   max-steps: 8          # optional, capped
//   ---
//   You are a strict code reviewer ...        <- everything after the frontmatter is the personality
//
// Pure fs + string code: no UI, no orchestrator, so the CLI can use it without loading anything heavy.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { SubAgentRole } from "./harness-subagents";

export const AGENTS_DIR = "agents";

const MAX_FILE_BYTES = 64 * 1024;
const MAX_FILES = 50;
const MAX_PERSONALITY_CHARS = 6_000;
const MAX_DESC_CHARS = 140;
const MAX_FILE_STEPS = 12;
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const ROLES: readonly SubAgentRole[] = ["explore", "review", "work"];

export type AgentDef = {
  name: string;
  description: string;
  role: SubAgentRole;
  personality: string;
  maxSteps?: number;
  file: string; // relative to the working directory, for messages
};
export type LoadResult = { agents: AgentDef[]; problems: string[] };

const parseFrontmatter = (text: string): { meta: Record<string, string>; body: string } => {
  const m = text
    .replace(/^\uFEFF/, "")
    .match(/^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/);
  if (!m) return { meta: {}, body: text };
  const meta: Record<string, string> = {};
  for (const line of (m[1] ?? "").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const i = t.indexOf(":");
    if (i <= 0) continue;
    const key = t.slice(0, i).trim().toLowerCase();
    let val = t
      .slice(i + 1)
      .replace(/\s+#.*$/, "") // trailing "# comment"
      .trim();
    if (
      val.length >= 2 &&
      ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))
    ) {
      val = val.slice(1, -1);
    }
    meta[key] = val;
  }
  return { meta, body: m[2] ?? "" };
};

const oneLine = (s: string, n: number): string => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** Reads agents/*.md. Never throws: anything unusable is skipped and reported in `problems`. */
export const loadAgentDefs = (cwd: string = process.cwd()): LoadResult => {
  const dir = join(cwd, AGENTS_DIR);
  const agents: AgentDef[] = [];
  const problems: string[] = [];
  if (!existsSync(dir)) return { agents, problems };

  let files: string[];
  try {
    files = readdirSync(dir)
      .filter((f) => f.toLowerCase().endsWith(".md"))
      .sort();
  } catch (e) {
    return {
      agents,
      problems: [`${AGENTS_DIR}/: cannot read (${e instanceof Error ? e.message : String(e)})`],
    };
  }
  if (files.length > MAX_FILES)
    problems.push(`${AGENTS_DIR}/: only the first ${MAX_FILES} files are loaded`);

  const seen = new Set<string>();
  for (const f of files.slice(0, MAX_FILES)) {
    const rel = `${AGENTS_DIR}/${f}`;
    const path = join(dir, f);
    try {
      // lstat, not stat: a symlink in a cloned repo must not be able to pull ~/.ssh/id_rsa into a prompt
      const st = lstatSync(path);
      if (!st.isFile()) {
        problems.push(`${rel}: skipped (not a regular file; symlinks are ignored)`);
        continue;
      }
      if (st.size > MAX_FILE_BYTES) {
        problems.push(`${rel}: skipped (larger than ${MAX_FILE_BYTES / 1024} KB)`);
        continue;
      }

      const { meta, body } = parseFrontmatter(readFileSync(path, "utf8"));
      const name = (meta.name || f.replace(/\.md$/i, "")).trim().toLowerCase();
      if (!NAME_RE.test(name)) {
        problems.push(
          `${rel}: skipped (name "${name}" must be letters, digits, - or _, max 40 characters)`,
        );
        continue;
      }
      if (seen.has(name)) {
        problems.push(`${rel}: skipped (duplicate name "${name}")`);
        continue;
      }

      let personality = body.trim();
      if (!personality) {
        problems.push(`${rel}: skipped (no instructions after the frontmatter)`);
        continue;
      }
      if (personality.length > MAX_PERSONALITY_CHARS) {
        personality = `${personality.slice(0, MAX_PERSONALITY_CHARS)}\n…[truncated]`;
        problems.push(`${rel}: personality truncated at ${MAX_PERSONALITY_CHARS} characters`);
      }

      const wanted = (meta.role ?? "").toLowerCase();
      const role = ROLES.find((r) => r === wanted) ?? "explore";
      if (wanted && role !== wanted)
        problems.push(`${rel}: unknown role "${meta.role}", using explore`);

      const steps = meta["max-steps"] ? Number(meta["max-steps"]) : undefined;
      const maxSteps =
        steps !== undefined && Number.isInteger(steps) && steps > 0
          ? Math.min(steps, MAX_FILE_STEPS)
          : undefined;
      if (meta["max-steps"] && maxSteps === undefined) {
        problems.push(
          `${rel}: max-steps "${meta["max-steps"]}" is not a positive whole number, using the default`,
        );
      }

      seen.add(name);
      agents.push({
        name,
        role,
        personality,
        maxSteps,
        description: oneLine(meta.description || personality.split("\n")[0] || "", MAX_DESC_CHARS),
        file: rel,
      });
    } catch (e) {
      problems.push(`${rel}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { agents, problems };
};

const template = (name: string): string =>
  `---
name: ${name}
description: One line the parent agent reads to decide when to use this agent
# role: explore (read-only) | review (read-only) | work (can edit files)
role: explore
max-steps: 6
---
You are ${name}, a focused sub-agent.

How you work:
- (the approach, tone and priorities this agent should have)

What your report must contain:
- (what the parent needs back: findings, exact file paths, risks)
`;

/** Creates agents/<name>.md from a template. Never overwrites. */
export const scaffoldAgent = (
  name: string,
  cwd: string = process.cwd(),
): { ok: true; path: string } | { ok: false; error: string } => {
  const n = name.trim().toLowerCase();
  if (!NAME_RE.test(n)) {
    return {
      ok: false,
      error: `invalid name "${name}" (letters, digits, - or _, max 40 characters)`,
    };
  }
  const rel = `${AGENTS_DIR}/${n}.md`;
  try {
    mkdirSync(join(cwd, AGENTS_DIR), { recursive: true });
    writeFileSync(join(cwd, rel), template(n), { flag: "wx" }); // "wx": fail instead of overwrite
    return { ok: true, path: rel };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return {
      ok: false,
      error:
        code === "EEXIST" ? `${rel} already exists` : e instanceof Error ? e.message : String(e),
    };
  }
};
