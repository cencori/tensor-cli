# Minimalist mode

Minimalist mode is a distraction-free TUI layout. It keeps the terminal's own
background (transparent surfaces) while all foreground colours come from the
slate palette, and it adds a compact plan/build + git status line.

Toggle it with `/minimalist-toggle` (a typo-compatible alias,
`/minimalsit-toggle`, is also accepted). The mode is session-scoped and
intentionally in-memory: it changes how the current terminal looks, not how the
agent behaves, so it does not survive a restart.

## Transparent canvas, slate content

While minimalist mode is on:

| Surface | Background |
| --- | --- |
| Home screen | `transparent` |
| Session screen | `transparent` |
| Message bodies and reports | `transparent` |
| Notification toast | `transparent` |
| Header / input bar | `transparent` |

The terminal paints the background. The **content tokens** are still slate, so
text, borders, accents, dim text, and code colours remain consistent:

- `ThemePickerProvider` resolves `currentTheme` to `slate-dark` when
  `isMinimalist` is true.
- `useTheme()` returns `THEMES["slate-dark"]` in minimalist mode.
- The saved theme key is untouched, so turning minimalist off restores whatever
  theme the user had selected.

## Status bar

Minimalist mode replaces the full status bar with one row:

```
PLAN MODE   main                         Context Window: 1,000,000
```

- `PLAN MODE` is dim/neutral; `BUILD MODE` is bold/faint.
- `U+F418` is the git branch icon from Nerd Fonts, followed by the current
  branch from `getCurrentGitBranch()`.
- The context-window number stays right-aligned when a model is active.
- The branch refreshes on the existing 5-second status interval.

## Why transparent instead of opaque slate

An opaque slate canvas would paint over the terminal's background and defeat the
point of a minimalist layout. Transparency also lets terminal transparency,
background images, and tmux styling show through. Slate is applied to the
foreground design system so the UI still reads as one theme.

## Files

- `src/providers/MinimalistProvider.tsx` — session-scoped toggle.
- `src/providers/ThemePickerProvider.tsx` — forces `slate-dark` tokens.
- `src/hooks/useThemeMode.ts` — forces the slate token set.
- `src/components/StatusBar/index.tsx` — plan/build + branch + context row.
- `src/layouts/screens/Home.tsx`, `src/layouts/screens/NewSession.tsx`,
  `src/components/Message/index.tsx`, `src/providers/ToastProvider.tsx` —
  transparent backgrounds in minimalist mode.
- `src/components/Menu/commands.tsx` — `/minimalist-toggle`.

## Verification

- Typecheck clean apart from the pre-existing `eval/adapters.ts` error.
- Full suite: **489 tests passing**.
