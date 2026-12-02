# Conversational short-circuit

> **Status: not wired into the turn.** The single agent loop no longer calls
> `classifyConversational`, `allowsConversationalShortCircuit`, or
> `hasConcreteAntecedent`. The functions and their tests still exist in
> `src/tools/harness-core.ts`, but every message now goes through the normal
> loop. This document is kept as a record of how the removed route worked.

Trivial messages ("hi", "thanks", "ok") must not start read-only recon.
Investigation is expensive: it reads files, spends steps, and pays the full
decision baseline on every request. A greeting should cost one short reply.

This document explains how Tensor decides whether a turn may skip the agent
loop, how the mid-conversation case is handled, and how to tune the classifier
without disabling the tools for real tasks.

## Where it sits

Every turn runs the same pipeline:

```
Conversational Response -> Investigation -> Tool Loop -> Final Synthesis -> Continuation
```

`isConversationalTurn` decides how the first stage answers a short message. It
returns one of three routes:

| Route | Behaviour |
| --- | --- |
| `chat` | Stream a normal conversational reply and skip the rest of the turn |
| `clarify` | Ask one focused question and skip investigation + the tool loop |
| `false` | Continue to investigation and the normal agent path |

If the stage streams at least one delta, it sets `ctx.escalate = true` and every
later stage returns immediately. If a `chat` stream fails before emitting
anything, the turn falls through to the normal agent path. A `clarify` route
never falls through: if the model call fails it emits a static clarification
question instead, because investigating a vague message is the failure mode the
route exists to prevent.

A short-circuited turn still sends a normal conversational request:

- the conversational system prompt
- project memory and live process notes
- the recent context (`ctx.contextMessages`)
- media attachments
- the user's task text

It does **not** send the decision prompt, start an investigation, run a tool
loop, or make a synthesis request.

## Two-stage classification

### 1. Local classifier (no model call)

`classifyConversational(message)` in
`src/tools/harness-core.ts` returns one of five kinds:

| Kind | Meaning | Examples |
| --- | --- | --- |
| `social` | Unmistakable small talk | "hi", "hey there", "thanks!", "bye", "who are you", "what can you do?" |
| `ack` | Bare acknowledgement / yes-no | "ok", "sounds good", "yes", "no", "maybe" |
| `task` | Work intent or code smell | "add dark mode", "fix the header", "update theme.ts", "read src/index.tsx" |
| `vague` | Names no concrete target | "do it", "make it better", "the second one", "whatever", "idk" |
| `ambiguous` | Short, neutral, not clearly either | "that's interesting", "continue" |

Order of checks:

1. Empty message -> `task`.
2. Code smell -> `task`.
3. Explicit uncertainty opener (`VAGUE_OPENERS`) with no task signal -> `vague`.
   This is what catches longer non-answers such as "I don't know, something
   that makes the UI feel nicer".
4. Longer than `MAX_CONVERSATIONAL_CHARS` (60) -> `task`.
5. Normalize: lowercase, strip punctuation except apostrophes, collapse spaces.
6. Match `VAGUE_PATTERNS` -> `vague`.
7. Match `SOCIAL_PATTERNS` -> `social`.
8. Match `ACK_PATTERNS` -> `ack`.
9. Match `TASK_SIGNAL_PATTERNS` -> `task`.
10. Every word is a filler word and there are at most six words -> `social`
    (if it contains a greeting word) or `ack`.
11. Otherwise -> `ambiguous`.

Code smells are deliberately broad because a false `social` result disables
the tools for that turn:

- backticks or backslashes
- file extensions (`.ts`, `.py`, ...)
- URLs
- camelCase function calls
- `{`, `}`, `;`
- snake_case
- `exception`, `traceback`, `stack trace`, `error:`

Task signals are common imperatives (`add`, `fix`, `read`, `write`, `run`,
`delete`, `refactor`, `explain`, ...) and work nouns (`file`, `repo`, `code`,
`test`, `migration`, `script`, `config`, ...). If a message contains one, it
keeps the agent even if it starts with a greeting:

```
"hey, add auth to the login page"  -> task
"okay now write the migration"     -> task
"yes, go ahead and delete it"      -> task
```

### 2. JEV fallback (ambiguous only)

Clear `social`, `ack`, and `task` messages never reach the classifier model.
Only `ambiguous` messages call `isConversational()`, which asks JEV:

> The user is greeting, chatting, or making small talk, rather than asking an
> informational question or requesting a task be executed.

If JEV is unconfigured or the request fails, `isConversational()` returns
`false`. The conservative fallback is to keep the agent loop, because a false
positive silently disables file tools for that turn.

This also saves tokens: a clear "hi" no longer pays the roughly 5k-token JEV
classification call.

## The short-circuit gate

`allowsConversationalShortCircuit(gate)` combines the kind with the turn's
state:

| Gate field | Effect |
| --- | --- |
| `pendingQuestion` | A pending `ask_user_question` always keeps the agent, so the answer is processed |
| `kind === "task"` | Keeps the agent |
| `kind === "vague"` | Never takes the chat shortcut; routed to clarification instead |
| `kind === "ambiguous"` and no JEV verdict | Keeps the agent |
| `strongInvokeIntent` | Keeps the agent (the user is asking for a sub-agent) |
| `strongBgIntent` | Keeps the agent (the user is asking for a background process) |
| `isPlanMode` | Background intent is ignored in plan mode, which cannot run processes |

`isConversationalTurn` builds that gate from `ctx.userTask`, `this.isAnswered`,
`detectInvokeIntent`, `bgIntentFor`, and `ctx.isPlanMode`.

## Mid-conversation behaviour

The original bug was a hard rejection:

```ts
if (ctx.priorMessages.length > 0 || !(await isConversational(ctx.userTask))) return false;
```

That meant only the very first message of a session could ever be
conversational. Every later "hi" fell through to investigation.

The chat gate no longer looks at `priorMessages`. Clear small talk
short-circuits at any point in the session:

```
User: implement the parser
Agent: ... (works, reports)
User: thanks!
Agent: short conversational reply, no investigation
```

Ambiguous follow-ups are still delegated to JEV. "that's interesting" is
`ambiguous`; without a JEV verdict it keeps the agent. Messages that name no
target ("continue", "do it") are `vague` and take the clarification path
described below.

## Vague replies

A vague reply is neither chat nor a task:

```
User: make it better
Agent: Which part should be better — the footer layout, the colors, or the wording?
```

Without this route the turn fell through to investigation. Recon then read
files looking for something to improve, and the agent guessed at scope the user
never described. The rerun costs steps, tokens, and sometimes an unwanted edit.

The route is decided in `isConversationalTurn`:

1. `classifyConversational(ctx.userTask)` returns `vague`.
2. If an `ask_user_question` is pending, keep the agent: the vague text may be
   the answer.
3. If the message immediately before this turn asked a question or proposed a
   concrete action (`hasConcreteAntecedent`), keep the agent: "do it" is then an
   answer, not a new unspecified request.
4. Otherwise return `clarify`. The conversational stage asks one short question
   that names the concrete choice (file, feature, or change) and skips
   investigation, the tool loop and synthesis.

`hasConcreteAntecedent` only inspects the last message in `priorMessages` and
only when it is from the assistant. It matches a closing `?` or phrases such as
"should I", "would you like", "which one", "let me know" and "please confirm".
A completed report ("Done. The parser now accepts trailing commas.") does not
count, so a following "make it better" still asks for the target.

The clarification reply is a normal conversational request plus a route-specific
instruction. It costs one model call and avoids a full investigation. If that
call fails, the stage emits a static question instead of falling through.

See [vague-replies.md](./vague-replies.md) for the full classifier rules,
antecedent detection, route selection, tests and tuning.

### Question answers

When the user answers an `ask_user_question` questionnaire, the TUI sends the
fixed text `"Here are my answers."`. That message is `ambiguous`, not `social`,
so JEV (or the conservative fallback) keeps the agent and the answers are
processed. While a question is unanswered, `pendingQuestion` is true and no
message short-circuits at all.

## Tuning the classifier

The classifier lives in `src/tools/harness-core.ts`:

| Constant | What to add |
| --- | --- |
| `SOCIAL_PATTERNS` | Whole-message greetings, farewells, gratitude, reactions, meta questions |
| `ACK_PATTERNS` | Whole-message acknowledgements and yes/no |
| `VAGUE_PATTERNS` | Whole-message references, quality words and non-answers that name no target |
| `VAGUE_OPENERS` | Sentence-opening uncertainty ("idk", "not sure", "whatever") that may appear in a longer reply |
| `CONVERSATIONAL_WORDS` | Individual filler/ack words used to recognise combinations |
| `SOCIAL_WORDS` | The subset that makes a filler combination `social` rather than `ack` |
| `TASK_SIGNAL_PATTERNS` | Imperatives and work nouns that must keep the agent |
| `CODE_SMELL_PATTERNS` | Syntax that implies code |

Guidelines:

- Anchor social/ack/vague patterns with `^...$`. They should match the whole
  message, not a prefix.
- Keep the bias toward `task`. A missed greeting costs one investigation; a
  false greeting disables the tools.
- Only add to `VAGUE_PATTERNS` when the phrase cannot identify a target on its
  own. "fix it" belongs there; "fix the header" does not.
- Do not add broad words that appear in real requests (`help`, `code`, `show`,
  `make`, `run`) to the social/ack sets.
- Add a task signal when a new kind of request is being misclassified as
  `ambiguous`.
- If a message is genuinely ambiguous, leave it `ambiguous` and let JEV decide;
  do not guess in the local rules.

After changing the classifier, run:

```bash
cd basecodeTUI
bun test src/tools/harness-core.test.ts
```

The test file covers:

- every social phrase used by the TUI
- task phrases that must keep the tool loop
- the five kinds (`social`, `ack`, `task`, `vague`, `ambiguous`)
- a greeting in an ongoing conversation
- an acknowledgement with and without a pending question
- a vague reply that must not take the chat shortcut
- an explicit uncertainty opener in a longer message, and a longer message that
  starts uncertain but contains a real task signal
- an ambiguous one-liner with and without a JEV verdict
- concrete vs. non-concrete antecedents for a vague follow-up
- strong invoke/background intent keeping the agent

`pipeline.test.ts` covers the route itself: `clarify` streams a question and
skips investigation, and a failed clarification still asks instead of falling
through.

## Limitations

- The length cap is 60 characters. A long, purely social message becomes
  `task`; an explicit uncertainty opener is still caught without the cap, but
  other wordy non-answers may start an investigation.
- The vague route is message-local. A short reply to an assistant question is
  actioned even if the question itself was vague.
- `hasConcreteAntecedent` is a phrase/`?` heuristic, not a model judgement.
- JEV is optional. Without it, ambiguous messages keep the agent.
- The classifier only decides the first stage. Once a turn enters the agent
  loop, the normal investigation and workflow rules apply.
- A short-circuited reply still pays for the conversational request itself
  (system prompt, memory, context, output). It avoids investigation, tool
  steps, synthesis, and the JEV call — not all model cost.

For the broader token picture, see
[token-consumption.md](./token-consumption.md).
