#!/usr/bin/env bun
import "./tui-guard";
import "opentui-spinner/react";

import { createCliRenderer, decodePasteBytes, type PasteEvent } from "@opentui/core";
import { createDefaultOpenTuiKeymap } from "@opentui/keymap/opentui";
import { createRoot } from "@opentui/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { releaseStaleBillingTurns } from "./auth/billing";
import { textareaInputRef } from "./components/InputBar/promptRef";
import RootLayout from "./layouts/RootLayout";
import { RouteError, RouteNotFound } from "./layouts/RouteFallbacks";
import Home from "./layouts/screens/Home";
import NewSession from "./layouts/screens/NewSession";
import { orchestrator } from "./tools/harness-orchestrator";

// Without these, a route error or an unmatched path makes React Router render
// its DOM-only default error UI. OpenTUI rejects the raw text inside that UI,
// so the real failure is replaced by "Text must be created inside of a text
// node". Keep both fallbacks terminal-native instead.
const router = createMemoryRouter([
  {
    path: "/",
    element: <RootLayout />,
    errorElement: <RouteError />,
    children: [
      {
        index: true,
        element: <Home />,
      },
      {
        path: "/new-session",
        element: <NewSession />,
      },
    ],
  },
  {
    // A top-level splat is what actually catches unknown paths; a `*` child of
    // the `/` route never matches a multi-segment path.
    path: "*",
    element: <RouteNotFound />,
  },
]);

// A previous, killed run may have left a plan lease open. This process has no turn in flight,
// so clear stale reservations before the first prompt; otherwise the account refuses turns with
// 409 concurrency_limit for the life of the lease while nothing is actually running.
void releaseStaleBillingTurns();

const renderer = await createCliRenderer({ exitOnCtrlC: false });
export const keymap = createDefaultOpenTuiKeymap(renderer);

renderer.keyInput.on("paste", (event: PasteEvent) => {
  // Decode first: the orchestrator must see the paste even when the textarea
  // is already focused and handles the event itself.
  const pasted = decodePasteBytes(event.bytes);
  orchestrator.addPastedContent(pasted);

  const ta = textareaInputRef.current;
  if (!ta) return; // prompt not mounted on this screen
  if (ta.focused) return; // focused textarea already handles the paste itself

  // Focus the prompt and let the same event reach it. The renderable handlers
  // are collected after the global ones, so focusing here is enough; calling
  // preventDefault() would drop the text instead of inserting it.
  ta.focus();
});

createRoot(renderer).render(<RouterProvider router={router} />);

// Scan the workspace only after the first paint. Until this settles the footer
// shows the model's base prompt size; the first turn awaits the same promise.
setTimeout(() => {
  void orchestrator.init(process.cwd()).catch((error: unknown) => {
    console.error("workspace init failed:", error);
  });
}, 0);
