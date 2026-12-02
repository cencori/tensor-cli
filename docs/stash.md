# Skill stashes

`/stash` creates named collections of skills and loads one into the agent
context with Enter. It reuses the `/config` dialog pattern — a list inside the
shared `DialogProvider` — without changing the provider picker's logic.

---

## Why

Prompts the user repeats ("review like a staff engineer", "answer tersely",
"use the project's form conventions") had to be retyped or pasted every time.
A stash keeps those instructions in the repo's Tensor state, grouped under a
name, so loading one is a single Enter.

---

## User flow

Run `/stash` with no arguments to open the picker.

### Stashes view

| Key | Result |
| --- | --- |
| `↑` / `↓` | Move the selection. |
| `Enter` | Open the selected stash's skills. |
| `n` | Type a new stash name; Enter creates it and opens it. |
| `d` twice | Delete the selected stash. The first press asks for confirmation. |
| `Esc` | Close the dialog. |

### Skills view

| Key | Result |
| --- | --- |
| `↑` / `↓` | Move the selection. |
| `Enter` | **Load the skill into the agent context.** The dialog closes. |
| `a` | Add a skill. |
| `x` | Remove the selected skill. |
| `b` / `Esc` | Back to the stash list. |

### Add-skill view

| Key | Result |
| --- | --- |
| `Enter` | Add the selected `skills/*.md` file. |
| `p` | Add the clipboard contents as a skill. |
| `n` | Type a new skill. |
| `b` / `Esc` | Back to the skills view. |

### New-skill view

The first non-empty line is the skill name. Everything after it is the
instruction text. `ctrl+s` saves, `Esc` goes back.

---

## Non-interactive commands

The dialog is optional; the same operations work from the prompt.

```text
/stash                          open the stash picker
/stash new <name>               create a named stash
/stash add <stash> <file.md>    add a skill file to a stash
/stash load <stash> <skill>     load a stashed skill into the agent
/stash auto [on|off]            let the agent discover saved skills on demand
/stash list                     list stashes and their skills
/stash clear                    unload every loaded skill
/stash help                     show this list
/stash-info                     show every way to use stashes
```

`/stash-info` prints the full guide: every command, the picker keys, and the
discovery rule that the agent never auto-loads a saved skill unless it decides
that skill is important for the current task. Arguments may be quoted, so
`/stash add react "skills/my forms.md"` keeps the path as one argument.

---

## Where skills come from

1. **`skills/*.md`** in the workspace, the same convention as `agents/`.
   Optional frontmatter supplies a name and description:

   ```md
   ---
   name: Strict reviewer
   description: Reviews diffs for bugs and style
   triggers: review, diff, code review
   autoload: true
   ---
   Review the diff. Report concrete defects with file paths.
   ```

   `description` and `triggers` are what the agent sees in the discovery
   catalog. `triggers` is a comma-separated list. Set `autoload: false` to keep
   a skill out of the catalog entirely; it can still be loaded by name with
   `/stash load` or `load_skill`.

   Without frontmatter, the first heading becomes the name. A file with no
   heading falls back to its file name.

2. **The clipboard.** Press `p` in the add view. Frontmatter and headings are
   parsed the same way.

3. **A typed draft.** Press `n` in the add view, then type the name on the first
   line and the instructions below it.

Skills are stored as content snapshots, not file references. Editing
`skills/foo.md` later does not silently change a stash; re-add the file to
refresh it.

---

## Storage

Per repo, alongside `SESSIONS.json`:

```text
~/.tensor/<repo-folder>/STASHES.json
```

```json
{
  "version": 1,
  "autoLoad": true,
  "stashes": [
    {
      "name": "React",
      "createdAt": 1760000000000,
      "updatedAt": 1760000000000,
      "skills": [
        {
          "name": "Forms",
          "content": "Use react-hook-form with a zod schema.",
          "source": "skills/forms.md",
          "addedAt": 1760000000000,
          "description": "Form validation conventions",
          "triggers": ["form", "validation"],
          "auto": true
        }
      ]
    }
  ]
}
```

`TENSOR_STASH_HOME` overrides the home directory used to resolve this path; it
exists for tests and never changes the repo-folder name.

### Limits

| Limit | Value | Behaviour |
| --- | --- | --- |
| Stashes per repo | 50 | The oldest is evicted. |
| Skills per stash | 50 | The oldest is evicted. |
| Skill size | 20,000 chars | Add is rejected with the size. |
| Skill file size | 64 KB | Skipped while scanning `skills/`. |
| Skill files scanned | 50 | Only the first 50 sorted files are read. |
| Loaded skills per session | 5 | The oldest is dropped. |
| Loaded skill text per turn | 40,000 chars | The oldest skills are dropped until it fits. |
| Skills in the discovery catalog | 40 | The most relevant are shown; the rest are summarized. |
| Discovery catalog text per turn | 4,000 chars | Lines are dropped until it fits. |

Names must start with a letter or number and cannot contain slashes. They are
case-insensitive for duplicate detection, and `../escape` or a leading dash is
rejected.

---

## How loading works

`Enter` calls `orchestrator.addLoadedSkill(name, content)`. The orchestrator
keeps the loaded skills for the session (unlike pasted content, which is
drained after one turn) and appends this block to every turn's task text:

```text
===== LOADED SKILLS (stashed instructions loaded for this session; apply them to this task) =====
[Skill 1: Forms]
Use react-hook-form with a zod schema.
===== END LOADED SKILLS =====
```

Loading a skill with the same name replaces the earlier copy. `/stash clear`
unloads all of them. The TUI confirms every load with
`Loaded "<name>" into the agent context`.

---

## Automatic discovery

Saved skills are not loaded just because they exist. Every turn includes a
compact catalog of what is available:

```text
===== AVAILABLE STASHED SKILLS (saved by the user; call load_skill with the exact name only when this task needs one) =====
- [React] Forms — Form validation conventions (triggers: form, validation)
- [React] Testing — Test-first workflow (triggers: unit test, failing test)
===== END AVAILABLE STASHED SKILLS =====
```

The catalog contains only names, descriptions and triggers — never the
instruction bodies. The catalog is ranked against the current prompt, so the
most relevant skills appear first when the list is capped.

When the agent decides the task needs one, it calls the `load_skill` tool with
`content` set to the exact skill name or `stash/skill`. The body is returned as
the tool result and kept in the session's loaded-skills block, exactly like a
manual load. The next turn hides that skill from the catalog and injects its
instructions instead.

Agent loads only evict other agent-loaded skills. If the 5-skill or 40,000
character budget is full of manually loaded skills, the load is refused with a
message instead of silently dropping one; `/stash clear` frees space.

`/stash auto off` removes the catalog from future turns and stops discovery.
`/stash auto on` restores it. Manual `/stash load` always works, and the
`load_skill` tool still resolves a name if the agent already knows one.
`/stash auto` prints the current state.

Discovery is deterministic and local: triggers are explicit phrases, then the
skill or stash name, then description words. There are no embeddings and no
network calls. A skill with `autoload: false` never appears in the catalog.

---

## Files

| File | Role |
| --- | --- |
| `src/tools/stash.ts` | Store rules, skill parsing, file scanning, discovery ranking/catalog, persistence, command parsing |
| `src/tools/stash.test.ts` | Unit tests for the pure helpers, discovery, lookup and persistence |
| `src/components/StashPicker/index.tsx` | The dialog: stashes, skills, add, new stash, new skill |
| `src/components/Menu/commands.tsx` | `/stash` command and non-interactive actions |
| `src/components/Menu/stash-command.test.ts` | End-to-end command tests against a temp home |
| `src/tools/harness-orchestrator.ts` | `addLoadedSkill`, `clearLoadedSkills`, `loadSkill`, catalog and task-text injection |
| `src/agent/tools/execute.ts` | `load_skill` tool execution |
| `src/agent/tools/registry.ts` | `load_skill` policy (read-only, allowed in plan mode) |

---

## Tests

```bash
bun test src/tools/stash.test.ts src/components/Menu/stash-command.test.ts
```

Covered:

- Name validation, duplicate detection, whitespace collapsing.
- Stash and skill caps and oldest-first eviction.
- Add, replace by name, remove, delete.
- Frontmatter, heading and filename fallbacks.
- Typed drafts, clipboard-shaped text.
- `skills/` scanning, symlink and extension rejection.
- Save/load round trip, corrupt JSON, unknown shapes.
- `/stash new`, `add`, `load`, `auto`, `list`, `clear`, `help`, and error paths.
- Discovery ranking, trigger/name matching, opt-out, catalog caps and exclusion.
- Skill lookup by name, `stash/skill`, ambiguity and suggestions.
- The `load_skill` tool path and orchestrator `loadSkill`.

---

## Manual verification

1. `bun run start`, then `/stash`.
2. Press `n`, type `Frontend polish`, press Enter. The stash opens empty.
3. Press `a`. If `skills/` has files, pick one and press Enter. Otherwise press
   `n`, type:
   ```text
   Terse answers

   Answer in one sentence. No preamble.
   ```
   and press `ctrl+s`.
4. The skill appears in the stash. Press Enter on it.
5. The toast says `Loaded "Terse answers" into the agent context`. Ask a
   question; the answer should follow the skill.
6. Run `/stash list` and confirm the stash and skill are listed.
7. Run `/stash clear`; the next turn should no longer receive the skill.
8. For discovery, add a skill with `description: Terse answers` and
   `triggers: terse, one sentence`. Ask a task that does not mention those
   words; the catalog should list the skill but the instructions should not be
   in context. Ask for a terse answer; the agent should call `load_skill` and
   the next turn should include the loaded block.
9. Run `/stash auto off`; the catalog disappears. `/stash auto on` restores it.

---

## Troubleshooting

### `skills/` is empty

Create the directory and add a markdown file, or use `p` to paste and `n` to
type a skill directly in the dialog.

### A loaded skill does not apply

Loaded skills are injected on the next turn. If a turn is already running, send
the next message. `/stash list` shows what is stored; `/stash clear` unloads.

### A file is skipped

Only regular `.md`, `.markdown` and `.txt` files under 64 KB are read.
Symlinks are ignored on purpose, so a cloned repo cannot pull an unrelated file
into a prompt.

### The dialog does not open

`/stash` needs the TUI's `DialogProvider`. If another dialog is open, close it
with `q` or `Esc` first.
