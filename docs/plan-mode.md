# Plan mode and build mode

Tensor runs each session in one of two modes. The status bar shows `PLAN MODE`
or `BUILD MODE`; the footer in minimalist mode shows the same label.

| Mode | What it does |
| --- | --- |
| **Plan mode** | Read-only. The agent inspects the workspace and returns a numbered plan. No file, shell, background-process or external-system change is allowed. |
| **Build mode** | Full tool access: writes, edits, shell, background processes, browser control, Figma and MCP calls. |

## Switching

Press **Tab** in the input bar. A toast confirms `BUILD MODE ACTIVE` or
`PLAN MODE ACTIVE`, and the status bar changes immediately.

The switch is live: `runToolLoop` re-reads the mode before every step, so pressing
Tab while a turn is running applies to the next tool step, not only to the next
message. A blocked mutation still ends that turn (see below), so switching after
a refusal means resending the instruction.

The choice is persisted in `~/.tensor/MODE.json` as `{ "mode": "plan" | "build" }`
and restored on the next launch, so a restart no longer forces plan mode. The
default when the file is missing or unreadable is plan mode: an unattended build
turn can edit the workspace, while a plan turn cannot. `TENSOR_MODE_FILE`
overrides the path.

If the agent stops after printing a plan, it is in plan mode. Press Tab and send
the same instruction again (for example `do it`) to execute it.

## What plan mode allows

Plan mode is enforced at two levels: the tool allow list in
`src/agent/tools/registry.ts` and per-operation checks in `src/agent/loop.ts`.

| Tool / operation | Plan mode |
| --- | --- |
| `read`, `grep`, `glob` | allowed |
| `lsp` diagnostics, symbols, definition, references, hover | allowed |
| `lsp` format, organizeImports, rename | refused (writes to disk) |
| `web_search` | allowed, unless `--no-web` |
| `bg_list`, `bg_logs` | allowed |
| `bg_start`, `bg_kill` | refused |
| `write`, `edit`, `append` | refused |
| `shell` | refused (all risk tiers) |
| `browser` snapshot, screenshot, console, network, tabs, url | allowed (inspect only) |
| `browser` open, click, type, press, scroll, eval, select, back, forward, reload, resize, close | refused |
| `figma` reads | allowed |
| `design_compare` | allowed (renders the page; writes only the diff artifact) |
| `mcp` `servers`, `tools` | allowed |
| `mcp` `call` | refused |
| `lsp_install` | refused |
| `ask_user_question` | allowed |
| sub-agents (`invoke_agent`) | not available |

The MCP split is deliberate. Listing servers and tools is a read; `mcp call` can
post a comment, create a branch, submit a form or drive a browser, so it is an
external-system change and belongs with the other side-effecting operations.

## How a refusal surfaces

A refused call ends the turn. The call is recorded in the transcript as
`refused`, and the user sees
`"<tool>" is disabled in plan mode — the turn stopped. Hit Tab to switch to build mode, then resend.`
The model does not get another decision, so it cannot retry the blocked action
or narrate the same plan again. This applies to `write`/`edit`, shell writes,
mutating `lsp` operations, interactive `browser` operations and `mcp call`.

Plan-mode decision artifacts are not rendered as a separate `Plan` block. The
investigation report already carries the plan, and a normal plan-mode turn's
final answer repeats it deliberately, so the turn does not print a duplicate
outside recon.

## What a plan-mode turn returns

Investigation still runs for normal tasks (it is read-only); a direct
MCP/browser/Figma request skips it because no workspace file is involved. The
final answer is the product:

- a concrete numbered plan (3-6 steps) naming files or commands;
- the risks and open questions;
- one closing line telling the user to press Tab to switch to build mode and run
  the plan;
- no claim that anything was changed.

If a mutation is blocked, the turn stops before this synthesis; the user gets
the notification above and resends after switching to build mode.

The decision step is told that plan mode only offers read-only tools, and that
it must return `{"tool": null}` when no further inspection is needed.

## Example: Playwright MCP

A request to drive Playwright from plan mode can only inspect:

```text
/mcp                          → playwright-mcp · 25 tools
/mcp-tools playwright-mcp     → browser_navigate, browser_snapshot, browser_click, …
```

The agent lists the tools, writes the navigation plan and stops. To actually
open the browser:

```text
Tab                           → BUILD MODE ACTIVE
do it
mcp call playwright-mcp browser_navigate {"url":"https://demo.playwright.dev/todomvc"}
```

The first call takes roughly 20-30 seconds while Playwright launches the
browser. A slow first call is not a failure; the MCP call timeout is 60 seconds.

## Implementation

- `src/tools/harness-core.ts` — `isDirectExternalAction`, which skips recon for
  direct MCP/browser/Figma requests in either mode.
- `src/agent/tools/registry.ts` — `allowedInPlanMode` per tool.
- `src/agent/policy/permissions.ts` — denies a non-allowed tool without ending
  the turn, and emits the Tab hint.
- `src/agent/loop.ts` — operation-level refusals for `lsp` writes, interactive
  `browser` ops and `mcp call`; re-reads the live mode each step.
- `src/agent/turn/synthesis.ts` — plan-mode final-answer rules and the Tab hint.
- `src/components/InputBar/index.tsx` — Tab binding (`toggle_mode`) and toasts.
- `src/providers/ModelProvider.tsx` — mode state, initialized from and saved to
  the mode store.
- `src/tools/mode-store.ts` — reads/writes `~/.tensor/MODE.json`
  (`TENSOR_MODE_FILE` override); defaults to plan.

## Tests

- `src/tools/mode-store.test.ts` — default, round-trip, corrupt/unknown values,
  and the documented file shape.
- `src/agent/policy/permissions.test.ts` — allow list, denial without stopping,
  and the rule that an allow rule cannot override plan mode.
- `src/agent/tools/registry.test.ts` — read-only tool policy.
- `src/agent/turn/synthesis.test.ts` — the plan answer asks the user to press Tab.

## Related docs

- [`agent-workflow.md`](./agent-workflow.md) — the turn pipeline and where the
  investigation phase is skipped.
- [`mcp.md`](./mcp.md) — MCP operations, discovery and priority over builtins.
- [`browser-figma.md`](./browser-figma.md) — browser operations and Figma
  Dev Mode.
- [`lsp.md`](./lsp.md) — read-only LSP operations and the mutating ones.
