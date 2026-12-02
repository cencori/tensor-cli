# LSP Auto-Detect/Install, ACP Model Discovery, and Session Title Fixes

Date: 2026-11-29

This document summarizes the recent harness changes for LSP workspace bootstrapping, ACP subscription model discovery, and session title behavior.

## 1. ACP subscription model discovery

### Problem
After detecting Codex/OpenCode/Claude Code/Hermes ACP subscription providers, Tensor could fail to populate their model catalogs when the ACP adapter returned model data in a shape variant different from the strict parser.

### Change
`src/tools/providers/acp/backend.ts` (`modelsFromSession`) now tolerates common ACP response variants:

- Model entries with `modelId`, `id`, or `value`
- Model names from `name` or `label`
- `models.availableModels` as an array
- Top-level `models`, `availableModels`, or `modelOptions` arrays
- `configOptions` model entries merged into discovered models (not only used when `availableModels` is empty)

Discovered model IDs are still normalized through the Tensor ACP model ID format and annotated with the configured label/context window resolution.

### Impact
Subscription model pickers should more reliably show available models for ACP-backed providers after detection/sign-in.

### Caveats
If models still do not appear, check provider enablement/auth/command status (for example `opencode auth list`, Codex login/ACP probe). Fetchers intentionally return empty catalogs when providers are unavailable or unauthenticated.

## 2. New session title behavior

### Problem
The first user prompt was used as the fallback/new session title.

### Change
`src/providers/SessionProvider.tsx` initializes new sessions with `"New session"`. Async title generation still runs and replaces the title when it produces a generated title. The first prompt text is no longer used as the fallback title.

### Impact
New sessions get a neutral placeholder title and are auto-titled asynchronously, instead of exposing the raw first prompt as the title.

## 3. Workspace LSP auto-detect and auto-install

### Problem
When spawned in a repo, the agent could miss useful LSP servers until a specific file-triggered install path ran, or require user/manual setup.

### Change
`src/agent/tools/lsp.ts` adds workspace-aware LSP bootstrapping:

- `detectWorkspaceLspServers(root, limit=2000)`: scans the workspace (depth/file limits, skips common build/vendor dirs), counts file extensions, and maps them to curated `LSP_CATALOG` candidates.
- `ensureWorkspaceLspServers(root)`: background, no-prompt, curated-only install pass. It dedupes in-flight work and caches ensured roots per process. For each detected candidate, it skips install if the server command is already available; otherwise it calls `installLspServer`.

`src/tools/harness-orchestrator.ts` triggers `ensureWorkspaceLspServers(localDir)` in the background during tool-loop startup.

Existing on-demand behavior remains:

- `runLspTool` auto-installs a curated server for a file when resolution fails and install is allowed.
- `warmLspForFile` warms the server for touched files.

### Curated-first behavior
Detection and auto-install use the curated LSP catalog first. Common languages covered by the catalog include TypeScript/JavaScript, Python, Go, Rust, C/C++, C#, Java, PHP, Ruby, Lua, YAML, JSON, HTML/CSS, Dockerfile, Shell, TOML, Markdown, and others defined in `src/agent/tools/lsp-install.ts`.

### Safety/constraints
- No user prompts for auto-detect/install.
- Installs only curated recipes managed by Tensor.
- Install state is cached per root to avoid repeated scans.
- On-demand LSP install remains the fallback if proactive install misses/fails.

## Tests / Verification

Run on 2026-11-29:

```bash
bunx tsc --noEmit --pretty false
bun test src/tools/providers/acp/backend.test.ts src/providers/session-store.test.ts src/tools/harness-prompts.test.ts src/tools/tool-recommend.test.ts src/agent/loop.guard.test.ts src/agent/loop.text-protocol.test.ts
bun test src/agent/tools/lsp.test.ts
```

Results:

- TypeScript: clean
- Targeted harness/provider/session tests: 89 pass, 0 fail
- LSP tests: 36 pass, 0 fail

## Related follow-ups

These larger plan items remain partially complete:

- Tool-metrics counters for edit failures/re-reads/diagnostic chars/LSP-per-mutation/tokens-per-mutation
- Pre-edit LSP impact card injection for risky symbol/signature edits
- Diagnostic delta formatting (new/resolved/remaining), beyond hash-based cache/dedupe
- Full ReadLedger `checkMutation` wiring into loop/execute
- True multi-file rollback/atomicity
