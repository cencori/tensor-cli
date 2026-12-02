# Language Server Protocol (LSP)

Tensor talks to real language servers over stdio. The integration has three jobs:

1. **An explicit `lsp` tool** the model calls to get structured facts about one
   workspace file — diagnostics, document symbols, definitions, references, and
   hover — instead of guessing at symbol locations.
2. **Write operations through the server** — `format`, `organizeImports`, and
   `rename` apply the server's `TextEdit` / `WorkspaceEdit` to disk, so the agent
   can use the same source of truth for fixes and refactors as for navigation.
3. **Automatic diagnostics after a mutation** — a successful `write`, `edit`,
   `append`, mutating `lsp` operation, or a shell command that changed a file —
   so a type error is fed back to the model on the same turn rather than after a
   full build or test cycle.

The implementation lives in `src/agent/tools/lsp.ts`. It is a small,
dependency-free LSP client: JSON-RPC 2.0 over the server's stdio, with
`Content-Length` framing, per-request timeouts, and clients cached per
workspace + command.

Nothing about LSP runs during boot. Detection is deferred and servers spawn
only when one of the paths above needs them — see
[startup-performance.md](./startup-performance.md).

## Where it sits in a turn

| Call site | What it does |
| --- | --- |
| `src/agent/tools/execute.ts` | Executes the model's `lsp` call via `runLspTool`, marks `format`/`organizeImports`/`rename` as mutations, and records `Ran LSP <op> on <path>` in `completedActions` when it succeeds. |
| `src/agent/loop.ts` | Rejects mutating LSP operations in plan mode, warms the server before a write/edit/append, and runs `lspDiagnosticsForEdit` after every mutation, including files changed by a shell command. |
| `src/agent/policy/permissions.ts` | Keeps `lsp` on the plan-mode allow list; the loop rejects the three mutating operations itself. |

```
model decision { tool: "lsp", targetFile, operation?, line?, character?, replacement? }
        │
        ├─ execute.ts ──► runLspTool(root, file, displayPath, …)
        │                     ├─ validate workspace + operation
        │                     ├─ resolveLspServer(ext)  ──► override / PATH / node_modules/.bin
        │                     ├─ read file from disk
        │                     ├─ getClient(root, command) ──► spawn + initialize (first use)
        │                     ├─ read ops ──► format model-readable text
        │                     └─ write ops ──► apply TextEdit/WorkspaceEdit to disk
        │
        └─ loop.ts ──► after a successful edit: lspDiagnosticsForEdit(...)
```

Read operations never write. `format`, `organizeImports`, and `rename` do write;
they are treated as mutations by the loop (snapshot, inline diff, re-index,
post-edit diagnostics) and are refused in plan mode.

## Server detection

`resolveLspServer(root, file)` picks a server from the target file's extension:

1. If `TENSOR_LSP_COMMAND` is set, parse it and use it for **every** extension.
   The language id is still inferred from the extension.
2. Otherwise find the server group whose extensions include the file extension.
3. Use the first candidate in that group whose command exists. Missing servers
   produce an `LSP failed: ...` message naming what to install.

`detectAvailableLspServers(root)` is the same lookup without a target file. It
returns one entry per unique command and is what the footer count uses.

### Server groups

The full catalog lives in `LSP_CATALOG` (`src/agent/tools/lsp-install.ts`) and
drives both detection and the installer. It covers TypeScript/JavaScript, Rust,
Go, Python, C/C++/Objective-C, JSON, CSS, HTML, YAML, Shell, Lua, TOML,
Markdown, Java, Kotlin, Scala, C#, F#, Ruby, PHP, Terraform, Nix, SQL, Vue,
Svelte, Astro, Zig, Elixir, Haskell, OCaml, R, Dart, Swift, Perl, CMake,
Fortran, VHDL, Verilog/SystemVerilog, Assembly, Haxe, Solidity, Elm,
PureScript, Vimscript, GraphQL, Prisma, Clojure, XML, LaTeX, Typst, Racket,
Crystal, Nim, Protobuf, and more. The catalog is the single source of truth:
`SERVER_GROUPS` and the extension → language-id map are derived from it.

First installed candidate wins; later candidates are fallbacks. The catalog
ships **61 unique servers across 56 language groups, covering 114 file
extensions**; 58 of the servers install fully managed, and the remaining 3
(Dart, Swift, Deno) return manual instructions. Tailwind CSS is an optional CSS
candidate.

Biome is a fallback for TypeScript/JavaScript, JSON, and CSS. Its `lsp-proxy`
does not implement every method: in observed versions it answers diagnostics and
definition but returns `Method not found` for `documentSymbol` and hover. The
client checks the providers advertised in the initialize result before sending a
request, so the tool degrades instead of failing the turn. For TypeScript and
JavaScript `symbols`, a server without `documentSymbolProvider` triggers a local
declaration scan (see [Capability checks and graceful
degradation](#capability-checks-and-graceful-degradation)). Install
`typescript-language-server` for full symbols and hover; it then takes priority
over Biome for those extensions.

### How a command is located

For a command whose first token has no path separator, lookup checks, in order:

1. `Bun.which(name)` (the runtime's PATH lookup),
2. `<root>/node_modules/.bin/<name>`,
3. `<cwd>/node_modules/.bin/<name>`,
4. Tensor-managed and user-level bin directories:
   `~/.tensor/lsp/bin`, `~/.tensor/lsp/npm/node_modules/.bin`, `~/.local/bin`,
   `~/.cargo/bin`, `~/.bun/bin`, `~/.deno/bin`, `~/.dotnet/tools`,
   `~/.ghcup/bin`, `~/.nix-profile/bin`, `~/.opam/default/bin`, and Ruby
   user-gem `bin` dirs,
5. every directory in `PATH`.

If the first token contains `/` or `\`, it is treated as a path and must be an
executable file; no PATH search is done.

The footer's `Lsp`/`Lsps` count is detection only — it does not mean processes
are running. Detection runs in a deferred `InputBar` effect after first paint
and refreshes every 5 seconds, so installing a server while the TUI is open is
reflected without a restart.

### Managed installation (`lsp_install`)

When the user asks to install a language server, the agent calls the
`lsp_install` tool with the language or server id in `content`:

```json
{ "tool": "lsp_install", "content": "rust", "targetFile": null }
```

Tensor resolves the id against `LSP_CATALOG` and installs a curated recipe. The
model never supplies a command, and Tensor never runs `sudo`, `su`, `doas`,
`pkexec`, a system package manager, or an interactive installer.

| Strategy | What Tensor does | Where it writes |
| --- | --- | --- |
| `npm` | `npm install --prefix ~/.tensor/lsp/npm --ignore-scripts ...` (or `bun add` when npm is absent) | `~/.tensor/lsp/npm/node_modules/.bin` |
| `github` | Downloads the matching release asset for this OS/CPU, unpacks it, and links the executable | `~/.tensor/lsp/servers/<id>` + `~/.tensor/lsp/bin` |
| `command` | Runs a curated, non-interactive, user-level command (e.g. `go install`, `rustup component add`, `dotnet tool install`) after checking its prerequisites | the toolchain's normal user bin dir |
| `manual` | Runs nothing; returns exact instructions plus a recheck prompt | — |

Rules that keep this safe:

- Only recipes in `LSP_CATALOG` can run. An unknown language returns a list of
  supported ids instead of inventing a command.
- `command` recipes declare `requires` (e.g. `go`, `rustup`, `dotnet`, `java`);
  when a prerequisite is missing the result becomes `manual`.
- The GitHub strategy requires the release's executable to be found and marked
  executable; otherwise it reports a manual fallback.
- Install commands run with `CI=1`, `GIT_TERMINAL_PROMPT=0`,
  `npm_config_yes=true`, and `DEBIAN_FRONTEND=noninteractive` so they cannot
  block the TUI on a prompt.
- `TENSOR_LSP_INSTALL_DISABLE=1` turns every managed install into manual
  instructions. `TENSOR_LSP_HOME` relocates the managed directory.
- After an install, detection picks the new binary up without a restart.

### `TENSOR_LSP_COMMAND`

The override accepts either a JSON array or a shell-like string with single or
double quotes:

```bash
TENSOR_LSP_COMMAND='["bun", "/path/to/fake-lsp.ts"]'
TENSOR_LSP_COMMAND="bun '/path with spaces/server.ts' --stdio"
```

An empty or whitespace-only value is treated as "not set" by both detection and
the tool. A value that is present but parses to zero tokens (for example `[]`)
errors in `runLspTool` (`TENSOR_LSP_COMMAND is set but empty`) and yields no
servers in detection.

## Tool contract

The model returns these fields in its decision object:

| Field | Required | Meaning |
| --- | --- | --- |
| `targetFile` | yes | Workspace-relative path of the file to inspect. |
| `operation` | no | `diagnostics` (default), `symbols`, `definition`, `references`, `hover`, `format`, `organizeImports`, `rename`. |
| `line` | for navigation and rename | 1-based line of the symbol. |
| `character` | no | 1-based column; defaults to 1. |
| `replacement` | for rename | The new symbol name. |

`definition`, `references`, `hover`, and `rename` require `line`. `diagnostics`,
`symbols`, `format`, and `organizeImports` ignore position fields. Inside
`runLspTool`, the public 1-based position is converted to the LSP 0-based
position with `Math.max(0, value - 1)`, so `line: 0` and a missing or zero
`character` clamp to the first line/column.

The loop rejects a navigation or rename operation with no `line` before doing
any work. It marks the tool call `skipped` and tells the model to either supply
a position or call `symbols` first to find one. `runLspTool` repeats the check
for callers that bypass the loop.

### Operations

| Operation | LSP request | Output |
| --- | --- | --- |
| `diagnostics` | `textDocument/diagnostic` (pull) or `publishDiagnostics` (push) | `<path>:<line>:<col>: <severity>: <message> [source code]` |
| `symbols` | `textDocument/documentSymbol` | Indented `name (kind) — line N`, nested through `children`. |
| `definition` | `textDocument/definition` | `path:line:col` per result. |
| `references` | `textDocument/references` (declarations included) | `path:line:col` per result. |
| `hover` | `textDocument/hover` | Markdown/plain text for the symbol. |
| `format` | `textDocument/formatting` | Applies the returned `TextEdit[]` to disk; `LSP applied format to <path> (N edits).` |
| `organizeImports` | `textDocument/codeAction` with `only: ["source.organizeImports"]` | Applies each returned code action's `WorkspaceEdit`; lists changed files. |
| `rename` | `textDocument/rename` | Applies the returned `WorkspaceEdit` across the workspace; lists changed files. |

Mutating operations apply edits bottom-up (highest position first) so earlier
offsets stay valid. Edits addressed to files outside the workspace root are
skipped and counted in the output. A rename that produces no edits returns
`LSP rename produced no edits for <path>.`

Output is deliberately small and model-readable:

- At most **50** diagnostics, symbols, or locations. Diagnostics append
  `… N more`; symbols and locations are simply truncated.
- Symbol names are clipped at **200** characters.
- Hover text is clipped at **4,000** characters.
- A clean file returns `<path>: no diagnostics.` rather than an empty string.
- Empty navigation results return `<label>: no results.`
- Hover with no content returns `No hover information.`

Hover accepts all three LSP content shapes: a plain string, an array of
`MarkedString`s, or `{ language, value }` objects (rendered as a fenced code
block when a language is present).

Locations accept both plain `Location`s and `LocationLink`s
(`targetUri` / `targetSelectionRange` / `targetRange`).

### Capability checks and graceful degradation

The `initialize` result lists what the server supports. Before each navigation
request, `runLspTool` checks the matching provider:

| Operation | Capability |
| --- | --- |
| `symbols` | `documentSymbolProvider` |
| `definition` | `definitionProvider` |
| `references` | `referencesProvider` |
| `hover` | `hoverProvider` |
| `format` | `documentFormattingProvider` |
| `organizeImports` | `codeActionProvider` |
| `rename` | `renameProvider` |

A provider counts as supported when it is `true` or an options object. A missing
or `false` provider means the operation is skipped. If a server advertises a
provider but still answers JSON-RPC `-32601` (`Method not found`), the client
treats that as unsupported too instead of returning `LSP failed:`.

Both cases return a normal explanation, for example:

```
LSP hover is not supported by biome (it does not advertise the capability).
Install typescript-language-server for TypeScript/JavaScript navigation. File: src/index.tsx.
```

The message deliberately does **not** start with `LSP failed:`, so callers do
not mark the action as failed or keep retrying an operation the server cannot
perform.

For `symbols` on `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, and
`.cjs` files, an unsupported server triggers a local declaration scan instead of
an error:

```
Symbols (18) [biome does not implement documentSymbol; scanned src/foo.tsx locally]:
Row (type) — line 5
DiffView (constant) — line 265
```

The scan recognises top-level `function`, `class`, `interface`, `type`, `enum`,
`namespace`, `const`, `let`, and `var` declarations with regexes. It reports
names and lines only: it does not resolve types, scopes, or declarations nested
inside blocks. Install a semantic TypeScript server when you need accurate
navigation. Servers that do implement `documentSymbol` are used as before; the
fallback only runs when the capability is absent or the request is rejected.

### Validation and failure modes

`runLspTool` returns a string prefixed with `LSP failed:` instead of throwing:

| Situation | Message |
| --- | --- |
| `TENSOR_LSP_DISABLE` set | `LSP failed: LSP is disabled (TENSOR_LSP_DISABLE).` |
| Path resolves outside the workspace | `LSP failed: "<path>" is outside the workspace.` |
| File does not exist | `LSP failed: "<path>" does not exist.` |
| Unknown operation | `LSP failed: unknown operation "<op>". Use diagnostics, symbols, definition, references, hover, format, organizeImports or rename.` |
| No server for extension | Names the supported extensions. |
| No candidate installed | Names the group and the commands to install. |
| Server lacks the operation | `LSP <op> is not supported by <server> …` (no `LSP failed:` prefix). |
| Position missing | `"<op>" needs a 1-based "line" and "character".` |
| Read failure | `LSP failed: could not read "<path>".` |
| Protocol/timeout failure | `LSP failed: <server message>` (one line). |

Callers use the `LSP failed:` prefix to decide whether the action counts as
completed. `execute.ts` only records a completed action when the output does
**not** start with it.

The loop's repeat guard includes `operation`, `line`, and `character` in the
decision signature, so an identical LSP call twice in a row stops the tool loop
instead of spinning.

## Client lifecycle

### Spawning and initialization

The first request for a workspace + command spawns the server:

```ts
spawn(command, args, {
  cwd: root,
  env: process.env,
  stdio: ["pipe", "pipe", "pipe"],
});
```

The client then sends `initialize` with:

- `processId`, `clientInfo: { name: "tensor", version: "0.2.1-beta" }`
- `rootUri`, `rootPath`, and a single `workspaceFolders` entry
- capabilities for workspace folders/configuration, document sync,
  publish diagnostics, pull diagnostics, definitions with link support,
  references, hover (markdown + plaintext), hierarchical document symbols,
  document formatting, code actions, rename, work-done progress, and
  **UTF-16** position encoding
- `initialized` notification once the response arrives

Initialize is bounded by `TENSOR_LSP_TIMEOUT_MS` (default 3 s). If it fails or
times out, the child is killed and the error is returned to the model.

Server stderr is kept as a rolling 2,000-character tail and included in the
error when the process exits unexpectedly.

### Reuse and cleanup

```
clients: Map<`${root}\0${command.join("\0")}`, Promise<LspClient>>
```

- Concurrent calls for the same workspace + command share one initialization
  promise, so a burst of requests cannot spawn duplicate servers.
- A failed creation is removed from the map so a later call can retry.
- If the server exits, the exit handler removes the cache entry.
- `process.once("exit", shutdownLsp)` is installed on first use.
- `shutdownLsp()` kills every cached client and clears the map. It is used by
  tests and at process exit.

Shutdown is best-effort: it does not send `shutdown` / `exit` requests, it kills
the child process. Open documents are not closed first.

### Lazy per-language start

Nothing starts at boot or at the start of a conversation. The server is chosen
from the file being touched:

| File being edited | Server used |
| --- | --- |
| `.ts` / `.tsx` / `.js` / `.jsx` | `typescript-language-server`, else `biome lsp-proxy` |
| `.rs` | `rust-analyzer` |
| `.py` / `.pyi` | `pyright-langserver`, else `basedpyright-langserver`, else `pylsp` |
| `.go` | `gopls` |
| `.c` / `.cpp` / headers | `clangd` |
| JSON / CSS / HTML / YAML / Shell / Lua / TOML | the first installed candidate for that group |

Two events start it:

1. An explicit `lsp` tool call.
2. A **write/edit/append**: `loop.ts` calls `warmLspForFile` before executing
   the change. It resolves the server from the target's extension and starts it
   in the background. The post-edit diagnostics check then reuses that client
   instead of paying the spawn + initialize cost.

Clients are cached by `root + command`, so editing a TypeScript file starts
Biome (or the TypeScript server), editing a Rust file starts `rust-analyzer`,
and switching back to TypeScript reuses the first client. This is a *resolution*
switch, not a process switch: both servers stay warm for the rest of the TUI
session. That is deliberate — restarting `rust-analyzer` on every language
change is much slower than keeping it idle.

If you want only one server alive at a time, the place to add that policy is
`getClient` / the `clients` map: evict the other entries and call `kill()` on
them when a new server is selected. The current default favors latency over
memory.

### PATH for spawned servers

Detection looks in `Bun.which`, the workspace `node_modules/.bin`, the current
directory's `node_modules/.bin`, and `PATH`. Spawning a bare command, however,
only searches `PATH` on Bun. To keep detection and launch consistent,
`LspClient.create` prepends both local bin directories to the child's `PATH`:

```ts
const searchPath = [...localBinDirs(root), ...(process.env.PATH ?? "").split(delimiter)]
  .filter(Boolean)
  .join(delimiter);
```

Without this, a server installed only in `node_modules/.bin` is detected by the
footer but fails to start with `Executable not found in $PATH`.

### JSON-RPC transport

- Frames are `Content-Length: N\r\n\r\n<json>`. The parser accepts both CRLF
  and bare-LF header terminators.
- Malformed frames are dropped; the parser continues with the next frame.
- Responses match numeric ids in a pending map. Errors reject the pending
  request; results resolve it.
- Server-to-client requests are answered so a server cannot block waiting on
  the client:
  - `workspace/configuration` → `null` for each requested item
  - `workspace/workspaceFolders` → the root folder
  - anything else → `null`
- `textDocument/publishDiagnostics` is cached per URI and wakes any waiters.

### Timeouts

Every request carries its own timer, and the timer is `unref()`'d so it cannot
keep the process alive:

| Path | Default | Env var |
| --- | --- | --- |
| `initialize` and explicit tool requests | 3,000 ms | `TENSOR_LSP_TIMEOUT_MS` |
| Post-edit diagnostics | 2,000 ms | `TENSOR_LSP_POST_EDIT_TIMEOUT_MS` |

A timed-out request rejects with `LSP <method> timed out after <n>ms` and is
removed from the pending map. The server process is left running; the next
request reuses it.

For **push** diagnostics the timeout is different: `waitForPublished` resolves
with the empty list when the timer fires instead of rejecting. That is why a
server that indexes slowly can answer "no diagnostics" without failing the tool
call.

## Document synchronization

Before every operation, `runLspTool` reads the file from disk and passes the
current text to the client. `ensureOpen` then:

- On first use: sends `textDocument/didOpen` with version `1`, the inferred
  `languageId`, and the full text.
- On a later change: sends `textDocument/didChange` with an incremented version
  and a **full-text** `contentChanges` entry.
- If the text is unchanged: sends nothing.

Opening or changing a document clears any cached `publishDiagnostics` for that
URI so stale diagnostics are not returned.

Documents are never sent `textDocument/didClose`; they stay open until the
server process is killed. Since each operation re-reads the file, edits made
outside the editor are picked up on the next call as a `didChange`.

The workspace file is resolved with `resolve(root, request.file)` and must stay
inside `root`; `..` escapes are rejected.

## Diagnostics

### Pull first, push fallback

If the server advertises `diagnosticProvider` in its initialize result, the
client prefers **pull** diagnostics:

1. Send `textDocument/diagnostic` for the document.
2. If the result has `items`, cache them and return them.
3. If the result is `{ kind: "unchanged" }`, return the previously cached items.
4. If the request fails, fall through to push.

Otherwise it uses **push** diagnostics: return the cached
`publishDiagnostics` payload if one exists, or wait up to the timeout for the
next publish for that URI.

This means servers like `typescript-language-server`, `pyright`, and
`rust-analyzer` work regardless of which diagnostic model they implement.

### Post-edit diagnostics

After a successful write, edit, append, or mutating `lsp` operation, `loop.ts`
calls:

```ts
lspDiagnosticsForEdit(localDir, filePath, displayPath)
```

The helper is intentionally quiet. It returns `null` — and the turn proceeds
normally — when:

- LSP is disabled (`TENSOR_LSP_DISABLE`), or only post-edit checks are disabled
  (`TENSOR_LSP_POST_EDIT_DISABLE`),
- the path is outside the workspace or no longer exists,
- no server is configured for the extension,
- the file is clean,
- reading the file, spawning the server, or the request fails or times out.

When there are diagnostics, the loop yields a short transcript line
(`- LSP found issues in <path>`) and pushes a context message:

```
[System] LSP diagnostics for <path> after the edit:
<diagnostics>
Fix these before claiming the change is complete.
```

This is the same output format as the `lsp` tool, capped at 50 items. The check
is raced against a **1,200 ms** wall-clock deadline, so a cold or slow server
can never turn a write into a multi-second wait. It never throws and never
prevents the edit from completing.

Post-edit diagnostics do **not** add to `completedActions`; only the explicit
`lsp` tool does.

### Diagnostics for shell changes

A shell command can change files without the loop knowing which ones. When the
command is not provably read-only, the loop snapshots the git working tree,
diffs it, and then runs the same post-edit check for each changed file:

- at most **8** files per command (`MAX_SHELL_DIAGNOSTICS`),
- deleted and binary files are skipped,
- each file gets its own 1,200 ms deadline, so a slow server adds bounded
  latency rather than stalling the turn.

Together with the `write`/`edit`/`append`/mutating-`lsp` path, this means every
mutation the agent makes is followed by a type check on the file it touched.

## Availability

### Plan mode

`lsp` is on the plan-mode allow list alongside `read`, `grep`, `glob`,
`web_search`, `bg_list`, `bg_logs`, and `ask_user_question`. The prompt tells
the model to use `grep`/`glob`/`lsp` because `shell` is disabled. See
`src/agent/policy/permissions.ts`.

The allow list is about the tool, not every operation. `format`,
`organizeImports`, and `rename` write to disk, so the tool loop refuses them in
plan mode before they reach the permission engine and tells the model to switch
to build mode (Tab) or use a read-only operation.

### The single agent loop

There is no separate investigation pass any more. `lsp` is one of the tools the
main loop's model can call at any step, with the same `runLspTool` and the same
positional rule. A successful read-only call is appended to context as a tool
result like any other tool. Mutating operations go through the diff, undo, and
post-edit diagnostic hooks described above.

See [agent-workflow.md](./agent-workflow.md) for the loop itself.

## Environment variables

| Variable | Default | Effect |
| --- | --- | --- |
| `TENSOR_LSP_DISABLE` | unset | Disables the `lsp` tool, post-edit diagnostics, and detection. |
| `TENSOR_LSP_POST_EDIT_DISABLE` | unset | Disables only automatic post-edit diagnostics. |
| `TENSOR_LSP_TIMEOUT_MS` | `3000` | Per-request timeout for initialize and explicit tool calls. |
| `TENSOR_LSP_POST_EDIT_TIMEOUT_MS` | `2000` | Timeout for the post-edit diagnostic request/wait. |
| `TENSOR_LSP_COMMAND` | unset | Overrides detection. JSON array or quoted shell-like command. |
| `TENSOR_LSP_INSTALL_DISABLE` | unset | Turns every `lsp_install` managed install into manual instructions. |
| `TENSOR_LSP_HOME` | `~/.tensor/lsp` | Managed install root (`bin/`, `npm/`, `servers/`, `downloads/`). |
| `GITHUB_TOKEN` / `GH_TOKEN` | unset | Optional token for GitHub release downloads (rate limits). |

Boolean flags treat `""` as unset; `0`, `false`, `off`, and `no` are false;
anything else is true. Timeouts must parse as a finite number greater than zero,
otherwise the default is used.

## Startup and performance

LSP contributes nothing to first paint:

- `InputBar` starts with `lspCount = 0`; detection runs in a `setTimeout(..., 0)`
  effect after render and refreshes every 5 seconds.
- No server process is spawned until the first `lsp` tool call or the first
  successful edit.
- `detectAvailableLspServers` only checks for executables; it does not start
  them.

The boot sequence and deferred-work table are documented in
[startup-performance.md](./startup-performance.md).

## Tests

`src/agent/tools/lsp.test.ts` drives a fake server at
`src/agent/tools/__fixtures__/fake-lsp-server.ts`. Coverage includes:

- JSON-array and shell-like `TENSOR_LSP_COMMAND` parsing,
- override resolution, unsupported extensions, and disabled detection,
- all five operations with 1-based positions,
- missing-position and unknown-operation errors,
- local symbol fallback when the server omits `documentSymbolProvider` or answers `Method not found`,
- unsupported-navigation messages that do not count as `LSP failed:`,
- refusal of paths outside the workspace,
- `TENSOR_LSP_DISABLE` behavior,
- post-edit diagnostics for dirty, clean, disabled, and unsupported files,
- the 50-item diagnostic cap and `… N more` summary.

`src/agent/tools/lsp-install.test.ts` covers the installer:

- id/alias/label/extension lookup,
- complete recipes for every catalog group,
- release-asset selection per OS/CPU without checksum sidecars,
- manual and disabled-mode fallbacks,
- unsupported languages,
- "already installed" short-circuiting.

Run just these suites:

```bash
bun test src/agent/tools/lsp.test.ts src/agent/tools/lsp-install.test.ts
```

The tests set `TENSOR_LSP_COMMAND` to `[process.execPath, fixture]` and raise
both timeouts to 15 s, because a cold `bun <fixture>` start can exceed the
production 3 s budget on a loaded machine.

## Known limitations

- One file per call for reads. There is no workspace-symbol search, code action
  listing, signature help, or semantic tokens. `format`, `organizeImports`, and
  `rename` are the only write operations.
- No per-project server configuration is read (no `tsconfig`/`rust-project.json`
  handling beyond what the server itself does).
- The `TENSOR_LSP_COMMAND` override applies to every extension; the language id
  still comes from the file extension.
- Positions are LSP UTF-16 code units. The API subtracts one from the 1-based
  line/column but does not do grapheme or byte-offset conversion.
- Push-only servers get one timeout window to publish; a server that needs
  longer to index returns "no diagnostics" rather than an error.
- Pull servers that answer `kind: "unchanged"` before ever sending a full
  report return an empty list.
- Shutdown kills the child process rather than performing the LSP
  `shutdown`/`exit` handshake, and documents are not explicitly closed.
- Detection is per-extension and first-match; there is no scoring or preference
  file beyond the candidate order in `SERVER_GROUPS`.

## Relevant source files

| File | Role |
| --- | --- |
| `src/agent/tools/lsp.ts` | Detection, JSON-RPC client, document sync, operations, formatting, post-edit helper. |
| `src/agent/tools/lsp.test.ts` | Protocol and tool tests. |
| `src/agent/tools/__fixtures__/fake-lsp-server.ts` | Deterministic stdio server used by the tests. |
| `src/agent/tools/execute.ts` | `runLspTool` execution and completed-action recording. |
| `src/agent/loop.ts` | Decision validation, repeat guard, post-edit diagnostics for file and shell mutations. |
| `src/agent/policy/permissions.ts` | Plan-mode allow list. |
| `src/components/InputBar/index.tsx` | Deferred detection count in the footer. |
| `src/tools/harness-prompts.ts` | Decision schema and prompt guidance for `lsp`. |
| `src/tools/harness-core.ts` | Output reminder for `lsp` fields. |
| `docs/agent-workflow.md` | The single agent loop and post-edit diagnostic context. |
| `docs/startup-performance.md` | Why detection and spawning are lazy. |
| `TENSOR.md` | User-facing summary and environment-variable list. |
