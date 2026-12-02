import { useEffect } from "react";
import { useNavigate } from "react-router";
import Header from "../../components/Header";
import InputBar, { type Attachment } from "../../components/InputBar";
import { useAuthStatus } from "../../hooks/useAuthStatus";
import { useMinimalist } from "../../providers/MinimalistProvider";
import { type ModelContextValue, useModels } from "../../providers/ModelProvider";
import { useModelProvider } from "../../providers/ModelsProviders";
import { useThemePicker } from "../../providers/ThemePickerProvider";
import { type ToastContextValue, useToast } from "../../providers/ToastProvider";
import { SIGNED_OUT_MESSAGE } from "../../server/inference";

const Home = () => {
  const navig = useNavigate();
  const { activeModel, setSessionMessages } = useModels() as ModelContextValue;
  const { show } = useToast() as ToastContextValue;
  const { currentTheme: t } = useThemePicker();
  const { isMinimalist } = useMinimalist();
  const authStatus = useAuthStatus();
  const { currentActiveProviders } = useModelProvider();

  const action = (data?: { query: string; attachments?: Attachment[] }) => {
    if (!activeModel) {
      // Signed out, the plan's models never load, so "select a model" would send the user the
      // wrong way: the fix is signing in.
      show(
        authStatus === "signed-out"
          ? SIGNED_OUT_MESSAGE
          : "No model selected. Use /model to pick one, or /connect to add a provider.",
        "error",
      );
      return;
    }
    navig("/new-session", { replace: true, state: data });
  };

  useEffect(() => {
    setSessionMessages([]);
  }, [setSessionMessages]);

  return (
    <box
      alignItems="flex-start"
      justifyContent="space-between"
      flexGrow={1}
      gap={1}
      backgroundColor={isMinimalist ? "transparent" : t.canvas}
    >
      <Header />
      {!activeModel && (
        <box width="100%" paddingX={3}>
          <box
            border
            borderColor={t.line}
            backgroundColor={t.surface}
            flexDirection="column"
            paddingX={1}
            paddingY={1}
          >
            <text fg={t.inkMuted}>Getting started</text>
            <text fg={t.inkFaint}>
              {authStatus === "signed-out" ? "1. /login — sign in to Tensor" : "1. /login — account ready or sign in"}
            </text>
            <text fg={t.inkFaint}>
              {currentActiveProviders.length > 0
                ? `2. /model — pick a model (${currentActiveProviders.length} provider${currentActiveProviders.length === 1 ? "" : "s"} active)`
                : "2. /connect — add a provider key"}
            </text>
            <text fg={t.inkFaint}>3. Type a task, or /help for shortcuts</text>
          </box>
        </box>
      )}
      <box paddingY={2} width={"100%"}>
        <InputBar action={action} />
      </box>
    </box>
  );
};

export default Home;
