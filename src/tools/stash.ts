/**
 * Named skill stashes.
 *
 * A stash is a named collection of skills. A skill is a short markdown
 * instruction block the user can load into the agent context with Enter.
 *
 * Skills can come from three places:
 *   - `skills/<name>.md` in the workspace (the same convention as `agents/`)
 *   - the clipboard
 *   - a typed draft in the `/stash` dialog
 *
 * The store is per repo, alongside SESSIONS.json:
 *   ~/.tensor/<repo-folder>/STASHES.json
 *
 * Everything here is pure except the explicit load/save/list helpers, so the
 * rules are directly testable without a renderer.
 */
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const SKILLS_DIR = "skills";
export const STASHES_FILE = "STASHES.json";

/** A repo never holds more than this many stashes. */
export const MAX_STASHES = 50;
/** A stash never holds more than this many skills. */
export const MAX_SKILLS_PER_STASH = 50;
/** A single skill is capped so one paste cannot flood the decision window. */
export const MAX_SKILL_CHARS = 20_000;
/** Loaded skills per session. Oldest are dropped past this. */
export const MAX_LOADED_SKILLS = 5;
/** Total characters of loaded skill text sent with a turn. */
export const MAX_LOADED_SKILL_CHARS = 40_000;
/** Skill files larger than this are ignored while scanning `skills/`. */
export const MAX_SKILL_FILE_BYTES = 64 * 1024;
export const MAX_SKILL_FILES = 50;
export const MAX_NAME_CHARS = 40;

export type StashSkill = {
  /** Display name shown in the picker and in the loaded-skills block. */
  name: string;
  /** The instruction text injected into the agent context. */
  content: string;
  /** Where it came from (`skills/x.md`, "clipboard", "draft"), for display. */
  source: string | null;
  addedAt: number;
  /** Optional one-line summary used for automatic matching. */
  description?: string;
  /** Words or phrases that should auto-load this skill. */
  triggers?: string[];
  /** `false` opts a skill out of automatic loading. Defaults to true. */
  auto?: boolean;
};

export type Stash = {
  name: string;
  createdAt: number;
  updatedAt: number;
  skills: StashSkill[];
};

export type StashStore = {
  version: 1;
  /** When false, prompts never auto-load stashed skills. Defaults to true. */
  autoLoad: boolean;
  stashes: Stash[];
};

export type SkillFile = {
  name: string;
  description: string;
  file: string;
  content: string;
  triggers: string[];
  auto: boolean;
};

const NAME_RE = /^[\p{L}\p{N}][^/\\\p{C}]*$/u;

export const emptyStore = (): StashStore => ({ version: 1, autoLoad: true, stashes: [] });

/** Test-friendly home resolution: `TENSOR_STASH_HOME` wins over the real home. */
export const stashHome = (): string => process.env.TENSOR_STASH_HOME || os.homedir();

/** `~/.tensor/<repo-folder>/STASHES.json`, matching the session store layout. */
export function stashStorePath(cwd: string = process.cwd(), home: string = stashHome()): string {
  return path.join(home, ".tensor", path.basename(path.resolve(cwd)), STASHES_FILE);
}

const oneLine = (value: string, max: number): string => {
  const text = value.replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

const stripBom = (text: string): string => (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);

/** Trim, drop empties, de-duplicate case-insensitively. */
export function normalizeTriggers(raw: readonly string[] | undefined): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of raw ?? []) {
    const trigger = value.replace(/\s+/g, " ").trim();
    if (!trigger) continue;
    const key = trigger.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trigger);
  }
  return out.slice(0, 20);
}

/** Collapse whitespace but keep the user's casing. */
export function cleanName(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

export type NameResult = { ok: true; name: string } | { ok: false; error: string };

export function validateStashName(raw: string): NameResult {
  const name = cleanName(raw);
  if (!name) return { ok: false, error: "A stash needs a name" };
  if (name.length > MAX_NAME_CHARS) {
    return { ok: false, error: `Keep the name under ${MAX_NAME_CHARS} characters` };
  }
  if (!NAME_RE.test(name)) {
    return { ok: false, error: "Start with a letter or number; avoid slashes" };
  }
  return { ok: true, name };
}

export function validateSkillName(raw: string): NameResult {
  const name = cleanName(raw).replace(/^#+\s*/, "");
  if (!name) return { ok: false, error: "A skill needs a name" };
  if (name.length > MAX_NAME_CHARS) {
    return { ok: false, error: `Keep the name under ${MAX_NAME_CHARS} characters` };
  }
  if (!NAME_RE.test(name)) {
    return { ok: false, error: "Start with a letter or number; avoid slashes" };
  }
  return { ok: true, name };
}

export function findStash(store: StashStore, name: string): Stash | null {
  const needle = cleanName(name).toLowerCase();
  return store.stashes.find((stash) => stash.name.toLowerCase() === needle) ?? null;
}

const cloneStash = (stash: Stash): Stash => ({
  ...stash,
  skills: stash.skills.map((skill) => ({ ...skill })),
});

const cloneStore = (store: StashStore): StashStore => ({
  version: 1,
  autoLoad: store.autoLoad !== false,
  stashes: store.stashes.map(cloneStash),
});

/** Flip automatic loading on or off. Pure; the caller persists the result. */
export function setAutoLoad(store: StashStore, enabled: boolean): StashStore {
  return { ...cloneStore(store), autoLoad: enabled };
}

/** Drop the oldest stash when the per-repo cap is reached. */
const capStashes = (stashes: Stash[]): Stash[] => {
  if (stashes.length <= MAX_STASHES) return stashes;
  const capped = [...stashes];
  while (capped.length > MAX_STASHES) {
    let oldest = 0;
    for (let i = 1; i < capped.length; i++) {
      if ((capped[i] as Stash).createdAt < (capped[oldest] as Stash).createdAt) oldest = i;
    }
    capped.splice(oldest, 1);
  }
  return capped;
};

const capSkills = (skills: StashSkill[]): StashSkill[] => {
  if (skills.length <= MAX_SKILLS_PER_STASH) return skills;
  const capped = [...skills];
  while (capped.length > MAX_SKILLS_PER_STASH) {
    let oldest = 0;
    for (let i = 1; i < capped.length; i++) {
      if ((capped[i] as StashSkill).addedAt < (capped[oldest] as StashSkill).addedAt) oldest = i;
    }
    capped.splice(oldest, 1);
  }
  return capped;
};

export type CreateStashResult =
  | { ok: true; store: StashStore; stash: Stash }
  | { ok: false; error: string };

export function createStash(
  store: StashStore,
  rawName: string,
  now: number = Date.now(),
): CreateStashResult {
  const validated = validateStashName(rawName);
  if (!validated.ok) return validated;
  if (findStash(store, validated.name)) {
    return { ok: false, error: `A stash named "${validated.name}" already exists` };
  }

  const stash: Stash = {
    name: validated.name,
    createdAt: now,
    updatedAt: now,
    skills: [],
  };
  const next = cloneStore(store);
  next.stashes = capStashes([...next.stashes, stash]);
  return { ok: true, store: next, stash };
}

export type AddSkillInput = {
  name: string;
  content: string;
  source?: string | null;
  description?: string;
  triggers?: string[];
  auto?: boolean;
};

export type AddSkillResult =
  | { ok: true; store: StashStore; stash: Stash; skill: StashSkill; replaced: boolean }
  | { ok: false; error: string };

export function addSkillToStash(
  store: StashStore,
  stashName: string,
  input: AddSkillInput,
  now: number = Date.now(),
): AddSkillResult {
  const stash = findStash(store, stashName);
  if (!stash) return { ok: false, error: `No stash named "${cleanName(stashName)}"` };

  const validated = validateSkillName(input.name);
  if (!validated.ok) return validated;

  const content = input.content.trim();
  if (!content) return { ok: false, error: "A skill needs instructions" };
  if (content.length > MAX_SKILL_CHARS) {
    return {
      ok: false,
      error: `Skill is ${content.length} characters; keep it under ${MAX_SKILL_CHARS}`,
    };
  }

  const next = cloneStore(store);
  const target = findStash(next, stash.name) as Stash;
  const skill: StashSkill = {
    name: validated.name,
    content,
    source: input.source ?? null,
    addedAt: now,
  };
  const description = oneLine(input.description ?? "", 140);
  if (description) skill.description = description;
  const triggers = normalizeTriggers(input.triggers);
  if (triggers.length > 0) skill.triggers = triggers;
  if (input.auto === false) skill.auto = false;

  const existingIndex = target.skills.findIndex(
    (entry) => entry.name.toLowerCase() === skill.name.toLowerCase(),
  );
  const replaced = existingIndex !== -1;
  if (replaced) target.skills[existingIndex] = skill;
  else target.skills = capSkills([...target.skills, skill]);
  target.updatedAt = now;

  return { ok: true, store: next, stash: target, skill, replaced };
}

export type RemoveSkillResult =
  | { ok: true; store: StashStore; stash: Stash }
  | { ok: false; error: string };

export function removeSkillFromStash(
  store: StashStore,
  stashName: string,
  skillName: string,
  now: number = Date.now(),
): RemoveSkillResult {
  const stash = findStash(store, stashName);
  if (!stash) return { ok: false, error: `No stash named "${cleanName(stashName)}"` };

  const needle = cleanName(skillName).toLowerCase();
  if (!stash.skills.some((skill) => skill.name.toLowerCase() === needle)) {
    return { ok: false, error: `No skill named "${cleanName(skillName)}" in "${stash.name}"` };
  }

  const next = cloneStore(store);
  const target = findStash(next, stash.name) as Stash;
  target.skills = target.skills.filter((skill) => skill.name.toLowerCase() !== needle);
  target.updatedAt = now;
  return { ok: true, store: next, stash: target };
}

export type DeleteStashResult = { ok: true; store: StashStore } | { ok: false; error: string };

export function deleteStash(store: StashStore, stashName: string): DeleteStashResult {
  const stash = findStash(store, stashName);
  if (!stash) return { ok: false, error: `No stash named "${cleanName(stashName)}"` };
  const next = cloneStore(store);
  next.stashes = next.stashes.filter((entry) => entry.name !== stash.name);
  return { ok: true, store: next };
}

/** Parse optional YAML-ish frontmatter. Mirrors `agent-defs.ts`, intentionally small. */
function parseFrontmatter(text: string): { meta: Record<string, string>; body: string } {
  const match = stripBom(text).match(/^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/);
  if (!match) return { meta: {}, body: stripBom(text) };
  const meta: Record<string, string> = {};
  for (const line of (match[1] ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const index = trimmed.indexOf(":");
    if (index <= 0) continue;
    meta[trimmed.slice(0, index).trim().toLowerCase()] = trimmed
      .slice(index + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
  }
  return { meta, body: match[2] ?? "" };
}

const firstHeading = (body: string): string | null => {
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("#")) return trimmed.replace(/^#+\s*/, "").trim() || null;
    // The first non-empty line is a reasonable fallback only when it is short.
    if (trimmed.length <= MAX_NAME_CHARS) return trimmed;
    return null;
  }
  return null;
};

export type ParsedSkill = {
  name: string;
  description: string;
  content: string;
  triggers: string[];
  auto: boolean;
};

const falsey = (value: string | undefined): boolean =>
  value !== undefined && /^(?:false|no|off|0|disabled?)$/i.test(value.trim());

/** Turn markdown text into a skill: frontmatter name/description, then the body. */
export function parseSkillText(text: string, fallbackName: string): ParsedSkill {
  const { meta, body } = parseFrontmatter(text);
  const content = body.trim();
  const name =
    cleanName(meta.name ?? "") ||
    cleanName(firstHeading(content) ?? "") ||
    cleanName(fallbackName) ||
    "Untitled skill";
  const rawTriggers = (meta.triggers ?? "")
    .split(/[,;]/)
    .map((trigger) => trigger.trim())
    .filter(Boolean);
  return {
    name,
    description: oneLine(meta.description ?? "", 140),
    content,
    triggers: normalizeTriggers(rawTriggers),
    auto: !falsey(meta.autoload ?? meta.auto),
  };
}

/**
 * A typed draft: the first non-empty line is the name, everything after it is
 * the instruction text.
 */
export function skillFromDraft(
  text: string,
): { ok: true; skill: ParsedSkill } | { ok: false; error: string } {
  const lines = stripBom(text).split(/\r?\n/);
  let first = 0;
  while (first < lines.length && !(lines[first] ?? "").trim()) first++;
  const rawName = (lines[first] ?? "").replace(/^#+\s*/, "").trim();
  const validated = validateSkillName(rawName);
  if (!validated.ok) return validated;
  const content = lines
    .slice(first + 1)
    .join("\n")
    .trim();
  if (!content) return { ok: false, error: "Add the skill instructions under the first line" };
  return {
    ok: true,
    skill: { name: validated.name, description: "", content, triggers: [], auto: true },
  };
}

/** Read one markdown skill file. Only regular `.md` files are accepted. */
export function skillFromFile(
  filePath: string,
  cwd: string = process.cwd(),
): { ok: true; skill: SkillFile } | { ok: false; error: string } {
  const absolute = path.resolve(cwd, filePath);
  if (!/\.(md|markdown|txt)$/i.test(absolute)) {
    return { ok: false, error: "Skills must be .md, .markdown or .txt files" };
  }
  try {
    const stat = lstatSync(absolute);
    if (!stat.isFile()) {
      return { ok: false, error: "That path is not a regular file (symlinks are ignored)" };
    }
    if (stat.size > MAX_SKILL_FILE_BYTES) {
      return { ok: false, error: `File is larger than ${MAX_SKILL_FILE_BYTES / 1024} KB` };
    }
    const parsed = parseSkillText(
      readFileSync(absolute, "utf8"),
      path.basename(absolute, path.extname(absolute)),
    );
    if (!parsed.content) return { ok: false, error: "That file has no instructions" };
    return {
      ok: true,
      skill: {
        name: parsed.name,
        description: parsed.description,
        file: path.relative(cwd, absolute) || absolute,
        content: parsed.content,
        triggers: parsed.triggers,
        auto: parsed.auto,
      },
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** List usable skill files in `skills/`, sorted by name. Never throws. */
export function listSkillFiles(cwd: string = process.cwd()): SkillFile[] {
  const dir = path.join(cwd, SKILLS_DIR);
  if (!existsSync(dir)) return [];

  let files: string[];
  try {
    files = readdirSync(dir)
      .filter((file) => /\.(md|markdown|txt)$/i.test(file))
      .sort();
  } catch {
    return [];
  }

  const skills: SkillFile[] = [];
  for (const file of files.slice(0, MAX_SKILL_FILES)) {
    const result = skillFromFile(path.join(SKILLS_DIR, file), cwd);
    if (result.ok) skills.push(result.skill);
  }
  return skills;
}

export type LoadedSkill = {
  name: string;
  content: string;
  /** Who loaded it. Agent-loaded skills are evicted before manual ones. */
  origin?: "manual" | "agent";
};

/**
 * Words that carry no retrieval signal. Matching ignores them so a skill named
 * "Forms" does not load for every prompt that contains "the" or "use".
 */
const AUTO_STOPWORDS = new Set([
  "a",
  "about",
  "after",
  "again",
  "all",
  "also",
  "am",
  "an",
  "and",
  "any",
  "are",
  "as",
  "at",
  "be",
  "because",
  "been",
  "before",
  "being",
  "between",
  "both",
  "but",
  "by",
  "can",
  "could",
  "did",
  "do",
  "does",
  "doing",
  "done",
  "each",
  "else",
  "every",
  "for",
  "from",
  "had",
  "has",
  "have",
  "he",
  "her",
  "here",
  "hers",
  "him",
  "his",
  "how",
  "i",
  "if",
  "in",
  "into",
  "is",
  "it",
  "its",
  "just",
  "like",
  "may",
  "me",
  "might",
  "more",
  "most",
  "must",
  "my",
  "no",
  "not",
  "of",
  "on",
  "once",
  "only",
  "or",
  "other",
  "our",
  "out",
  "over",
  "own",
  "please",
  "same",
  "she",
  "should",
  "so",
  "some",
  "such",
  "than",
  "that",
  "the",
  "their",
  "them",
  "then",
  "there",
  "these",
  "they",
  "this",
  "those",
  "through",
  "to",
  "too",
  "under",
  "until",
  "up",
  "us",
  "very",
  "was",
  "we",
  "were",
  "what",
  "when",
  "where",
  "which",
  "while",
  "who",
  "whom",
  "why",
  "will",
  "with",
  "would",
  "you",
  "your",
  "yours",
]);

const splitWords = (text: string): string[] => {
  const spaced = text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  return spaced.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
};

/** Tiny stemmer: plural, -ing and -ed forms should meet their root. */
const stemWord = (word: string): string => {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 5 && word.endsWith("ing")) {
    const stem = word.slice(0, -3);
    return /([a-z])\1$/.test(stem) ? stem.slice(0, -1) : stem;
  }
  if (word.length > 4 && word.endsWith("ed")) return word.slice(0, -2);
  if (word.length > 4 && word.endsWith("es")) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
};

const meaningfulWords = (text: string): string[] => {
  const out: string[] = [];
  for (const raw of splitWords(text)) {
    if (AUTO_STOPWORDS.has(raw)) continue;
    const stem = stemWord(raw);
    if (stem.length < 2 || AUTO_STOPWORDS.has(stem)) continue;
    out.push(stem);
  }
  return out;
};

const wordSet = (text: string): Set<string> => new Set(meaningfulWords(text));

/** True when every meaningful word in `phrase` appears in the prompt. */
const phraseMatches = (phrase: string, promptWords: Set<string>): boolean => {
  const words = meaningfulWords(phrase);
  return words.length > 0 && words.every((word) => promptWords.has(word));
};

const scoreSkill = (
  promptWords: Set<string>,
  stashName: string,
  skill: StashSkill,
  stashMatched: boolean,
): { score: number; reason: string } => {
  let score = 0;
  const reasons: string[] = [];

  if (stashMatched) {
    score += 8;
    reasons.push(`stash "${stashName}"`);
  }

  const nameWords = meaningfulWords(skill.name);
  const nameHits = nameWords.filter((word) => promptWords.has(word));
  if (nameWords.length > 0 && nameHits.length === nameWords.length) {
    score += 8;
    reasons.push(`name "${skill.name}"`);
  } else if (nameHits.length > 0) {
    score += nameHits.length * 5;
    reasons.push(`name "${nameHits.join(", ")}"`);
  }

  const triggerHits = (skill.triggers ?? []).filter((trigger) =>
    phraseMatches(trigger, promptWords),
  );
  if (triggerHits.length > 0) {
    score += triggerHits.length * 10;
    reasons.push(`trigger "${triggerHits[0]}"`);
  }

  const descriptionHits = meaningfulWords(skill.description ?? "").filter((word) =>
    promptWords.has(word),
  );
  if (descriptionHits.length > 0) {
    score += Math.min(descriptionHits.length * 2, 6);
    reasons.push("description");
  }

  return { score, reason: reasons.join(" + ") || "name" };
};

export type RankedSkill = {
  stash: string;
  skill: StashSkill;
  score: number;
};

export type RankSkillsOptions = {
  /** Skill names already loaded, skipped case-insensitively. */
  exclude?: readonly string[];
};

/**
 * Rank every auto-loadable skill by how well it fits the prompt. The ranking is
 * only an ordering hint for the catalog; nothing here loads a skill by itself.
 */
export function rankSkills(
  prompt: string,
  store: StashStore,
  options: RankSkillsOptions = {},
): RankedSkill[] {
  const promptWords = wordSet(prompt);
  const excluded = new Set((options.exclude ?? []).map((name) => name.trim().toLowerCase()));
  const ranked: RankedSkill[] = [];

  for (const stash of store.stashes) {
    const stashMatched = phraseMatches(stash.name, promptWords);
    for (const skill of stash.skills) {
      if (skill.auto === false) continue;
      if (excluded.has(skill.name.toLowerCase())) continue;
      const scored = scoreSkill(promptWords, stash.name, skill, stashMatched);
      ranked.push({ stash: stash.name, skill, score: scored.score });
    }
  }

  return ranked.sort(
    (left, right) =>
      right.score - left.score ||
      right.skill.addedAt - left.skill.addedAt ||
      left.skill.name.localeCompare(right.skill.name),
  );
}

/** A compact catalog is enough for the agent to decide what it needs. */
export const MAX_CATALOG_SKILLS = 40;
export const MAX_CATALOG_CHARS = 4_000;
const MAX_CATALOG_DESCRIPTION_CHARS = 100;

export type CatalogOptions = {
  maxSkills?: number;
  maxChars?: number;
  /** Skill names already loaded, hidden from the catalog. */
  exclude?: readonly string[];
};

/**
 * Build the "these skills exist" block appended to every turn. Only names,
 * descriptions and triggers are included — never the instructions themselves.
 * `load_skill` fetches the body when the agent decides it needs one.
 */
export function formatSkillCatalog(
  prompt: string,
  store: StashStore,
  options: CatalogOptions = {},
): string {
  if (store.autoLoad === false) return "";
  const ranked = rankSkills(prompt, store, { exclude: options.exclude });
  if (ranked.length === 0) return "";

  const maxSkills = Math.max(1, options.maxSkills ?? MAX_CATALOG_SKILLS);
  const maxChars = Math.max(200, options.maxChars ?? MAX_CATALOG_CHARS);
  const header =
    "===== AVAILABLE STASHED SKILLS (saved by the user; call load_skill with the exact name only when this task needs one) =====";
  const footer = "===== END AVAILABLE STASHED SKILLS =====";
  const lines: string[] = [];
  let used = header.length + footer.length + 2;

  for (const entry of ranked.slice(0, maxSkills)) {
    const description = entry.skill.description
      ? ` — ${oneLine(entry.skill.description, MAX_CATALOG_DESCRIPTION_CHARS)}`
      : "";
    const triggers = entry.skill.triggers?.length
      ? ` (triggers: ${entry.skill.triggers.slice(0, 3).join(", ")})`
      : "";
    const line = `- [${entry.stash}] ${entry.skill.name}${description}${triggers}`;
    if (used + line.length + 1 > maxChars) break;
    used += line.length + 1;
    lines.push(line);
  }

  const remaining = ranked.length - lines.length;
  if (remaining > 0) {
    const note = `- … and ${remaining} more; run /stash list to see them.`;
    if (used + note.length + 1 <= maxChars) lines.push(note);
  }

  if (lines.length === 0) return "";
  return `${header}\n${lines.join("\n")}\n${footer}`;
}

export type SkillLookup =
  | { ok: true; stash: string; skill: StashSkill }
  | { ok: false; error: string; suggestions: string[] };

const allSkills = (store: StashStore): { stash: string; skill: StashSkill }[] =>
  store.stashes.flatMap((stash) => stash.skills.map((skill) => ({ stash: stash.name, skill })));

/**
 * Resolve `Skill`, `Stash/Skill`, or a unique case-insensitive match. Returns
 * suggestions instead of guessing when a name is ambiguous.
 */
export function findSkill(store: StashStore, raw: string): SkillLookup {
  const query = cleanName(raw);
  if (!query) return { ok: false, error: "Name a skill to load", suggestions: [] };

  const slash = query.indexOf("/");
  if (slash !== -1) {
    const stashName = query.slice(0, slash).trim();
    const skillName = query.slice(slash + 1).trim();
    const stash = findStash(store, stashName);
    if (!stash) {
      return { ok: false, error: `No stash named "${stashName}"`, suggestions: [] };
    }
    const skill = stash.skills.find(
      (entry) => entry.name.toLowerCase() === skillName.toLowerCase(),
    );
    if (skill) return { ok: true, stash: stash.name, skill };
    return {
      ok: false,
      error: `No skill named "${skillName}" in "${stash.name}"`,
      suggestions: stash.skills.slice(0, 5).map((entry) => `${stash.name}/${entry.name}`),
    };
  }

  const matches = allSkills(store).filter(
    (entry) => entry.skill.name.toLowerCase() === query.toLowerCase(),
  );
  if (matches.length === 1) {
    const match = matches[0] as { stash: string; skill: StashSkill };
    return { ok: true, stash: match.stash, skill: match.skill };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      error: `"${query}" exists in more than one stash; use "stash/skill"`,
      suggestions: matches.slice(0, 5).map((entry) => `${entry.stash}/${entry.skill.name}`),
    };
  }

  const needle = query.toLowerCase();
  const suggestions = allSkills(store)
    .filter(
      (entry) =>
        entry.skill.name.toLowerCase().includes(needle) ||
        needle.includes(entry.skill.name.toLowerCase()),
    )
    .slice(0, 5)
    .map((entry) => `${entry.stash}/${entry.skill.name}`);
  return {
    ok: false,
    error: `No skill named "${query}"`,
    suggestions,
  };
}

/** The block appended to the agent task while skills are loaded. */
export function formatLoadedSkills(skills: LoadedSkill[]): string {
  if (skills.length === 0) return "";
  const body = skills
    .map((skill, index) => `[Skill ${index + 1}: ${skill.name}]\n${skill.content.trim()}`)
    .join("\n\n");
  return (
    "===== LOADED SKILLS (stashed instructions loaded for this session; apply them to this task) =====\n" +
    `${body}\n` +
    "===== END LOADED SKILLS ====="
  );
}

/** One-line description for the picker. */
export function describeSkill(skill: StashSkill | SkillFile): string {
  const description = "description" in skill ? skill.description : "";
  if (description) return description;
  const source = "source" in skill ? skill.source : skill.file;
  return source ?? `${skill.content.length} chars`;
}

const asString = (value: unknown): string | null => (typeof value === "string" ? value : null);

const normalizeSkill = (raw: unknown): StashSkill | null => {
  if (raw === null || typeof raw !== "object") return null;
  const entry = raw as Record<string, unknown>;
  const name = asString(entry.name);
  const content = asString(entry.content);
  if (!name?.trim() || !content?.trim()) return null;
  const triggers = Array.isArray(entry.triggers)
    ? normalizeTriggers(
        entry.triggers.filter((value): value is string => typeof value === "string"),
      )
    : [];
  const skill: StashSkill = {
    name: cleanName(name),
    content: content.length > MAX_SKILL_CHARS ? content.slice(0, MAX_SKILL_CHARS) : content,
    source: asString(entry.source),
    addedAt: typeof entry.addedAt === "number" ? entry.addedAt : 0,
  };
  const description = oneLine(asString(entry.description) ?? "", 140);
  if (description) skill.description = description;
  if (triggers.length > 0) skill.triggers = triggers;
  if (entry.auto === false) skill.auto = false;
  return skill;
};

const normalizeStash = (raw: unknown): Stash | null => {
  if (raw === null || typeof raw !== "object") return null;
  const entry = raw as Record<string, unknown>;
  const name = asString(entry.name);
  if (!name?.trim()) return null;
  const createdAt = typeof entry.createdAt === "number" ? entry.createdAt : 0;
  const skills: StashSkill[] = [];
  const seenSkills = new Set<string>();
  if (Array.isArray(entry.skills)) {
    for (const rawSkill of entry.skills) {
      const skill = normalizeSkill(rawSkill);
      if (!skill) continue;
      const key = skill.name.toLowerCase();
      if (seenSkills.has(key)) continue;
      seenSkills.add(key);
      skills.push(skill);
    }
  }
  return {
    name: cleanName(name),
    createdAt,
    updatedAt: typeof entry.updatedAt === "number" ? entry.updatedAt : createdAt,
    skills: capSkills(skills),
  };
};

/** Coerce any JSON value into a valid store. Corrupt data becomes empty, never fatal. */
export function normalizeStore(raw: unknown): StashStore {
  if (raw === null || typeof raw !== "object") return emptyStore();
  const stashes = (raw as { stashes?: unknown }).stashes;
  if (!Array.isArray(stashes)) return emptyStore();
  const autoLoad = (raw as { autoLoad?: unknown }).autoLoad !== false;

  const seen = new Set<string>();
  const normalized: Stash[] = [];
  for (const entry of stashes) {
    const stash = normalizeStash(entry);
    if (!stash) continue;
    const key = stash.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(stash);
  }
  return { version: 1, autoLoad, stashes: capStashes(normalized) };
}

export async function loadStashStore(
  cwd: string = process.cwd(),
  home: string = stashHome(),
): Promise<StashStore> {
  try {
    return normalizeStore(JSON.parse(await readFile(stashStorePath(cwd, home), "utf8")));
  } catch {
    return emptyStore();
  }
}

export async function saveStashStore(
  store: StashStore,
  cwd: string = process.cwd(),
  home: string = stashHome(),
): Promise<void> {
  const file = stashStorePath(cwd, home);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(normalizeStore(store), null, 2), "utf8");
}

export type StashCommand =
  | { kind: "open" }
  | { kind: "new"; name: string }
  | { kind: "add"; stash: string; file: string }
  | { kind: "load"; stash: string; skill: string }
  | { kind: "auto"; enabled: boolean | null }
  | { kind: "list" }
  | { kind: "clear" }
  | { kind: "help" }
  | { kind: "invalid"; error: string };

/** Split arguments, honoring quotes so a path with spaces stays one argument. */
function splitArgs(input: string): string[] | null {
  const out: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let started = false;

  for (const char of input) {
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      started = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (started) {
        out.push(current);
        current = "";
        started = false;
      }
      continue;
    }
    current += char;
    started = true;
  }
  if (quote) return null;
  if (started) out.push(current);
  return out;
}

/** Parse `/stash ...` arguments. Pure, so command tests can cover it. */
export function parseStashArgs(input: string): StashCommand {
  const parts = splitArgs(input.trim());
  if (parts === null) return { kind: "invalid", error: "Unbalanced quote" };
  const [sub, ...rest] = parts;
  if (!sub) return { kind: "open" };

  switch (sub.toLowerCase()) {
    case "new":
    case "create": {
      const name = rest.join(" ").trim();
      if (!name) return { kind: "invalid", error: "Usage: /stash new <name>" };
      return { kind: "new", name };
    }
    case "add": {
      const stash = rest[0] ?? "";
      const file = rest.slice(1).join(" ").trim();
      if (!stash || !file) {
        return { kind: "invalid", error: "Usage: /stash add <stash> <path-to-skill.md>" };
      }
      return { kind: "add", stash, file };
    }
    case "load": {
      const stash = rest[0] ?? "";
      const skill = rest.slice(1).join(" ").trim();
      if (!stash || !skill) {
        return { kind: "invalid", error: "Usage: /stash load <stash> <skill>" };
      }
      return { kind: "load", stash, skill };
    }
    case "list":
    case "ls":
      return { kind: "list" };
    case "auto": {
      const value = (rest[0] ?? "").trim().toLowerCase();
      if (!value) return { kind: "auto", enabled: null };
      if (["on", "enable", "enabled", "true", "yes"].includes(value)) {
        return { kind: "auto", enabled: true };
      }
      if (["off", "disable", "disabled", "false", "no"].includes(value)) {
        return { kind: "auto", enabled: false };
      }
      return { kind: "invalid", error: "Usage: /stash auto [on|off]" };
    }
    case "clear":
      return { kind: "clear" };
    case "help":
    case "?":
      return { kind: "help" };
    default:
      return { kind: "invalid", error: `Unknown /stash action "${sub}"` };
  }
}

export const STASH_HELP = [
  "/stash                          open the stash picker",
  "/stash new <name>               create a named stash",
  "/stash add <stash> <file.md>    add a skill file to a stash",
  "/stash load <stash> <skill>     load a stashed skill into the agent",
  "/stash auto [on|off]            let the agent discover saved skills on demand",
  "/stash list                     list stashes and their skills",
  "/stash clear                    unload every loaded skill",
  "/stash-info                     show every way to use stashes",
].join("\n");

/** Full guide shown by `/stash-info`: commands, picker keys and discovery rules. */
export const STASH_INFO = [
  "Stashes are named collections of saved skill instructions.",
  "",
  "Commands",
  "  /stash                      open the interactive stash picker",
  "  /stash new <name>           create a named stash",
  "  /stash add <stash> <file>   add a skills/*.md file to a stash",
  "  /stash load <stash> <skill> load a skill into the agent for this session",
  "  /stash auto [on|off]        turn skill discovery on or off",
  "  /stash list                 list stashes, skills and discovery state",
  "  /stash clear                unload every loaded skill",
  "  /stash help                 show the short command list",
  "  /stash-info                 show this guide",
  "",
  "Picker",
  "  stashes: Enter opens · n new stash · d delete",
  "  skills:  Enter loads into the agent · a add skill · x remove skill",
  "  add:     Enter adds a skills/*.md file · p pastes the clipboard",
  "           n types a new skill · ctrl+s saves · esc goes back",
  "",
  "How discovery works",
  "  The agent does NOT auto-load a stashed skill just because it exists.",
  "  Each turn it sees a compact catalog of skill names, descriptions and",
  "  triggers. It calls load_skill only when it decides the skill is important",
  "  for carrying out the current task. Loaded skills persist for the session.",
  "",
  "Skill frontmatter",
  "  ---",
  "  name: Strict reviewer",
  "  description: Reviews diffs for bugs and style",
  "  triggers: review, diff, code review",
  "  autoload: true",
  "  ---",
  "  Set autoload: false to keep a skill out of the catalog; it can still be",
  "  loaded by name.",
].join("\n");
