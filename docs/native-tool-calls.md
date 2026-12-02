# Native tool calls

Tensor's primary tool path uses the provider's native tool calling. The model
receives a `tools` array and answers with real tool calls instead of a JSON
decision object.

The compact JSON text protocol remains only for text-only backends that do not
accept a `tools` array. The full loop description, including the removals that
came with it, lives in
[minimal-agent-loop-and-inline-diffs.md](./minimal-agent-loop-and-inline-diffs.md).

## Providers

| Provider | Path |
| --- | --- |
| OpenAI | `routedChatWithTools()` -> `callOpenAiDirectTools()` |
| DeepSeek | `routedChatWithTools()` -> `callDeepSeekDirectTools()` |
| Anthropic | `routedChatWithTools()` -> `callAnthropicDirectTools()` |
| Google | `routedChatWithTools()` -> `callGeminiDirectTools()` |
| Everything else, including ACP subscriptions | `routedChat()` with the compact JSON protocol |

`HarnessOrchestrator.toolLoop()` resolves the active provider and passes
`native = true` only for the four native providers.

Google is native because its text path cannot work. A prompt that describes
tools in prose makes Gemini 3 attempt a function call; with no `tools` array
declared, the request ends as `MALFORMED_FUNCTION_CALL` with empty text. Gemma
models on the same API do not support function calling, so only `gemini-*` ids
take the native path. Two Gemini-specific rules apply to the native path:

- a tool result is a `functionResponse` part on a `user` turn, not a
  `role: "tool"` message;
- the `thoughtSignature` returned with a `functionCall` must be replayed on
  that same part, or the next request fails with
  `Function call is missing a thought_signature`.

The text path can receive a model-specific markup dialect instead of the JSON
object it asked for. That recovery is documented in
[dsml-tool-call-recovery.md](./dsml-tool-call-recovery.md).

## What the harness owns

| Old model field | New owner |
| --- | --- |
| `plan` | Nobody. There is no plan field in the native protocol. |
| `intent` | Derived from the tool by `intentForTool()`. |
| `needs_more_steps` | Removed. A reply with no tool calls ends the turn. |
| `tool: null` | Removed. No tool calls means the turn is done. |
| `reasoning` / `conclusion` | Not requested. Thinking blocks are preserved when the provider returns them. |

Older transcripts and text-fallback replies may still contain those fields. The
parser tolerates them; the native request never asks for them.

## The loop contract

```text
system prompt -> model -> tool calls -> tool results -> model -> ... -> no tool calls
```

- The turn ends when the reply contains no tool calls.
- An interrupt ends the turn at the next iteration.
- `maxSteps` (default `MAX_TOOL_ITERATIONS = 100`) is the only step ceiling.
- A provider failure is reported and ends the turn.
- A reply cut off by the output-token limit gets at most two OpenCode-style
  continuations.
- Tool failures are returned as tool results, not thrown out of the loop.

Every assistant `tool_use` is persisted exactly once, before its results. A final
repair pass adds a result for any call that was interrupted before it ran, so the
transcript never contains a dangling call.

## Thinking

Thinking blocks are passed back exactly as received within the turn, including
Anthropic signatures. They are attached to the assistant message and never
rewritten or merged.

When Anthropic thinking is enabled, the plugin also sends:

```text
anthropic-beta: interleaved-thinking-2025-05-14
```

## The compact text protocol

Text-only backends receive the same tool list as a short prompt:

```text
You are a coding agent. Use the tools to inspect and change the workspace.
To call a tool, reply with exactly one JSON object and nothing else:
{"tool":"<name>","args":{...}}
When the task is done, reply with a normal text answer and no JSON.

Tools:
- read(path): ...
- edit(path, old_string, new_string): ...
```

A reply with no parseable JSON object is a final answer. The raw reply stays in
the transcript so the next request sees it. The request itself is a plain chat:
the assistant message is the raw JSON call without `tool_calls`, and the result
is a `user` message labelled `[Tool Output — <call>]`. The native
`role: "tool"` shape is never sent to a text-only backend, because it is only
valid when the request also declared a `tools` array.

ACP backends are told that the calling agent executes tools and that a tool call
should be described only in the format the request asks for. Without that, the
ACP server's own “do not call tools” instruction would override the protocol.

### XML and DSML fallback

Some gateway models ignore the JSON instruction and answer with their native
tool-call markup. The text loop recovers these instead of treating them as a
final answer:

```text
<| | DSML | | calls>
<| | DSML | | invoke name="glob">
<| | DSML | | parameter name="pattern" string="true">*</ | | DSML | | parameter>
</ | | DSML | | invoke>
</ | | DSML | | calls>
```

Also recognised:

- `<function_calls><invoke name="…"><parameter name="…">…</parameter></invoke></function_calls>`
- `<tool_call>name<arg_key>key</arg_key><arg_value>value</arg_value></tool_call>`
- `<tool_call><function=name><parameter=key>value</parameter></function></tool_call>`

`parseXmlToolCall()` in `src/agent/step.ts` normalises the pipe-delimited tags,
maps the tool name through the same alias table as the other pseudo-call
dialects, and returns `{name, args}`. `mapNativeCall()` then applies argument
aliases and validation, so a malformed call becomes a tool error the model can
retry rather than a silent end of turn. A `string="false"` parameter is decoded
as JSON so numbers stay numbers. Truncated replies that omit the closing tags
are parsed from what arrived.

The user-facing stream never shows the markup. `proseBeforeToolCall()` in
`src/agent/loop.ts` renders only prose that precedes the call, and
`guardDecisionJson()` in `src/tools/harness-core.ts` drops a complete or partial
XML/DSML block that reaches the stream, including across chunk boundaries.

## Tool surface

The native surface is:

```text
read, grep, glob, lsp, edit, write, shell, web_search, browser, figma,
design_compare, mcp, load_skill, tool_help, bg, ask_user_question, invoke_agent
```

There is no `append` tool in the native surface. `write` takes a mode, and
`mode: "append"` maps onto the internal append tool.

## Plan mode

Plan mode is a hard boundary, not a sentence in the prompt. The schemas offered
to the model omit `edit`, `write`, `shell`, `bg` and `invoke_agent`.

- `mcp` is offered for read-only operations; mutating operations are refused.
- `browser` is offered, but only read-only operations are allowed.
- `figma` and `design_compare` are read-only inspection and stay available.
- A cached or gateway schema that tries a mutating tool anyway is stopped by the
  loop's plan-mode check.

## Argument aliases

`map-call.ts` normalises the known aliases:

- `file_path` / `filePath` / `filename` / `file` -> `path`
- `oldText` / `old_str` -> `old_string`
- `newText` -> `new_string`
- `cmd` -> `command`

Unknown tool names fail closed. The harness never guesses that `rm` meant
`shell`.

`target.ts` owns the path rule:

- file tools require a workspace path
- search tools accept an optional scope
- pathless tools run against the workspace root

## Multi-call replies

A reply may carry several calls. Mutations run in the order the model listed
them and each one passes the same permissions, plan-mode checks, diff snapshot
and post-edit diagnostics as a single call.

Every call gets exactly one tool result, including refused and skipped calls. If
a policy stop ends the batch early, the remaining calls receive a synthetic
“not run” result.

## UI tools

The native surface exposes `browser`, `figma` and `design_compare` as separate
tools. They are read-only inspection, so plan mode keeps them; only interactive
browser operations are refused.

`browser` is inspect-first: the schema asks for a snapshot before a click or
type. A UI change is not treated as verified until a screenshot or comparison
artifact exists after the last mutation.

## Diff and diagnostics

After a successful mutation the loop:

1. records an inline diff for the transcript
2. runs language-server diagnostics for the changed file

Shell commands are diffed from a git working-tree snapshot, so deletions,
renames and inline scripts are included. See
[minimal-agent-loop-and-inline-diffs.md](./minimal-agent-loop-and-inline-diffs.md)
for the full pipeline.

## Prompt size

The tool schemas travel in the request's `tools` array. The native system prompt
is three lines:

```text
You are a coding agent. Use the tools to inspect and change the workspace.
Call tools directly; do not describe a call in prose.
When the task is complete, reply with the answer and make no tool calls.
```

It carries no repo map, git detail, MCP inventory, investigation brief or UI
notes. The transcript grows through tool results instead.
