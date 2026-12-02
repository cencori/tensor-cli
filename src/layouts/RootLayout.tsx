import { KeymapProvider } from "@opentui/keymap/react";
import { Outlet } from "react-router";
import SessionTabs from "../components/SessionTabs";
import { keymap } from "../index";
import ClipboardProvider from "../providers/ClipboardProvider";
import DialogProvider from "../providers/DialogProvider";
import LspProvider from "../providers/LspProvider";
import HelpProvider from "../providers/HelpProvider";
import LoginProvider from "../providers/LoginProvider";
import MinimalistProvider from "../providers/MinimalistProvider";
import ModelProvider from "../providers/ModelProvider";
import ModelsProvider from "../providers/ModelsProviders";
import SessionProvider from "../providers/SessionProvider";
import SubAgentsProvider from "../providers/SubAgentsProvider";
import ThemePickerProvider from "../providers/ThemePickerProvider";
import ToastProvider from "../providers/ToastProvider";
import UsageProvider from "../providers/UsageProvider";

const index = () => {
  return (
    <KeymapProvider keymap={keymap}>
      <MinimalistProvider>
        <ThemePickerProvider>
          <UsageProvider>
            <SubAgentsProvider>
              <LspProvider>
                <ModelProvider>
                  <ModelsProvider>
                    <SessionProvider>
                      <ToastProvider>
                        <LoginProvider>
                          <HelpProvider>
                            <ClipboardProvider>
                              <DialogProvider>
                                <box flexDirection="column" height="100%" width="100%">
                                  <SessionTabs />
                                  <box flexGrow={1} width="100%">
                                    <Outlet />
                                  </box>
                                </box>
                              </DialogProvider>
                            </ClipboardProvider>
                          </HelpProvider>
                        </LoginProvider>
                      </ToastProvider>
                    </SessionProvider>
                  </ModelsProvider>
                </ModelProvider>
              </LspProvider>
            </SubAgentsProvider>
          </UsageProvider>
        </ThemePickerProvider>
      </MinimalistProvider>
    </KeymapProvider>
  );
};

export default index;
