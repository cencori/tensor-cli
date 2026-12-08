import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ScrollBoxRenderable, TextareaRenderable } from "@opentui/core";
import { useBindings } from "@opentui/keymap/react";
import { useRenderer } from "@opentui/react";
import clipboardy from "clipboardy";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  isAcpSubscriptionProvider,
  isAntigravityProvider,
  tuiProviderLabel,
} from "../../constants/providers";
import { useTheme } from "../../hooks/useThemeMode";
import { useDialog } from "../../providers/DialogProvider";
import { type ModelContextValue, useModels } from "../../providers/ModelProvider.tsx";
import { useModelProvider } from "../../providers/ModelsProviders";
import { useToast } from "../../providers/ToastProvider";
import type { Model } from "../../server/Models.ts";
import { writeToFile } from "../../tools/fileHandler.ts";
import { enableSubscriptionProvider } from "../../tools/providers";
import { loginSubscription, probeSubscription } from "../../tools/providers/subscriptions/auth";
import { clampIndex, scrollTopForIndex } from "./scroll-window";

interface ScrollablePickerProps {
  models: Model[] | string[];
  searchPlaceHolder?: string;
  type: string;
}

export const ScrollablePicker = ({
  models,
  searchPlaceHolder = "Search models...",
  type = "models",
}: ScrollablePickerProps) => {
  // Added fallback to avoid fatal path.join crash if env var is missing
  const PROVIDER_KEY_STORE = process.env.PROVIDER_KEY_STORE || "PROVIDERS.json";

  const textareaInputRef = useRef<TextareaRenderable | null>(null);
  const apiKeyInputRef = useRef<TextareaRenderable | null>(null);

  const authInProgressRef = useRef<boolean>(false);
  const scrollBoxRef = useRef<ScrollBoxRenderable | null>(null);
  const lastRevealScrollTopRef = useRef<number | null>(null);

  const [scrollBoxIndex, setScrollBoxIndex] = useState<number>(0);
  const [selectedProvider, setSelectedProvider] = useState<string | null>(null);
  const [authInProgress, setAuthInProgress] = useState<boolean>(false);

  const t = useTheme();
  const toast = useToast();
  const dialog = useDialog();
  const renderer = useRenderer();

  const [filteredModels, setFilteredModels] = useState<Model[] | string[]>(models ?? []);
  const { loading, setActiveModel, refresh } = useModels() as ModelContextValue;
  const { refreshProviderKeys } = useModelProvider();
  const MAX_VISIBLE_ITEMS = Math.min(filteredModels.length, 5) || 1;

  /**
   * Keep the visible window around the selected row.
   *
   * `viewport.height` is in rows, so this must not assume a fixed list size:
   * the search box shrinks the list to its match count. Reading the live
   * viewport also avoids scrolling by one row when the renderer has not laid
   * the scrollbox out yet (`height <= 0`).
   */
  const revealIndex = useCallback((index: number) => {
    const sb = scrollBoxRef.current;
    if (!sb) return;
    const next = scrollTopForIndex(sb.scrollTop, index, sb.viewport.height);
    if (next !== null) {
      sb.scrollTo(next);
      lastRevealScrollTopRef.current = next;
    }
  }, []);

  /** A new result set starts at its first row, not wherever the old list ended. */
  const resetWindow = useCallback(() => {
    setScrollBoxIndex(0);
    scrollBoxRef.current?.scrollTo(0);
  }, []);

  const maxValueWidth =
    useMemo(() => {
      if (filteredModels.length === 0) return 0;
      return Math.max(
        ...filteredModels.map((item) =>
          typeof item === "string"
            ? (type === "providers" ? tuiProviderLabel(item) : item).length
            : (item.name || item.id || "").length,
        ),
      );
    }, [filteredModels, type]) + 15; // Added extra padding for the appended provider labels

  /**
   * Sign in to a CLI subscription provider and persist its provider entry.
   *
   * Codex CLI, Claude Code, OpenCode, Hermes and Google Antigravity all expose
   * ACP servers. The vendor CLI owns its own sign-in and account refresh, so
   * Tensor never handles the OAuth exchange. The renderer is suspended while an
   * interactive login owns the terminal. On success the provider is marked
   * active in the provider store, which is what makes it appear in `/providers`.
   */
  const runSubscriptionAuth = useCallback(
    async (provider: string) => {
      if (authInProgressRef.current) return;
      authInProgressRef.current = true;
      setAuthInProgress(true);
      const label = tuiProviderLabel(provider);

      try {
        // Reuse an existing CLI session when possible. Only start the vendor's
        // login command when the probe says there is no usable session.
        toast?.show(`Checking ${label} sign-in…`, "notification");
        const existing = await probeSubscription(provider, process.cwd());
        let didLogin = false;

        if (!existing.ok) {
          // Codex is ACP-only: never launch browser PKCE login from Tensor.
          // Allow enabling the ACP provider; auth can be completed outside Tensor.
          if (provider.trim().toUpperCase() === "CODEX") {
            toast?.show(
              "Codex added via ACP (no PKCE auto-login). If not signed in, use Codex CLI/ACP auth outside Tensor, then retry.",
              "notification",
            );
          } else {
            toast?.show(`${label} is not signed in. Starting sign-in…`, "notification");
            renderer.suspend();
            let result: Awaited<ReturnType<typeof loginSubscription>>;
            try {
              result = await loginSubscription(provider, process.cwd());
            } finally {
              renderer.resume();
              renderer.requestRender();
            }

            if (!result.ok) {
              toast?.show(result.error ?? `${label} sign-in failed`, "error");
              setSelectedProvider(null);
              return;
            }
            didLogin = true;
          }
        }

        // The TUI always drives Antigravity through ACP, even if the environment
        // selected the legacy direct transport for headless runs.
        if (isAntigravityProvider(provider)) {
          process.env.TENSOR_ANTIGRAVITY_BACKEND = "acp";
        }
        enableSubscriptionProvider(provider);
        refreshProviderKeys();
        void refresh();
        toast?.show(
          didLogin
            ? `Signed in. Manage ${label} in /providers.`
            : `${label} is ready. Manage it in /providers.`,
          "success",
        );
        dialog?.setDialog(null);
      } catch (error) {
        toast?.show(error instanceof Error ? error.message : String(error), "error");
        setSelectedProvider(null);
      } finally {
        authInProgressRef.current = false;
        setAuthInProgress(false);
      }
    },
    [dialog, refresh, refreshProviderKeys, renderer, toast],
  );

  useEffect(() => {
    setScrollBoxIndex((prev) => clampIndex(prev, filteredModels.length));
  }, [filteredModels.length]);

  useEffect(() => {
    revealIndex(scrollBoxIndex);
  }, [revealIndex, scrollBoxIndex]);

  // The scrollbox owns the wheel and scrollbar. When the user scrolls it
  // directly, keep the highlighted row inside the new viewport instead of
  // letting the indicator disappear off-screen during fast scrolls.
  useEffect(() => {
    if (selectedProvider) return;
    const id = setInterval(() => {
      const sb = scrollBoxRef.current;
      if (!sb) return;
      const height = sb.viewport.height;
      if (height <= 0) return;
      const top = sb.scrollTop;
      if (top === lastRevealScrollTopRef.current) return;
      lastRevealScrollTopRef.current = top;
      const lastVisible = top + height - 1;
      setScrollBoxIndex((prev) => {
        if (prev < top) return top;
        if (prev > lastVisible) return lastVisible;
        return prev;
      });
    }, 50);
    return () => clearInterval(id);
  }, [selectedProvider]);

  // Focus the correct input depending on what step we are on. Subscription
  // providers have no API-key step; they run the vendor sign-in as soon as
  // they are selected.
  useEffect(() => {
    if (selectedProvider && !isAcpSubscriptionProvider(selectedProvider)) {
      apiKeyInputRef.current?.focus();
    } else {
      textareaInputRef.current?.focus();
    }
  }, [selectedProvider]);

  useEffect(() => {
    setFilteredModels(models);
    resetWindow();
  }, [models, resetWindow]);

  useBindings(
    () => ({
      priority: 3,
      enabled: true,
      commands: [
        {
          name: "move_up",
          run: () => {
            if (filteredModels.length === 0 || selectedProvider) return;
            const newIndex = Math.max(scrollBoxIndex - 1, 0);
            setScrollBoxIndex(newIndex);
            revealIndex(newIndex);
          },
        },
        {
          name: "move_down",
          run: () => {
            if (filteredModels.length === 0 || selectedProvider) return;
            const newIndex = Math.min(scrollBoxIndex + 1, filteredModels.length - 1);
            setScrollBoxIndex(newIndex);
            revealIndex(newIndex);
          },
        },
        {
          name: "execute_command",
          run: async () => {
            // IF TYPE IS MODELS
            if (type === "models") {
              const selectedModel = filteredModels[scrollBoxIndex] as Model;
              if (selectedModel) {
                toast?.show(`Switched to ${selectedModel.name || selectedModel.id}`);
                try {
                  const fileName = process.env.ACTIVE_MODEL || "ACTIVE_AGENT.json";
                  const storagePath = path.join(os.homedir(), ".tensor", fileName);
                  await writeToFile(storagePath, JSON.stringify(selectedModel));
                } catch (_e) {
                  toast?.show(`Failed to persist storage`, "error");
                }
                setActiveModel(selectedModel);
                dialog?.setDialog(null);
              }
            }

            // IF TYPE IS PROVIDERS
            if (type === "providers") {
              if (authInProgressRef.current) return;

              if (!selectedProvider) {
                // Step 1: Lock in the provider and trigger UI swap
                const provider = filteredModels[scrollBoxIndex] as string;
                if (!provider) return;

                setSelectedProvider(provider);
                if (isAcpSubscriptionProvider(provider)) {
                  // Subscription providers are CLI-backed: Enter starts the
                  // vendor sign-in instead of opening an API-key field.
                  await runSubscriptionAuth(provider);
                  return;
                }
                toast?.show(`Selected ${tuiProviderLabel(provider)}. Please enter API key.`);
              } else {
                if (isAcpSubscriptionProvider(selectedProvider)) return;

                // Step 2: Grab the API key and save it
                const apiKey = apiKeyInputRef.current?.plainText as string;
                if (apiKey) {
                  const providerLabel = tuiProviderLabel(selectedProvider);
                  toast?.show(`Saving API Key for ${providerLabel}...`);

                  try {
                    const storagePath = path.join(
                      os.homedir(),
                      ".tensor",
                      PROVIDER_KEY_STORE as string,
                    );
                    let currentKeys: Record<string, { api_key: string; status_active: boolean }> =
                      {};

                    // Read existing keys to avoid overwriting other providers
                    if (fs.existsSync(storagePath)) {
                      const fileContent = fs.readFileSync(storagePath, "utf-8");
                      try {
                        currentKeys = JSON.parse(fileContent);
                      } catch (_e) {
                        // In case of invalid JSON, start fresh
                      }
                    }

                    // Update and write back
                    currentKeys[selectedProvider] = { api_key: apiKey, status_active: true };
                    await writeToFile(storagePath, JSON.stringify(currentKeys, null, 2));
                    toast?.show(`Saved API key for ${providerLabel}!`);
                    // Rebuild the model list so this provider's models show up in /model
                    // immediately instead of after a restart.
                    void refresh();
                  } catch (_err) {
                    toast?.show(`Failed to save API key`, "error");
                  }

                  dialog?.setDialog(null);
                }
              }
            }
          },
        },
        {
          name: "paste_clipboard",
          run: async () => {
            try {
              // Read text directly from the OS clipboard
              const text = await clipboardy.read();
              if (!text) return;

              // Figure out which textarea is currently active and append the text
              if (
                selectedProvider &&
                !isAcpSubscriptionProvider(selectedProvider) &&
                apiKeyInputRef.current
              ) {
                const currentText = apiKeyInputRef.current.plainText || "";
                apiKeyInputRef.current.setText(currentText + text);
              } else if (!selectedProvider && textareaInputRef.current) {
                const currentText = textareaInputRef.current.plainText || "";
                textareaInputRef.current.setText(currentText + text);
              }

              toast?.show("Pasted from clipboard!");
            } catch (_err) {
              toast?.show("Failed to read clipboard", "error");
            }
          },
        },
      ],
      bindings: [
        { key: "up", cmd: "move_up" },
        { key: "down", cmd: "move_down" },
        { key: "return", cmd: "execute_command" },
        { key: "enter", cmd: "execute_command" },
        { key: "ctrl+v", cmd: "paste_clipboard" },
      ],
    }),
    // Added missing dependencies (type, setActiveModel, PROVIDER_KEY_STORE)
    [
      scrollBoxIndex,
      filteredModels,
      selectedProvider,
      dialog,
      toast,
      type,
      setActiveModel,
      refresh,
      runSubscriptionAuth,
      revealIndex,
      PROVIDER_KEY_STORE,
    ],
  );

  return (
    <box width="100%" paddingBottom={1}>
      <box
        border
        borderColor={t.line}
        backgroundColor={t.surface}
        flexDirection="column"
        width="100%"
      >
        <box flexDirection="row" justifyContent="space-between" paddingX={1}>
          <text fg={t.inkMuted}>
            {selectedProvider
              ? `${tuiProviderLabel(selectedProvider)} Provider`
              : type === "providers"
                ? "Providers"
                : "Models"}
          </text>
          <text fg={t.inkFaint}>
            {selectedProvider
              ? isAcpSubscriptionProvider(selectedProvider)
                ? "CLI sign-in"
                : "Enter to save"
              : "↑↓ navigate · Enter select"}
          </text>
        </box>

        {selectedProvider ? (
          <>
            {!isAcpSubscriptionProvider(selectedProvider) ? (
              <box paddingX={1} paddingY={1}>
                <textarea
                  ref={apiKeyInputRef}
                  placeholder={`Enter API Key for ${tuiProviderLabel(selectedProvider)}`}
                  padding={1}
                  placeholderColor={t.inkFaint}
                  textColor={t.ink}
                  focusedTextColor={t.inkStrong}
                />
              </box>
            ) : (
              <box paddingX={1} paddingY={1} flexDirection="column" gap={1}>
                <text fg={t.ink}>
                  {authInProgress
                    ? `Waiting for ${tuiProviderLabel(selectedProvider)}…`
                    : `${tuiProviderLabel(selectedProvider)} sign-in`}
                </text>
                <text fg={t.inkFaint}>
                  If the vendor CLI is already signed in it will be reused. Otherwise complete the
                  sign-in it opens. This dialog closes when it finishes.
                </text>
              </box>
            )}
          </>
        ) : (
          <>
            <box paddingX={1}>
              <textarea
                ref={textareaInputRef}
                placeholder={searchPlaceHolder}
                padding={1}
                placeholderColor={t.inkFaint}
                textColor={t.ink}
                focusedTextColor={t.inkStrong}
                onContentChange={() => {
                  const query = (textareaInputRef.current?.plainText as string)?.toLowerCase() ?? "";
                  if (type === "models") {
                    setFilteredModels(
                      ((models as Model[]) ?? []).filter((model) =>
                        (model.name || model.id || "").toLowerCase().includes(query),
                      ),
                    );
                  }

                  if (type === "providers") {
                    setFilteredModels(
                      ((models as string[]) ?? []).filter((provider) => {
                        const label = tuiProviderLabel(provider || "");
                        return (
                          label.toLowerCase().includes(query) ||
                          (provider || "").toLowerCase().includes(query)
                        );
                      }),
                    );
                  }

                  resetWindow();
                }}
              />
            </box>

            <scrollbox width="100%" height={MAX_VISIBLE_ITEMS} ref={scrollBoxRef} focusable={false}>
              {!loading &&
                filteredModels.map((item, indx) => {
                  const isSelected = indx === scrollBoxIndex;
                  const label =
                    typeof item === "string"
                      ? type === "providers"
                        ? tuiProviderLabel(item)
                        : item
                      : item.name || item.id;
                  const providerLabel = typeof item === "string" ? undefined : item.providerLabel;
                  const key = typeof item === "string" ? item : item.id;

                  return (
                    <box
                      key={key}
                      flexDirection="row"
                      alignItems="center"
                      paddingX={1}
                      backgroundColor={isSelected ? t.surfaceRaised : "transparent"}
                    >
                      <text fg={isSelected ? t.codeInk : t.ink} wrapMode="none">
                        {isSelected ? "› " : "  "}
                        {type === "models" && providerLabel
                          ? `${label} (via ${providerLabel})`
                          : label}
                      </text>
                    </box>
                  );
                })}
            </scrollbox>
          </>
        )}

        {loading && (
          <box justifyContent="center" alignItems="center" paddingY={1}>
            <spinner name="dots" color={t.inkMuted} />
          </box>
        )}
      </box>
    </box>
  );
};
export default ScrollablePicker;
