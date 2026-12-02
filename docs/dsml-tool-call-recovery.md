# DSML tool-call recovery

Models served through Cencori sometimes print their own tool-call markup
instead of using the harness protocol. The turn then ends with something like
this on screen, and no tool runs:

```text
<｜DSML｜calls>
<｜DSML｜invoke name="glob">
<｜DSML｜parameter name="pattern" string="true">*.md</｜DSML｜parameter>
<｜DSML｜parameter name="path" string="true">.</｜DSML｜parameter>
</｜DSML｜invoke>
</｜DSML｜calls>
```

This document records the cause and the recovery fix. It is not a new protocol;
it is tolerance for a dialect models already emit.

## Why providers behave differently

The harness has three tool paths:

| Path | How the model is asked | What the model returns |
| --- | --- | --- |
| Native tool calling | A real `tools` array in the request | Provider-native tool calls |
| ACP subscriptions | Plain text, handled by the external agent | Text; the ACP process owns its tools |
| Every other provider, including Cencori | The compact JSON text protocol | A JSON decision object, or text |

See [native-tool-calls.md](./native-tool-calls.md) for the provider table and
the loop contract.

Cencori is in the third row. Its underlying models are still DeepSeek-family
models, and those models have seen DSML (`<|DSML|...>`) special tokens during
training. When the request does not declare native tools, a model can fall back
to that markup even though the prompt asked for JSON. ACP providers do not hit
this because they never share the TUI's tool protocol at all.

So the difference was not Cencori versus ACP behaviour. It was the text path
receiving a dialect it did not recognise.

## Root cause

DeepSeek's DSML markers use **U+FF5C FULLWIDTH VERTICAL LINE** (`｜`), not the
ASCII pipe (`|`):

```text
<｜DSML｜calls>      U+FF5C around DSML
<| | DSML | | calls>  ASCII pipes, with optional spaces
```

Every recognition point in the harness matched only the ASCII form. The text
loop runs the JSON parser first, then the XML parser:

```ts
const parsed = parseTextToolCall(text) ?? parseXmlToolCall(text);
if (!parsed) {
  const answer = stripToolCallMarkup(text);
  // ...treated as the final answer
}
```

`parseXmlToolCall()` starts by normalising the pipe-delimited namespace so one
parser can handle both DSML and Anthropic-style XML:

```ts
// Before: ASCII only, so "<｜DSML｜invoke ...>" never normalised.
const normalizeXmlToolTags = (raw: string): string =>
  raw.replace(
    /<\s*(\/?)\s*\|[ \t|]*DSM?L[ \t|]*\|[ \t|]*(calls|invoke|parameter)\b/gi,
    "<$1$2",
  );
```

With the fullwidth form, the regex did not match, the parser returned `null`,
and the reply fell into the "no call" branch. Two guards that should have hidden
the markup had the same ASCII-only assumption:

- `DECISION_XML_START_RE` in `src/tools/harness-core.ts` lets the streaming
  guard hold back a call block instead of printing it.
- `proseBeforeToolCall()` in `src/agent/loop.ts` cuts the visible reply at the
  start of a call.

All three missed. The stream printed the block, and the non-JSON reply became a
final answer. That is exactly the screenshot: valid-looking DSML, no tool
execution.

## The fix

All three recognition points now accept both spellings, with optional spacing
between the bars:

```ts
// src/agent/step.ts
const normalizeXmlToolTags = (raw: string): string =>
  raw.replace(
    /<\s*(\/?)\s*[|\uFF5C][ \t|\uFF5C]*DSM?L[ \t|\uFF5C]*[|\uFF5C][ \t|\uFF5C]*(calls|invoke|parameter)\b/gi,
    "<$1$2",
  );
```

```ts
// src/tools/harness-core.ts
export const DECISION_XML_START_RE =
  /<\s*[|\uFF5C][ \t|\uFF5C]*DSM?L[ \t|\uFF5C]*calls\b[^>]*>|<\s*function_calls\b[^>]*>|<\s*tool_call\b[^>]*>/i;

export const DECISION_XML_END_RE =
  /<\s*\/\s*[|\uFF5C][ \t|\uFF5C]*DSM?L[ \t|\uFF5C]*calls\b[^>]*>|<\s*\/\s*function_calls\b[^>]*>|<\s*\/\s*tool_call\b[^>]*>/i;

const DECISION_XML_PARTIAL_RE =
  /<\s*(?:[|\uFF5C][ \t|\uFF5C]*[A-Za-z]{0,8}(?:[ \t|\uFF5C]+[A-Za-z]{0,8})?[ \t|\uFF5C]*)?$/i;
```

```ts
// src/agent/loop.ts
const xml = text.search(
  /<\s*[|\uFF5C][ \t|\uFF5C]*DSM?L\b|<\s*function_calls\b|<\s*tool_call\b/i,
);
```

After the change the recovered call takes the same route as any native call:

1. `normalizeXmlToolTags()` rewrites the fullwidth tags to plain
   `<calls>`, `<invoke>`, `<parameter>` tags.
2. `parseXmlToolCall()` reads the invoke name and parameters, including
   `string="false"` non-string values and truncated replies without closing
   tags.
3. `mapNativeCall()` normalises argument aliases and validates required fields,
   so a malformed call becomes one actionable tool error.
4. The tool runs, its result is appended to history, and the turn continues.

The stream guard and `proseBeforeToolCall()` now hold back or strip the same
block, so the markup cannot leak even if a future dialect fails to parse.

## Tests

The regression payload is the exact markup from the report, not a paraphrase:

- `src/agent/step.test.ts` — the parser recovers the fullwidth dialect.
- `src/agent/text-tool-call.test.ts` — the XML fallback recovers it and
  `proseBeforeToolCall()` keeps only the prose before it.
- `src/tools/harness-core.test.ts` — the streaming guard hides a fullwidth
  block and `stripToolCallMarkup()` drops it from a final answer.

Before the fix, a direct probe of the same payload produced:

| Payload | `parseXmlToolCall()` |
| --- | --- |
| ASCII pipes `<| | DSML | | ...>` | parsed |
| Double ASCII pipes `<||DSML||...>` | parsed |
| ASCII `<|DSML|tool_calls>` | parsed |
| Fullwidth bars `<｜DSML｜...>` | **null** |

After the fix all four parse. Targeted tests: 138 pass, 0 fail. Full suite:
1111 pass, 1 skip, 0 fail.

Live Cencori reproduction was not possible during the fix: the stored key was
valid, but every call returned `Credit balance exhausted`. The parser and both
guards are verified against the exact reported markup instead.

## Why not switch Cencori to native tool calling

The Cencori SDK does support native tools:

```ts
// node_modules/cencori/dist/types-kh1whvNH.d.ts
interface ChatRequest {
  tools?: ToolDefinition[];
  toolChoice?: ToolChoice;
}
interface ChatResponse {
  toolCalls?: ToolCall[];
}
```

The TUI's bridge does not forward them. `requestBody()` in
`src/server/inference.ts` serialises only model, messages, stream, temperature,
max tokens, stop and reasoning effort, and `ChatClient` does not declare
`tools`. Enabling native tools for Cencori means changing that bridge, which
also serves signed-in Tensor users. That is a structural change with its own
compatibility risk, so it was left out of this fix.

DSML recovery is the lower-risk fix for the current text path, and it also
covers any other gateway model that ignores the JSON instruction. Native tool
calling for Cencori remains a possible follow-up once the bridge can pass
`tools` through without affecting existing plans.
