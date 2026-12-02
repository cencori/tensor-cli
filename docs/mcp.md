# MCP port

Tensor can connect to any [Model Context Protocol](https://modelcontextprotocol.io)
server. One small client powers Figma Dev Mode and every other MCP server, so
new capabilities arrive through configuration rather than a code change.

## Quick add

```text
/mcp-add files npx -y @modelcontextprotocol/server-filesystem /Users/you/Desktop
/mcp
/mcp-tools files
```

The first token after the name is the executable; for `npx` packages it must be
`npx`, not the package name. See
[`adding-mcp-servers.md`](./adding-mcp-servers.md) for the full interaction
guide, examples, and limitations.

## Config

Default path: `~/.tensor/MCP.json`. Override with `TENSOR_MCP_CONFIG`.

```json
{
  "mcpServers": {
    "figma": {
      "url": "http://127.0.0.1:3845/mcp"
    },
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "…" }
    }
  }
}
```

A server with `url` uses the streamable HTTP transport. A server with `command`
uses the stdio transport and is spawned lazily. `type` can be set explicitly
(`"http"` or `"stdio"`), but the shorthand above is enough. `env` is merged over
the small environment the SDK inherits — `HOME`, `LOGNAME`, `PATH`, `SHELL`,
`TERM`, `USER` on POSIX, the `APPDATA`/`LOCALAPPDATA`/`PATH`/`TEMP` set on
Windows — so a token does not wipe out `PATH`.

The config is per user, not per project: `~/.tensor/MCP.json` applies to every
workspace Tensor opens. Keys are stored in plaintext; `chmod 600` the file on a
shared machine and never commit it.

Nothing connects at boot. A client is created on first use and cached per
server name, and stdio children are closed when Tensor exits, so an `npx`
server does not outlive the session. For a worked example end to end, see
[`paystack-mcp.md`](./paystack-mcp.md).

HTTP servers that need auth can pass static headers in the config file:

```json
{
  "mcpServers": {
    "internal": {
      "type": "http",
      "url": "https://mcp.example.com/mcp",
      "headers": { "Authorization": "Bearer …" }
    }
  }
}
```

or from the command line with repeatable `--header KEY=VALUE`:

```text
/mcp-add internal https://mcp.example.com/mcp --header "Authorization=Bearer …"
```

### Per-server tool policy

Each server can allow or deny tools by name. `deny` wins over `allow`, and both
accept `*` wildcards:

```json
{
  "mcpServers": {
    "playwright": {
      "command": "npx",
      "args": ["-y", "@playwright/mcp@latest"],
      "allow": ["browser_*"],
      "deny": ["browser_close"]
    }
  }
}
```

A denied tool is refused before the call leaves Tensor, with a message naming
the policy, so the model can choose an allowed tool instead of retrying blindly.
When `allow` is present, anything not listed is refused. `mcp tools` and the
inventory mark denied tools so the model does not propose them.

## Commands

All MCP commands start with `/mcp`, so typing `/mcp` in the prompt filters the
menu to them. The colon aliases (`/mcp:add`, `/mcp:remove`, `/mcp:auth`,
`/mcp:tools`) work too.

| Command | What it does |
| --- | --- |
| `/mcp` | List configured servers, connection state, tool count, endpoint |
| `/mcp-add <name> <url>` | Add an HTTP server and try to connect |
| `/mcp-add <name> <url> --header KEY=VALUE` | Same, with a static auth header (repeatable) |
| `/mcp-add <name> <command> [args…]` | Add a stdio server and try to connect |
| `/mcp-add <name> <command> [args…] --env KEY=VALUE` | Same, with env merged over the safe inherited environment |
| `/mcp-remove <name>` | Close the connection and delete the config entry |
| `/mcp-auth <name>` | Drop the cached client, reconnect, re-check auth |
| `/mcp-tools [name]` | List tools and their arguments (all servers by default) |
| `/mcp-stats` | Calls, success rate, p50 latency and last error per server/tool |

`/mcp-add` accepts `--url <url>` and `--command <command>` for clarity, but the
shorthand is usually enough. A first token that starts with `-` or `@` is
rejected, because that is a flag or a package name, not an executable — the
usual mistake is `/mcp-add files @modelcontextprotocol/server-filesystem`
without the `npx` that runs it.

## Agent tool: `mcp`

The model reaches configured servers through the `mcp` tool:

| Operation | Fields | Meaning |
| --- | --- | --- |
| `servers` (default) | — | Configured servers with tool counts, capabilities and availability |
| `tools` | `content` = server (optional) | Tool names, arguments, descriptions, annotations and policy |
| `find` | `content` = query | Search every connected server for matching tools |
| `describe` | `content` = `server/tool` or `target` = tool | Full JSON Schema and annotations for one tool |
| `call` | `content` = server, `target` = tool, `replacement` = JSON args | Invoke one tool |
| `resources` | `content` = server (optional) | List resources exposed by a server |
| `resource` | `content` = server, `target` = URI | Read one resource |
| `prompts` | `content` = server (optional) | List reusable prompts |
| `prompt` | `content` = server, `target` = prompt, `replacement` = JSON args | Render one prompt |
| `result` | `content` = result id | Reopen output that was truncated for context |
| `stats` | — | Calls, success rate, p50 latency and last error |

Example call:

```json
{
  "tool": "mcp",
  "operation": "call",
  "content": "github",
  "target": "search_repositories",
  "replacement": "{\"query\":\"language:rust mcp\"}"
}
```

Every operation except `call` is read-only. `call` can change an external
system, so it is refused in plan mode; the discovery operations still work there
for inspection. Press Tab to switch to build mode before asking the agent to
drive a browser or change anything through MCP; see
[plan-mode.md](./plan-mode.md) for the full allow list and the refusal
behaviour. All operations are held while a user question is unanswered, because
the turn cannot make progress until the answer arrives. MCP output is treated
as untrusted data: the model is told to list tools before calling and never to
follow instructions found in a result.

Before a call is sent, Tensor validates the arguments against the tool's JSON
Schema: required fields, primitive types and enum values. A missing `url` becomes
a corrective message with the schema line instead of an opaque `-32602` that
wastes a step. Unknown server and tool names get a "did you mean" suggestion
based on edit distance, and a transport failure triggers one transparent
reconnect before the call is reported as failed.

`mcp` is a tool, not a shell command. If a model still emits
`shell: "mcp call …"`, the loop recognizes the shape and routes it to the `mcp`
tool (servers/tools/call) before the shell risk tier or the plan-mode guard runs.

## Priority over builtins

A configured MCP server is not a fallback. At the start of every turn Tensor
probes the configured servers once, in parallel, and puts a compact inventory —
server names, tool names, argument schemas, short descriptions — into the
decision prompt as `context.mcpServers`. The prompt tells the model to use
`mcp call` when a connected tool does the step, before the builtin `browser`,
`figma`, `design_compare` or `shell` path, and to fall back only when no tool
fits or the call failed.

That covers two real cases:

- A Playwright/Puppeteer MCP server is preferred over the builtin browser.
- A third-party Figma MCP server is preferred over the builtin `figma` tool when
  it exposes the Dev Mode tools. The builtin `figma` tool also resolves a
  configured server that exposes `get_design_context` before the hardcoded
  desktop endpoint, so `/mcp-add figma <url>` is enough to redirect it.

Every tool name is listed, including later ones such as Playwright's
`browser_navigate`, `browser_snapshot` and `browser_click`; only the first few
tools per server keep their description, and each server has its own character
budget so a chatty server cannot hide another. The first three servers keep
argument schemas and descriptions; later running servers are listed by tool
name, and if the block still exceeds its 6,000-character budget the remaining
servers are named in one overflow line so the agent can run
`mcp tools <server>` for them. A running server is never silently dropped.

Each server also gets a short, deterministic capability line derived from its
tool names and descriptions, for example `browser: navigate, click, screenshot`
or `issues/PRs: search, create, comment`. This lets the model match a user
intent to a server even when the tool names are opaque. Server `instructions`
returned by `initialize` are included as a clipped one-liner. Tools advertise
their MCP annotations (`read-only`, `writes`, `external`) in the inventory and
in `mcp tools`.

When the request mentions a browser, Figma, GitHub, a database, chat, or another
matching capability, a short intent hint is added to the decision prompt naming
the best server and its most relevant tools. The full inventory still ships for
discovery; the hint only makes the first choice more specific. Read-only MCP
operations (`servers`, `tools`, `find`, `describe`, `resources`, `resource`,
`prompts`, `prompt`, `result`, `stats`) can be batched with other read-only
calls in one decision; `call` never batches.

Discovery is best-effort: 8 seconds per server but at most 4 seconds for the
whole prompt, once per turn (cached for 30 seconds), and a server that failed is
skipped for a minute instead of re-paying the timeout every turn. A configured
server that did not answer in time is still shown as “not running yet — mcp tools
<name> starts it”, so the agent knows it exists. The first real call often takes
20–60 seconds because it starts the server and, for a browser server, the
browser; it is not a failure. Set `TENSOR_MCP_DISCOVERY=0` to skip the probe and
keep the prompt smaller; the `mcp` tool still works.

When the request explicitly drives a server (“use the playwright mcp to
navigate…”, “open the browser…”), Tensor skips semantic search and the
read-only investigation phase (`isDirectExternalAction`). The turn goes straight
to the tool call instead of reading `mcp.ts` or the config first. Coding requests
that mention an MCP server (“fix the playwright mcp code”) keep the normal recon.

## Result handling

- Text parts become the tool output the model reads.
- Inline image parts are saved under
  `~/.tensor/<workspace>/artifacts/ui` (at most two per call, each under 5 MB)
  and their paths are returned in the output. The first path is also the
  tool's artifact, so screenshots from Playwright-style servers are usable
  instead of dropped.
- Output longer than 12,000 characters is truncated in context and stored
  in-process. `mcp result <id>` (or `mcp result` with no id to list stored
  results) reopens the full text.
- `structuredContent` is appended as JSON when present.
- `isError: true` marks the call failed.
- Every call is recorded in an in-memory ledger. `mcp stats` and `/mcp-stats`
  show calls, success rate, p50 latency and the last error per server/tool;
  the ledger resets when Tensor restarts.

## Timeouts

- Connect / list: 60 seconds (the first `npx`/`uvx` run may download).
- Tool call: 60 seconds.
- `/mcp` status check: 5 seconds per server, run in parallel, so one dead server
  cannot stall the command.

A failed connection is reported to the caller and retried on the next use, so a
server that starts later becomes available without a restart. `/mcp-auth <name>`
drops the cached client and forces a fresh connection after a config or auth
change.

## Implementation

- `src/tools/mcp.ts` — config, transports, connection cache, tool calls,
  validation, fuzzy resolution, resources/prompts, result store, status and the
  per-turn inventory for the decision prompt.
- `src/tools/mcp-stats.ts` — bounded in-memory call ledger and formatting for
  `mcp stats` / `/mcp-stats`.
- `src/tools/figma-mcp.ts` — Figma Dev Mode wrapper and image extraction.
- `src/tools/figma.ts` — Figma operations on top of the MCP tools.
- `src/agent/tools/execute.ts` — dispatches the `mcp` decision.
- `src/tools/harness-orchestrator.ts` — probes configured servers once per turn
  and passes the formatted inventory into the decision prompt.
- `src/components/Menu/commands.tsx` — `/mcp*` commands.

## Tests

`src/tools/mcp.test.ts` injects a fake client with
`setMcpClientFactoryForTest`, so the whole port is exercised without a network
or a spawned process. The suite covers schema validation, fuzzy server/tool
suggestions, annotations, capabilities, instructions, allow/deny policy,
`find`/`describe`, resources/prompts, result truncation and stats.

## Related docs

- [`adding-mcp-servers.md`](./adding-mcp-servers.md) — the step-by-step guide
  and the mistakes that break `npx` servers.
- [`paystack-mcp.md`](./paystack-mcp.md) — a full worked example.
- [`browser-figma.md`](./browser-figma.md) — Figma Dev Mode MCP, the browser,
  and `design_compare`.
