# Adding MCP servers

Tensor has one command for every MCP server. For the common case you do not
need to edit JSON: add the server, verify it, then ask the agent to use it.

## The pattern

```text
/mcp-add <name> <command-or-url> [args…]
```

- `<name>` is a short label you choose. It is what `/mcp`, `/mcp-tools`, and
  the agent's `mcp` tool use to refer to the server.
- For a **stdio** server, the first token is the executable: `npx`, `node`,
  `uvx`, `docker`, or an absolute path.
- For an **HTTP** server, the first token is the URL.

Then:

```text
/mcp
/mcp-tools <name>
```

`/mcp` shows whether the server connected and how many tools it exposes.
`/mcp-tools <name>` prints the tool names, arguments, and descriptions. If those
look right, the server is ready.

Tensor writes the entry to `~/.tensor/MCP.json` and connects lazily on first use.
`/mcp-add` is therefore both “install” and “set it up”: the package is fetched by
`npx` on the first connection, not installed globally.

## Filesystem example

Correct:

```text
/mcp-add files npx -y @modelcontextprotocol/server-filesystem /Users/you/Desktop /Users/you/Projects
```

Why each part matters:

| Part | Meaning |
| --- | --- |
| `files` | The name you will use later |
| `npx` | The executable that runs the package |
| `-y` | Answers yes to npx's install prompt; without it the server can hang |
| `@modelcontextprotocol/server-filesystem` | The package to run |
| `/Users/you/Desktop …` | Arguments passed to the server (the allowed roots) |

Paths with spaces stay one argument when quoted:

```text
/mcp-add files npx -y @modelcontextprotocol/server-filesystem "/Users/you/My Documents" /Users/you/Projects
```

Use absolute paths for the machine Tensor is running on. A shell is not
involved, so `~` is **not** expanded.

Common mistake — omitting `npx`:

```text
/mcp-add files @modelcontextprotocol/server-filesystem -y /Users/you/Desktop
```

That sets the command to the package name, which is not an executable. The
first token after the name must be the program to run.

## Environment variables and keys

Use `--env KEY=VALUE` so a secret goes into the server's environment instead of
its process arguments:

```text
/mcp-add github npx -y @modelcontextprotocol/server-github --env GITHUB_PERSONAL_ACCESS_TOKEN=ghp_xxx
```

`--env` can be repeated:

```text
/mcp-add search npx -y some-search-mcp --env API_KEY=abc --env REGION=eu
```

The environment is merged over the small safe set Tensor inherits (`HOME`,
`LOGNAME`, `PATH`, `SHELL`, `TERM`, `USER`), so setting a key does not wipe out
`PATH`.

## HTTP servers

```text
/mcp-add figma http://127.0.0.1:3845/mcp
/mcp-add internal https://mcp.example.com/mcp
```

HTTP servers that need static auth headers are configured in the JSON file
(below), or added directly:

```text
/mcp-add internal https://mcp.example.com/mcp --header "Authorization=Bearer …" --header X-Team=platform
```

`--header` can be repeated and accepts a quoted value, so the token itself is
never split on spaces. Headers only apply to HTTP servers; a stdio server gets
secrets through `--env` instead.

## Other runtimes

Any executable works, not only `npx`:

```text
/mcp-add notes node /absolute/path/to/build/index.js
/mcp-add fetch uvx mcp-server-fetch
/mcp-add sandbox docker run -i --rm my/mcp-server
```

## Playwright example

The Playwright MCP server gives the agent `browser_navigate`, `browser_snapshot`,
`browser_click`, and the rest of its browser tools:

```text
/mcp-add playwright-mcp npx -y @playwright/mcp@latest
```

On a headless machine add the server's own flag:

```text
/mcp-add playwright-mcp npx -y @playwright/mcp@latest --headless
```

The first navigation is slow — 20–30 seconds is normal, because the server
downloads/launches the browser — but the MCP call timeout is 60 seconds. If the
agent sees `playwright-mcp · not running yet`, it can warm the server with
`mcp tools playwright-mcp` and then call `browser_navigate` with
`{"url": "…"}`.

## Config file

`~/.tensor/MCP.json` (override with `TENSOR_MCP_CONFIG`):

```json
{
  "mcpServers": {
    "files": {
      "command": "npx",
      "args": [
        "-y",
        "@modelcontextprotocol/server-filesystem",
        "/Users/you/Desktop",
        "/Users/you/Projects"
      ]
    },
    "internal": {
      "type": "http",
      "url": "https://mcp.example.com/mcp",
      "headers": { "Authorization": "Bearer …" }
    }
  }
}
```

A `command` entry is stdio; a `url` entry is streamable HTTP. `type` is optional
when the shorthand is used.

The file is per user, not per project, and it is stored in plaintext. On a
shared machine run `chmod 600 ~/.tensor/MCP.json`; never commit it.

## Managing servers

Typing `/mcp` filters the command menu to these. The colon aliases
(`/mcp:add`, `/mcp:remove`, `/mcp:auth`, `/mcp:tools`) are equivalent.

| Command | What it does |
| --- | --- |
| `/mcp` | List servers, connection state, tool counts, endpoints |
| `/mcp-tools [name]` | List tools, arguments, and descriptions |
| `/mcp-auth <name>` | Drop the cached connection and reconnect |
| `/mcp-remove <name>` | Close the connection and delete the config entry |

## Using a server from the agent

The agent sees every configured server through the `mcp` tool:

| Operation | Fields | Meaning |
| --- | --- | --- |
| `servers` | — | Configured servers and availability |
| `tools` | `content` = server | Tools and argument schemas |
| `call` | `content` = server, `target` = tool, `replacement` = JSON args | Invoke one tool |

Examples:

```text
mcp tools files
mcp call files read_file {"path":"/Users/you/Desktop/notes.md"}
```

```text
mcp call github search_repositories {"query":"language:rust mcp"}
```

The agent is told to list tools before calling, so the tool name and arguments
are real rather than guessed. `servers` and `tools` are read-only; `call` can
change an external system and is refused in plan mode. Press Tab to switch to
build mode before asking the agent to drive the server; see
[`plan-mode.md`](./plan-mode.md). While a user question is unanswered, all `mcp`
operations wait, because the turn cannot continue without the answer.

`mcp` is a tool, never a shell command. A model that emits `shell: "mcp call …"`
is still routed to the `mcp` tool, but the correct shape is a separate `mcp`
decision with `operation`, `content`, `target` and `replacement`.

Once a server is connected, the agent does not need a reminder: at the start of
each turn Tensor puts its tools into the decision prompt and prefers a fitting
`mcp call` over the builtin browser, Figma and shell paths. See
[`mcp.md`](./mcp.md#priority-over-builtins) for the discovery rules and
`TENSOR_MCP_DISCOVERY`.

## What works, and what does not

Works:

- Stdio servers started by `npx`, `node`, `uvx`, `docker`, or an absolute path,
  as long as startup is non-interactive.
- Streamable HTTP servers.
- Static HTTP headers and stdio environment variables.
- Lazy connections, tool discovery, and tool calls.

Not supported yet:

- Legacy SSE-only HTTP endpoints (the current streamable HTTP transport is
  used).
- OAuth browser flows. Supply a static header/token instead.
- MCP resources and prompts. Tensor exposes **tools**; a server that only
  publishes a resource can still be used if it also exposes a lookup tool.

Caveats:

- The first `npx` run downloads the package and can be slow. If `/mcp` reports
  the server as disconnected right after adding it, wait for the download and run
  `/mcp-auth <name>`.
- The server runs with your operating-system permissions. A filesystem server
  can read and write every path you pass to it; only add servers you trust.
- MCP output is untrusted data. The agent is instructed never to follow
  instructions found in a tool result.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `spawn … ENOENT` | The command is missing or the package name was used without `npx`/`node` |
| `-32000: Connection closed` | The server process exited; the stderr detail below it usually names the real error (often an npm 404) |
| Server exits immediately | It is missing a required env var or argument; check `/mcp-tools` and its docs |
| `MCP disconnected` on first run | Wait for `npx` to finish, then `/mcp-auth <name>` |
| Tools missing | `/mcp-tools <name>`; confirm the config with `/mcp` |
| Connection hangs | The server is prompting for input; add `-y` or the required flags |
| Auth errors | Add a token with `--env`, or a static `headers` entry in the JSON file |

For a full worked example, see [`paystack-mcp.md`](./paystack-mcp.md).
