import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addSkillToStash,
  createStash,
  deleteStash,
  describeSkill,
  emptyStore,
  findSkill,
  findStash,
  formatLoadedSkills,
  formatSkillCatalog,
  listSkillFiles,
  loadStashStore,
  MAX_CATALOG_SKILLS,
  MAX_SKILLS_PER_STASH,
  MAX_STASHES,
  normalizeStore,
  parseSkillText,
  parseStashArgs,
  rankSkills,
  removeSkillFromStash,
  saveStashStore,
  setAutoLoad,
  skillFromDraft,
  skillFromFile,
  stashStorePath,
  validateStashName,
} from "./stash";

const dirs: string[] = [];

const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("stash names", () => {
  test("accepts a human name and collapses whitespace", () => {
    expect(validateStashName("  Frontend   polish ")).toEqual({
      ok: true,
      name: "Frontend polish",
    });
  });

  test("accepts punctuation that is safe in a display name", () => {
    expect(validateStashName("React: forms")).toEqual({ ok: true, name: "React: forms" });
    expect(validateStashName("frontend's polish")).toEqual({
      ok: true,
      name: "frontend's polish",
    });
  });

  test("rejects empty, overlong and unsafe names", () => {
    expect(validateStashName("   ").ok).toBe(false);
    expect(validateStashName("x".repeat(41)).ok).toBe(false);
    expect(validateStashName("../escape").ok).toBe(false);
    expect(validateStashName("-leading").ok).toBe(false);
  });
});

describe("createStash", () => {
  test("creates a named stash with no skills", () => {
    const result = createStash(emptyStore(), "React", 100);
    if (!result.ok) throw new Error(result.error);
    expect(result.stash).toEqual({ name: "React", createdAt: 100, updatedAt: 100, skills: [] });
    expect(result.store.stashes).toHaveLength(1);
  });

  test("is case-insensitive about duplicates", () => {
    const first = createStash(emptyStore(), "React", 100);
    if (!first.ok) throw new Error(first.error);
    const second = createStash(first.store, "react", 200);
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.error).toContain("already exists");
  });

  test("never mutates the input store", () => {
    const store = emptyStore();
    createStash(store, "React", 100);
    expect(store.stashes).toHaveLength(0);
  });

  test("evicts the oldest stash past the cap", () => {
    let store = emptyStore();
    for (let i = 0; i < MAX_STASHES + 2; i++) {
      const result = createStash(store, `stash-${i}`, i);
      if (!result.ok) throw new Error(result.error);
      store = result.store;
    }
    expect(store.stashes).toHaveLength(MAX_STASHES);
    expect(findStash(store, "stash-0")).toBeNull();
    expect(findStash(store, "stash-1")).toBeNull();
    expect(findStash(store, `stash-${MAX_STASHES + 1}`)).not.toBeNull();
  });
});

describe("skills in a stash", () => {
  const withStash = () => {
    const result = createStash(emptyStore(), "React", 1);
    if (!result.ok) throw new Error(result.error);
    return result.store;
  };

  test("adds a skill and records its source", () => {
    const result = addSkillToStash(
      withStash(),
      "react",
      { name: "Forms", content: "Use react-hook-form.", source: "skills/forms.md" },
      5,
    );
    if (!result.ok) throw new Error(result.error);
    expect(result.skill).toEqual({
      name: "Forms",
      content: "Use react-hook-form.",
      source: "skills/forms.md",
      addedAt: 5,
    });
    expect(result.replaced).toBe(false);
  });

  test("replaces a skill with the same name instead of duplicating it", () => {
    const first = addSkillToStash(withStash(), "React", { name: "Forms", content: "old" }, 5);
    if (!first.ok) throw new Error(first.error);
    const second = addSkillToStash(first.store, "React", { name: "forms", content: "new" }, 6);
    if (!second.ok) throw new Error(second.error);
    expect(second.replaced).toBe(true);
    expect(second.stash.skills).toHaveLength(1);
    expect(second.stash.skills[0]?.content).toBe("new");
  });

  test("rejects an unknown stash, empty content and oversized content", () => {
    expect(addSkillToStash(withStash(), "missing", { name: "x", content: "y" }).ok).toBe(false);
    expect(addSkillToStash(withStash(), "React", { name: "x", content: "   " }).ok).toBe(false);
    expect(
      addSkillToStash(withStash(), "React", { name: "x", content: "z".repeat(20_001) }).ok,
    ).toBe(false);
  });

  test("evicts the oldest skill past the per-stash cap", () => {
    let store = withStash();
    for (let i = 0; i < MAX_SKILLS_PER_STASH + 1; i++) {
      const result = addSkillToStash(store, "React", { name: `skill-${i}`, content: "body" }, i);
      if (!result.ok) throw new Error(result.error);
      store = result.store;
    }
    const stash = findStash(store, "React");
    expect(stash?.skills).toHaveLength(MAX_SKILLS_PER_STASH);
    expect(stash?.skills.some((skill) => skill.name === "skill-0")).toBe(false);
  });

  test("removes a skill and deletes a stash", () => {
    const added = addSkillToStash(withStash(), "React", { name: "Forms", content: "body" }, 5);
    if (!added.ok) throw new Error(added.error);
    const removed = removeSkillFromStash(added.store, "React", "forms", 6);
    if (!removed.ok) throw new Error(removed.error);
    expect(removed.stash.skills).toHaveLength(0);
    expect(removeSkillFromStash(removed.store, "React", "missing").ok).toBe(false);

    const deleted = deleteStash(removed.store, "React");
    if (!deleted.ok) throw new Error(deleted.error);
    expect(deleted.store.stashes).toHaveLength(0);
    expect(deleteStash(deleted.store, "React").ok).toBe(false);
  });

  test("describes a skill from its source when it has no description", () => {
    expect(
      describeSkill({ name: "Forms", content: "body", source: "skills/forms.md", addedAt: 1 }),
    ).toBe("skills/forms.md");
  });
});

describe("parsing skill text", () => {
  test("reads frontmatter name and description and strips the frontmatter", () => {
    const parsed = parseSkillText(
      [
        "---",
        "name: Strict reviewer",
        "description: Reviews diffs",
        "---",
        "# Ignore",
        "",
        "Be strict.",
      ].join("\n"),
      "fallback",
    );
    expect(parsed.name).toBe("Strict reviewer");
    expect(parsed.description).toBe("Reviews diffs");
    expect(parsed.content).toContain("Be strict.");
    expect(parsed.content).not.toContain("---");
  });

  test("falls back to the first heading, then the file name", () => {
    expect(parseSkillText("# Forms\n\nUse a schema.", "x").name).toBe("Forms");
    expect(parseSkillText("No heading here, just text.", "from-file").name).toBe(
      "No heading here, just text.",
    );
    expect(parseSkillText("", "from-file").name).toBe("from-file");
  });

  test("strips a BOM when there is no frontmatter", () => {
    expect(parseSkillText("\uFEFF# Forms\n\nUse a schema.", "x").content).toBe(
      "# Forms\n\nUse a schema.",
    );
  });

  test("builds a skill from a typed draft", () => {
    const result = skillFromDraft("\n#  Terse answers\n\nAnswer in one sentence.\n");
    if (!result.ok) throw new Error(result.error);
    expect(result.skill.name).toBe("Terse answers");
    expect(result.skill.content).toBe("Answer in one sentence.");
  });

  test("rejects a draft with only a name", () => {
    expect(skillFromDraft("Only a name").ok).toBe(false);
    expect(skillFromDraft("").ok).toBe(false);
  });
});

describe("skill files", () => {
  test("lists markdown files in skills/ and skips unsafe or oversized ones", () => {
    const cwd = tempDir("tensor-stash-files-");
    mkdirSync(join(cwd, "skills"), { recursive: true });
    writeFileSync(
      join(cwd, "skills", "forms.md"),
      "---\nname: Forms\ndescription: Form help\n---\nUse a schema.",
    );
    writeFileSync(join(cwd, "skills", "notes.txt"), "# Notes\n\nWrite things down.");
    writeFileSync(join(cwd, "skills", "ignored.json"), "{}");
    writeFileSync(join(cwd, "outside.md"), "# Outside\n\nNope.");

    const skills = listSkillFiles(cwd);
    expect(skills.map((skill) => skill.name).sort()).toEqual(["Forms", "Notes"]);
    expect(skills.find((skill) => skill.name === "Forms")?.description).toBe("Form help");
    expect(skills.every((skill) => skill.file.startsWith("skills/"))).toBe(true);
  });

  test("returns an empty list when skills/ does not exist", () => {
    expect(listSkillFiles(tempDir("tensor-stash-empty-"))).toEqual([]);
  });

  test("reads a file and rejects non-files and wrong extensions", () => {
    const cwd = tempDir("tensor-stash-file-");
    writeFileSync(join(cwd, "skill.md"), "# One\n\nDo the thing.");
    const result = skillFromFile("skill.md", cwd);
    if (!result.ok) throw new Error(result.error);
    expect(result.skill.name).toBe("One");
    expect(result.skill.file).toBe("skill.md");

    expect(skillFromFile("skill.json", cwd).ok).toBe(false);
    expect(skillFromFile("missing.md", cwd).ok).toBe(false);

    const target = join(cwd, "real.md");
    writeFileSync(target, "# Real\n\nbody");
    symlinkSync(target, join(cwd, "link.md"));
    expect(skillFromFile("link.md", cwd).ok).toBe(false);
  });
});

describe("store persistence", () => {
  test("round-trips through ~/.tensor/<repo>/STASHES.json", async () => {
    const cwd = tempDir("tensor-stash-repo-");
    const home = tempDir("tensor-stash-home-");
    const created = createStash(emptyStore(), "React", 1);
    if (!created.ok) throw new Error(created.error);
    const added = addSkillToStash(created.store, "React", { name: "Forms", content: "body" }, 2);
    if (!added.ok) throw new Error(added.error);

    await saveStashStore(added.store, cwd, home);
    expect(stashStorePath(cwd, home)).toBe(
      join(home, ".tensor", cwd.split("/").pop() ?? "", "STASHES.json"),
    );
    const loaded = await loadStashStore(cwd, home);
    expect(loaded.stashes[0]?.name).toBe("React");
    expect(loaded.stashes[0]?.skills[0]?.content).toBe("body");
  });

  test("a missing or corrupt file becomes an empty store", async () => {
    const cwd = tempDir("tensor-stash-repo-");
    const home = tempDir("tensor-stash-home-");
    expect((await loadStashStore(cwd, home)).stashes).toEqual([]);

    mkdirSync(join(home, ".tensor", cwd.split("/").pop() ?? ""), { recursive: true });
    writeFileSync(join(home, ".tensor", cwd.split("/").pop() ?? "", "STASHES.json"), "{not json");
    expect((await loadStashStore(cwd, home)).stashes).toEqual([]);
  });

  test("normalizes unknown shapes and de-duplicates names", () => {
    const store = normalizeStore({
      stashes: [
        {
          name: "React",
          skills: [
            { name: "Forms", content: "body" },
            { name: "forms", content: "again" },
          ],
        },
        { name: "react", skills: [] },
        { name: "", skills: [] },
        null,
      ],
    });
    expect(store.stashes).toHaveLength(1);
    expect(store.stashes[0]?.skills).toHaveLength(1);
    expect(store.stashes[0]?.skills[0]?.addedAt).toBe(0);
    expect(normalizeStore(null).stashes).toEqual([]);
    expect(normalizeStore({ stashes: "nope" }).stashes).toEqual([]);
  });
});

describe("loaded skill block", () => {
  test("is empty when nothing is loaded", () => {
    expect(formatLoadedSkills([])).toBe("");
  });

  test("labels every loaded skill and marks the end", () => {
    const block = formatLoadedSkills([
      { name: "Forms", content: "Use a schema." },
      { name: "Tests", content: "Write a failing test first." },
    ]);
    expect(block).toContain("[Skill 1: Forms]");
    expect(block).toContain("[Skill 2: Tests]");
    expect(block).toContain("Write a failing test first.");
    expect(block).toContain("END LOADED SKILLS");
  });
});

describe("parseStashArgs", () => {
  test("opens the picker with no arguments", () => {
    expect(parseStashArgs("")).toEqual({ kind: "open" });
    expect(parseStashArgs("   ")).toEqual({ kind: "open" });
  });

  test("parses new, add, load, list, clear and help", () => {
    expect(parseStashArgs("new Frontend polish")).toEqual({
      kind: "new",
      name: "Frontend polish",
    });
    expect(parseStashArgs('add react "skills/my forms.md"')).toEqual({
      kind: "add",
      stash: "react",
      file: "skills/my forms.md",
    });
    expect(parseStashArgs("load react Forms")).toEqual({
      kind: "load",
      stash: "react",
      skill: "Forms",
    });
    expect(parseStashArgs("list")).toEqual({ kind: "list" });
    expect(parseStashArgs("clear")).toEqual({ kind: "clear" });
    expect(parseStashArgs("help")).toEqual({ kind: "help" });
  });

  test("reports incomplete or unknown actions", () => {
    expect(parseStashArgs("new").kind).toBe("invalid");
    expect(parseStashArgs("add react").kind).toBe("invalid");
    expect(parseStashArgs("load react").kind).toBe("invalid");
    expect(parseStashArgs('add react "unclosed').kind).toBe("invalid");
    expect(parseStashArgs("wat").kind).toBe("invalid");
  });

  test("parses the auto switch", () => {
    expect(parseStashArgs("auto")).toEqual({ kind: "auto", enabled: null });
    expect(parseStashArgs("auto on")).toEqual({ kind: "auto", enabled: true });
    expect(parseStashArgs("auto off")).toEqual({ kind: "auto", enabled: false });
    expect(parseStashArgs("auto maybe").kind).toBe("invalid");
  });
});

const catalogStore = () => {
  let store = emptyStore();
  const react = createStash(store, "React", 1);
  if (!react.ok) throw new Error(react.error);
  store = react.store;
  const forms = addSkillToStash(
    store,
    "React",
    {
      name: "Forms",
      content: "Use react-hook-form with a zod schema.",
      description: "Form validation conventions",
      triggers: ["form", "validation"],
    },
    2,
  );
  if (!forms.ok) throw new Error(forms.error);
  store = forms.store;
  const tests = addSkillToStash(
    store,
    "React",
    {
      name: "Testing",
      content: "Write a failing test first.",
      description: "Test-first workflow",
      triggers: ["unit test", "failing test"],
    },
    3,
  );
  if (!tests.ok) throw new Error(tests.error);
  return tests.store;
};

describe("skill discovery catalog", () => {
  test("ranks a trigger or name match above an unrelated skill", () => {
    const ranked = rankSkills("add form validation to the signup page", catalogStore());
    expect(ranked[0]?.skill.name).toBe("Forms");
    expect(ranked[0]?.score).toBeGreaterThan(0);
  });

  test("does not rank a skill that opted out of discovery", () => {
    let store = emptyStore();
    const created = createStash(store, "React", 1);
    if (!created.ok) throw new Error(created.error);
    store = created.store;
    const added = addSkillToStash(
      store,
      "React",
      { name: "Forms", content: "body", auto: false },
      2,
    );
    if (!added.ok) throw new Error(added.error);
    expect(rankSkills("forms", added.store)).toEqual([]);
  });

  test("advertises names, descriptions and triggers but never the body", () => {
    const block = formatSkillCatalog("form validation", catalogStore());
    expect(block).toContain("AVAILABLE STASHED SKILLS");
    expect(block).toContain("[React] Forms — Form validation conventions");
    expect(block).toContain("triggers: form, validation");
    expect(block).not.toContain("Use react-hook-form");
    expect(block).toContain("END AVAILABLE STASHED SKILLS");
  });

  test("hides loaded skills and disappears when discovery is off", () => {
    const store = catalogStore();
    expect(formatSkillCatalog("forms", store, { exclude: ["Forms"] })).not.toContain("Forms");
    expect(formatSkillCatalog("forms", setAutoLoad(store, false))).toBe("");
  });

  test("caps the catalog by count and characters", () => {
    let store = emptyStore();
    const created = createStash(store, "Many", 1);
    if (!created.ok) throw new Error(created.error);
    store = created.store;
    for (let i = 0; i < MAX_CATALOG_SKILLS + 5; i++) {
      const added = addSkillToStash(
        store,
        "Many",
        { name: `Skill ${i}`, content: "body", description: "A saved skill" },
        i + 2,
      );
      if (!added.ok) throw new Error(added.error);
      store = added.store;
    }
    const block = formatSkillCatalog("skill", store, { maxSkills: 3 });
    expect(block.match(/^- \[Many\]/gm)).toHaveLength(3);
    expect(block).toContain("more; run /stash list");
  });
});

describe("findSkill", () => {
  test("resolves a unique name, a stash/skill name and suggestions", () => {
    const store = catalogStore();
    const plain = findSkill(store, "forms");
    expect(plain.ok).toBe(true);
    if (plain.ok) expect(plain.skill.name).toBe("Forms");

    const qualified = findSkill(store, "React/Testing");
    expect(qualified.ok).toBe(true);
    if (qualified.ok) expect(qualified.stash).toBe("React");

    const missing = findSkill(store, "Form");
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.suggestions).toContain("React/Forms");
  });

  test("refuses to guess when a name exists in two stashes", () => {
    let store = emptyStore();
    for (const name of ["One", "Two"]) {
      const created = createStash(store, name, 1);
      if (!created.ok) throw new Error(created.error);
      store = created.store;
      const added = addSkillToStash(store, name, { name: "Shared", content: "body" }, 2);
      if (!added.ok) throw new Error(added.error);
      store = added.store;
    }
    const found = findSkill(store, "Shared");
    expect(found.ok).toBe(false);
    if (!found.ok) {
      expect(found.error).toContain("more than one stash");
      expect(found.suggestions).toEqual(["One/Shared", "Two/Shared"]);
    }
  });
});

describe("discovery settings", () => {
  test("defaults on and preserves an explicit off through normalization", () => {
    expect(emptyStore().autoLoad).toBe(true);
    expect(normalizeStore({ stashes: [] }).autoLoad).toBe(true);
    expect(normalizeStore({ autoLoad: false, stashes: [] }).autoLoad).toBe(false);
    expect(setAutoLoad(emptyStore(), false).autoLoad).toBe(false);
  });

  test("parses triggers and autoload from frontmatter", () => {
    const parsed = parseSkillText(
      [
        "---",
        "name: Forms",
        "description: Form help",
        "triggers: form, validation, zod",
        "autoload: false",
        "---",
        "Use a schema.",
      ].join("\n"),
      "fallback",
    );
    expect(parsed.triggers).toEqual(["form", "validation", "zod"]);
    expect(parsed.auto).toBe(false);
  });
});
