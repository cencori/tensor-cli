/**
 * Scroll-window maths for the picker.
 *
 * The list lives in a `scrollbox` whose viewport is a fixed number of rows.
 * `scrollTop` is the first visible row. Keeping this pure makes the picker's
 * window behaviour testable without mounting the renderer.
 */

/**
 * The `scrollTop` needed to make `index` visible.
 *
 * Returns `null` when the row is already visible or the scrollbox has not been
 * laid out yet (`viewportHeight <= 0`). Scrolling on an unlaid-out box is what
 * pushed the window a row past the selection on the first key press.
 */
export const scrollTopForIndex = (
  currentTop: number,
  index: number,
  viewportHeight: number,
): number | null => {
  if (viewportHeight <= 0) return null;
  if (index < currentTop) return Math.max(0, index);
  const lastVisible = currentTop + viewportHeight - 1;
  if (index > lastVisible) return index - viewportHeight + 1;
  return null;
};

/** Clamp a selection after the result count shrinks or grows. */
export const clampIndex = (index: number, count: number): number =>
  Math.min(Math.max(index, 0), Math.max(count - 1, 0));
