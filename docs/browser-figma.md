# Browser, Figma, and design comparison

Tensor closes the UI loop in three pieces: a browser it can drive, Figma Dev
Mode MCP for exact design data, and a pixel diff that turns “looks close” into a
measurement.

## Browser

`src/tools/browser.ts` uses `playwright-core` with the system Chrome/Chromium
(no browser download).

- **Attach** when Chrome is already listening for CDP:
  `TENSOR_BROWSER_CDP`, default `http://127.0.0.1:9222`.
- **Launch** an installed Chrome/Chromium with a Tensor profile when no CDP
  endpoint is available. `TENSOR_BROWSER_HEADLESS=1` runs headless.

The profile and artifacts stay under the workspace store:

```
~/.tensor/<workspace>/browser-profile/
~/.tensor/<workspace>/artifacts/ui/
```

`TENSOR_UI_HOME` overrides the artifact root.

### Operations

| Operation | Use |
| --- | --- |
| `open` | Navigate the current tab and return a page summary |
| `snapshot` | Accessibility tree + DOM outline (text the model can read) |
| `screenshot` | PNG artifact, optional element selector |
| `click`, `type`, `press`, `select` | Interact with the page |
| `scroll`, `eval` | Move or inspect computed state |
| `tabs`, `url` | Find what the user has open |
| `back`, `forward`, `reload`, `resize` | Navigation and viewport control |
| `console`, `network` | Runtime and request evidence |
| `close` | End the managed session |

`openTab` is used internally when Tensor must inspect a link without
disturbing the page the user is on.

Plan mode allows inspection (`snapshot`, `screenshot`, `console`, `network`,
`tabs`, `url`) and refuses navigation/interaction. Press Tab for build mode; see
[`plan-mode.md`](./plan-mode.md).

## Figma: MCP-first

Figma access is deliberately one path: the **Figma desktop Dev Mode MCP
server**.

1. Open the file in the Figma desktop app.
2. Switch to Dev Mode (`Shift+D`).
3. Click **Enable desktop MCP server**.
4. It listens at `http://127.0.0.1:3845/mcp` (override `FIGMA_MCP_URL`).

A configured MCP server that exposes `get_design_context` is used before the
hardcoded endpoint, so `/mcp-add figma <url>` redirects the builtin `figma`
tool. Any other connected MCP server with a fitting tool takes priority over the
builtin `browser`/`figma` path through the normal `mcp call` route; see
[`mcp.md`](./mcp.md#priority-over-builtins).

A pasted Figma URL still matters: its `node-id` selects the frame. Without one,
`screenshot` and `design_compare` fall back to the frame currently selected in
Figma desktop. The file itself must be open in Figma desktop, because the
desktop server reads the current file/selection. There is no public-link scrape
and no REST-token fallback.

The desktop server requires a Dev or Full seat on a paid plan. The remote Figma
MCP server is not usable by this client because Figma restricts access to its
own catalog.

### Operations

| Operation | MCP tool | Returns |
| --- | --- | --- |
| `node`, `code`, `link` | `get_design_context` | Design context and code-oriented structure |
| `tokens`, `styles` | `get_variable_defs` | Variables and design tokens |
| `metadata` | `get_metadata` | Lightweight layer outline |
| `file` | `get_metadata` (no node) | Top-level pages |
| `image` | `get_screenshot` | PNG saved under `artifacts/ui/` |
| `url` | — | Parsed file key/node + MCP endpoint |

Node ids are normalized from `12-34` to `12:34`. Instance ids such as
`I10:20;30:40` are accepted by `get_design_context` and `get_metadata`; screenshot
and variable tools receive the root id (`10:20`).

If the server is not running, the error explains how to enable it instead of
silently degrading to a screenshot guess.

## design_compare

`design_compare` is the verification step:

1. Ask Figma MCP for the frame screenshot.
2. Open the live page at the same viewport (or screenshot the matching
   selector).
3. Use `sharp` to diff every pixel and report changed count, percentage, mean
   delta, and a bounding box.

Output example:

```
design_compare: visible drift
Pixels:  12480/1296000 changed (0.96%), mean delta 12.4
Changed region: x=320 y=180 w=640 h=240
```

A diff is a signal, not a pass/fail: fonts, remote images, and animation move
it. Read `figma node` / `figma tokens` for the exact value, then fix the largest
changed region first.

## Verification

- `src/tools/browser.test.ts` — operation parsing and session guards.
- `src/tools/figma.test.ts` — URL parsing, MCP calls, render artifacts, missing
  server help.
- `src/tools/design-compare.test.ts` — pixel diff, resize, partial region.

The browser integration test is opt-in:

```sh
TENSOR_BROWSER_INTEGRATION=1 TENSOR_BROWSER_HEADLESS=1 bun test src/tools/browser.test.ts
```
