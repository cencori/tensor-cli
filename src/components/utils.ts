import type { Effort } from "../agent/effort";
import { resolveModelContextWindow } from "../constants/model-context-window";
import type { Model } from "../server/Models";

/**
 * The model title in the header. The session effort is part of the title so the
 * user can see which `/effort` level is active without opening a command.
 */
export const formatModelTitle = (
  model: Pick<Model, "name" | "providerLabel">,
  effort?: Effort,
): string => {
  const name = model.name ?? "model";
  const base = model.providerLabel ? `${name} (via ${model.providerLabel})` : name;
  return effort ? `${base} · ${effort}` : base;
};

export const getModelContextWindow = (activeModel: Model): number =>
  resolveModelContextWindow(activeModel);


export function formatNumber(num: number): string {
  if (num >= 1_000_000) {
    return `${(num / 1_000_000).toFixed(1)}M`;
  }
  if (num >= 1_000) {
    return `${(num / 1_000).toFixed(1)}k`;
  }
  return num.toString();
}

/**
 * Compact wall-clock duration for the turn status line, Claude Code style:
 * `0.4s`, `12s`, `1m 05s`, `2h 03m`.
 */
export function formatDuration(ms: number): string {
  const safe = Number.isFinite(ms) && ms > 0 ? ms : 0;
  const totalSeconds = safe / 1000;
  if (totalSeconds < 1) return `${totalSeconds.toFixed(1)}s`;

  const seconds = Math.floor(totalSeconds);
  if (seconds < 60) return `${seconds}s`;

  const minutes = Math.floor(seconds / 60);
  const restSeconds = seconds % 60;
  if (minutes < 60) return `${minutes}m ${restSeconds.toString().padStart(2, "0")}s`;

  const hours = Math.floor(minutes / 60);
  return `${hours}h ${(minutes % 60).toString().padStart(2, "0")}m`;
}

/** Estimated token count for the status line (`840`, `1.2k`, `3.4M`). */
export function formatTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  return formatNumber(Math.round(tokens));
}
