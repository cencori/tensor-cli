# ACP Tool Visibility, Inline Diffs, and Linter Pipeline Reliance

This document describes the changes made to make ACP-driven agent activity visible in Tensor sessions and to make linting a first-class signal alongside existing LSP diagnostics.

## 1. ACP tool-call visibility in Tensor

### Problem

When Tensor used ACP-backed subscriptions/providers (OpenCode, Codex, Claude Code, Hermes), the underlying agent could run tools, but Tensor did not surface those tool calls as live transcript tool rows. Users could not see what the ACP agent was doing during a turn.

### Implementation

**File:** `src/tools/providers/acp/backend.ts`

- Added ACP session update handling for:
  - `tool_call`
  - `tool_call_update`
- Added a per-session sink tool view (`AcpToolView`) and monotonic tool sequence counter on the ACP host (`toolSeqCounter`) so tool marker IDs remain stable/unique across reused prompts.
- ACP tool updates are converted into Tensor tool markers via `encodeToolMarker(...)` and pushed into the ACP text queue as `⟦tool:{...}⟧` markers.
- Tool marker IDs for ACP tools start at `8_000_000 + seq` to avoid collisions with orchestrator-native tool IDs.
- Status mapping:
  - `pending` / `in_progress` -> `running`
  - `completed` -> `ok`
  - `failed` -> `failed`
- Tool label/arg extraction:
  - Name prefers ACP `kind` (e.g. `read`, `edit`, `execute`), falls back to `name`, then `acp_tool`.
  - Arg uses ACP `title` (trimmed/collapsed), falls back to `name`.
  - Summary is extracted from tool content/raw output when available (short, single-line).

### Agent loop / gateway wiring

**Files:** `src/agent/loop.ts`, `src/tools/orchestrator/model-gateway.ts`, `src/tools/harness-orchestrator.ts`

- Added `ModelGateway.routedChatStream(...)` to stream UI-only deltas while returning clean final content.
- `routedChatStream` yields ACP tool markers (`⟦tool:...⟧`) as live deltas but strips them from the returned `content`, so decision parsing is not polluted.
- `AgentLoopHost` gained optional `routedChatStream(...)`; the text-only ACP/native-text path uses it when available.
- `HarnessOrchestrator` exposes `routedChatStream(...)` to the loop and delegates to the gateway.
- `stripToolMarkers(...)` is applied in gateway paths that return final content (`routedChat`, `routedChatStream` native-thinking fallback, direct/meta call returns, `getAgentResponse`) to prevent marker leakage into model-facing content.

## 2. Inline diffs for ACP edit/delete/add changes

### Problem

Normal Tensor/local tool mutations can show inline diffs in the transcript because diffs are recorded in the orchestrator’s `toolDiffs` map keyed by tool ID. ACP tools showed markers but no inline diffs, so users could not see code changes made by ACP agents.

### Implementation

**File:** `src/tools/providers/acp/backend.ts`

- Parses ACP tool content entries with `type: "diff"` from `tool_call` / `tool_call_update`.
- Converts ACP diffs (`path`, `oldText`, `newText`) into Tensor `FileDiff` objects.
- Reports diffs through a new optional callback on ACP calls: `AcpCallOptions.onToolDiff?: (id: number, diffs: FileDiff[]) => void`.
- The callback is invoked with the same tool marker ID used by the emitted tool marker, so the UI can resolve diffs via `orchestrator.getToolDiff(tool.id)`.

**File:** `src/components/DiffView/index.tsx`

- Added `diffTexts(path, before, after)` helper to build a `FileDiff` from text blobs.
- Reuses existing diff row generation/collapsing logic (`lineOps`, `rowsFromOps`, `collapseContext`) for consistent rendering with normal file diffs.

**File:** `src/tools/orchestrator/model-gateway.ts`

- `AcpCallOptions` now receives `onToolDiff` from model-gateway host.
- Generic ACP `callAcp` / `streamAcp` dispatches for `CODEX`, `CLAUDE_CODE`, `OPENCODE`, and `HERMES` pass `onToolDiff`.
- `ModelGatewayHost` gained optional `recordToolDiff?(id, diffs)`.

**File:** `src/tools/harness-orchestrator.ts`

- Gateway host wires `recordToolDiff` to orchestrator `recordToolDiff(...)`, storing ACP diffs in the same `toolDiffs` map used by normal tool diffs.
- UI continues to render diffs through existing `Message/ToolCall` -> `orchestrator.getToolDiff(...)` -> `InlineDiff`.

### Result

ACP edit/add/delete changes show inline diffs in the transcript like normal model/tool changes when the ACP agent provides standard ACP `diff` tool content.

## 3. Linter reliance in the pipeline (alongside LSP)

### Problem

Tensor already had LSP diagnostics and a project check tool, but linting was not consistently integrated as a live end-of-turn diagnostic signal during long-running/multi-file tasks.

### Implementation

**File:** `src/agent/tools/lint.ts` (new)

- Added file-scoped lint diagnostics helper: `lintDiagnosticsForFile({ root, file, displayPath, timeoutMs?, isCancelled? })`.
- Conservative behavior:
  - Never installs dependencies.
  - Prefers local binaries (`node_modules/.bin`) and `npx --no-install` only when the dependency is present.
  - File-scoped commands where possible.
  - Timeout-bounded and returns `null` when no linter is configured, lint cannot run, or file is clean.
- Supported detection/commands (initial set):
  - **Biome**: `biome lint --reporter=github --no-errors-on-unmatched <file>` (when biome config/dependency present)
  - **ESLint**: `eslint --format unix --no-error-on-unmatched-pattern <file>`
  - **Oxlint**: `oxlint -f unix <file>`
  - **Ruff**: `ruff check --output-format=concise <file>` for Python files/configured repos
- Output is normalized (ANSI stripped, paths made relative, capped) and formatted as a compact `Lint (<name>) issues in <file>` block.

**File:** `src/agent/loop.ts`

- `collectTouchedFileDiagnostics(...)` now collects **LSP diagnostics and lint diagnostics in parallel** for each touched file.
- Results are deduped to avoid obvious duplicate blocks.
- The same per-file content hash cache is used to avoid repeated work.
- End-of-turn nudge text changed from LSP-only to diagnostics/lint:
  - Before: `LSP diagnostics still report issues...`
  - After: `Diagnostics/lint issues remain in files touched this turn...`

**File:** `src/tools/harness-prompts.ts`

- Updated prompt guidance to explicitly state:
  - Touched-file LSP diagnostics and file-scoped lint checks are collected after mutations.
  - For long-running/multi-file tasks, run `check(kind='lint')` or project lint periodically, not only at the end.
  - Fix the root cause and re-run the same check/lint.

## Files touched

- `src/tools/providers/acp/backend.ts`
- `src/tools/orchestrator/model-gateway.ts`
- `src/tools/harness-orchestrator.ts`
- `src/agent/loop.ts`
- `src/components/DiffView/index.tsx`
- `src/agent/tools/lint.ts` (new)
- `src/tools/harness-prompts.ts`
- `dist/cli.js` (rebuilt)

## Verification run

- `bunx tsc --noEmit --pretty false` — pass
- `bunx @biomejs/biome check src/components/DiffView/index.tsx src/tools/providers/acp/backend.ts src/tools/orchestrator/model-gateway.ts src/tools/harness-orchestrator.ts src/agent/loop.ts` — no errors (pre-existing warnings in `src/agent/loop.ts`)
- `bunx @biomejs/biome check src/agent/tools/lint.ts src/agent/loop.ts src/tools/harness-prompts.ts` — no errors (pre-existing warnings in `src/agent/loop.ts`)
- `bun test src/tools/providers/acp/backend.test.ts` — 18 pass, 0 fail
- `bun run build` — pass

## Caveats / follow-ups

- **ACP diff availability:** Inline diffs are shown when ACP tool calls include standard ACP `diff` content. If an agent only sends textual summaries and no diff payload, Tensor can show the tool row but cannot render an inline diff.
- **Generic ACP backend scope:** Diff callback wiring was added to the generic ACP backend path used by Codex/Claude Code/OpenCode/Hermes. Antigravity uses a separate ACP path and would need equivalent diff-hook wiring if it emits ACP diff content.
- **Lint duplication:** Some linter diagnostics may overlap with LSP diagnostics (e.g., Biome LSP + Biome lint). The loop dedupes obvious identical/contained blocks, but semantic duplicates may still appear.
- **Lint coverage:** File-scoped lint currently targets common linters (Biome/ESLint/Oxlint/Ruff). Project-level lint/type/test/build checks are still handled by the existing `check` tool.
- **Untracked existing files:** `src/agent/tools/check.ts` and `src/agent/tools/check.test.ts` were already present as untracked files in the worktree and were not modified by this work.