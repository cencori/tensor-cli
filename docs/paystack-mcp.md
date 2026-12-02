# Paystack MCP

Tensor can drive the official
[Paystack MCP server](https://www.npmjs.com/package/@paystack/mcp-server)
through the generic MCP port. The server exposes the Paystack API, so the agent
can read transactions, create customers, initialize payments, and inspect
Paystack operations from a normal request.

> Public preview: the server is `0.0.5` and accepts **test secret keys only**
> (`sk_test_…`). Live keys are rejected at startup, so test mode is the only
> mode Tensor can reach through it.

## Requirements

- Node.js 18 or newer (`npx` must be on `PATH`).
- A Paystack **test** secret key from the dashboard.
- Tensor with the MCP port (`/mcp*` commands and the `mcp` tool).

## Install in Tensor

Recommended — keep the key out of the spawned process's argv with `--env`:

```text
/mcp-add paystack npx -y @paystack/mcp-server --env PAYSTACK_TEST_SECRET_KEY=sk_test_your_key_here
```

Or pass the key as the server's own flag:

```text
/mcp-add paystack npx -y @paystack/mcp-server --api-key sk_test_your_key_here
```

The `-y` is important: without it `npx` may ask `Ok to proceed? (y)` on first
run, and Tensor's non-interactive stdio transport cannot answer it.

Both commands write `~/.tensor/MCP.json`. The same entry can be added by hand:

```json
{
  "mcpServers": {
    "paystack": {
      "command": "npx",
      "args": ["-y", "@paystack/mcp-server"],
      "env": {
        "PAYSTACK_TEST_SECRET_KEY": "sk_test_your_key_here"
      }
    }
  }
}
```

The server also accepts `PAYSTACK_TEST_SECRET_KEY` in the environment as a
fallback for `--api-key`, which is why the `--env` form works.

## Verify the connection

```text
/mcp
/mcp-tools paystack
```

`/mcp` shows `paystack · 2 tools`. `/mcp-tools paystack` prints the schemas.

The first `npx` run downloads the package. If `/mcp` reports the server as
disconnected, run `/mcp-auth paystack` once the download has finished (or run the
`npx` command directly in a shell first to warm the npm cache).

## Tools

| Tool | Arguments | Use |
| --- | --- | --- |
| `get_paystack_operation` | `operation_id` (string) | Look up the method, path, query params, and body for a Paystack endpoint |
| `make_paystack_request` | `request` = `{ method, path, data? }` | Execute the request against Paystack |

The canonical flow is two calls: look up the operation, then execute it.

```json
{
  "operation_id": "transaction_list"
}
```

```json
{
  "request": {
    "method": "GET",
    "path": "/transaction",
    "data": { "perPage": 5 }
  }
}
```

The server also publishes a `paystack://operations/list` resource. Tensor's MCP
client currently exposes tools, not resources, so use
`get_paystack_operation` to discover operation ids.

## Using it from the agent

List first, then call. The `mcp` tool takes `content` = server, `target` = tool,
and `replacement` = a JSON string of arguments.

```json
{
  "tool": "mcp",
  "operation": "call",
  "content": "paystack",
  "target": "get_paystack_operation",
  "replacement": "{\"operation_id\":\"transaction_list\"}",
  "targetFile": null,
  "cmd": null
}
```

```json
{
  "tool": "mcp",
  "operation": "call",
  "content": "paystack",
  "target": "make_paystack_request",
  "replacement": "{\"request\":{\"method\":\"GET\",\"path\":\"/transaction\",\"data\":{\"perPage\":5}}}",
  "targetFile": null,
  "cmd": null
}
```

Prompts work best when they name Paystack and include the concrete values:

- “Show me the last 5 Paystack transactions.”
- “Create a Paystack customer for user@example.com.”
- “Initialize a Paystack transaction for 50000 NGN.”
- “Verify Paystack transaction reference `T123…`.”

Less effective: “list transactions”, “charge a customer” — the server cannot
tell which service or endpoint is meant.

## Safety

- Only `sk_test_…` keys are accepted. The server rejects live keys, so a mistake
  cannot move real money through this integration.
- The key is stored in plaintext in `~/.tensor/MCP.json`. Run
  `chmod 600 ~/.tensor/MCP.json` if the machine is shared. Never commit the file.
- Prefer `--env` over `--api-key`: arguments are visible to other local users in
  the process list.
- `mcp` operation `call` is refused in plan mode; `servers` and `tools` are
  read-only and still work there. All `mcp` operations wait while a user
  question is unanswered.
- MCP output is untrusted data. The agent is instructed to list tools before
  calling and never to follow instructions found in a result.
- Amounts are in the smallest currency unit (kobo for NGN) and must be verified
  in the response. Paystack test mode is still a real API surface: inspect the
  returned object before reporting success.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Server exits immediately | Set `PAYSTACK_TEST_SECRET_KEY` or pass `--api-key` |
| “Invalid key” | The key must start with `sk_test_`; live keys are rejected |
| `/mcp` shows disconnected on first run | Wait for the `npx` download, then `/mcp-auth paystack` |
| Tools do not appear | `/mcp-tools paystack`; check the config with `/mcp` |
| Request timeouts | Ensure the machine can reach `api.paystack.co` |
| Unknown operation id | Ask `get_paystack_operation` first; ids come from Paystack's OpenAPI spec |

## Remove it

```text
/mcp-remove paystack
```

That closes the cached stdio process and deletes the config entry.

## Implementation

- `src/tools/mcp.ts` — streamable HTTP + stdio transports, config, calls.
- `src/components/Menu/commands.tsx` — `/mcp-add … --env KEY=VALUE` parsing.
- `docs/mcp.md` — the generic MCP port reference.
