import { useBindings } from "@opentui/keymap/react";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useTheme } from "../hooks/useThemeMode";
import type { PermissionRequest, PermissionRule } from "../agent/policy/permissions";
import { clearPermissionRules, loadPermissionConfig, removePermissionRule } from "../agent/policy/permissions";

export type PermissionPromptResult =
  | { decision: "allow_once" }
  | { decision: "allow_session" }
  | { decision: "allow_always" }
  | { decision: "deny" };

type Pending = {
  req: PermissionRequest;
  resolve: (result: PermissionPromptResult) => void;
};

type PermissionContextValue = {
  requestPermission: (req: PermissionRequest) => Promise<PermissionPromptResult>;
  isOpen: boolean;
  isViewerOpen: boolean;
  togglePermissionViewer: () => void;
  refreshPermissionRules: () => Promise<void>;
  permissionRules: PermissionRule[];
  removeRule: (rule: PermissionRule) => Promise<void>;
  clearRules: () => Promise<void>;
};

type PendingListener = (pending: { summary: string } | null) => void;
let pendingListener: PendingListener | null = null;
export function setPermissionPendingListener(listener: PendingListener | null) {
  pendingListener = listener;
}

const PermissionContext = createContext<PermissionContextValue | null>(null);

export function usePermission() {
  const ctx = useContext(PermissionContext);
  if (!ctx) throw new Error("usePermission must be used within PermissionProvider");
  return ctx;
}

function describeReq(req: PermissionRequest): { title: string; detail: string; note: string } {
  const detail = req.cmd?.trim() || req.targetFile?.trim() || req.tool;
  const isShell = req.tool === "shell" || req.tool === "bg_start";
  const title = isShell ? `Run command (${req.tool})` : `Permission required (${req.tool})`;
  const note = isShell
    ? "Review the command before allowing it. Prefer the narrowest option."
    : "Review the requested action before allowing it.";
  return { title, detail, note };
}

export const PermissionPrompt = () => {
  const { pending, settle, isOpen } = usePermission() as PermissionContextValue & {
    pending: Pending | null;
    settle: (r: PermissionPromptResult) => void;
  };
  const t = useTheme();

  useBindings(
    () => ({
      priority: 5,
      enabled: isOpen,
      commands: [
        { name: "allowOnce", run: () => settle({ decision: "allow_once" }) },
        { name: "allowSession", run: () => settle({ decision: "allow_session" }) },
        { name: "allowAlways", run: () => settle({ decision: "allow_always" }) },
        { name: "deny", run: () => settle({ decision: "deny" }) },
      ],
      bindings: [
        { key: "y", cmd: "allowOnce" },
        { key: "s", cmd: "allowSession" },
        { key: "a", cmd: "allowAlways" },
        { key: "n", cmd: "deny" },
        { key: "escape", cmd: "deny" },
        { key: "ctrl+x", cmd: "deny" },
      ],
    }),
    [isOpen, settle],
  );

  if (!pending) return null;
  const info = describeReq(pending.req);

  return (
    <box width="100%" paddingX={2} paddingBottom={1}>
      <box border borderColor={t.line} backgroundColor={t.surface} flexDirection="column" width="100%">
        <box flexDirection="row" justifyContent="space-between" paddingX={1}>
          <text fg={t.inkMuted}>Permission required</text>
          <text fg={t.inkFaint}>y once · s session · a always · n/esc deny</text>
        </box>
        <box flexDirection="column" paddingX={1} paddingY={1} gap={1}>
          <text fg={t.inkStrong}>{info.title}</text>
          <text fg={t.ink}>{info.detail}</text>
          <text fg={t.inkMuted}>{info.note}</text>
          <text fg={t.inkFaint}>“Always” saves a workspace allow rule for this exact tool/target.</text>
        </box>
      </box>
    </box>
  );
};


export const PermissionRulesViewer = () => {
  const ctx = usePermission() as any;
  const t = useTheme();
  const [selected, setSelected] = useState(0);
  const rules: PermissionRule[] = ctx.permissionRules ?? [];
  useEffect(() => { setSelected((i) => Math.min(i, Math.max(0, rules.length - 1))); }, [rules.length]);
  useBindings(() => ({
    priority: 6,
    enabled: !!ctx.isViewerOpen,
    commands: [
      { name: "close", run: () => ctx.togglePermissionViewer() },
      { name: "up", run: () => setSelected((i) => Math.max(0, i - 1)) },
      { name: "down", run: () => setSelected((i) => Math.min(rules.length - 1, i + 1)) },
      { name: "delete", run: () => { const r = rules[selected]; if (r) void ctx.removeRule(r); } },
      { name: "clear", run: () => { void ctx.clearRules(); } },
    ],
    bindings: [
      { key: "escape", cmd: "close" },
      { key: "ctrl+x", cmd: "close" },
      { key: "up", cmd: "up" },
      { key: "down", cmd: "down" },
      { key: "ctrl+d", cmd: "delete" },
      { key: "ctrl+l", cmd: "clear" },
    ],
  }), [ctx.isViewerOpen, rules, selected, ctx.togglePermissionViewer, ctx.removeRule, ctx.clearRules]);

  if (!ctx.isViewerOpen) return null;
  return (
    <box width="100%" paddingX={2} paddingBottom={1}>
      <box border borderColor={t.line} backgroundColor={t.surface} flexDirection="column" width="100%">
        <box flexDirection="row" justifyContent="space-between" paddingX={1}>
          <text fg={t.inkMuted}>Permissions (.tensor/permissions.json)</text>
          <text fg={t.inkFaint}>↑↓ select · Ctrl+D remove · Ctrl+L clear · Esc close</text>
        </box>
        <box flexDirection="column" paddingX={1} paddingY={1}>
          {rules.length === 0 ? (
            <text fg={t.inkFaint}>No saved workspace permission rules.</text>
          ) : rules.map((r, i) => {
            const sel = i === selected;
            return (
              <box key={`${r.action}-${r.match}-${i}`} flexDirection="row" backgroundColor={sel ? t.surfaceRaised : "transparent"} paddingX={1}>
                <text fg={r.action === "allow" ? t.accentGreen : r.action === "deny" ? t.accentRed : t.inkMuted}>{r.action.padEnd(6)}</text>
                <text fg={sel ? t.inkStrong : t.ink}>{r.match}</text>
                {r.reason ? <text fg={t.inkFaint}>  {r.reason}</text> : null}
              </box>
            );
          })}
        </box>
      </box>
    </box>
  );
};

export const PermissionProvider = ({ children }: { children: React.ReactNode }) => {
  const [pending, setPending] = useState<Pending | null>(null);
  const pendingRef = useRef<Pending | null>(null);
  const [isViewerOpen, setIsViewerOpen] = useState(false);
  const [permissionRules, setPermissionRules] = useState<PermissionRule[]>([]);

  const refreshPermissionRules = useCallback(async () => {
    const cfg = await loadPermissionConfig(process.cwd()).catch(() => null);
    setPermissionRules(Array.isArray((cfg as any)?.rules) ? ((cfg as any).rules as PermissionRule[]) : []);
  }, []);

  const togglePermissionViewer = useCallback(() => {
    setIsViewerOpen((v) => {
      const next = !v;
      if (next) void refreshPermissionRules();
      return next;
    });
  }, [refreshPermissionRules]);

  const removeRule = useCallback(async (rule: PermissionRule) => {
    await removePermissionRule(process.cwd(), rule).catch(() => {});
    await refreshPermissionRules();
  }, [refreshPermissionRules]);

  const clearRules = useCallback(async () => {
    await clearPermissionRules(process.cwd()).catch(() => {});
    await refreshPermissionRules();
  }, [refreshPermissionRules]);

  const settle = useCallback((result: PermissionPromptResult) => {
    const p = pendingRef.current;
    pendingRef.current = null;
    setPending(null);
    pendingListener?.(null);
    p?.resolve(result);
  }, []);

  const requestPermission = useCallback(async (req: PermissionRequest): Promise<PermissionPromptResult> => {
    if (pendingRef.current) return { decision: "deny" };
    return await new Promise<PermissionPromptResult>((resolve) => {
      const next: Pending = { req, resolve };
      pendingRef.current = next;
      setPending(next);
      const detail = req.cmd?.trim() || req.targetFile?.trim() || req.tool;
      pendingListener?.({ summary: String(detail).slice(0, 80) });
    });
  }, []);

  const value = useMemo(
    () => ({ requestPermission, isOpen: pending !== null, pending, settle, isViewerOpen, togglePermissionViewer, refreshPermissionRules, permissionRules, removeRule, clearRules }),
    [requestPermission, pending, settle, isViewerOpen, togglePermissionViewer, refreshPermissionRules, permissionRules, removeRule, clearRules],
  );

  return <PermissionContext.Provider value={value as any}>{children}</PermissionContext.Provider>;
};
