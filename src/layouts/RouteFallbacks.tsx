import { useRouteError } from "react-router";

/**
 * Route-level fallbacks.
 *
 * A data router (`createMemoryRouter` + `RouterProvider`) installs its own
 * default error element. That element is DOM markup — `<h2>Unexpected
 * Application Error!</h2>` and friends — and OpenTUI rejects raw text under any
 * non-text host with "Text must be created inside of a text node". The result is
 * that the real failure is replaced by that misleading crash, which is exactly
 * what a user sees when a route throws (or when navigation lands on a path with
 * no match). Supplying our own `errorElement` and a `*` route keeps the failure
 * on screen in a form the terminal renderer can actually draw.
 *
 * Both components are deliberately free of app providers: `errorElement`
 * replaces the route's element, so `RootLayout`'s providers are not mounted
 * around it.
 */

const errorMessage = (error: unknown): string => {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (error && typeof error === "object" && "statusText" in error) {
    const { statusText } = error as { statusText?: unknown };
    if (typeof statusText === "string" && statusText) return statusText;
  }
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
};

/** Shown in place of a route whose render, loader, or action threw. */
export const RouteError = () => {
  const error = useRouteError();

  return (
    <box flexDirection="column" padding={2} gap={1}>
      <text fg="#f87171">Tensor hit an error while drawing this screen.</text>
      <text fg="#e5e7eb">{errorMessage(error)}</text>
      <text fg="#6b7280">Press ctrl+c to exit, then start Tensor again.</text>
    </box>
  );
};

/** Catch-all for a navigation that matches no route. */
export const RouteNotFound = () => (
  <box flexDirection="column" padding={2} gap={1}>
    <text fg="#e5e7eb">This screen does not exist.</text>
    <text fg="#6b7280">Press ctrl+c to exit, then start Tensor again.</text>
  </box>
);

export default RouteError;
