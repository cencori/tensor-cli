# Repo guide discovery

Tensor looks for a project guide when it loads a workspace, so the agent can
find architecture notes, conventions and commands without the user pasting them
into the first prompt.

The defaults are `TENSOR.md` and `AGENTS.md`.

## Discovery order

`loadWorkspace()` calls `loadRepoContext()`, which calls `findRepoGuide()`:

1. `BASECODE_README_ID`, if the environment variable is set
2. `TENSOR.md`
3. `AGENTS.md`

Matching is case-insensitive: `agents.md`, `Agents.Md` and `AGENTS.md` all
match. The first match becomes the repo guide.

Precedence:

| Rule | Winner |
| --- | --- |
| Root vs. nested | A root-level guide always wins |
| No root guide, different names | `TENSOR.md` wins over `AGENTS.md` (candidate order) |
| Same name at different depths | The shallowest match wins |
| Same name at the same depth | The first match returned by the traversal |

Example:

```text
repo/
  AGENTS.md                 <- loaded
  packages/app/TENSOR.md    <- ignored (nested)
```

```text
repo/
  TENSOR.md                 <- loaded
  AGENTS.md                 <- ignored (same level, lower priority)
```

```text
repo/
  packages/app/AGENTS.md    <- ignored (nested; no root guide)
  packages/web/TENSOR.md    <- loaded (candidate order beats depth)
```

## What gets loaded

`findRepoGuide()` returns:

```ts
export type RepoGuide = {
  /** Basename as it appears on disk (preserves the file's case). */
  name: string;
  /** Path relative to the workspace root. */
  path: string;
  content: string;
};
```

`loadRepoContext()` stores the content and path:

- `BASECODEMD` — the guide text (used by the synthesis overview)
- `REPO_CONTEXT` — the same text, or the repo-map fallback note
- `REPO_GUIDE_FILE` — the workspace-relative path (`TENSOR.md`, `AGENTS.md`,
  or a nested path)

Nested guides are supported, so a monorepo can use
`packages/app/AGENTS.md` when there is no root guide. The pointer carries the
relative path, not just the basename, so the agent reads the right file.

## Prompt pointer

The guide is **not inlined** in the decision or investigation prompt; that would
resend the whole document on every step. Instead the prompt carries a one-line
pointer:

```text
TENSOR.md exists in the repo (architecture, conventions, commands) but is NOT
inlined, to save tokens. Read it once with the "read" tool if the task needs
project background; skip it for self-contained tasks.
```

For a nested guide, the path is included:

```text
packages/app/AGENTS.md exists in the repo ...
```

The compact output reminder also points at both names:

```text
For project background read TENSOR.md or AGENTS.md (not inlined); if neither
exists, tell the user to run /init.
```

## No guide

When neither file exists, `BASECODEMD` stays empty and the pointer is:

```text
No TENSOR.md or AGENTS.md yet (the user can run /init to generate one).
```

The repo map is still loaded. `/init` generates a guide from the source tree and
writes `BASECODE_FILE` (`TENSOR.md` by default), then updates
`BASECODEMD`, `REPO_GUIDE_FILE` and `REPO_CONTEXT` without requiring a restart.

## Override

Set `BASECODE_README_ID` to add a higher-priority name:

```bash
BASECODE_README_ID=PROJECT.md tensor
```

The candidate list becomes `PROJECT.md`, `TENSOR.md`, `AGENTS.md` (deduplicated,
trimmed, empty names ignored). The override does not remove the defaults; it
only wins when it exists.

## Code map

| Path | Responsibility |
| --- | --- |
| `src/tools/harness-utils.ts` | `REPO_GUIDE_FILES`, `repoGuideFileNames()`, `RepoGuide`, `findRepoGuide()`, `loadRepoContext()` |
| `src/tools/harness-orchestrator.ts` | `loadWorkspace()` stores the guide and `REPO_GUIDE_FILE`; `projectBrief()` builds the pointer; `/init` updates it |
| `src/tools/harness-core.ts` | `basecodePointer(file)`, `NO_BASECODE_NOTE`, `NO_INLINE_CONTENT_RULE` |
| `src/agent/turn/synthesis.ts` | caps the guide excerpt for a tool-free final answer |

## Tests

`src/tools/harness-utils.test.ts` covers:

- the default candidate list contains `TENSOR.md` and `AGENTS.md`
- `TENSOR.md` at the root is loaded
- `AGENTS.md` is used when there is no `TENSOR.md`
- `agents.md` matches case-insensitively
- `TENSOR.md` wins when both root files exist
- a root `AGENTS.md` wins over a nested `TENSOR.md`
- no guide returns `null`

`src/agent/turn/synthesis.test.ts` asserts the tool-free final answer labels the
excerpt as the repo guide.

## Verification

```text
$ bun test
 357 pass
 0 fail
 788 expect() calls

$ bun test src/tools/harness-utils.test.ts
 11 pass
 0 fail
 25 expect() calls

$ bun -e '...findRepoGuide(process.cwd())...'
candidates: [ "TENSOR.md", "AGENTS.md" ]
found: TENSOR.md  chars: 7839
```

`tsc --noEmit` reports only the pre-existing `eval/adapters.ts(290,70)` error.
Biome reports only the pre-existing warnings.

## Limitations

- Discovery runs when the workspace is initialized, not on every turn. Adding a
  guide mid-session is picked up by `/init` or the next launch.
- Only the root directory is checked first; the recursive fallback skips hidden
  directories and the standard vendored/generated directories that
  `searchRepository` excludes (`.git`, `node_modules`, `dist`, `build`, …).
- The recursive fallback stops at the first candidate with any match, so a
  deeper `TENSOR.md` beats a shallower `AGENTS.md` when neither is at the root.
- The guide is a pointer, not inlined context. A task that needs it must read it
  with the `read` tool, which costs one tool step.
- The content is treated as project background, not as higher-priority
  instructions. It cannot override the agent's safety rules.
