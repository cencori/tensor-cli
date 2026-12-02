# Slash-command menu and the active-command guard

The prompt opens the full slash-command menu whenever its contents start with
`/`. While another slash-command surface is already on screen, the menu stays
closed and a toast explains how to get back to it.

## Menu basics

- Typing `/` in the prompt enables the menu; typing more filters it.
- `↑` / `↓` move the selection, `Enter` runs the highlighted command.
- Selecting a command usually calls `clearInputBar()` so the prompt is ready for
  the next input.
- Commands can open a picker/panel instead of running immediately, for example
  `/themes`, `/agents`, `/usage`, `/providers`, `/lsp-servers`, `/resume`, and
  `/models`.

## Undo and redo

`/undo` and `/redo` are ordinary menu commands, but they change the transcript
as well as the prompt. `/undo` removes the last user message and every response
after it, restores the files that turn changed, and puts the removed prompt back
in the composer so it can be edited and resent. `/redo` reverses it. Both are
refused while a turn is generating.

## The guard

A command is considered **active** when any of these is on screen:

- a `DialogProvider` dialog (`/models`, `/config`, `/login`, …);
- the theme picker (`/themes`);
- the agent picker (`/agents`);
- the usage panel (`/usage`);
- the provider picker (`/providers`);
- the LSP picker (`/lsp-servers`);
- the session picker (`/resume`);
- the agent questionnaire.

While a command is active:

1. Typing `/` does **not** open the menu.
2. A notification toast appears:
   > Close the current command first, then type / to see the menu
3. The toast is throttled to once every 1.5 seconds so continued typing does not
   spam notifications.
4. Opening a command explicitly hides the menu, even if that command forgot to
   clear the prompt.

When the active surface closes, the guard re-checks the prompt. If it still
contains `/`, the menu reopens automatically — the user does not have to retype
it.

## Why

The menu and a picker could previously render at the same time. Both claimed
`↑`/`↓`/`Enter`, the screen overlapped, and it was unclear which surface owned
the keys. Requiring one surface at a time keeps key handling deterministic and
the layout readable.

## Files

- `src/components/InputBar/index.tsx` — active-command computation, menu
  enable/disable effects, toast, and throttling.
- `src/components/Menu/index.tsx` — filtering, selection, execution.
- `src/components/Menu/commands.tsx` — command definitions.

## Verification

- Typecheck clean apart from the pre-existing `eval/adapters.ts` error.
- Biome clean on the touched file.
- Full suite: **489 passing, 0 failing**.
