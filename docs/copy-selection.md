# Copy selection to the clipboard

Tensor supports copy-on-select in the TUI: drag across any text, release, and
the selection is copied to the system clipboard with a short confirmation. This
matches the OpenCode TUI interaction.

---

## User behaviour

| Action | Result |
| --- | --- |
| Drag across text with the left mouse button | The text is copied on release; a `Copied to clipboard` toast appears. |
| `ctrl+shift+c` | Re-copies the current selection; toasts `Copied to clipboard`. |
| `ctrl+shift+c` with nothing selected | Toasts `Select text first`. |
| `ctrl+v` in the prompt | Inserts the system clipboard at the cursor and records it as pasted content. |
| `ctrl+shift+v`, middle click, or the terminal's own paste | The terminal sends a bracketed paste; the prompt inserts it, even when it was not focused. |
| Clipboard write fails | Toasts `Could not copy selection`. |
| `TENSOR_DISABLE_COPY_ON_SELECT=1` in the environment | Auto-copy on mouse release is disabled. `ctrl+shift+c` still works. |

A plain click does **not** copy. The selection must actually span more than one
cell, and whitespace-only selections are ignored.

---

## Design goals

- Work in the normal TUI, including over SSH and inside tmux.
- Prefer the terminal-native OSC 52 escape sequence; fall back to the platform
  clipboard helper when the terminal does not support it.
- Never silently fail: every attempt ends in a success or error toast.
- Never hijack clicks: expanding a note or pressing a button must not copy a
  stray character.
- Keep the logic testable without a live terminal.

---

## Architecture

```
OpenTUI renderer
  └─ mouse drag starts a Selection
       └─ mouse release → finishSelection()
            └─ renderer emits "selection"
                 └─ ClipboardProvider (useSelectionHandler)
                      ├─ selectionCopyText(selection)   // guards
                      └─ copyText(text, { renderer, fallback })
                           ├─ renderer.copyToClipboardOSC52(text)
                           └─ clipboardy.write(text)
                                └─ useToast().show(...)
```

OpenTUI already makes text renderables selectable and tracks the anchor/focus
and selected text. Tensor only needs to subscribe to the finished selection and
perform the copy.

---

## Implementation

### `src/tools/clipboard.ts`

Pure helpers, no React or renderer imports.

#### `copyText(text, options)`

```ts
copyText(text, {
  renderer,                 // OSC 52-capable renderer
  fallback: clipboardy.write,
}): Promise<"osc52" | "fallback">
```

Order of attempts:

1. If the renderer reports OSC 52 support and the write succeeds, return
   `"osc52"`. Also mirror the text to the platform fallback when one is
   available: OSC 52 only reports that the escape sequence was written, not
   that the terminal accepted it, and some terminals block clipboard writes by
   default. A mirror failure does not turn a successful OSC 52 write into an
   error (over SSH there is no local clipboard to write).
2. Otherwise call the platform fallback (`clipboardy.write`). If it succeeds,
   return `"fallback"`.
3. If the fallback throws (no `xclip`/`wl-copy`, restricted container, …), try
   OSC 52 once more without requiring advertised support.
4. If every path fails, throw `clipboard unavailable`.

`copyText` throws on an empty string so callers cannot show a success toast for
a no-op.

#### `selectionCopyText(selection)`

Returns the text to copy, or `null` when nothing should happen:

- `anchor.x === focus.x && anchor.y === focus.y` → a click, not a drag.
- `text.trim().length === 0` → whitespace only.

The copied string preserves the original selection exactly, including leading
spaces and newlines.

#### `copyOnSelectDisabled(env)`

Returns `true` only when `TENSOR_DISABLE_COPY_ON_SELECT` is exactly `"1"`.

### `src/providers/ClipboardProvider.tsx`

A headless provider mounted inside `ToastProvider` in
`src/layouts/RootLayout.tsx`.

- `useSelectionHandler` subscribes to the renderer's `selection` event.
- `useSelectionHandler` uses a stable effect-event callback, so the latest
  `copy` function is always used without re-subscribing.
- On selection: skip when auto-copy is disabled, run `selectionCopyText`, and
  copy asynchronously.
- `useBindings` registers `ctrl+shift+c` at priority 5.
- `copy()` reports `Copied to clipboard` or `Could not copy selection` through
  the existing toast system.

### `src/layouts/RootLayout.tsx`

```tsx
<ToastProvider>
  <ClipboardProvider>
    <DialogProvider>
      <Outlet />
    </DialogProvider>
  </ClipboardProvider>
</ToastProvider>
```

`ClipboardProvider` is inside `ToastProvider` because it uses `useToast`, and
outside the screens so selection works in the transcript and in modals.

---

## Paste paths

Two different events reach the app:

- **Terminal paste** (`ctrl+shift+v`, middle click, or the terminal menu) is a
  bracketed paste. The renderer emits a `paste` event first to global
  subscribers, then to the focused renderable. `src/index.tsx` records the text
  as pasted content for the turn. If the prompt was not focused, it focuses the
  prompt and lets the same event continue to the textarea, which inserts it.
  Calling `preventDefault()` there would consume the event without inserting
  anything.
- **Plain `ctrl+v`** arrives as an ordinary key, not a paste event. The prompt
  reads the OS clipboard with `clipboardy.read()` and inserts it at the cursor;
  the old `{ key: "ctrl+v", cmd: "paste" }` binding named a command that was
  never registered, so it did nothing.

A file path pasted as a bracketed paste is turned into an attachment by the
prompt's `usePaste` handler instead of being inserted as text.

## Files

| File | Role |
| --- | --- |
| `src/tools/clipboard.ts` | OSC 52/fallback copy, selection guards, env flag |
| `src/tools/clipboard.test.ts` | Unit tests for the helpers |
| `src/providers/ClipboardProvider.tsx` | Selection subscription, toast, keybinding |
| `src/layouts/RootLayout.tsx` | Mounts the provider |

---

## Tests

`src/tools/clipboard.test.ts` covers:

- OSC 52 is written when supported, and the text is mirrored to the platform
  clipboard.
- A failed mirror does not fail an otherwise successful OSC 52 copy.
- The platform fallback is used when OSC 52 is unsupported.
- OSC 52 is retried when the fallback fails.
- `clipboard unavailable` is thrown when both paths fail.
- Empty strings are rejected.
- A real drag selection is copied exactly.
- A zero-distance click is ignored.
- A whitespace-only selection is ignored.
- The opt-out env flag is parsed correctly.

Run them with:

```bash
bun test src/tools/clipboard.test.ts
```

---

## Verification

Final full-suite run after adding the feature:

```text
bun test
 729 pass
 1 skip
 0 fail
 1920 expect() calls
 Ran 730 tests across 52 files
```

`bun run typecheck` reports only the pre-existing
`eval/adapters.ts(290,70)` error.

`bunx biome check` on the new and changed files is clean.

---

## Manual verification

1. Start the TUI: `bun run start`.
2. Drag across a line in the transcript and release.
   - The text should be highlighted during the drag.
   - A `Copied to clipboard` toast should appear on release.
   - Paste elsewhere to confirm the exact selection.
3. Press `ctrl+shift+c` after a selection; the toast should appear again.
4. Click a note header without dragging; no copy toast should appear.
5. Restart with `TENSOR_DISABLE_COPY_ON_SELECT=1 bun run start` and drag text;
   no toast should appear, but `ctrl+shift+c` should still copy.

---

## Troubleshooting

### The toast appears but paste is empty

The copy now mirrors to the platform clipboard when a helper is available, so
on a local desktop the text should be in the system clipboard even if the
terminal ignores OSC 52. If it is still empty:

- Check that `wl-copy` (Wayland) or `xsel` (X11) is installed so the fallback
  can run. `clipboardy` uses `wl-copy` on Wayland and `xsel` elsewhere.
- **tmux**: `set -g set-clipboard on` (and a recent tmux version).
- **SSH**: there is no local clipboard to mirror to; the local terminal must
  allow OSC 52 clipboard writes.
- **WSL / containers**: install `xclip` or `wl-clipboard` so the `clipboardy`
  fallback can work.

### `ctrl+v` does nothing but `ctrl+shift+v` works

`ctrl+v` is a key event, not a terminal paste event. The prompt implements it
by reading the OS clipboard directly, so it needs the same `wl-copy` / `xsel`
helper as above. The terminal's own paste (`ctrl+shift+v`, middle click) goes
through the renderer's paste event and does not need that helper.

### Dragging selects text natively instead of copying

Some terminals intercept mouse drags. Hold `Shift` while dragging to use the
terminal's native selection, or set `TENSOR_DISABLE_COPY_ON_SELECT=1` and use
the terminal's own copy shortcut.

### Clicking a note copies one character

This should not happen: a zero-distance click is explicitly ignored by
`selectionCopyText`. If it does, the renderer reported a non-zero selection for
the click; capture the selection anchor/focus and adjust the guard.

---

## Limitations and possible follow-ups

- Keyboard-driven selection (`shift` + arrows) is handled by the focused editor,
  not by this provider; only renderer selections are copied.
- The copy shortcut is fixed at `ctrl+shift+c`. Making it configurable would
  require a settings surface.
- The toast text is fixed (`Copied to clipboard`). A character/line count could
  be added later.
- Copying preserves the exact selection; it does not trim or reflow markdown.
