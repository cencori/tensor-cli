import { describe, expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { createMemoryRouter, RouterProvider } from "react-router";
import { RouteError, RouteNotFound } from "./RouteFallbacks";

const renderRouter = async (router: ReturnType<typeof createMemoryRouter>) => {
  // Settle loaders first: a loader error is captured by the router before the
  // first render, so the error element paints in one pass instead of going
  // through React's error-boundary recovery path (which the test renderer does
  // not settle reliably).
  await router.initialize();
  const setup = await testRender(<RouterProvider router={router} />, { width: 80, height: 16 });
  await setup.flush();
  const frame = setup.captureCharFrame();
  setup.renderer.destroy();
  return frame;
};

describe("route fallbacks", () => {
  test("a failing route renders the terminal error element, not the DOM default", async () => {
    const router = createMemoryRouter([
      {
        path: "/",
        loader: () => {
          throw new Error("boom from loader");
        },
        element: (
          <box>
            <text>never</text>
          </box>
        ),
        errorElement: <RouteError />,
      },
    ]);

    const frame = await renderRouter(router);

    // The DOM default would make OpenTUI throw this instead of drawing the route error.
    expect(frame).not.toContain("Text must be created inside of a text node");
    expect(frame).toContain("boom from loader");
  });

  test("an unmatched path renders the catch-all route, not the DOM default", async () => {
    const router = createMemoryRouter(
      [
        {
          path: "/",
          element: (
            <box>
              <text>root</text>
            </box>
          ),
        },
        // A top-level splat is what catches multi-segment paths; a `*` child of
        // the `/` route does not.
        { path: "*", element: <RouteNotFound /> },
      ],
      { initialEntries: ["/does-not-exist"] },
    );

    const frame = await renderRouter(router);

    expect(frame).not.toContain("Text must be created inside of a text node");
    expect(frame).toContain("This screen does not exist.");
  });
});
