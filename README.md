# react

To install dependencies:

```bash
bun install
```

To run:

```bash
bun dev
```

This project was created using `bun create tui`. [create-tui](https://git.new/create-tui) is the easiest way to get started with OpenTUI.

## Termux / Android

Tensor detects Termux from `process.platform === "android"`, `$TERMUX_VERSION`,
`$TERMUX__PREFIX`, `$TERMUX_APP__PACKAGE_NAME`, or the
`/data/data/.../files/usr` layout. On Termux it also searches `$PREFIX/bin`,
`~/.local/bin`, `~/.opencode/bin`, `~/bin` and `~/.bun/bin`, so a CLI installed
outside the interactive shell's PATH is still found.

### Running Tensor

Termux-in-proot is plain Linux (`process.platform === "linux"`), so install and
run Tensor exactly as on a desktop.

Native Termux runs on bionic libc. The agent, tools and headless mode work
there, but OpenTUI's native renderer is distributed only for glibc/musl Linux.
Tensor therefore has two interfaces:

- **Text mode** (default when OpenTUI cannot load) — the same agent loop with a
  line prompt. `/help` lists commands; `/plan` and `/build` switch modes,
  `/model <id>` changes model, `/yes` toggles auto-approval of side-effecting
  commands, and `Ctrl+C` stops a turn.
- **OpenTUI** — used automatically when a matching Android/bionic
  `libopentui.so` is present.

Force either one with `TENSOR_TUI=repl` or `TENSOR_TUI=opentui`.

### Android OpenTUI library (optional)

The library must be built for bionic and match the installed `@opentui/core`
version (currently `0.5.1`); a build from another release is not ABI-compatible.
Place it at:

```bash
~/.tensor/opentui/0.5.1/libopentui.so
# or point at it directly:
TENSOR_OPENTUI_LIB=/path/to/libopentui.so tensor
```

Tensor discovers it through `$PREFIX/lib/opentui/<version>/libopentui.so` too.
It then mirrors the JS/WASM assets OpenTUI needs into
`~/.tensor/opentui/assets-<version>` and starts the full TUI. If the library is
rejected at runtime, Tensor leaves the alternate screen and falls back to text
mode with the reason.

To build the library, cross-compile OpenTUI's Zig core for
`aarch64-linux-android` with the Android NDK sysroot (the same approach used by
the native OpenCode Termux ports). The npm package does not ship this build.

### OpenCode provider

Native Termux cannot run upstream's Linux/glibc or Linux/musl OpenCode binary.
Install a native Android port, which installs as `opencode`, `opencode2`,
`opencode1` or `opencode-termux` under `$PREFIX/bin`. Tensor checks those names
in that order and never falls back to `npx`/`bunx` on Termux, because those
download a Linux binary.

Override the adapter explicitly when a port uses another path:

```bash
TENSOR_OPENCODE_ACP_COMMAND='["/data/data/com.termux/files/usr/bin/opencode","acp"]' tensor
```

If the adapter dies, Tensor reports the process exit code and stderr instead of
retrying a network that was never down. `SIGSYS`/exit 159 means Android's
seccomp policy killed the binary: use a Termux build that ships the Bun seccomp
fix. `Exec format error` or exit 126 means the binary is for the wrong
platform, so install the Android/aarch64 port instead of the npm Linux build.

`design_compare` needs `sharp`, which has no bionic build. It is loaded lazily,
so the rest of Tensor still starts; that one tool reports the missing build.

## Tools

Tensor exposes one decision tool per step. Core tools are always described in
the prompt; deferred tools appear as an index line and their full schema comes
from `tool_help` (see `docs/tool-routing-and-lazy-schemas.md`).

**Core (12):** `read`, `grep`, `glob`, `lsp`, `check`, `edit`, `write`, `shell`,
`mcp`, `ask_user_question`, `load_skill`, `tool_help`.

**Deferred (3):** `web_search`, `bg`, `ui`. `invoke_agent` is available when
the workspace defines sub-agents.

The model sees one entry where it used to see several. These are folds, not
removals, and the internal names still execute:

- `write` takes `mode: overwrite | append`; `append` is no longer advertised.
- `bg` takes `action: start | list | logs | kill` and folds the four `bg_*`
  tools.
- `ui` takes `action: browser | figma | compare` and folds `browser`, `figma`
  and `design_compare`.
- `lsp` installs the curated server automatically in build mode when none is
  found, so `lsp_install` is no longer advertised. Plan mode still refuses to
  install.

Route by operation first: FIND (`grep`/`glob`/`lsp`/`read`), READ, CHANGE
(`edit`/`write`, or `shell`), RUN (`shell`/`bg`), ASK (`ask_user_question`).
Before the model chooses, `src/tools/tool-recommend.ts` scores the task text
against a fixed set of intent signals and puts a short, deterministic
`recommendedTools` block at the top of the decision prompt: the most likely
first tool, a 4-tool shortlist and up to 3 tools that do not fit. Same task,
same shortlist — no model call, no randomness. A second clause-based pass,
`src/tools/harness-tools-recommendation.ts`, adds `taskTools.sequence`: the
ordered tool families the task needs across steps (`edit, write, shell, bg` for
"edit this file then run the tests"), plan-mode filtered and deduped. Recommended
deferred tools from either list are preloaded so they do not cost a `tool_help`
step. Shell runs programs and may
read, write, edit or delete files: `sed -i`, `tee`,
redirects, heredocs and inline scripts all run. `edit`/`write` are still
preferred for tracked changes because they keep the read ledger and diff.
`BASECODE_SHELL_GUARD=off|warn|enforce` (default `warn`) controls the hint:
`warn` adds a preference note and runs the command, `off` runs it silently, and
`enforce` refuses the risky form. Plan mode is a hard boundary: a blocked
write/edit/shell/operation ends the turn and tells the user to press Tab, rather
than letting the model retry it. Lazy schemas can be disabled with
`TENSOR_LAZY_TOOLS=0` or `--no-lazy-tools`; the routing block and intent check
with `TENSOR_TOOL_ROUTING=0` or `--no-tool-routing`.

Every attempted call is counted by internal tool name in
`src/tools/tool-metrics.ts`. Set `TENSOR_TOOL_METRICS=1` (or enable the debug
trace) to print the table at the end of a turn. That is how a future fold is
checked against real traces instead of guessed: tools under roughly 2% of calls
are the first candidates.

The read-only investigation pass is skipped for short, explicit requests that
name one file (for example "change the timeout in `src/config.js`"). Use
`TENSOR_INVESTIGATION=always` to keep it for every task, or `=off` to disable
it entirely (`--investigation auto|always|off`). See
[agent-workflow.md](./docs/agent-workflow.md#investigation-read-only).

A finished answer ends the turn. Continuation is regex-only by default; set
`BASECODE_CONTINUATION_JEV=1` to restore the model-judged fallback. There is no
post-turn completion gate and no adversarial critic: nothing runs tests,
typecheck or an extra model review after the answer, so a finished task is not
followed by a minute of verification. The agent runs its own checks while it
works. Tool-call JSON from other model dialects
(`{"action": ..., "action_input": ...}`) is hidden from the answer and
normalised into a real tool call when the action is known. The same applies to
`tool_call:` / `function_call:` lines: they are stripped from the transcript and
recovered into real calls.

A write or edit is hash-verified. The file named in the user's message is hashed
when the turn starts, and every `write` / `edit` / `append` is hashed before and
after. If the bytes did not move, the tool reports `No change detected …` and
the next reasoning pass gets that as evidence: the model re-evaluates what it
actually did and decides on a corrected action, instead of reading a fixed
"do this next" instruction. The same applies to a file-mutating shell command
that exits successfully but changes no tracked file. If the final answer claims
a change to a file the user named but that file's hash still matches the start of
the turn, the turn runs a short read-only verification phase over that file so
the model reads the real contents and re-evaluates, then continues instead of
ending on a false claim. During read-only recon, `echo` and every bash edit
command are disabled; use `read` / `grep` / `glob` there and `edit` / `write` in
build mode.

A successful `read` (including a re-read that restores a lost record) is what
allows `edit` / `write` (including `mode: append`) on an existing file. If compaction or an
external change invalidated the record, the harness lets the re-read run so the
file becomes editable again.

## Context

The decision loop reads the live transcript — every tool result, every earlier
turn, and its own prior decisions — until the request reaches the model's
compaction watermark. There is no fixed message window. Above the watermark the
oldest messages are dropped whole (and, later, summarized), so the newest file
read and the most recent error stay visible. Earlier turns are no longer
truncated to a short excerpt, so a follow-up keeps the details it refers back to.

The enriched task — the worktree summary or diff, pasted content, loaded skills
and the agent roster — is sent once per turn and then lives in that transcript.
The loop reuses one stable system prefix and appends process, sub-agent, question
and plan notes only when they change, so a long turn does not repay for the same
payload on every step.

## Tool calling

On OpenAI, DeepSeek and Anthropic, the agent uses the provider's native tool
calling: a reply may call several tools at once, and a reply that calls none
ends the turn only when no work is outstanding. The harness owns the plan,
derives each call's intent from the tool,
and does not ask for a `needs_more_steps` flag; the loop is unbounded and stops
on facts (a policy refusal, an unanswered question, a third identical call, or
twelve consecutive failures). A no-tool reply is only final when nothing is
outstanding; otherwise the loop continues and resets its no-progress guard on
any real progress. Every call gets exactly one matching tool result,
so a multi-call batch stays a valid provider conversation. Other providers keep
the JSON decision fallback. See
[native-tool-calls.md](./docs/native-tool-calls.md).

## Effort

`/effort low|medium|high|max|ultra` sets the provider's reasoning effort for
models/providers that support it. The active level is shown next to the model
name in the header, `/effort` with no argument shows the current level and
accepted values, and the setting is saved in `~/.tensor/EFFORT.json` so it
survives restarts.

## Undo and redo

`/undo` removes the most recent user message, every response after it, and the
file changes that turn made. The removed prompt goes back into the composer so
it can be edited and resent. `/redo` restores the message and files removed by
the last undo. Undo is refused while a turn is running.

Snapshots are per file and live only for the current process. A session loaded
from disk has messages but no snapshots, so `/undo` refuses rather than leaving
that turn's file changes behind. Binary or oversized files are reported as
skipped instead of being written from a partial text snapshot. See
[agent-workflow.md](./docs/agent-workflow.md#undo-and-redo).
# tensor-cli
