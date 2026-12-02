/**
 * Clipboard support for the TUI.
 *
 * OpenTUI renders text selectable and exposes the finished selection through
 * `renderer.getSelection()`. Prefer OSC 52 because it also works over SSH and
 * inside tmux; fall back to the platform clipboard helper when the terminal does
 * not advertise OSC 52 support.
 */

export type Osc52Renderer = {
  isOsc52Supported(): boolean;
  copyToClipboardOSC52(text: string): boolean;
};

export type ClipboardWriter = (text: string) => void | Promise<void>;

export type CopyOptions = {
  /** The renderer that owns the terminal; used for OSC 52. */
  renderer?: Osc52Renderer | null;
  /** Platform fallback, normally `clipboardy.write`. */
  fallback?: ClipboardWriter;
};

export type CopyMethod = "osc52" | "fallback";

/**
 * Copy `text` exactly as selected.
 *
 * Throws when neither OSC 52 nor the fallback works, so the caller can tell the
 * user the copy failed instead of silently pretending it succeeded.
 */
export async function copyText(text: string, options: CopyOptions = {}): Promise<CopyMethod> {
  if (!text) throw new Error("nothing to copy");

  const { renderer, fallback } = options;

  const tryOsc52 = (requireSupport: boolean): boolean => {
    if (!renderer) return false;
    try {
      if (requireSupport && !renderer.isOsc52Supported()) return false;
      return renderer.copyToClipboardOSC52(text);
    } catch {
      return false;
    }
  };

  if (tryOsc52(true)) {
    // OSC 52 only tells us the escape sequence was written; the terminal may
    // still ignore it (some block clipboard writes by default). Mirror the text
    // to the platform clipboard when a helper exists, so a local paste works
    // even then. Failure here must not turn a successful OSC 52 write into a
    // copy error — over SSH there is no local clipboard to write.
    if (fallback) {
      try {
        await fallback(text);
      } catch {
        /* OSC 52 already succeeded */
      }
    }
    return "osc52";
  }

  if (fallback) {
    try {
      await fallback(text);
      return "fallback";
    } catch {
      // Some environments have no xclip/wl-copy; a last OSC 52 attempt may still work.
    }
  }

  if (tryOsc52(false)) return "osc52";
  throw new Error("clipboard unavailable");
}

/** The minimal shape of a finished OpenTUI selection needed to decide. */
export type SelectionLike = {
  anchor: { x: number; y: number };
  focus: { x: number; y: number };
  getSelectedText(): string;
};

/**
 * Text that a finished selection should copy, or null when it was just a click.
 *
 * A click starts and finishes a selection at the same cell. Copying that would
 * put one character on the clipboard and show a toast every time the user clicks
 * a button, so a zero-distance selection is ignored.
 */
export function selectionCopyText(selection: SelectionLike): string | null {
  const { anchor, focus } = selection;
  if (anchor.x === focus.x && anchor.y === focus.y) return null;
  const text = selection.getSelectedText();
  return text.trim().length > 0 ? text : null;
}

/** Copy-on-select can be disabled for terminals where it fights native selection. */
export const copyOnSelectDisabled = (env: NodeJS.ProcessEnv = process.env): boolean =>
  env.TENSOR_DISABLE_COPY_ON_SELECT === "1";
