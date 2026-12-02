# Jump to latest

When the transcript is scrolled away from the newest message, Tensor shows a
small floating pill in the bottom-right of the chat:

```
                                ┌──────────────────┐
                                │ ↓ Jump to latest │
                                └──────────────────┘
```

It mirrors the scroll-to-bottom affordance common chat UIs use: the viewport
stops following new output while the user reads older messages, and the pill is
the way back.

---

## User behaviour

| Action | Result |
| --- | --- |
| Scroll up from the newest message | The `↓ Jump to latest` pill appears over the bottom-right of the transcript. |
| Click the pill | The transcript scrolls to the newest message and sticky follow re-engages. |
| `ctrl+g` while the pill is visible | Same as clicking. The chord is disabled at the bottom so it never steals a key from the prompt. |
| Hover the pill | Border and arrow switch to the info accent. |
| Scroll back to the bottom manually | The pill disappears. |
| Transcript shorter than the viewport | No pill; there is nothing to scroll. |
| New output arrives while scrolled up | The view stays where it is and the pill stays visible. |

The pill sits inside the transcript area, above the input bar, so it never
covers the prompt.

---

## Why a poll

`ScrollBoxRenderable` has no public scroll event. It does expose `scrollTop`,
`scrollHeight`, `viewport.height` and `scrollTo`, so the component samples those
two numbers every 150 ms and flips a boolean only when the answer changes. An
idle viewport therefore causes no re-renders, and the timer is `unref`'d and
cleared on unmount.

The "at latest" test allows one row of slack. That matches the scrollbox's own
sticky re-engage tolerance, so the pill and the automatic follow agree on what
"bottom" means.

---

## Files

- `src/components/JumpToLatest/index.tsx` — the floating pill, hover state,
  click/`ctrl+g` action, and the position poll.
- `src/components/JumpToLatest/scroll-position.ts` — pure `isAtLatest` and
  `latestScrollTop` maths.
- `src/layouts/screens/NewSession.tsx` — owns the `scrollbox` ref and renders the
  pill as an absolutely positioned sibling of the transcript.

## Tests

- `src/components/JumpToLatest/scroll-position.test.ts` — the at-bottom
  threshold, tolerance, and the non-negative scroll target.
