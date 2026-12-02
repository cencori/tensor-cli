import { useBindings } from "@opentui/keymap/react";
import clipboardy from "clipboardy";
import { createContext, useCallback, useContext, useRef, useState } from "react";
import { signIn } from "../auth/session";
import { useTheme } from "../hooks/useThemeMode";
import { type ModelContextValue, useModels } from "./ModelProvider";
import { useToast } from "./ToastProvider";

type LoginMode = "signin" | "signup";
type LoginStatus = "idle" | "waiting" | "success" | "error";

type LoginContextValue = {
  isOpen: boolean;
  mode: LoginMode;
  status: LoginStatus;
  url: string | null;
  error: string | null;
  email: string | null;
  open: (mode?: LoginMode) => void;
  close: () => void;
};

const LoginContext = createContext<LoginContextValue | null>(null);

export const useLogin = () => {
  const ctx = useContext(LoginContext);
  if (!ctx) throw new Error("useLogin must be used within LoginProvider");
  return ctx;
};

export const LoginDialog = () => {
  const { isOpen, close, mode, status, url, error, email, open } = useLogin();
  const t = useTheme();
  const toast = useToast();

  useBindings(
    () => ({
      priority: 3,
      enabled: isOpen,
      commands: [
        {
          name: "close",
          run() {
            close();
          },
        },
        {
          name: "retry",
          run() {
            if (status !== "waiting") open(mode);
          },
        },
        {
          name: "copy",
          run() {
            if (!url) return;
            void clipboardy.write(url).then(
              () => toast?.show("Sign-in URL copied", "success"),
              () => toast?.show("Could not copy URL", "error"),
            );
          },
        },
      ],
      bindings: [
        { key: "ctrl+x", cmd: "close" },
        { key: "escape", cmd: "close" },
        { key: "return", cmd: "retry" },
        { key: "c", cmd: "copy" },
      ],
    }),
    [isOpen, close, open, mode, status, url, toast],
  );

  if (!isOpen) return null;

  const tone =
    status === "error" ? t.accentRed : status === "success" ? t.accentGreen : t.accentBlue;
  const title = mode === "signup" ? "Create Tensor account" : "Sign in to Tensor";
  const statusText =
    status === "waiting"
      ? "Waiting for browser sign-in…"
      : status === "success"
        ? `Signed in as ${email ?? "your account"}`
        : status === "error"
          ? "Sign-in failed"
          : "Ready";
  const hint =
    status === "waiting"
      ? "C copy URL · Ctrl+X close"
      : status === "error"
        ? "Enter retry · C copy URL · Ctrl+X close"
        : "Ctrl+X close";

  return (
    <box width="100%" paddingX={2} paddingBottom={1}>
      <box
        border
        borderColor={t.line}
        backgroundColor={t.surface}
        flexDirection="column"
        width="100%"
      >
        <box flexDirection="row" justifyContent="space-between" paddingX={1}>
          <text fg={t.inkMuted}>{title}</text>
          <text fg={t.inkFaint}>{hint}</text>
        </box>

        <box flexDirection="column" paddingX={1} paddingY={1} gap={1}>
          <box flexDirection="row" gap={1} alignItems="center">
            <text fg={tone}>●</text>
            <text fg={status === "error" ? t.accentRed : t.ink}>{statusText}</text>
          </box>

          {status === "waiting" ? (
            <text fg={t.inkMuted}>Complete sign-in in your browser. This window updates automatically.</text>
          ) : null}

          {status === "error" && error ? <text fg={t.inkMuted}>{error}</text> : null}
          {status === "success" ? <text fg={t.inkMuted}>Models refreshed.</text> : null}

          {url ? (
            <box flexDirection="row" gap={1}>
              <text fg={t.inkFaint}>URL</text>
              <text fg={t.codeInk} wrapMode="none">
                {url}
              </text>
            </box>
          ) : null}
        </box>

        <box paddingX={1} border={["top"]} borderColor={t.line}>
          <text fg={t.inkFaint}>
            <span fg={t.inkMuted}>/{mode === "signup" ? "signup" : "login"}</span> — browser sign-in, returns here automatically
          </text>
        </box>
      </box>
    </box>
  );
};

export const LoginProvider = ({ children }: { children: React.ReactNode }) => {
  const [isOpen, setIsOpen] = useState(false);
  const [mode, setMode] = useState<LoginMode>("signin");
  const [status, setStatus] = useState<LoginStatus>("idle");
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [email, setEmail] = useState<string | null>(null);
  const { refresh } = useModels() as ModelContextValue;
  const requestId = useRef(0);

  const close = useCallback(() => {
    requestId.current += 1;
    setIsOpen(false);
  }, []);

  const open = useCallback(
    (nextMode: LoginMode = "signin") => {
      const id = ++requestId.current;
      setMode(nextMode);
      setStatus("waiting");
      setError(null);
      setEmail(null);
      setUrl(null);
      setIsOpen(true);

      void (async () => {
        const result = await signIn(nextMode, {
          onUrl: (u) => {
            if (id === requestId.current) setUrl(u);
          },
        });
        if (id !== requestId.current) return;
        if (result.ok) {
          setEmail(result.user.email);
          setStatus("success");
          await refresh().catch(() => {});
          if (id !== requestId.current) return;
          setTimeout(() => {
            if (id === requestId.current) setIsOpen(false);
          }, 1200);
        } else {
          setError(result.error);
          setStatus("error");
        }
      })();
    },
    [refresh],
  );

  return (
    <LoginContext.Provider value={{ isOpen, mode, status, url, error, email, open, close }}>
      {children}
    </LoginContext.Provider>
  );
};

export default LoginProvider;
