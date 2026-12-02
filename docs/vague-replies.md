# Vague replies

> **Status: removed.** The conversational classifier and the vague-reply
> clarification route no longer run. This page records what they did and how a
> vague reply is handled now. See
> [agent-workflow.md](./agent-workflow.md) and
> [minimal-agent-loop-and-inline-diffs.md](./minimal-agent-loop-and-inline-diffs.md).

## Current behaviour

Every user message goes through the same loop:

```text
system prompt -> model -> tool calls -> tool results -> model -> ... -> no tool calls
```

There is no conversational short-circuit, no clarification stage and no
investigation phase. A message such as "hi", "do it" or "make it better" is sent
to the model with the full tool surface. If the request is too vague to act on,
the model can ask a question itself with `ask_user_question`; that is now a
model decision, not a harness rule.

A vague reply therefore costs whatever the model decides to spend. Nothing
classifies it in advance, and nothing redirects it before the first model call.

## What the removed route did

Before the loop rewrite, the turn pipeline ran a local classifier first:

| Kind | Meaning | Examples |
| --- | --- | --- |
| `social` | Unmistakable small talk | "hi", "thanks!", "who are you" |
| `ack` | Bare acknowledgement / yes-no | "ok", "sounds good", "yes", "maybe" |
| `task` | Work intent or code smell | "add dark mode", "fix the header" |
| `vague` | Names no concrete target | "do it", "make it better", "the second one" |
| `ambiguous` | Short, neutral, not clearly either | "that's interesting" |

`social` and `ack` could short-circuit to a chat reply. `vague` was routed to
`clarify`: one focused question, no investigation and no tool loop. The route
was skipped when an `ask_user_question` was pending or when the previous
assistant message asked for a decision, so "do it" still worked as an answer.

The implementation lived in:

- `classifyConversational()`, `allowsConversationalShortCircuit()` and
  `hasConcreteAntecedent()` in `src/tools/harness-core.ts`
- the `ConversationalRoute = "chat" | "clarify" | false` stage in the deleted
  `src/agent/turn/pipeline.ts`

The helpers still exist and their tests still pass, but no runtime path calls
them. They are dead code retained only by `src/tools/harness-core.test.ts`.

## Why it was removed

The loop rewrite removed loop middleware: nudges, phases, classifiers and
pre-route decisions. A local classifier that decides what the user "really"
meant duplicates what the model can do with the same context, and it can be
wrong in ways the user cannot see. The minimal loop gives the decision back to
the model.

## Consequence

- Casual chat and vague replies are no longer cheaper than a task turn: they
  make at least one model call with the tool surface attached.
- Clarifying questions are no longer guaranteed for a targetless message. The
  model may ask, or it may pick a reasonable interpretation.
- The old tuning tables (`VAGUE_PATTERNS`, `VAGUE_OPENERS`,
  `ANTECEDENT_PATTERNS`, `TASK_SIGNAL_PATTERNS`) no longer affect behaviour.
  Changing them changes only the classifier's test output.

## Related documents

- [conversational-short-circuit.md](./conversational-short-circuit.md) — the
  classifier design, also no longer on the runtime path
- [agent-workflow.md](./agent-workflow.md) — the current turn
- [minimal-agent-loop-and-inline-diffs.md](./minimal-agent-loop-and-inline-diffs.md)
  — what was removed and why
