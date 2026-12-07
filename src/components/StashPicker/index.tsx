import type { ScrollBoxRenderable, TextareaRenderable } from "@opentui/core";
import { useBindings } from "@opentui/keymap/react";
import clipboardy from "clipboardy";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTheme } from "../../hooks/useThemeMode";
import { useDialog } from "../../providers/DialogProvider";
import { useToast } from "../../providers/ToastProvider";
import { orchestrator } from "../../tools/harness-orchestrator";
import {
  addSkillToStash,
  createStash,
  deleteStash,
  describeSkill,
  emptyStore,
  listSkillFiles,
  loadStashStore,
  parseSkillText,
  removeSkillFromStash,
  type SkillFile,
  type Stash,
  type StashSkill,
  type StashStore,
  saveStashStore,
} from "../../tools/stash";

type View = "stashes" | "skills" | "add-skill" | "new-stash" | "new-skill";

const MAX_VISIBLE = 5;

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * `/stash` picker.
 *
 * Mirrors the `/config` dialog shape (a ScrollablePicker-style list inside the
 * shared DialogProvider) without touching the provider picker itself.
 *
 *   stashes  Enter opens a stash, `n` creates one, `d` deletes one
 *   skills   Enter loads the skill into the agent context, `a` adds, `x` removes
 *   add      Enter adds a `skills/*.md` file, `p` pastes the clipboard, `n` types a new one
 */
const StashPicker = () => {
  const t = useTheme();
  const dialog = useDialog();
  const toast = useToast();

  const [store, setStore] = useState<StashStore>(emptyStore);
  const [loading, setLoading] = useState(true);
  const [view, setView] = useState<View>("stashes");
  const [stashIndex, setStashIndex] = useState(0);
  const [skillIndex, setSkillIndex] = useState(0);
  const [fileIndex, setFileIndex] = useState(0);
  const [files, setFiles] = useState<SkillFile[]>([]);
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const [newSkillField, setNewSkillField] = useState<"name" | "body">("name");

  const listRef = useRef<ScrollBoxRenderable | null>(null);
  const stashNameRef = useRef<TextareaRenderable | null>(null);
  const skillNameRef = useRef<TextareaRenderable | null>(null);
  const skillBodyRef = useRef<TextareaRenderable | null>(null);

  const stash: Stash | null = store.stashes[stashIndex] ?? null;

  useEffect(() => {
    let cancelled = false;
    void loadStashStore().then((loaded) => {
      if (cancelled) return;
      setStore(loaded);
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Keep the selected row in range after adding/removing items.
  useEffect(() => {
    setStashIndex((index) => Math.min(index, Math.max(store.stashes.length - 1, 0)));
  }, [store.stashes.length]);
  useEffect(() => {
    setSkillIndex((index) => Math.min(index, Math.max((stash?.skills.length ?? 0) - 1, 0)));
  }, [stash?.skills.length]);
  useEffect(() => {
    setFileIndex((index) => Math.min(index, Math.max(files.length - 1, 0)));
  }, [files.length]);

  // Focus the editor when a typing view opens.
  useEffect(() => {
    if (view === "new-stash") stashNameRef.current?.focus();
    if (view === "new-skill") {
      setNewSkillField("name");
      // Focus after state settles; next tick is enough in practice.
      setTimeout(() => skillNameRef.current?.focus(), 0);
    }
  }, [view]);

  useEffect(() => {
    if (view !== "new-skill") return;
    if (newSkillField === "name") skillNameRef.current?.focus();
    else skillBodyRef.current?.focus();
  }, [view, newSkillField]);

  useEffect(() => {
    if (view === "add-skill") setFiles(listSkillFiles());
  }, [view]);

  const commit = useCallback(
    (next: StashStore) => {
      setStore(next);
      void saveStashStore(next).catch((error) => {
        toast?.show(`Could not save stashes: ${errorText(error)}`, "error");
      });
    },
    [toast],
  );

  const fail = useCallback(
    (error: string) => {
      toast?.show(error, "error");
    },
    [toast],
  );

  const keepVisible = useCallback((index: number) => {
    const scrollBox = listRef.current;
    if (!scrollBox) return;
    const height = scrollBox.viewport.height;
    if (index < scrollBox.scrollTop) scrollBox.scrollTo(index);
    else if (index >= scrollBox.scrollTop + height) scrollBox.scrollTo(index - height + 1);
  }, []);

  const move = useCallback(
    (delta: number) => {
      setPendingDelete(null);
      if (view === "stashes") {
        const next = Math.max(0, Math.min(stashIndex + delta, store.stashes.length - 1));
        setStashIndex(next);
        keepVisible(next);
        return;
      }
      if (view === "skills") {
        const next = Math.max(0, Math.min(skillIndex + delta, (stash?.skills.length ?? 0) - 1));
        setSkillIndex(next);
        keepVisible(next);
        return;
      }
      if (view === "add-skill") {
        const next = Math.max(0, Math.min(fileIndex + delta, files.length - 1));
        setFileIndex(next);
        keepVisible(next);
      }
    },
    [
      view,
      stashIndex,
      skillIndex,
      fileIndex,
      store.stashes.length,
      stash?.skills.length,
      files.length,
      keepVisible,
    ],
  );

  const back = useCallback(() => {
    setPendingDelete(null);
    if (view === "skills") {
      setView("stashes");
      return;
    }
    if (view === "add-skill" || view === "new-skill") {
      setView("skills");
      return;
    }
    if (view === "new-stash") {
      setView("stashes");
      return;
    }
    dialog?.setDialog(null);
  }, [view, dialog]);

  const openStash = useCallback(() => {
    if (!stash) return;
    setSkillIndex(0);
    setView("skills");
  }, [stash]);

  const createNamedStash = useCallback(() => {
    const raw = stashNameRef.current?.plainText ?? "";
    const result = createStash(store, raw);
    if (!result.ok) {
      fail(result.error);
      return;
    }
    commit(result.store);
    stashNameRef.current?.setText("");
    const index = result.store.stashes.findIndex((entry) => entry.name === result.stash.name);
    setStashIndex(Math.max(0, index));
    setView("skills");
    setSkillIndex(0);
    toast?.show(`Created stash "${result.stash.name}"`, "success");
  }, [store, commit, fail, toast]);

  const removeStash = useCallback(() => {
    if (!stash) return;
    if (pendingDelete !== stash.name) {
      setPendingDelete(stash.name);
      toast?.show(`Press d again to delete "${stash.name}"`, "notification");
      return;
    }
    const result = deleteStash(store, stash.name);
    if (!result.ok) {
      fail(result.error);
      return;
    }
    commit(result.store);
    setPendingDelete(null);
    toast?.show(`Deleted stash "${stash.name}"`, "success");
  }, [stash, pendingDelete, store, commit, fail, toast]);

  const loadSkill = useCallback(
    (skill: StashSkill | undefined) => {
      if (!skill) return;
      orchestrator.addLoadedSkill(skill.name, skill.content);
      toast?.show(`Loaded "${skill.name}" into the agent context`, "success");
      dialog?.setDialog(null);
    },
    [dialog, toast],
  );

  const loadSelectedSkill = useCallback(() => {
    loadSkill(stash?.skills[skillIndex]);
  }, [loadSkill, stash, skillIndex]);

  const removeSelectedSkill = useCallback(() => {
    if (!stash) return;
    const skill = stash.skills[skillIndex];
    if (!skill) return;
    const result = removeSkillFromStash(store, stash.name, skill.name);
    if (!result.ok) {
      fail(result.error);
      return;
    }
    commit(result.store);
    toast?.show(`Removed "${skill.name}"`, "success");
  }, [stash, skillIndex, store, commit, fail, toast]);

  const addFile = useCallback(
    (file: SkillFile | undefined) => {
      if (!stash || !file) return;
      const result = addSkillToStash(store, stash.name, {
        name: file.name,
        content: file.content,
        source: file.file,
        description: file.description,
        triggers: file.triggers,
        auto: file.auto,
      });
      if (!result.ok) {
        fail(result.error);
        return;
      }
      commit(result.store);
      setView("skills");
      setSkillIndex(Math.max(0, result.stash.skills.length - 1));
      toast?.show(`Added "${file.name}" to "${stash.name}"`, "success");
    },
    [stash, store, commit, fail, toast],
  );

  const addSelectedFile = useCallback(() => addFile(files[fileIndex]), [addFile, files, fileIndex]);

  const pasteSkill = useCallback(async () => {
    if (!stash) return;
    try {
      const text = await clipboardy.read();
      if (!text.trim()) {
        toast?.show("Clipboard is empty", "notification");
        return;
      }
      const parsed = parseSkillText(text, "Pasted skill");
      const result = addSkillToStash(store, stash.name, {
        name: parsed.name,
        content: parsed.content,
        source: "clipboard",
        description: parsed.description,
        triggers: parsed.triggers,
        auto: parsed.auto,
      });
      if (!result.ok) {
        fail(result.error);
        return;
      }
      commit(result.store);
      setView("skills");
      setSkillIndex(Math.max(0, result.stash.skills.length - 1));
      toast?.show(`Added "${parsed.name}" from the clipboard`, "success");
    } catch (error) {
      fail(`Could not read the clipboard: ${errorText(error)}`);
    }
  }, [stash, store, commit, fail, toast]);

  const saveDraft = useCallback(() => {
    if (!stash) return;
    const name = (skillNameRef.current?.plainText ?? "").replace(/\s+/g, " ").trim();
    const content = (skillBodyRef.current?.plainText ?? "").trim();
    if (!name) {
      fail("Give the skill a name.");
      setNewSkillField("name");
      return;
    }
    if (!content) {
      fail("Paste or type the skill instructions in the body.");
      setNewSkillField("body");
      return;
    }
    const added = addSkillToStash(store, stash.name, {
      name,
      content,
      source: "draft",
      description: "",
      triggers: [],
      auto: true,
    });
    if (!added.ok) {
      fail(added.error);
      return;
    }
    commit(added.store);
    skillNameRef.current?.setText("");
    skillBodyRef.current?.setText("");
    setNewSkillField("name");
    setView("skills");
    setSkillIndex(Math.max(0, added.stash.skills.length - 1));
    toast?.show(`Added "${name}" to "${stash.name}"`, "success");
  }, [stash, store, commit, fail, toast]);

  // List views: navigation plus their shortcuts. Typing views register their
  // own, smaller binding sets so printable keys reach the textarea.
  useBindings(
    () => ({
      priority: 3,
      enabled: view !== "new-stash" && view !== "new-skill",
      commands: [
        { name: "stash_up", run: () => move(-1) },
        { name: "stash_down", run: () => move(1) },
        {
          name: "stash_primary",
          run: () => {
            if (view === "stashes") openStash();
            else if (view === "skills") loadSelectedSkill();
            else if (view === "add-skill") addSelectedFile();
          },
        },
        {
          name: "stash_new",
          run: () => {
            if (view === "stashes") {
              setView("new-stash");
              setPendingDelete(null);
            } else if (view === "add-skill") {
              setView("new-skill");
            }
          },
        },
        {
          name: "stash_delete",
          run: () => {
            if (view === "stashes") removeStash();
            else if (view === "skills") removeSelectedSkill();
          },
        },
        {
          name: "stash_add",
          run: () => {
            if (view === "skills") {
              setFiles(listSkillFiles());
              setFileIndex(0);
              setView("add-skill");
            }
          },
        },
        {
          name: "stash_paste",
          run: () => {
            if (view === "add-skill") void pasteSkill();
          },
        },
        { name: "stash_back", run: back },
      ],
      bindings: [
        { key: "up", cmd: "stash_up" },
        { key: "down", cmd: "stash_down" },
        { key: "return", cmd: "stash_primary" },
        { key: "enter", cmd: "stash_primary" },
        { key: "n", cmd: "stash_new" },
        { key: "d", cmd: "stash_delete" },
        { key: "x", cmd: "stash_delete" },
        { key: "a", cmd: "stash_add" },
        { key: "p", cmd: "stash_paste" },
        { key: "b", cmd: "stash_back" },
        { key: "escape", cmd: "stash_back" },
      ],
    }),
    [
      view,
      move,
      openStash,
      loadSelectedSkill,
      addSelectedFile,
      removeStash,
      removeSelectedSkill,
      pasteSkill,
      back,
    ],
  );

  useBindings(
    () => ({
      priority: 3,
      enabled: view === "new-stash",
      commands: [
        { name: "stash_create", run: createNamedStash },
        { name: "stash_cancel", run: back },
      ],
      bindings: [
        { key: "return", cmd: "stash_create" },
        { key: "enter", cmd: "stash_create" },
        { key: "escape", cmd: "stash_cancel" },
      ],
    }),
    [view, createNamedStash, back],
  );

  useBindings(
    () => ({
      priority: 3,
      enabled: view === "new-skill",
      commands: [
        { name: "stash_save_draft", run: saveDraft },
        { name: "stash_cancel_draft", run: back },
        {
          name: "stash_next_field",
          run: () => setNewSkillField((f) => (f === "name" ? "body" : "name")),
        },
        {
          name: "stash_name_next",
          run: () => setNewSkillField("body"),
        },
      ],
      bindings: [
        { key: "ctrl+s", cmd: "stash_save_draft" },
        { key: "escape", cmd: "stash_cancel_draft" },
        { key: "tab", cmd: "stash_next_field" },
        ...(newSkillField === "name"
          ? [
              { key: "return", cmd: "stash_name_next" },
              { key: "enter", cmd: "stash_name_next" },
            ]
          : []),
      ],
    }),
    [view, saveDraft, back, newSkillField],
  );

  const row = (key: string, label: string, detail: string | undefined, selected: boolean) => (
    <box
      key={key}
      flexDirection="row"
      alignItems="center"
      paddingX={1}
      backgroundColor={selected ? t.surfaceRaised : "transparent"}
    >
      <text fg={selected ? t.codeInk : t.ink} width={20}>
        {selected ? "› " : "  "}
        {label}
      </text>
      {detail ? <text fg={selected ? t.inkMuted : t.inkFaint}>{detail}</text> : null}
    </box>
  );

  const listHeight = (count: number) => Math.min(Math.max(count, 1), MAX_VISIBLE);
  const title =
    view === "stashes"
      ? "Stashes"
      : view === "skills"
        ? `Stash: ${stash?.name ?? ""}`
        : view === "add-skill"
          ? `Add skill to ${stash?.name ?? ""}`
          : view === "new-stash"
            ? "New stash"
            : "New skill";
  const hints =
    view === "stashes"
      ? "↑↓ navigate · Enter open · N new · D delete · Esc close"
      : view === "skills"
        ? "↑↓ navigate · Enter load · A add · X remove · B back"
        : view === "add-skill"
          ? "↑↓ navigate · Enter add · P paste · N type · B back"
          : view === "new-stash"
            ? "Enter create · Esc back"
            : "Tab switch field · Ctrl+S save · Esc back";

  return (
    <box width="100%" paddingX={2} paddingBottom={1}>
      <box
        border
        borderColor={t.line}
        backgroundColor={t.surface}
        flexDirection="column"
        width="100%"
      >
        <box flexDirection="row" justifyContent="space-between" paddingX={1}>
          <text fg={t.inkMuted}>{title}</text>
          <text fg={t.inkFaint}>{hints}</text>
        </box>

        <box flexDirection="column" paddingX={1} paddingY={1} gap={1}>
          {loading ? (
            <text fg={t.inkFaint}>Loading stashes…</text>
          ) : view === "new-stash" ? (
            <>
              <text fg={t.inkMuted}>Name the stash. Enter creates it and opens it.</text>
              <textarea
                ref={stashNameRef}
                placeholder="Stash name"
                padding={1}
                minHeight={1}
                maxHeight={2}
                placeholderColor={t.inkFaint}
                textColor={t.ink}
                focusedTextColor={t.inkStrong}
              />
            </>
          ) : view === "new-skill" ? (
            <>
              <text fg={t.inkMuted}>Paste a title and the skill body, then save.</text>

              <box flexDirection="column" gap={0}>
                <text fg={newSkillField === "name" ? t.codeInk : t.inkFaint}>Name</text>
                <textarea
                  ref={skillNameRef}
                  placeholder="Skill name (e.g. code-review)"
                  padding={1}
                  minHeight={1}
                  maxHeight={2}
                  wrapMode="word"
                  placeholderColor={t.inkFaint}
                  textColor={t.ink}
                  focusedTextColor={t.inkStrong}
                  onMouseUp={() => setNewSkillField("name")}
                />
              </box>

              <box flexDirection="column" gap={0}>
                <text fg={newSkillField === "body" ? t.codeInk : t.inkFaint}>Instructions</text>
                <textarea
                  ref={skillBodyRef}
                  placeholder={"Paste the skill instructions here…"}
                  padding={1}
                  minHeight={5}
                  maxHeight={10}
                  wrapMode="word"
                  placeholderColor={t.inkFaint}
                  textColor={t.ink}
                  focusedTextColor={t.inkStrong}
                  onMouseUp={() => setNewSkillField("body")}
                />
              </box>
            </>
          ) : view === "stashes" ? (
            <scrollbox width="100%" height={listHeight(store.stashes.length)} ref={listRef}>
              {store.stashes.length === 0 ? (
                <text fg={t.inkFaint}>No stashes yet. Press N to create one.</text>
              ) : (
                store.stashes.map((entry, index) =>
                  row(
                    entry.name,
                    entry.name,
                    `${entry.skills.length} skill${entry.skills.length === 1 ? "" : "s"}`,
                    index === stashIndex,
                  ),
                )
              )}
            </scrollbox>
          ) : view === "skills" && stash ? (
            <scrollbox width="100%" height={listHeight(stash.skills.length)} ref={listRef}>
              {stash.skills.length === 0 ? (
                <text fg={t.inkFaint}>No skills yet. Press A to add one.</text>
              ) : (
                stash.skills.map((skill, index) =>
                  row(skill.name, skill.name, describeSkill(skill), index === skillIndex),
                )
              )}
            </scrollbox>
          ) : view === "add-skill" && stash ? (
            <scrollbox width="100%" height={listHeight(files.length)} ref={listRef}>
              {files.length === 0 ? (
                <text fg={t.inkFaint}>No files in skills/. Press P to paste, N to type, or add skills/*.md.</text>
              ) : (
                files.map((file, index) =>
                  row(file.file, file.name, describeSkill(file), index === fileIndex),
                )
              )}
            </scrollbox>
          ) : (
            <text fg={t.inkFaint}>That stash is no longer available.</text>
          )}
        </box>

        <box paddingX={1} border={["top"]} borderColor={t.line}>
          <text fg={t.inkFaint}>
            <span fg={t.inkMuted}>/stash</span> — manage reusable skill stashes
          </text>
        </box>
      </box>
    </box>
  );
};

export default StashPicker;
