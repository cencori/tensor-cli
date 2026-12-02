# CLI subscriptions over ACP

Tensor can use a ChatGPT (Codex CLI), Claude, OpenCode or Hermes subscription
as an inference backend. All four are driven through their vendor CLIs over the
Agent Client Protocol (ACP). The vendor CLI owns sign-in and account refresh,
so Tensor never handles those credentials.

The Codex and Claude adapters are published under the `@agentclientprotocol`
npm scope. OpenCode and Hermes ship their own ACP servers:

| Provider | Package / command | What the adapter is |
| --- | --- | --- |
| Codex CLI | `@agentclientprotocol/codex-acp` | A stdio ACP server that starts the Codex App Server, translates ACP requests into Codex operations, and maps Codex events back to ACP |
| Claude Code | `@agentclientprotocol/claude-agent-acp` | An ACP agent built on the official Claude Agent SDK, not a wrapper around the `claude` binary |
| OpenCode | `opencode acp` | OpenCode's built-in ACP server; it starts a private OpenCode server for the session |
| Hermes | `hermes acp` | Hermes Agent's built-in ACP adapter (needs the `acp` extra) |

Older documentation may still refer to `@zed-industries/codex-acp` and
`@zed-industries/claude-code-acp`. Those packages are archived; Tensor uses the
current names.

## Quick start

```bash
# TUI: sign in once and enable the provider
tensor
/config        # select CODEX CLI (CHATGPT), CLAUDE CODE (SUBSCRIPTION),
               # OPENCODE CLI or HERMES AGENT (NOUS), press Enter
/providers     # press space to toggle it if needed
/model         # pick a model tagged with the provider

# Headless: sign in with the vendor CLI first, then use a prefixed model id
codex login
tensor -p "fix the failing test" -m 'codex-gpt-5-codex[high]'
```

The Codex and Claude adapters are downloaded with `npx -y` (or `bunx`) on the
first probe or sign-in. OpenCode is launched from `opencode` when it is on
`PATH`, with `npx -y opencode-ai` as a fallback. Hermes must already be
installed. All of these need network access once when the package is not
cached.

## Provider keys and models

Subscriptions are separate providers from the native API-key providers, so a
user can keep both configured:

| Provider key | TUI label | Native provider it is separate from |
| --- | --- | --- |
| `CODEX` | `CODEX CLI (CHATGPT)` | `OPENAI` |
| `CLAUDE_CODE` | `CLAUDE CODE (SUBSCRIPTION)` | `ANTHROPIC` |
| `OPENCODE` | `OPENCODE CLI` | every native provider (OpenCode aggregates them) |
| `HERMES` | `HERMES AGENT (NOUS)` | every native provider (Hermes aggregates them) |

A subscription has no API key. Tensor stores a sentinel (`codex-oauth`,
`claude-code-oauth`, `opencode-auth` or `hermes-auth`) only to mark the provider
as configured; routing checks that a value exists and the vendor CLI resolves
the real credential at call time. Tensor does not read or write the vendor's
credential store.

Model ids are prefixed so they never collide with the native providers:

```
gpt-5-codex[high]   →  codex-gpt-5-codex[high]
claude-sonnet-4-5   →  claude-code-claude-sonnet-4-5
anthropic/claude-sonnet-4-5 → opencode-anthropic/claude-sonnet-4-5
anthropic:claude-sonnet-4-5 → hermes-anthropic:claude-sonnet-4-5
```

The ids above are illustrative; the real catalogue comes from the signed-in
adapter. Codex advertises its catalogue through `models.availableModels`;
Claude Code and OpenCode expose it as the `model` config option; Hermes exposes
it as `models.availableModels` (or the model config option, depending on the
version). The generic backend reads both forms. The prefix is stripped before
the id is sent to the adapter. Codex ids keep the adapter's `model[effort]`
form, e.g. `codex-gpt-5-codex[high]`; the effort suffix is not split off by
Tensor. OpenCode keeps its `provider/model` id and Hermes keeps its
`provider:model` id.

Prefix routing also means a headless run works for a user who signed in with the
vendor CLI but never opened the TUI. In the TUI, a provider appears in `/model`
after sign-in writes its provider-store entry; until then it is not auto-enabled
just because `npx` exists.

## Signing in

### TUI

Run `/config`, select **CODEX CLI (CHATGPT)**, **CLAUDE CODE (SUBSCRIPTION)**,
**OPENCODE CLI** or **HERMES AGENT (NOUS)**, and press Enter:

```
/config
  └─ probeSubscription(provider)
       ├─ vendor status command ── signed out ──► report not signed in
       └─ ACP session/new
            ├─ already signed in ──► reuse the session, no login
            └─ not signed in ──► suspend renderer
                                   └─ vendor login (owns the browser/code-paste flow)
                                        └─ probe again
                                             └─ write provider entry
```

1. Tensor probes the provider. When the vendor CLI supports a status command,
   that check runs first; otherwise, or when it says signed in, Tensor opens a
   real ACP session.
2. If the CLI already has a usable session, it is reused and no login runs.
3. Otherwise Tensor suspends the renderer and runs the vendor's login command,
   which owns the browser/code-paste flow.
4. After a successful login Tensor probes again and writes the provider entry to
   the provider store (`~/.tensor/PROVIDERS.json`, or the file named by
   `PROVIDER_KEY_STORE`).
5. The provider now appears in `/providers`, where **space** enables or disables
   it like any other provider.

Tensor never performs the OAuth exchange itself.

### Headless

There are no `--codex-auth` / `--claude-code-auth` / `--opencode-auth` /
`--hermes-auth` flags yet. Sign in once with the vendor CLI, then run Tensor
normally:

```bash
codex login                     # ChatGPT sign-in
claude auth login --claudeai    # Claude subscription sign-in
opencode auth login             # OpenCode provider sign-in
hermes acp --setup              # Hermes provider/model setup

tensor -p "fix the failing test" -m 'codex-gpt-5-codex[high]'
tensor -p "fix the failing test" -m claude-code-claude-sonnet-4-5
tensor -p "fix the failing test" -m opencode-anthropic/claude-sonnet-4-5
tensor -p "fix the failing test" -m hermes-anthropic:claude-sonnet-4-5
```

The `[effort]` suffix is a shell glob character class, so quote the id.

If the provider is not signed in, the turn fails with the adapter's auth error
(for example `Codex ACP session/new failed: … Authentication required`). Run the
login command above and retry. Tensor does not start an interactive login in
headless mode.

### Claude plan vs Console billing

Claude Code has two login modes:

- `claude auth login --claudeai` uses the Claude subscription. This is what
  Tensor runs.
- `claude auth login --console` uses Console/API billing instead.

If you sign in with `--console`, the adapter may still work, but inference is
billed through your Console account rather than the subscription.

### Codex auth methods

The Codex adapter advertises `api-key`, `chat-gpt`, `chat-gpt-device-code` and
`gateway` auth methods. Tensor's TUI uses the vendor `codex login` flow rather
than implementing ACP `authenticate`; the probe captures the advertised methods
but does not act on them. For headless/SSH setups, use whatever login flow your
installed Codex CLI supports.

### OpenCode credentials

OpenCode uses the provider credentials it already has. `opencode auth login`
manages those integrations; the ACP server offers a single `opencode-login` auth
method and returns ACP's `auth_required` error when a prompt needs a provider
that is not connected. Tensor checks `opencode auth list --format json` first, so
the TUI starts the login flow instead of waiting for the first prompt to fail. If
the installed OpenCode is too old for `--format json`, Tensor falls back to the
ACP session probe.

### Hermes setup

Hermes' ACP adapter advertises a terminal auth method, `hermes-setup`, whose
args are `--setup`. Tensor runs `hermes acp --setup` for sign-in; that is Hermes'
own provider/model setup, and it also offers the optional browser-tools install.
Tensor checks the summary `Providers:` row from `hermes status` first. A Hermes
install with no provider prints `none connected`; Tensor then starts the setup.
If the status output cannot be parsed, the ACP session probe decides.

## Commands and fallbacks

All four providers prefer a user-installed CLI for login and status checks. For
Codex and Claude Code, when the binary is absent, the adapter's bundled CLI is
used instead.

| Provider | ACP server (default) | Login | Status |
| --- | --- | --- | --- |
| Codex | `npx -y @agentclientprotocol/codex-acp` | `codex login`, else `<adapter> cli login` | `codex login status`, else `<adapter> cli login status` |
| Claude Code | `npx -y @agentclientprotocol/claude-agent-acp` | `claude auth login --claudeai`, else `<adapter> --cli auth login --claudeai` | `claude auth status --json`, else `<adapter> --cli auth status --json` |
| OpenCode | `opencode acp`, else `npx -y opencode-ai acp` | `opencode auth login`, else `<runner> opencode-ai auth login` | `opencode auth list --format json` |
| Hermes | `hermes acp`, else `hermes-acp` | `hermes acp --setup`, else `hermes-acp --setup` | `hermes status` |

`npx` is used when available; `bunx` is the fallback. The Codex and Claude
adapters ship a compatible vendor CLI, so a separate install is optional:

- Codex: set `CODEX_PATH` to use a different Codex binary. The adapter bundles a
  compatible `@openai/codex`.
- Claude Code: set `CLAUDE_CODE_EXECUTABLE` to use a different Claude binary. The
  adapter bundles the `claude` executable as a dependency.

OpenCode and Hermes are not bundled: Tensor launches the installed CLI. OpenCode
falls back to the published `opencode-ai` npm package through `npx`/`bunx`;
Hermes needs its own install plus the ACP extra.

In the table, `<adapter>` means the configured ACP command (the
`TENSOR_*_ACP_COMMAND` override or the default), so overriding the adapter also
changes the bundled-CLI login/status fallback. OpenCode's login/status commands
use the same resolver as its ACP command: an explicit
`TENSOR_OPENCODE_LOGIN_COMMAND` / `TENSOR_OPENCODE_STATUS_COMMAND` wins, then a
real `opencode` binary, then the npm runner.

Note the difference between the two override families:

- `TENSOR_CODEX_ACP_COMMAND` / `TENSOR_CLAUDE_CODE_ACP_COMMAND` replace the
  **adapter command Tensor launches**.
- `CODEX_PATH` / `CLAUDE_CODE_EXECUTABLE` tell the **adapter** which vendor
  binary to use.

Status handling:

- **Codex** — `session/new` throws `auth_required` while logged out, so the ACP
  probe itself detects that case. `codex login status` is consulted first when
  the installed CLI supports it; an older CLI without the subcommand falls back
  to the ACP probe.
- **Claude Code** — `session/new` can succeed while logged out, so the ACP probe
  alone is not enough. `claude auth status --json` is authoritative when it
  returns `{"loggedIn": true|false}`; otherwise a zero exit is treated as signed
  in and a missing status subcommand falls back to the ACP probe.
- **OpenCode** — `session/new` advertises a model catalogue even without a
  provider credential, so `opencode auth list --format json` is consulted first.
  An empty array means signed out. Output without JSON falls back to the ACP
  probe.
- **Hermes** — `session/new` succeeds while unconfigured, so the `Providers:`
  row from `hermes status` is consulted first. `none connected` means signed
  out; `unknown`, a missing row, or unparseable output falls back to the ACP
  probe.

## Where it sits in a turn

```
TUI / headless
  └─ orchestrator.runAgent
       └─ dispatchStreamCall(provider = "CODEX" | "CLAUDE_CODE" | "OPENCODE" | "HERMES")
            └─ streamAcp(config)
                 └─ AcpHost ── stdio ──► adapter ──► vendor CLI
```

`dispatchDirectCall` uses `callAcp` for non-streaming calls.

The agent loop opts into session reuse (`reuseSession: true`). The first call
opens one ACP session; later calls in the same turn append only the new
transcript tail to that same session. This keeps the vendor CLI's chat history
to a single conversation instead of recording a new near-identical chat for
every tool step, and it avoids re-sending the whole transcript on each call.
The session is reset automatically when the transcript is not an append-only
extension of what the adapter already saw (a new turn that rewrites history,
compaction, or a changed system prompt) or when the adapter process exits.
One-shot auxiliary calls (verification, memory, probes) leave `reuseSession`
off, so they cannot rewrite the main chat.

When a Tensor session ends (the user starts a new chat, clears the transcript,
switches or deletes the active session, quits, or a headless run finishes),
Tensor deletes the vendor chat it created. The adapter's `initialize` response
is checked for `agentCapabilities.sessionCapabilities.delete`; when it is
advertised Tensor calls `session/delete`, and otherwise it falls back to
`session/close`. One-shot sessions are cleaned up the same way immediately after
the call. Tensor only deletes session ids it opened itself, so unrelated vendor
chats are never touched.

The generic backend mirrors the Antigravity ACP client:

- `initialize` advertises no filesystem or terminal capabilities.
- `session/new` sends `{ cwd, mcpServers: [] }`.
- The requested model is applied with `session/set_config_option`
  (`configId: "model"`); a read-only catalogue entry keeps the session default.
- Only `agent_message_chunk` text updates become output.
- `read`, `search` and `think` permission requests are allowed once; anything
  that can mutate the workspace or run code is rejected.
- Prompt text is flattened from the provider-neutral messages with role labels
  and a text-only preamble. Images become `[image omitted]`.

## Reliability

| Concern | Behaviour |
| --- | --- |
| Connect / session setup | 20 s (`TENSOR_<PROVIDER>_ACP_CONNECT_TIMEOUT_MS`) |
| Prompt | 300 s (`TENSOR_<PROVIDER>_ACP_TIMEOUT_MS`) |
| Idle process | 300 s (`TENSOR_<PROVIDER>_ACP_IDLE_MS`); a reused chat stays alive until Tensor exits |
| Generic fallbacks | `TENSOR_ACP_CONNECT_TIMEOUT_MS`, `TENSOR_ACP_TIMEOUT_MS`, `TENSOR_ACP_IDLE_MS` |
| Cancellation | `session/cancel` and stream close; the generator throws `AbortError` |
| Process crash | The prompt races the child's `exit`, so a dead CLI cannot hang the turn |
| Refusal | `stopReason: "refusal"` becomes a provider-specific error |
| Shutdown | `SIGTERM`, then `SIGKILL` after 2 s; the chat is deleted (`session/delete`, else `session/close`) before the host is disposed |

`<PROVIDER>` is `CODEX`, `CLAUDE_CODE`, `OPENCODE` or `HERMES`. The
provider-specific variable wins over the generic `TENSOR_ACP_*` fallback.

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `TENSOR_CODEX_ACP_COMMAND` | `npx -y @agentclientprotocol/codex-acp` | Codex ACP server command; plain string or JSON argv array |
| `TENSOR_CODEX_LOGIN_COMMAND` | `codex login` / adapter `cli login` | Interactive Codex sign-in |
| `TENSOR_CODEX_STATUS_COMMAND` | `codex login status` / adapter `cli login status` | Codex login check |
| `TENSOR_CLAUDE_CODE_ACP_COMMAND` | `npx -y @agentclientprotocol/claude-agent-acp` | Claude Code ACP server command |
| `TENSOR_CLAUDE_CODE_LOGIN_COMMAND` | `claude auth login --claudeai` / adapter `--cli auth login --claudeai` | Interactive Claude sign-in |
| `TENSOR_CLAUDE_CODE_STATUS_COMMAND` | `claude auth status --json` / adapter `--cli auth status --json` | Claude login check |
| `TENSOR_OPENCODE_ACP_COMMAND` | `opencode acp` / `npx -y opencode-ai acp` | OpenCode ACP server command |
| `TENSOR_OPENCODE_LOGIN_COMMAND` | `opencode auth login` | Interactive OpenCode sign-in |
| `TENSOR_OPENCODE_STATUS_COMMAND` | `opencode auth list --format json` | OpenCode credential check |
| `TENSOR_HERMES_ACP_COMMAND` | `hermes acp` / `hermes-acp` | Hermes ACP server command |
| `TENSOR_HERMES_LOGIN_COMMAND` | `hermes acp --setup` | Interactive Hermes provider/model setup |
| `TENSOR_HERMES_STATUS_COMMAND` | `hermes status` | Hermes provider check |
| `CODEX_PATH` | bundled | Codex binary used by the adapter |
| `CLAUDE_CODE_EXECUTABLE` | bundled | Claude binary used by the adapter |
| `MODEL_PROVIDER` | adapter default | Codex adapter model provider |
| `INITIAL_AGENT_MODE` | adapter default | Codex adapter mode (`read-only`, `agent`, `agent-full-access`) |
| `PROVIDER_KEY_STORE` | `PROVIDERS.json` | Provider-store filename under `~/.tensor` |

Command overrides accept a plain command split shell-like (quotes honoured) or a
JSON argv array for paths with spaces:

```bash
TENSOR_CODEX_ACP_COMMAND='["/opt/My Tools/codex-acp", "--stdio"]'
```

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| `/config` shows an error immediately | Adapter command is not resolvable | Ensure `npx` or `bunx` is on `PATH`, or set `TENSOR_*_ACP_COMMAND` to a local adapter |
| First sign-in hangs or fails | Adapter download needs network access | Retry with network access, or install the package and point the override at it |
| Headless turn reports `auth_required` | Vendor CLI is not signed in | Run the provider's login command from the headless section |
| Provider missing from `/model` | No provider-store entry yet, or it is disabled | Run `/config` once, then check `/providers` |
| Claude runs but bills the wrong account | Signed in with `--console` | Re-run `claude auth login --claudeai` |
| OpenCode starts but the first prompt fails with `auth_required` | No OpenCode provider credential connected | Run `opencode auth login`, then retry |
| Hermes ACP exits immediately | The `acp` extra is not installed | Run `hermes acp --check`, then install the extra from the Hermes checkout |
| Model id with `[effort]` not found | Shell glob expansion | Quote the id: `'codex-gpt-5-codex[high]'` |
| Old package name in docs | Archived `@zed-industries/*` adapter | Use the `@agentclientprotocol/*` package |

## Security scope

Tensor advertises no filesystem or terminal capabilities over ACP and rejects
every mutating permission request. That governs what Tensor exposes through the
protocol; it does **not** sandbox the vendor CLI. The adapter and vendor CLI run
as local child processes with the user's permissions. Only use adapters and CLIs
you trust.

## Tests

Protocol-level tests use a fake ACP server that implements `initialize`,
`session/new`, config selection, streamed message chunks, auth-required
failures, `session/close` and `session/delete`:

```bash
bun test src/tools/providers/acp
bun test src/tools/providers/subscriptions
```

The fixture lives at
`src/tools/providers/acp/__fixtures__/fake-acp-server.ts`.

## Known limitations

- ACP is used only as a text backend. Tensor does not delegate its full agent
  loop, tool calls, or file edits to the vendor CLI. Anything that needs the
  vendor's agent loop would need a separate delegation surface.
- The backend is text-only: images in the conversation become
  `[image omitted]`.
- The remote agent may still attempt tool calls; Tensor rejects every mutating
  permission request and advertises no filesystem/terminal capabilities.
- Headless sign-in flags are not implemented; run the vendor CLI first.
- Claude Code's adapter also accepts `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN`
  directly. Tensor's subscription path uses the `--claudeai` login instead, so
  those variables are not required.
- Tensor does not surface the adapter's ACP `authenticate` methods in the TUI;
  sign-in always goes through the vendor CLI.
- OpenCode's status check starts the shared background server on some versions;
  a wedged server makes the check time out, after which Tensor falls back to the
  ACP probe.
- Hermes' `Providers:` row is human-readable, not a machine-readable API. If a
  future Hermes version changes the summary wording, Tensor falls back to the
  ACP probe.
