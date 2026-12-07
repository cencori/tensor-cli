export const SIDEBAR_MIN_TERMINAL_WIDTH = 110;
export const SIDEBAR_WIDTH = 34;

export function sidebarLayout(width: number, visible: boolean, open: boolean): "hidden" | "collapsed" | "open" {
  if (!visible) return "hidden";
  if (!open || width < SIDEBAR_MIN_TERMINAL_WIDTH) return "collapsed";
  return "open";
}
