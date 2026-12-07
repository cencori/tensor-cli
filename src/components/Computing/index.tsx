import { useEffect, useRef, useState } from "react";
import { useTheme } from "../../hooks/useThemeMode";
import { useModels } from "../../providers/ModelProvider";
import { estimateModelCostUsd, formatUsdCost } from "../../tools/model-pricing";
import { formatDuration, formatTokenCount } from "../utils";

const ELAPSED_TICK_MS = 250;

/**
 * Standard turn stats line.
 * Shows while working and remains visible when done.
 */
const Computing = ({
  active = true,
  elapsedMs,
  label,
}: {
  active?: boolean;
  elapsedMs?: number;
  label?: string;
}) => {
  const t = useTheme();
  const startedAt = useRef<number>(performance.now());
  const [liveElapsedMs, setLiveElapsedMs] = useState(0);
  const models = useModels();
  const turnTokens = models?.turnTokens;
  const input = turnTokens?.input ?? 0;
  const output = turnTokens?.output ?? 0;
  const cachedInput = turnTokens?.cachedInput ?? 0;
  const total = turnTokens?.total ?? (input + output);
  const tokPerSec = turnTokens?.tokPerSec ?? 0;
  const modelId = models?.activeModel?.id;
  const cost = estimateModelCostUsd({
    modelId,
    inputTokens: input,
    outputTokens: output,
    cachedInputTokens: cachedInput,
  });
  const hasProviderUsage = Boolean(turnTokens?.hasProviderUsage);
  const usageLabel = hasProviderUsage ? "" : "est ";
  const shownElapsed = active ? liveElapsedMs : (elapsedMs ?? liveElapsedMs);

  useEffect(() => {
    if (!active) return;
    const tick = () => setLiveElapsedMs(performance.now() - startedAt.current);
    tick();
    const id = setInterval(tick, ELAPSED_TICK_MS);
    return () => clearInterval(id);
  }, [active]);

  return (
    <box flexDirection="row" alignItems="center" paddingX={1} paddingY={1}>
      {active ? <spinner name="dots" color={t.dotNeutral} /> : <text fg={t.inkFaint}>•</text>}
      <box width={1} />
      <text fg={t.inkMuted}>{label ?? (active ? "Working" : "Done")}</text>
      <text fg={t.inkFaint}> · </text>
      <text fg={t.inkMuted}>{formatDuration(shownElapsed)}</text>
      <text fg={t.inkFaint}> · </text>
      <text fg={t.inkMuted}>{`${usageLabel}↑ ${formatTokenCount(input)}`}</text>
      <text fg={t.inkFaint}> </text>
      <text fg={t.inkMuted}>{`↓ ${formatTokenCount(output)}`}</text>
      {cost !== null ? (
        <>
          <text fg={t.inkFaint}> · </text>
          <text fg={t.inkMuted}>{`${usageLabel}${formatUsdCost(cost)}`}</text>
        </>
      ) : (
        <>
          <text fg={t.inkFaint}> · </text>
          <text fg={t.inkMuted}>{`${usageLabel}${formatTokenCount(total)} tokens`}</text>
        </>
      )}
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
