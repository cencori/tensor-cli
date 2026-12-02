import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { useTheme } from "../hooks/useThemeMode";
import { useMinimalist } from "./MinimalistProvider";

export type ToastContextValue = {
  show: (message: string | null, type?: string) => void;
};

const ToastContext = createContext<ToastContextValue | null>(null);

export const useToast = () => useContext(ToastContext);

export const Toast = ({ msg, type }: { msg: string | null; type?: string | null }) => {
  const toast = useToast();
  const t = useTheme();
  const { isMinimalist } = useMinimalist();

  useEffect(() => {
    if (!msg || !toast) return;
    const id = setTimeout(() => {
      toast.show(null);
    }, 3000);
    return () => clearTimeout(id);
  }, [msg, toast]);

  if (!msg) return null;

  const tone =
    type === "error"
      ? t.accentRed
      : type === "success"
        ? t.accentGreen
        : t.accentBlue;

  return (
    <box
      position="absolute"
      top={1}
      right={2}
      zIndex={1}
      border
      borderColor={t.line}
      backgroundColor={isMinimalist ? "transparent" : t.surface}
      paddingX={1}
    >
      <box flexDirection="row" gap={1} alignItems="center">
        <text fg={tone}>●</text>
        <text fg={t.ink}>{msg}</text>
      </box>
    </box>
  );
};

export const ToastProvider = ({ children }: { children: React.ReactNode }) => {
  const [message, setMessage] = useState<string | null>(null);
  const [type, setType] = useState<string | null>(null);

  const show = useCallback((toastMessage: string | null, type?: string) => {
    setMessage(toastMessage);
    setType(type ?? null);
  }, []);

  return (
    <ToastContext.Provider value={{ show }}>
      <Toast msg={message} type={type} />
      {children}
    </ToastContext.Provider>
  );
};

export default ToastProvider;
