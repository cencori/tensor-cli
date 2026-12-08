import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { orchestrator } from "../../tools/harness-orchestrator";
import {
  loadStashStore,
  MAX_LOADED_SKILLS,
  MAX_SKILL_CHARS,
  stashStorePath,
} from "../../tools/stash";
import Commands, { type CommandContext } from "./commands";

const dirs: string[] = [];

const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  delete process.env.TENSOR_STASH_HOME;
  orchestrator.clearLoadedSkills();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const stashCommand = () => {
  const command = Commands.find((entry) => entry.value === "/stash");
  if (!command) throw new Error("missing /stash command");
  return command;
};

function makeCtx(args: string, events: string[] = [], posted: string[] = []): CommandContext {
  return {
    args,
    clearInputBar: () => events.push("clear"),
    setThinking: (state: boolean) => events.push(`thinking:${state}`),
    toast: {
      show: (message: string | null) => events.push(`toast:${message ?? ""}`),
    },
    dialog: null,
    activeModel: null,
    activeProviders: 0,
    models: [],
    providers: [],
    clearContext: () => {},
    toggleAgentPicker: () => {},
    toggleSessionPicker: () => {},
    newSession: async () => {},
    togglePicker: () => {},
    toggleUsagePicker: () => {},
    togglePermissionViewer: () => {},
    toggleProviderPicker: () => {},
    toggleLspPicker: () => {},
    openLogin: () => {},
    openHelp: () => {},
    isMinimalist: false,
    toggleMinimalist: () => {},
    effort: "medium",
    setEffort: (effort) => events.push(`effort:${effort}`),
    navig: ((path: string) => events.push(`navig:${path}`)) as unknown as CommandContext["navig"],
    sessionMessages: [],
    mutateSessionMessages: (message) => posted.push(message.msg),
    refreshModels: async () => {},
    undoLastTurn: () => ({ ok: false, message: "nothing to undo" }),
    redoLastTurn: () => ({ ok: false, message: "nothing to redo" }),
    requestCompaction: () => ({ ok: true, message: "Compaction requested." }),
  };
}

describe("orchestrator loaded skills", () => {
  test("replaces by name and keeps only the newest skills", () => {
    orchestrator.clearLoadedSkills();
    for (let i = 0; i < MAX_LOADED_SKILLS + 2; i++) {
      orchestrator.addLoadedSkill(`skill-${i}`, "body");
    }
    expect(orchestrator.loadedSkillNames).toEqual([
      "skill-2",
      "skill-3",
      "skill-4",
      "skill-5",
      "skill-6",
    ]);

    orchestrator.addLoadedSkill("skill-6", "new body");
    expect(orchestrator.loadedSkillNames.filter((name) => name === "skill-6")).toHaveLength(1);
  });

  test("caps the total characters sent with a turn", () => {
    orchestrator.clearLoadedSkills();
    for (let i = 0; i < 3; i++) {
      orchestrator.addLoadedSkill(`big-${i}`, "z".repeat(MAX_SKILL_CHARS));
    }
    expect(orchestrator.loadedSkillNames.length).toBeLessThanOrEqual(2);
  });

  test("ignores empty names and content", () => {
    orchestrator.clearLoadedSkills();
    orchestrator.addLoadedSkill("", "body");
    orchestrator.addLoadedSkill("name", "   ");
    expect(orchestrator.loadedSkillNames).toEqual([]);
  });
});

describe("/stash command", () => {
  test("creates a named stash in the per-repo store", async () => {
    const home = tempDir("tensor-stash-cmd-home-");
    process.env.TENSOR_STASH_HOME = home;

    const events: string[] = [];
    await stashCommand().action(makeCtx("new Frontend polish", events));

    const store = await loadStashStore(process.cwd(), home);
    expect(store.stashes.map((stash) => stash.name)).toEqual(["Frontend polish"]);
    expect(events).toContain('toast:Created stash "Frontend polish"');
    expect(stashStorePath(process.cwd(), home)).toContain(home);
  });

  test("adds a skill file, loads it, lists it and clears it", async () => {
    const home = tempDir("tensor-stash-cmd-home-");
    process.env.TENSOR_STASH_HOME = home;
    await stashCommand().action(makeCtx("new React"));

    const file = join(home, "forms.md");
    writeFileSync(file, "---\nname: Forms\n---\nUse a schema.");
    await stashCommand().action(makeCtx(`add React "${file}"`));

    const store = await loadStashStore(process.cwd(), home);
    expect(store.stashes[0]?.skills[0]?.name).toBe("Forms");

    await stashCommand().action(makeCtx("load React Forms"));
    expect(orchestrator.loadedSkillNames).toEqual(["Forms"]);

    const posted: string[] = [];
    await stashCommand().action(makeCtx("list", [], posted));
    expect(posted[0]).toContain("React");
    expect(posted[0]).toContain("Forms");

    await stashCommand().action(makeCtx("clear"));
    expect(orchestrator.loadedSkillNames).toEqual([]);
  });

  test("reports missing stashes and skills instead of silently doing nothing", async () => {
    const home = tempDir("tensor-stash-cmd-home-");
    process.env.TENSOR_STASH_HOME = home;

    const events: string[] = [];
    await stashCommand().action(makeCtx("load missing Forms", events));
    expect(events).toContain('toast:No stash named "missing"');

    const events2: string[] = [];
    await stashCommand().action(makeCtx("add missing /tmp/nope.md", events2));
    expect(events2.some((event) => event.startsWith("toast:"))).toBe(true);
  });

  test("help and invalid actions post the usage instead of opening the dialog", async () => {
    const posted: string[] = [];
    await stashCommand().action(makeCtx("help", [], posted));
    expect(posted[0]).toContain("/stash new <name>");

    const events: string[] = [];
    await stashCommand().action(makeCtx("wat", events, posted));
    expect(events).toContain('toast:Unknown /stash action "wat"');
  });
});
