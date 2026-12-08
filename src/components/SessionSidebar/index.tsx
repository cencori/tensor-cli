import { TextAttributes } from "@opentui/core";
import { useBindings } from "@opentui/keymap/react";
import { useTerminalDimensions } from "@opentui/react";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useTheme } from "../../hooks/useThemeMode";
import { useDialog } from "../../providers/DialogProvider";
import { useModels } from "../../providers/ModelProvider";
import { getSessionChildren, isTopLevelSession, isWaitingForApproval } from "../../providers/session-attention";
import { useSessions } from "../../providers/SessionProvider";
import { isSessionFanoutEnabled, subscribeSessionFanout } from "../../providers/session-fanout";

import { SIDEBAR_MIN_TERMINAL_WIDTH, SIDEBAR_WIDTH, sidebarLayout } from "./sidebar";

function glyph(state?: string): { ch: string; colorKey: "green" | "amber" | "dim" | "red" } {
  switch (state) {
    case "running": return { ch: "●", colorKey: "green" };
    case "waiting_for_approval": return { ch: "?", colorKey: "amber" };
    case "completed": return { ch: "✓", colorKey: "green" };
    case "failed": return { ch: "!", colorKey: "red" };
    case "stopped": return { ch: "■", colorKey: "dim" };
    default: return { ch: "·", colorKey: "dim" };
  }
}

export default function SessionSidebar() {
  const t = useTheme();
  const { width } = useTerminalDimensions();
  const { currentDialog } = useDialog() as any;
  const { sessions, currentSessionId, focusedSessionId, openChildSession, backToParentSession, dismissSession, updateSessionState } = useSessions() as any;
  const { runningSessionIds } = useModels() as any;
  const running = useMemo(() => new Set(runningSessionIds ?? []), [runningSessionIds]);

  const parentId = useMemo(() => {
    const focused = sessions.find((s: any) => s.id === focusedSessionId);
    if (focused?.parentId) return focused.parentId;
    const current = sessions.find((s: any) => s.id === currentSessionId);
    if (current && isTopLevelSession(current)) return current.id;
    return currentSessionId ?? null;
  }, [sessions, focusedSessionId, currentSessionId]);

  const children = useMemo(() => (parentId ? getSessionChildren(sessions as any, parentId) : []), [sessions, parentId]);
  const waitingCount = children.filter((c: any) => isWaitingForApproval(c)).length;
  const parentSession = sessions.find((s: any) => s.id === parentId);
  const [open, setOpen] = useState<boolean>(parentSession?.sidebarOpen !== false);
  const [selected, setSelected] = useState(0);

  useEffect(() => { setSelected((i) => Math.min(i, Math.max(0, children.length - 1))); }, [children.length]);
  useEffect(() => { if (parentSession && typeof parentSession.sidebarOpen === "boolean") setOpen(parentSession.sidebarOpen); }, [parentSession?.id, parentSession?.sidebarOpen]);

  const fanoutEnabled = useSyncExternalStore(subscribeSessionFanout, isSessionFanoutEnabled, () => true);
  const layout = sidebarLayout(width, fanoutEnabled || children.length > 0, open);
  const narrow = width < SIDEBAR_MIN_TERMINAL_WIDTH;

  useBindings(() => ({
    priority: 10,
    enabled: currentDialog === null && fanoutEnabled,
    commands: [
      { name: "sidebar_toggle", run: () => setOpen((v) => { const next = !v; if (parentId) void updateSessionState(parentId, { sidebarOpen: next }); return next; }) },
      { name: "sidebar_down", run: () => { setOpen(true); setSelected((i) => Math.min(children.length - 1, i + 1)); } },
      { name: "sidebar_up", run: () => { setOpen(true); setSelected((i) => Math.max(0, i - 1)); } },
      { name: "sidebar_open", run: () => { const child = children[selected]; if (child) void openChildSession(child.id); } },
      { name: "sidebar_back", run: () => { void backToParentSession(); } },
      { name: "sidebar_dismiss", run: () => {
        const targetId = (focusedSessionId && focusedSessionId !== parentId) ? focusedSessionId : children[selected]?.id;
        const child = children.find((c: any) => c.id === targetId) ?? children[selected];
        if (!child) return;
        const st = (child as any).state ?? "idle";
        if (st === "running" || st === "waiting_for_approval") return;
        void dismissSession(child.id);
      } },
    ],
    bindings: [
      { key: "ctrl+b", cmd: "sidebar_toggle" },
      { key: "alt+down", cmd: "sidebar_down" },
      { key: "alt+up", cmd: "sidebar_up" },
      { key: "alt+o", cmd: "sidebar_open" },
      { key: "alt+b", cmd: "sidebar_back" },
      { key: "meta+b", cmd: "sidebar_back" },
      { key: "alt+d", cmd: "sidebar_dismiss" },
    ],
  }), [children, selected, openChildSession, backToParentSession, dismissSession, focusedSessionId, currentDialog, fanoutEnabled, parentId, updateSessionState]);

  if (!parentId || !fanoutEnabled) return null;

  const header = `AGENTS ${children.length} · ${waitingCount} ?`;
  if (layout === "collapsed") {
    return (
      <box width={narrow ? 18 : 20} flexShrink={0} height="100%" border borderColor={t.line} backgroundColor={t.surface} paddingX={1} paddingY={1}>
        <text fg={t.inkMuted}>{narrow ? `◀ ${header}` : header}</text>
      </box>
    );
  }

  return (
    <box width={SIDEBAR_WIDTH} flexShrink={0} height="100%" border borderColor={t.line} backgroundColor={t.surface} flexDirection="column" paddingTop={1}>
      <box paddingX={1} paddingY={0}>
        <text fg={t.inkMuted} attributes={TextAttributes.BOLD}>{header}</text>
      </box>
      <box flexDirection="column" paddingX={1} gap={0}>
        {children.length === 0 ? <text fg={t.inkFaint}>No child sessions</text> : null}
        {children.map((child: any, i: number) => {
          const selectedRow = i === selected;
          const isFocused = focusedSessionId === child.id;
          const state = running.has(child.id) ? "running" : (child.state ?? "idle");
          const g = glyph(state);
          const color = g.colorKey === "green" ? t.accentGreen : g.colorKey === "amber" ? "#f59e0b" : g.colorKey === "red" ? t.accentRed : t.inkFaint;
          const name = String(child.title || "session").slice(0, 20);
          const model = child.modelId ? String(child.modelId).split("/").pop()?.slice(0, 14) : "";
          const branch = child.worktree?.branch ? `(${String(child.worktree.branch).slice(0, 18)})` : "";
          const summary = isWaitingForApproval(child) ? String(child.pendingApproval?.summary ?? "Approval needed").slice(0, 28) : "";
          return (
            <box key={child.id} flexDirection="column" backgroundColor={selectedRow ? t.surfaceRaised : "transparent"} paddingX={0}>
              <box flexDirection="row">
                <text fg={color}>{g.ch} </text>
                <text fg={isFocused ? t.inkStrong : t.inkMuted} attributes={isFocused ? TextAttributes.BOLD : undefined}>{name}</text>
                {model ? <text fg={t.inkFaint}>{` ${model}`}</text> : null}
              </box>
              {branch ? <text fg={t.inkFaint}>{`  ${branch}`}</text> : null}
              {summary ? <text fg="#f59e0b">{`  ? ${summary}`}</text> : null}
            </box>
          );
        })}
      </box>
      <box paddingX={1} paddingTop={1}>
        <text fg={t.inkFaint}>alt+↑↓ select · alt+o open · alt+d dismiss · alt+b back</text>
      </box>
    </box>
  );
}
