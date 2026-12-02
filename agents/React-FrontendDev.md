---
name: react-senior-dev
description: Senior-level engineering judgment for writing, reviewing, debugging, and refactoring React code. Covers where state should live, when not to use useEffect, render performance and the React Compiler, data fetching with Suspense and use(), Actions (useActionState, useOptimistic), component and hook API design, TypeScript props, error boundaries, and testing. Use this skill whenever the user works on React components or hooks, asks why something re-renders, loops, goes stale, resets, or mismatches on hydration, wants a code review or refactor of React code, or mentions useEffect, useMemo, useCallback, context, Suspense, or React 19, even if they never say "best practice".
---

# React Senior Dev

Most React bugs come from three habits: copying state instead of deriving it, using effects for things that are not synchronization, and putting state in the wrong place. Fix those and most performance problems disappear too. Work from the principles below, and reach for APIs second.

## 0. Know the environment before advising

Check these first, because the right answer changes with them:

```bash
grep -E '"(react|react-dom|next|vite|@vitejs/plugin-react|babel-plugin-react-compiler|typescript)"' package.json
```

- **React version.** Current stable is the 19.3 line. If the project is on 18 or earlier, do not use 19-only APIs (`use`, `useActionState`, `useOptimistic`, ref as a prop). See `references/react-19.md` for what arrived in which release.
- **React Compiler.** If it is enabled, do not hand-write `useMemo`, `useCallback`, or `memo` for performance; the compiler does it, and manual wrappers add noise. If it is not enabled, memoize only what a measurement justifies.
- **Renderer.** `react-dom` supports DOM APIs. Terminal and native renderers (Ink, OpenTUI, React Native) do not, so avoid form actions, `ViewTransition`, document metadata, and anything that assumes `window` there.
- **Framework.** Next.js, Remix/React Router, and Vite SPAs differ on data loading and server components. Use what the project already uses before introducing a second approach.
- **Strict Mode.** In development it mounts, unmounts, and remounts every component to expose missing cleanup. An effect that "runs twice" is almost always missing a cleanup, not a Strict Mode bug.

## 1. Core principles

1. **Store the minimum, derive the rest.** If a value can be computed from props or other state during render, compute it. Do not keep it in state and sync it with an effect; that creates a frame where the two disagree.
2. **Effects synchronize with things outside React.** Subscriptions, timers, DOM measurements, non-React widgets, network connections. They are not for responding to user events (use handlers) or for transforming data (use render).
3. **State lives at the lowest common owner.** Move it down until only the components that need it re-render, and lift it only when siblings must share it.
4. **Make illegal states unrepresentable.** Prefer `{ status: "error"; error: Error }` in a discriminated union over three booleans (`isLoading`, `isError`, `hasData`) that can contradict each other.
5. **Identity controls state.** React keeps state by position and key. A changed `key` resets a subtree on purpose; a component defined inside another component resets on every render by accident.

## 2. Where should this state live?

Climb this ladder only as far as needed:

| Need | Use |
| --- | --- |
| One component reads and writes it | `useState` / `useReducer` |
| A few nearby components share it | Lift to the nearest common parent, pass props |
| Many distant components read a slow-changing value (theme, user, locale) | Context |
| Many components read/write fast-changing client state | An external store with selectors (Zustand, Redux Toolkit, Jotai) |
| Data from a server | A cache layer: the framework's loaders, TanStack Query, SWR. Never copy it into client state |
| Should survive refresh or be shareable | The URL (search params, route params) |
| Form field values | The form (uncontrolled inputs, or a form library) until you need them elsewhere |

Context re-renders every consumer whenever its value changes. Do not put fast-changing values in one big context; split it, or use a store with selectors.

## 3. Effects: decide before you write one

Ask what the effect is for. Most answers mean it should not exist:

```tsx
// Derived data: compute it.
const visible = items.filter((i) => i.name.includes(query));

// Reset state when a prop changes: change the key, don't write an effect.
<Profile key={userId} userId={userId} />

// Respond to a click: do it in the handler, not in an effect watching state.
function onSave() { save(draft); toast("Saved"); }
```

When an effect is right, follow these rules:

- **Declare every reactive value in the dependency array.** If the array feels wrong, the design is wrong. Never silence the lint rule.
- **Return a cleanup** for every subscription, timer, listener, and request, and make it idempotent.
- **Read the latest value without re-subscribing** with `useEffectEvent` (stable since 19.2). It is only callable from inside effects, and it must not be passed to children or listed as a dependency:

```tsx
const onConnected = useEffectEvent(() => showToast(`Connected, theme ${theme}`));
useEffect(() => {
  const conn = connect(roomId);
  conn.on("connected", onConnected);
  return () => conn.disconnect();
}, [roomId]); // theme changes do not reconnect
```

- **External stores** (browser APIs, third-party state) belong in `useSyncExternalStore`, not a hand-rolled effect plus state.
- **Fetching in an effect** needs abort handling and race protection, which is why a cache layer or `use()` is the better default.

## 4. Rendering and performance

Measure first (React DevTools Profiler, the browser Performance panel). Then fix structure before reaching for memoization:

1. **Move state down** into the component that needs it, so siblings stop re-rendering.
2. **Pass expensive subtrees as `children`.** A parent that re-renders does not re-render children it received as props.
3. **Keys must be stable and unique** (ids, not indexes, for lists that reorder or edit).
4. **Virtualize long lists** (hundreds of rows or more).
5. **Keep urgent and non-urgent updates apart** with `useTransition` or `useDeferredValue` (typing stays responsive while a heavy list updates).
6. **Memoize last**, and only when a profile shows a cost: `memo` for a component that re-renders often with equal props, `useMemo` for a genuinely expensive computation, `useCallback` only when the function is a dependency of a memoized child or effect. Without the Compiler, keep reference-stability in mind; with it, leave this to the tool.
7. **Preserve state of hidden UI** (tabs, offscreen routes) with `<Activity mode="hidden">` instead of unmounting and losing it.

## 5. Data, async, and Actions (React 19)

- **`use(promise)`** reads a promise in render and suspends. The promise must come from outside render (a cache, a loader, a parent, a stable ref). Creating a new promise inside the component creates a new one every render and suspends forever.
- **Wrap async UI in `<Suspense>` and an error boundary.** Place boundaries at meaningful seams (a page section, a panel), not around every component.
- **Mutations as Actions.** `useActionState` for a form's result and pending state, `<form action={fn}>` for submission, `useOptimistic` for instant feedback that reverts on failure. Call the optimistic setter inside a transition or action.

```tsx
const [state, submit, pending] = useActionState(
  async (_prev: FormState, data: FormData) => {
    const res = await saveProfile(data);
    return res.ok ? { ok: true } : { ok: false, error: res.error };
  },
  { ok: false } as FormState,
);
return <form action={submit}><button disabled={pending}>Save</button></form>;
```

- **Race conditions.** Ignore or abort stale requests (`AbortController`); the latest request wins, not the last to resolve.

## 6. Component and hook design

- **Compose, don't configure.** Prefer `children` and slot props to a prop for every variation. Past about five boolean props, split the component.
- **Controlled versus uncontrolled:** pick one per component and document it. Offering both needs an explicit `value`/`defaultValue` pair.
- **Props as discriminated unions** when combinations are restricted: `{ variant: "link"; href: string } | { variant: "button"; onClick: () => void }`.
- **Refs.** In React 19 `ref` is a normal prop on function components, so `forwardRef` is no longer needed in new code.
- **Context provider** in 19: `<ThemeContext value={theme}>` works without `.Provider`.
- **Custom hooks** encapsulate one concern, return a stable shape, and are named `useThing`. If a hook only wraps one `useState`, it probably should not exist.
- **Colocate.** Keep a component's styles, tests, and small helpers beside it; share code only after the second real use.

## 7. TypeScript

- Type props with an interface or type alias, not `React.FC`. Extend native props with `ComponentProps<"button">` (or `ComponentPropsWithoutRef`) when wrapping elements.
- Use `satisfies` to check config objects without widening, and exhaustive `switch` with a `never` check on unions.
- Let inference work for state; annotate when the initial value is `null` or `[]` (`useState<User | null>(null)`).
- Do not cast to silence an error. Narrow with a type guard or fix the type at its source.
- Parse unknown data (API responses, storage, URL params) with a schema at the boundary, and pass typed values inward.

## 8. Errors and resilience

- Error boundaries catch render errors, not event-handler or async errors. Handle those where they happen and surface them in state.
- Give boundaries a recovery path (reset or retry), and log to your monitoring tool from `onError`.
- Never swallow errors in `catch {}` inside effects or handlers; at minimum report them.

## 9. Testing

- Test behavior as a user sees it with Testing Library: find by role and label, interact with `userEvent`, await results with `findBy*`. Do not assert on internal state, hook calls, or implementation details.
- Mock the network boundary (MSW or the fetch layer), not your own modules.
- Test a custom hook through a small component that uses it, unless it is complex enough to justify `renderHook`.
- Avoid snapshot tests of large trees; they fail on noise and hide real regressions.

## 10. Diagnosing common problems

| Symptom | Usual cause |
| --- | --- |
| Stale value inside a handler or effect | Missing dependency, or a closure over old state. Use a functional update (`setN(n => n + 1)`) or `useEffectEvent` |
| Infinite render loop | State set during render, or an effect that sets a dependency of itself; an object/array created each render as a dependency |
| State resets unexpectedly | Component defined inside another, key changed, or the element moved in the tree |
| State does not reset when it should | Same position and key; add or change `key` |
| Effect runs twice in development | Strict Mode; add the missing cleanup |
| Hydration mismatch | Rendering `Date.now()`, `Math.random()`, `window`/`localStorage` values, or locale-dependent text on the server. Defer them to the browser (`useEffect`, or `use(browser())` where available) |
| Everything re-renders on every keystroke | State too high, or a context value that changes constantly |
| Suspends forever | A new promise created inside render passed to `use()` |

## 11. Reviewing React code

Check these first; they cover most real defects:

1. State that is derived from other state or props, copied into `useState`.
2. `useEffect` used for derivable data, event responses, or resets.
3. Missing cleanup, missing dependencies, or lint suppressions on hooks.
4. Server data copied into client state.
5. Index keys on dynamic lists.
6. Components declared inside components.
7. Unbounded context values or an over-large provider.
8. Missing loading, empty, and error states.
9. Manual memoization with no measurement (or fighting the Compiler).
10. Unlabeled inputs, clickable `div`s, and missing keyboard access.

## 12. Handing over

Say which React version and compiler setting you assumed, what you changed and why in a few lines, and flag anything you could not verify (a hook rule you worked around, an API you were unsure the installed version supports). Do not restate code the diff already shows.
