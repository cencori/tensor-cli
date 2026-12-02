/**
 * Position maths for the "jump to latest" affordance.
 *
 * The transcript is a `scrollbox` with sticky scrolling anchored to the bottom.
 * `scrollTop` is the first visible row, so the newest content is visible when
 * `scrollTop` reaches `scrollHeight - viewportHeight`. Keeping the maths pure
 * makes the threshold easy to test without a renderer.
 */

/**
 * Slack for a viewport that is a fraction of a row off the true bottom, which
 * happens while a layout is still settling. One row is invisible to the user
 * and avoids the button flickering at the bottom.
 */
export const LATEST_TOLERANCE = 1;

/** The scroll offset that shows the newest content. */
export const latestScrollTop = (scrollHeight: number, viewportHeight: number): number =>
  Math.max(0, scrollHeight - viewportHeight);

/** True when the newest content is visible (or the content fits the viewport). */
export const isAtLatest = (
  scrollTop: number,
  scrollHeight: number,
  viewportHeight: number,
  tolerance = LATEST_TOLERANCE,
): boolean => {
  const maxScrollTop = latestScrollTop(scrollHeight, viewportHeight);
  // Content that fits cannot be scrolled, so it is always at the latest row.
  // Guard against a negative offset some scrollbars report in that state.
  if (maxScrollTop <= 0) return true;
  return scrollTop >= maxScrollTop - tolerance;
};
