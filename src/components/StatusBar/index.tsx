import { TextAttributes } from "@opentui/core";
import { useEffect, useRef, useState } from "react";
import { useMinimalist } from "../../providers/MinimalistProvider";
import { type ModelContextValue, useModels } from "../../providers/ModelProvider";
import { useThemePicker } from "../../providers/ThemePickerProvider";
import { getCurrentGitBranch, getDiffStats } from "../../tools/harness-utils";
import Computing from "../Computing";
import { formatDuration, formatModelTitle, formatTokenCount } from "../utils";

/** How long the finished turn's "Thought for" line stays on screen. */
const THOUGHT_LINGER_MS = 3_000;

const index = () => {
  const {
    activeModel,
    isPlanMode,
    effort,
    sessionCharCount,
    respLoading,
    workTime,
    turnTokens,
    activeSessionRuntimeId,
  } = useModels() as ModelContextValue;

  const { currentTheme: t } = useThemePicker();
  const { isMinimalist } = useMinimalist();
  const [{ additions, deletions, files, partial, reason }, setDiffStats] = useState(() =>
    getDiffStats(),
  );

  useEffect(() => {
    const interval = setInterval(() => {
      setDiffStats(getDiffStats());
    }, 5_000);

    return () => clearInterval(interval);
  }, []);

  // Keep the finished "Thought for" line up for a beat after the turn ends.
  // Without this the summary vanished the instant the spinner stopped, so the
  // final duration was gone before it could be read.
  const [thoughtLinger, setThoughtLinger] = useState(false);
  const wasLoading = useRef(respLoading);
  const lastRuntimeId = useRef(activeSessionRuntimeId);
  useEffect(() => {
    // Switching sessions is not a turn finishing: drop the previous session's
    // summary instead of replaying it against the newly active one.
    const switched = lastRuntimeId.current !== activeSessionRuntimeId;
    lastRuntimeId.current = activeSessionRuntimeId;
    if (switched) {
      wasLoading.current = respLoading;
      setThoughtLinger(false);
      return;
    }
    const finished = wasLoading.current && !respLoading;
    wasLoading.current = respLoading;
    if (!finished) {
      if (respLoading) setThoughtLinger(false);
      return;
    }
    setThoughtLinger(true);
    const id = setTimeout(() => setThoughtLinger(false), THOUGHT_LINGER_MS);
    return () => clearTimeout(id);
  }, [respLoading, activeSessionRuntimeId]);

  return (
    <box width={"100%"} paddingX={2}>
      {respLoading ? (
        <Computing />
      ) : (
        <box flexDirection="row" alignItems="center" paddingY={0.5}>
          <text fg={t.inkMuted}>
            {`Thought for ${formatDuration(workTime)}`}
            {turnTokens.total > 0 ? ` · ${formatTokenCount(turnTokens.total)} tokens` : ""}
            {turnTokens.tokPerSec > 0
              ? ` · ${turnTokens.tokPerSec >= 10 ? Math.round(turnTokens.tokPerSec) : turnTokens.tokPerSec.toFixed(1)} tok/s`
              : ""}
          </text>
        </box>
      )}

      {isMinimalist ? (
        <box flexDirection="row" justifyContent="space-between" alignItems="center" width={"100%"}>
          <box flexDirection="row" alignItems="center">
            <text
              fg={!isPlanMode ? t.inkFaint : t.dotNeutral}
              attributes={isPlanMode ? TextAttributes.DIM : TextAttributes.BOLD}
            >
              {activeModel
                ? isPlanMode
                  ? `PLAN MODE · (${getCurrentGitBranch() ?? "not a git repo"})`
                  : `BUILD MODE · (${getCurrentGitBranch() ?? "not a git repo"})`
                : "Waiting"}
            </text>
          </box>
        </box>
      ) : (
        <box flexDirection="row" justifyContent="space-between" alignItems="center" width={"100%"}>
          <box flexDirection="row">
            <text
              fg={!isPlanMode ? t.inkFaint : t.dotNeutral}
              attributes={isPlanMode ? TextAttributes.DIM : TextAttributes.BOLD}
            >
              {activeModel
                ? isPlanMode
                  ? `PLAN MODE · (${getCurrentGitBranch() ?? "not a git repo"})`
                  : `BUILD MODE · (${getCurrentGitBranch() ?? "not a git repo"})`
                : "Waiting"}
            </text>

            {activeModel ? (
              <box flexDirection="row">
                {sessionCharCount > 2000 && <text fg={t.inkFaint}> · </text>}
                {sessionCharCount > 2000 && (
                  <text fg={t.inkMuted}>{`${formatModelTitle(activeModel, effort)}`}</text>
                )}
              </box>
            ) : (
              <box flexDirection="row" gap={1}>
                <spinner name="dots" color={t.dotNeutral} />
                <text fg={t.inkMuted}>No model selected — use /model to pick one</text>
              </box>
            )}
          </box>
        </box>
      )}
    </box>
  );
};

export default index;
