# Release Notes — v0.1.1-beta-lite

_Released 2026-10-20_

This release rebrands the tool as **Tensor**, hardens streaming output, and makes attachments and pasted content first-class citizens of the agent context.

---

## Highlights

### Streaming guard: no more raw tool-call JSON
A new `guardDecisionJson` stream wrapper sits in front of every user-facing stream (conversational reply, final synthesis, and the whole execution pipeline). It:

- Detects and hides decision packages like `{"tool": null, "reasoning": "..."}`.
- Shows the package's `reasoning` string in place of the raw JSON.
- Strips surrounding ```` ```json ```` fences.
- Holds back at most ~40 characters at chunk boundaries so partial packages are never leaked.
- Salvages `reasoning` from a package that is cut off mid-stream.

Everything that is not a decision package streams through untouched.

### Inline vision descriptions
Image description no longer depends on an external `harness-vision.ts` module. Descriptions are generated inside the orchestrator using a single fixed vision model (`gemini-2.5-flash`) through the bundled Cencori client:

- One call per image, up to 3 concurrent.
- 60s timeout per image, 8 MB size cap.
- Failures are isolated per image and fall back to native attachment.
- Described images are not re-sent natively (token savings, consistent behaviour across providers).

### Pasted content is now injected into the task
- `orchestrator.addPastedContent()` captures paste events in `index.tsx` before the textarea consumes them.
- Pasted paths/snippets are buffered (last 20 entries) and drained once per turn into a dedicated `USER PASTED CONTENT` block.
- The agent is told to read those paths with the `read` tool instead of guessing.

### Non-image file attachments are inlined
- Picker-supplied files (`.md`, `.html`, `.docx`, source, etc.) are read by the orchestrator and inlined into the turn context (200k char cap per file).
- Remote URLs are skipped with a note.
- Unreadable files are reported per-attachment with the reason and path.

---

## Rebranding: BaseCode → Tensor

| Before | After |
| --- | --- |
| `~/.basecode/` | `~/.tensor/` |
| `Co-authored-by: BaseCode <...>` | `Co-authored-by: Tensor <...>` |

Affected storage paths:
- `~/.tensor/<project>/REPO_MAP.json`
- `~/.tensor/<project>/MEMORY.MD`
- `~/.tensor/PROVIDERS.json`
- `~/.tensor/THEME.json`

> **Migration note:** existing users should move their `~/.basecode` directory to `~/.tensor` to keep provider keys, memory, repo maps and theme selection.

---

## Improvements

- **Gemini overload messaging** — when a Gemini model fails JSON parsing repeatedly, the error now says the model is under high demand and to retry in 30 seconds, instead of suggesting a different model. Added `isGeminiModel()` which checks the turn's provider pin.
- **Questionnaire wiring** — `InputBar` now derives questionnaire state directly from the orchestrator, removing the duplicated local question list.
- **Dependency** — added `@firecrawl/anydoc@^0.2.4`.

---

## Removals

- `BASECODE.md`, `PR.md`, and `summary.md` removed from the package.
- `src/tools/harness-vision.ts` is no longer imported; vision handling now lives in `harness-orchestrator.ts`.

---

## Upgrade

```bash
bun install
bun run typecheck
bun run lint
```

---

**Full diff:** `8252d41` → `e074c4f`