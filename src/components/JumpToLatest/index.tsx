import { type ScrollBoxRenderable, TextAttributes } from "@opentui/core";
import { useBindings } from "@opentui/keymap/react";
import { type RefObject, useCallback, useEffect, useState } from "react";
import { useThemePicker } from "../../providers/ThemePickerProvider";
import { isAtLatest, latestScrollTop } from "./scroll-position";

/**
 * How often to sample the scrollbox. The scrollbox has no public scroll event,
 * and reading two numbers is cheap, so a short poll is the least invasive way to
 * notice a manual scroll. State only changes when the boolean flips, so an idle
 * viewport does not re-render.
 */
const POLL_MS = 150;

type JumpToLatestProps = {
  scrollBoxRef: RefObject<ScrollBoxRenderable | null>;
};

/**
 * A floating "jump to latest" pill shown while the transcript is scrolled away
 * from the newest message. Clicking it returns to the bottom and re-engages the
 * scrollbox's sticky follow.
 */
const JumpToLatest = ({ scrollBoxRef }: JumpToLatestProps) => {
  const { currentTheme: t } = useThemePicker();
  const [scrolledUp, setScrolledUp] = useState(false);
  useEffect(() => {
    const read = () => {
      const scrollBox = scrollBoxRef.current;
      if (!scrollBox) return;
      const next = !isAtLatest(
        scrollBox.scrollTop,
        scrollBox.scrollHeight,
        scrollBox.viewport.height,
      );
      setScrolledUp((previous) => (previous === next ? previous : next));
    };

    read();
    const timer = setInterval(read, POLL_MS);
    timer.unref?.();
    return () => clearInterval(timer);
  }, [scrollBoxRef]);

  const jump = useCallback(() => {
    const scrollBox = scrollBoxRef.current;
    if (!scrollBox) return;
    scrollBox.scrollTo(latestScrollTop(scrollBox.scrollHeight, scrollBox.viewport.height));
    // Do not wait for the next poll to hide the pill after a jump.
    setScrolledUp(false);
  }, [scrollBoxRef]);

  // The chord is only live while the pill is visible, so it cannot steal keys
  // from the prompt at the bottom of the transcript.
  useBindings(
    () => ({
      priority: 1,
      enabled: scrolledUp,
      commands: [{ name: "jump_to_latest", run: jump }],
      bindings: [{ key: "ctrl+g", cmd: "jump_to_latest" }],
    }),
    [scrolledUp, jump],
  );

  if (!scrolledUp) return null;

  return (
    <box position="absolute" bottom={1} right={2} zIndex={2}>
      {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithMouseEvents: OpenTUI renderables expose terminal key events, not DOM roles or focus callbacks. */}
      <box
        flexDirection="row"
        alignItems="center"
        gap={1}
        paddingX={1}
        border
        borderColor={t.line}
        onMouseUp={jump}
        onKeyDown={(event) => {
          if (event.name === "return" || event.name === "enter") jump();
        }}
      >
        <text fg={t.inkStrong} attributes={TextAttributes.BOLD}>
          ↓
        </text>
        <text fg={t.inkMuted}>Jump to latest</text>
      </box>
    </box>
  );
};

export default JumpToLatest;
