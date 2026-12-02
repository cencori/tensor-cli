import { spawn } from "node:child_process";
import path from "node:path";
import { createTextAttributes } from "@opentui/core";
import { useState } from "react";
import { type ModelContextValue, useModels } from "../providers/ModelProvider";
import { useThemePicker } from "../providers/ThemePickerProvider";
import { formatModelTitle } from "./utils";

const openProject = (dir: string) => {
  let cmd = "xdg-open";
  let args = [dir];

  if (process.platform === "darwin") {
    cmd = "open";
  } else if (process.platform === "win32") {
    cmd = "cmd";
    // 'start' in Windows cmd needs an empty title string `""` before the path
    args = ["/c", "start", '""', dir];
  }

  // windowsHide prevents a random command prompt from flashing on screen
  spawn(cmd, args, { stdio: "ignore", detached: true, windowsHide: true }).unref();
};

export const Header = () => {
  const projectName = path.basename(process.cwd());
  const [hovered, setHovered] = useState(false);
  const { activeModel, effort } = useModels() as ModelContextValue;
  const { currentTheme: t } = useThemePicker();

  return (
    <box flexDirection="column" paddingX={3} paddingTop={2} gap={1}>
      <text fg={t.inkFaint}>cencori's</text>
      <box flexDirection="row" alignItems="flex-end" gap={2}>
        <ascii-font
          text="tensor"
          font="tiny"
          color={t.inkMuted}
          backgroundColor="transparent"
          selectable={false}
        />
        <text fg={t.inkFaint}>v0.5.0</text>
      </box>
      <box flexDirection="row" alignItems="center" gap={1}>
        {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithMouseEvents: OpenTUI renderables expose terminal focus and key events, not DOM roles or focus callbacks. */}
        <text
          fg={t.inkMuted}
          attributes={hovered ? createTextAttributes({ underline: true }) : undefined}
          onMouseOver={() => setHovered(true)}
          onMouseOut={() => setHovered(false)}
          onMouseUp={() => openProject(process.cwd())}
          onKeyDown={(event) => {
            if (event.name === "return" || event.name === "enter") openProject(process.cwd());
          }}
        >
          ~/{projectName}
        </text>
        {activeModel?.name ? (
          <>
            <text fg={t.inkFaint}>·</text>
            <text fg={t.inkMuted}>{formatModelTitle(activeModel, effort)}</text>
          </>
        ) : (
          <>
            <text fg={t.inkFaint}>·</text>
            <text fg={t.inkFaint}>Get started: /login  ·  /model  ·  /help</text>
          </>
        )}
      </box>
    </box>
  );
};
export default Header;
