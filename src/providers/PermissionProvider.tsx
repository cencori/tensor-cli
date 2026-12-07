import { useBindings } from "@opentui/keymap/react";
import { createContext, useCallback, useContext, useMemo, useRef, useState } from "react";
import { useTheme } from "../hooks/useThemeMode";
import type { PermissionRequest } from "../agent/policy/permissions";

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

export const PermissionProvider = ({ children }: { children: React.ReactNode }) => {
  const [pending, setPending] = useState<Pending | null>(null);
  const pendingRef = useRef<Pending | null>(null);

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
    () => ({ requestPermission, isOpen: pending !== null, pending, settle }),
    [requestPermission, pending, settle],
  );

  return <PermissionContext.Provider value={value as any}>{children}</PermissionContext.Provider>;
};
