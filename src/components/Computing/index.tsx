import { useEffect, useRef, useState } from "react";
import { useTheme } from "../../hooks/useThemeMode";
import { useModels } from "../../providers/ModelProvider";
import { formatDuration, formatTokenCount } from "../utils";

const ELAPSED_TICK_MS = 250;

/**
 * One-line turn indicator: a spinner, elapsed wall-clock time and the tokens
 * this turn has spent so far.
 *
 * It deliberately shows no reasoning words or "thought for" summary. The
 * provider's effort setting is the only thing that changes how the model
 * thinks; the UI stays quiet while it does.
 */
const Computing = () => {
  const t = useTheme();
  // The component mounts when `respLoading` flips on, so mount time is the
  // turn's start time. Tick locally instead of threading a timestamp through
  // the provider — only this line needs sub-second updates.
  const startedAt = useRef<number>(performance.now());
  const [elapsedMs, setElapsedMs] = useState(0);
  const turnTokens = useModels()?.turnTokens;
  const tokens = turnTokens?.total ?? 0;
  const tokPerSec = turnTokens?.tokPerSec ?? 0;

  useEffect(() => {
    const tick = () => setElapsedMs(performance.now() - startedAt.current);
    tick();
    const id = setInterval(tick, ELAPSED_TICK_MS);
    return () => clearInterval(id);
  }, []);

  return (
    <box flexDirection="row" alignItems="center" paddingX={1} paddingY={1}>
      <spinner name="dots" color={t.dotNeutral} />
      <box width={1} />
      <text fg={t.inkMuted}>Working</text>
      <text fg={t.inkFaint}> · </text>
      <text fg={t.inkMuted}>{formatDuration(elapsedMs)}</text>
      <text fg={t.inkFaint}> · </text>
      <text fg={t.inkMuted}>{`${formatTokenCount(tokens)} tokens`}</text>
      {tokPerSec > 0 ? (
        <>
          <text fg={t.inkFaint}> · </text>
          <text fg={t.inkMuted}>{`${tokPerSec >= 10 ? Math.round(tokPerSec) : tokPerSec.toFixed(1)} tok/s`}</text>
        </>
      ) : null}
    </box>
  );
};

export default Computing;
