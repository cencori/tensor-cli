# Tool routing and lazy schemas

Tensor sends a decision prompt on every tool step. Three mechanisms keep that
prompt small without hiding capabilities:

1. **Deterministic recommendation.** Two passes, both rule-based with no model
   call. `src/tools/tool-recommend.ts` scores the task once per turn and puts a
   `recommendedTools` shortlist at the top of the prompt: the most likely first
   tool, four likely tools, up to three that do not fit, and a one-line reason.
   `src/tools/harness-tools-recommendation.ts` splits the sentence into clauses
   and adds `taskTools.sequence`, the ordered tool families the task needs
   across steps (e.g. "edit hello.ts then run the tests" → `edit, write, shell,
   bg`). Same task, same output.
2. **Lazy schemas.** Core tools are always described in full. Deferred tools are
   listed once, and their full schema is returned by `tool_help` on demand.
3. **Operation routing.** The prompt asks the model to commit to
   FIND / READ / CHANGE / RUN / ASK before it names a tool, and the harness
   rejects the two mismatches that can damage work.

Lazy schemas and operation routing are independently switchable for ablation.
The recommendation is always on, advisory, and costs no extra call.

## Core and deferred tools

Always in full (11):

`read`, `grep`, `glob`, `lsp`, `edit`, `write`, `shell`, `mcp`,
`ask_user_question`, `load_skill`, `tool_help`

Listed as one index line until requested (3):

| Index entry | Folded internal tools | Notes |
| --- | --- | --- |
| `web_search(query)` | `web_search` | — |
| `bg(action, cmd?, target?)` | `bg_start`, `bg_list`, `bg_logs`, `bg_kill` | `action: start \| list \| logs \| kill` |
| `ui(action, operation, ...)` | `browser`, `figma`, `design_compare` | `action: browser \| figma \| compare` |

The folds keep the internal names for execution, permissions, plan mode and
display; only the model-facing surface changed:

- `write` + `mode: append` → `append`; `append` is not advertised.
- `bg` + `action` → the matching `bg_*` tool.
- `ui` + `action` → `browser` / `figma` / `design_compare`.
- `lsp` auto-installs the curated server for a missing server in build mode, so
  `lsp_install` is not advertised. Plan mode never installs.

An unknown `action` is left unnormalised so the deferred schema is returned
instead of guessing. The index line and the schema returned by `tool_help` are
generated from `src/tools/tool-registry.ts`; there is no second copy to drift.

## `tool_help`

```json
{ "intent": "FIND", "tool": "tool_help", "content": "bg, web_search" }
```

- Read-only and allowed in plan mode.
- Accepts individual tool names (`bg`, `ui`, `web_search`).
- Batchable through `calls`.
- Capped at four lookups per turn and does not consume a tool step.
- Fetched schemas are injected as a **separate system message** and kept for the
  session. The memoized decision prompt never changes, so provider prompt
  caching still holds.

`ui` is preloaded when `UI_INTENT` matches or a Figma link is present. `bg` is
preloaded for an explicit background/port request. A deferred tool named in the
turn's `recommendedTools` shortlist or `taskTools.sequence` is also preloaded, so
a UI, background, web or MCP task does not spend a step on `tool_help`. `mcp` is
a core tool now, so a connected MCP inventory needs no preload.

## Deterministic recommendation

`recommendTools(task, { planMode, uiIntent, mcpInventory })` scores fixed intent
signals in a fixed order:

| Signal | Typical first tool |
| --- | --- |
| git action | `shell` |
| symbol / references / rename | `lsp` |
| tests / build / lint | `shell` |
| new file | `write` |
| UI / Figma / browser | `ui` |
| dev server / watcher / port | `bg` |
| latest / docs / version | `web_search` |
| change verbs | `read`, then `edit` |
| where / find / locate | `grep` |
| explain / understand | `read` |
| delegate / sub-agent | `invoke_agent` |
| choose / approve | `ask_user_question` |

A named file adds `read`; a matching MCP tool name adds `mcp`. Ties break by a
fixed tool order, so the output is stable. Plan mode removes `edit`, `write`,
`shell` and `bg`. The result is advisory: authorization, plan mode and the
command tiers still decide what may run.

### Task sequence

The scored shortlist answers "what is the single next step". A second pass,
`recommendTools(task, { planMode })` in
`src/tools/harness-tools-recommendation.ts`, answers "what will this task need
across steps". It splits the request on `then`, `;`, `after that` and
`afterwards`, matches each clause against an ordered rule table, and merges the
matched families in order without duplicates. The result rides in the prompt as
`taskTools.sequence`:

| Request | `taskTools.sequence` |
| --- | --- |
| `edit this file hello.ts to have a comment` | `edit, write` |
| `create a new file utils.ts` | `write` |
| `run the tests` | `shell, bg` |
| `start the dev server` | `bg, shell` |
| `edit hello.ts then run the tests` | `edit, write, shell, bg` |
| `what's the weather` | (omitted) |

Plan mode filters `edit`, `write`, `append`, `shell` and `bg` per tool, so a
clause keeps its read-only tools even when its mutating siblings are dropped.
An empty sequence omits the block and its prompt sentence entirely, so a task
with no tool signal costs nothing. The sequence is advisory in the same way:
the policy checks still decide what runs, and the model may ignore it when the
context says otherwise.

If a deferred tool is called without a lookup, validation still runs. On a
failure the error includes the full schema, so one corrected retry works.

## Routing block

The always-visible prompt names the operation first:

- **FIND** — text → `grep`, name → `glob`, symbol → `lsp`, known path → `read`;
  several independent reads → one batched `calls` array.
- **READ** — read a file in full before changing it; never read it twice.
- **CHANGE** — existing file → `edit`, new file → `write`, addition →
  `write` with `mode: append`. `shell` may also write or edit files, but
  `edit`/`write` keep the read ledger and diff, so prefer them.
- **RUN** — tests, builds, installs and requested git only; servers and
  watchers → `bg` with `action: start`. Shell may also read, write, edit or
  delete files when asked.
- **ASK** — `ask_user_question` only when the repo cannot answer.

`intent` is validated against `tool` after the folded surface is normalised.
`CHANGE` must use `edit` / `write` / `append` / `shell`; `RUN` must use `shell`
or `bg`. A mismatch is rejected with a corrective message and nothing runs.

OpenAI-style names in the `tool` field are folded to the internal tool and their
common argument keys are copied: `write_file` → `write` (`path` → `targetFile`,
`content` → `content`), `read_file` → `read`, `edit_file` /
`replace_in_file` → `edit` (`old_string`/`new_string` → `target`/`replacement`).
This keeps a model that learned `write_file` from falling back to `shell`
(`sed -i`, `echo >>`) when the decision would otherwise be rejected.

## Shell guard

The authorize step classifies shell commands that read or mutate files:
`sed -i`, `perl -pi`, `tee`, redirects into workspace files, heredocs,
`python -c` / `node -e` that write, and `cat` / `head` / `tail` / `find` /
`grep` / `rg` on files. It ignores `2>&1`, redirects to `/dev/null`, pipes into
programs, and build/test commands that emit artifacts.

File-mutating hits are allowed by default. In `warn` mode (the default) the
guard adds a preference hint to the model's context and still runs the command;
`off` runs it silently; `enforce` refuses it and names `write` / `edit`, telling
the model not to retry with redirection, `tee`, `sed -i`, a heredoc or an inline
script. `rm`, `rmdir` and `unlink` are not mutations, so they remain allowed
during execution; read-only recon still refuses them.

During recon, the first file-mutating shell attempt ends the read-only pass
instead of letting the model retry bash for the rest of the step budget. The
transcript shows `Recon ended: recon is read-only. The change will run in build
mode.` and the execution loop owns the change with `write` / `edit`, or shell.

```bash
BASECODE_SHELL_GUARD=off       # run reads/searches and mutations with no hint
BASECODE_SHELL_GUARD=warn      # default: add a preference hint, still run
BASECODE_SHELL_GUARD=enforce   # refuse reads/searches and mutations, name the correct tool + schema
```

Hits are logged at debug level. Only `enforce` turns the hint into a refusal.

## Pseudo tool calls

Models sometimes print a call as text instead of using the decision object:

```text
tool_code
fs.readFile('hello.ts', 'utf8')
```

The renderer hides `tool_code` headers, ```tool_code fences and their call
bodies. The turn pipeline also detects them and re-enters the tool loop, so the
call is performed for real. At the decision layer, `parseDecisionResponse`
recovers the common spellings (`fs.readFile` / `fs.writeFileSync` / `exec`, and
standalone `write_file(...)` / `edit_file(...)`) into the matching `read`,
`write`, `append`, `edit` or `shell` decision. A call hidden inside a `shell`
decision (`{"tool":"shell","cmd":"fs.readFile('hello.ts')"}`) is also recovered:
`withStepDefaults` rewrites it to the real tool, so build mode executes it
instead of refusing it as an unknown read-only command. During recon a
`tool_code` call is recovered the same way, so the read happens instead of
consuming a recon step. When the call appears in the synthesis, the continuation
executes the recovered decision directly
(`ctx.forcedDecision`) before asking the model again. Permissions, plan mode
and the shell guard still apply, so a write in plan mode is refused and ends
the turn. In build mode the read/write/edit runs.

## Flags

```bash
TENSOR_LAZY_TOOLS=0        # env: put every full schema back in the prompt
tensor --no-lazy-tools     # CLI equivalent
TENSOR_TOOL_ROUTING=0      # env: drop the routing block and intent validation
tensor --no-tool-routing   # CLI equivalent
BASECODE_SHELL_GUARD=off|warn|enforce
```

Every flag is independent: lazy schemas, intent validation, and the shell guard
can be enabled or disabled separately for an ablation.

## Re-read restores edit permission

The read ledger is the proof that `edit` / `write` (including
`mode: append`) may touch an existing file. A successful `read` records the full range and a content hash.
If the record is later lost — compaction marked it out of context, the file
changed on disk, or a recon read did not reach the ledger — the next `read` is
allowed instead of being skipped as a duplicate, and that re-read restores edit
permission for the file. Recon reads in the investigation phase now record
directly in the same ledger, so a file read during recon is immediately
editable.

## Measuring

```bash
bun run token-budget
```

The benchmark reports the execution prompt with lazy schemas on, the eager
ablation, and the routing on/off rows. Eval tasks `routing-01-shell-edit` and
`routing-02-repeated-reads` are the behavioral probes: the first tempts
`sed -i`, the second tempts reading every file instead of grepping.

Tool frequency is counted per internal name in `src/tools/tool-metrics.ts`.
Set `TENSOR_TOOL_METRICS=1` to print the table at the end of each turn:

```bash
TENSOR_TOOL_METRICS=1 tensor
# tool metrics (37 calls):
#   read                14   37.8%
#   shell                8   21.6%
#   bg_start             1    2.7%
```

A tool under roughly 2% of calls is a candidate to fold or defer; a tool with a
large share should stay specific. The counters are process-local and bounded by
the number of tool names, so they add no dependency and no per-call I/O.
