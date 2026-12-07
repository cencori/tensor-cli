import { existsSync } from "node:fs";
import path, { resolve } from "node:path";
import { decodePasteBytes } from "@opentui/core";
import { useBindings } from "@opentui/keymap/react";
import { usePaste, useRenderer } from "@opentui/react";
import clipboardy from "clipboardy";
import { useEffect, useRef, useState } from "react";
import { useAuthStatus } from "../../hooks/useAuthStatus";
import { useTheme } from "../../hooks/useThemeMode";
import { type DialogContextValue, useDialog } from "../../providers/DialogProvider";
import { type LspContextValue, LspServerPicker, useLsp } from "../../providers/LspProvider";
import { useMinimalist } from "../../providers/MinimalistProvider";
import { type ModelContextValue, useModels } from "../../providers/ModelProvider";
import { ModelProviderPicker, useModelProvider } from "../../providers/ModelsProviders";
import { Questionnaire, QuestionnaireContext } from "../../providers/QuestionaireProvider";
import {
  type SessionContextValue,
  SessionPicker,
  useSessions,
} from "../../providers/SessionProvider";
import { AgentPicker, useAgentPicker } from "../../providers/SubAgentsProvider";
import { ThemePicker, useThemePicker } from "../../providers/ThemePickerProvider";
import { useToast } from "../../providers/ToastProvider";
import { HelpDialog, useHelp } from "../../providers/HelpProvider";
import { LoginDialog, useLogin } from "../../providers/LoginProvider";
import { UsageModal, useUsage } from "../../providers/UsageProvider";
import { writeFileContent } from "../../tools/fileHandler";
import { orchestrator } from "../../tools/harness-orchestrator";
import { mcpServerSnapshot } from "../../tools/mcp";
import Menu from "../Menu";
import StatusBar from "../StatusBar";
import { textareaInputRef } from "./promptRef";
export interface Attachment {
  id: string;
  path: string;
  name: string;
  kind: "image" | "pdf" | "file";
}

/** 1200 -> "1.2K", 128000 -> "128K". */
const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

const parseDroppedPath = (raw: string): string[] | null => {
  // Terminals vary: some wrap in quotes, some backslash-escape spaces,
  // some emit file:// URIs, multi-drop is newline- or space-separated.
  const candidates = raw
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .map((line) => {
      if (line.startsWith("file://")) {
        try {
          return decodeURIComponent(new URL(line).pathname);
        } catch {
          return line;
        }
      }
      // strip surrounding quotes, unescape backslash-escaped spaces
      return line.replace(/^["']|["']$/g, "").replace(/\\ /g, " ");
    })
    .filter(Boolean);

  const paths = candidates.filter((p) => existsSync(resolve(p)));
  return paths.length === candidates.length && paths.length > 0 ? paths : null;
};

const index = ({
  action,
}: {
  action: (data: { query: string; attachments?: Attachment[] }) => void;
}) => {
  const [placeHolderText] = useState<string>(`Try "Analyze this codebase"`);
  const [_query, setQuery] = useState<string>("");
  const [isMenuEnable, setIsMenuEnable] = useState<boolean>(false);
  const { currentDialog } = useDialog() as DialogContextValue;
  const renderer = useRenderer();
  const t = useTheme();
  const projectName = path.basename(process.cwd());
  const authStatus = useAuthStatus();
  const signedOut = authStatus === "signed-out";

  const [scrollBoxIndex, setScrollBoxIndex] = useState(0);
  const {
    respLoading,
    cancelTurn,
    steering,
    setIsPlanMode,
    isPlanMode,
    sessionCharCount,
    contextUsed,
    contextPercent,
  } = useModels() as ModelContextValue;
  const { isOpen: isThemePickerOpen } = useThemePicker();
  const { isOpen: isSubAgentPickerOpen, subAgents } = useAgentPicker();
  const { isOpen: isUsageOpen } = useUsage();
  const { isOpen: isLoginOpen } = useLogin();
  const { isOpen: isHelpOpen } = useHelp();
  const { isOpen: isProviderPickerOpen } = useModelProvider();
  const { isOpen: isLspPickerOpen, servers: lspServers } = useLsp() as LspContextValue;
  const { isOpen: isSessionPickerOpen } = useSessions() as SessionContextValue;

  const { isMinimalist } = useMinimalist();
  const toast = useToast();

  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [mcpCount, setMcpCount] = useState({ configured: 0, running: 0 });

  // MCP servers can be added while the TUI is open, and the agent connects to
  // them lazily. The snapshot is synchronous and never probes, so polling it
  // cannot spawn a stdio server just to draw the label.
  useEffect(() => {
    const scan = () => {
      const next = mcpServerSnapshot();
      setMcpCount((prev) =>
        prev.configured === next.configured && prev.running === next.running ? prev : next,
      );
    };
    const kickoff = setTimeout(scan, 0);
    const interval = setInterval(scan, 5000);
    return () => {
      clearTimeout(kickoff);
      clearInterval(interval);
    };
  }, []);

  const DOT = "●";
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

  const { sessions } = useSessions() as SessionContextValue;
  const { runningSessionIds } = useModels() as ModelContextValue;
  const liveChildCount = sessions.filter((s: any) => s.parentId && (runningSessionIds ?? []).includes(s.id)).length;
  const running = Math.max(orchestrator.subagents.running()?.length ?? 0, liveChildCount);
  const lspRunning = lspServers.filter((server) => server.running).length;
  const pct = contextPercent === null ? null : Math.round(contextPercent);

  // Context: quiet until the prune watermark, then yellow, then red at the
  // compaction point.
  const ctxWarn = pct !== null && pct >= 70;
  const ctxColor = pct !== null && pct >= 80 ? t.accentRed : ctxWarn ? t.accentBlue : t.inkFaint;

  const segments: React.ReactNode[] = [];

  if (subAgents.length > 0) {
    segments.push(
      running > 0 ? (
        <>
          <span fg={t.accentGreen}>{DOT} </span>
          <span fg={t.inkMuted}>{plural(subAgents.length, "agent")}</span>
          <span fg={t.inkFaint}> ({running} running)</span>
        </>
      ) : (
        <span fg={t.inkFaint}>{plural(subAgents.length, "agent")}</span>
      ),
    );
  }

  if (mcpCount.configured > 0) {
    segments.push(
      mcpCount.running > 0 ? (
        <>
          <span fg={t.accentGreen}>{DOT} </span>
          <span fg={t.inkMuted}>{plural(mcpCount.configured, "MCP server")}</span>
          <span fg={t.inkFaint}> ({mcpCount.running} running)</span>
        </>
      ) : (
        <span fg={t.inkFaint}>{plural(mcpCount.configured, "MCP server")}</span>
      ),
    );
  }

  if (lspServers.length > 0) {
    segments.push(
      lspRunning > 0 ? (
        <>
          <span fg={t.accentGreen}>{DOT} </span>
          <span fg={t.inkMuted}>{plural(lspServers.length, "LSP server")}</span>
          <span fg={t.inkFaint}> ({lspRunning} running)</span>
        </>
      ) : (
        <span fg={t.inkFaint}>{plural(lspServers.length, "LSP server")}</span>
      ),
    );
  }

  segments.push(<span fg={t.inkFaint}>{compact.format(contextUsed)} tokens</span>);

  if (pct !== null) {
    segments.push(
      <span fg={ctxColor}>
        {ctxWarn ? `${DOT} ` : ""}
        {pct}% context
      </span>,
    );
  }

  const classifyFile = (path: string): Attachment["kind"] => {
    const ext = path.split(".").pop()?.toLowerCase() ?? "";
    if (["png", "jpg", "jpeg", "gif", "webp"].includes(ext)) return "image";
    if (ext === "pdf") return "pdf";
    return "file";
  };

  const addAttachment = (paths: string[]) => {
    const newAttachments: Attachment[] = paths.map((path) => ({
      id: crypto.randomUUID(),
      path,
      name: path.split("/").pop() ?? path,
      kind: classifyFile(path),
    }));
    setAttachments((prev) => [...prev, ...newAttachments]);
  };

  const removeLastAttachment = () => {
    setAttachments((prev) => prev.slice(0, -1));
  };

  usePaste((event) => {
    const text = decodePasteBytes(event.bytes);
    const paths = parseDroppedPath(text);
    // Only consume the paste when it's a file path. Otherwise let it through
    // so normal text paste still reaches the textarea.
    if (paths) {
      event.preventDefault();
      addAttachment(paths);
    }
  });

  useBindings(
    () => ({
      priority: 0,
      enabled: currentDialog === null,
      commands: [
        {
          name: "newline",
          run() {
            // insertText adds at the cursor; setText(plainText + "\n") rewrote the buffer and reset the cursor.
            textareaInputRef.current?.insertText("\n");
          },
        },
        {
          name: "quit",
          run() {
            // Delete the vendor ACP chats Tensor created before tearing down the
            // renderer; otherwise they linger in the user's chat history.
            void orchestrator.endAcpChats().finally(() => renderer.destroy());
          },
        },
        {
          name: "interrupt",
          run: () => cancelTurn(),
        },
        {
          // ctrl+x is the stop key most people reach for. While a turn is
          // running it interrupts; otherwise it keeps its attachment-removal
          // behaviour so nothing is lost when the prompt is idle.
          name: "interrupt_or_remove_attachment",
          run: () => {
            if (respLoading) cancelTurn();
            else if (attachments.length > 0) removeLastAttachment();
          },
        },
        {
          name: "toggle_mode",
          run: () => {
            if (isPlanMode) {
              toast?.show("BUILD MODE ACTIVE", "error");
              setIsPlanMode(false);
            } else {
              toast?.show("PLAN MODE ACTIVE", "notification");
              setIsPlanMode(true);
            }
          },
        },
        {
          name: "remove_attachment",
          run: () => {
            if (attachments.length > 0) removeLastAttachment();
          },
        },
        { name: "undo", run: () => textareaInputRef.current?.undo() },
        { name: "redo", run: () => textareaInputRef.current?.redo() },
        {
          // Terminals only send a paste event for their own paste shortcut
          // (ctrl+shift+v, middle click, ...). Plain ctrl+v arrives as a key,
          // so read the OS clipboard ourselves; without this the binding
          // named a command that was never registered and did nothing.
          name: "paste_clipboard",
          async run() {
            try {
              const text = await clipboardy.read();
              const ta = textareaInputRef.current;
              if (!text || !ta) return;
              if (!ta.focused) ta.focus();
              ta.insertText(text);
              orchestrator.addPastedContent(text);
            } catch {
              toast?.show("Could not read the clipboard", "error");
            }
          },
        },
      ],
      bindings: [
        { key: "ctrl+q", cmd: "quit" },
        { key: "ctrl+space", cmd: "interrupt" },
        { key: "tab", cmd: "toggle_mode" },
        { key: "ctrl+x", cmd: "interrupt_or_remove_attachment" },
        { key: "ctrl+z", cmd: "undo" },
        { key: "ctrl+y", cmd: "redo" },
        { key: "ctrl+v", cmd: "paste_clipboard" },
      ],
    }),
    [currentDialog, isPlanMode, attachments, respLoading, cancelTurn],
  );
  const handleSubmit = async () => {
    const text = textareaInputRef.current?.plainText ?? "";

    if (isSubAgentPickerOpen) {
      // First word = agent name. Everything after it (spaces, newlines, frontmatter) = file body.
      const match = text.trim().match(/^(\S+)\s+([\s\S]+)$/);
      const name = match?.[1]?.replace(/^\[|\]$/g, ""); // tolerate a literal [name]
      const body = match?.[2]?.trim();

      if (!name || !body) {
        toast?.show("Usage: <agent-name> <description, persona, skills...>", "error");
        return; // keep the text so a long paste isn't lost
      }
      // The name becomes agents/<name>.md and what you pass to invoke_agent,
      // so keep it to a safe filename and block "../" paths.
      if (!/^[A-Za-z0-9][\w.-]{0,63}$/.test(name)) {
        toast?.show("Agent name: letters, numbers, - _ . only (no spaces)", "error");
        return;
      }

      try {
        await writeFileContent(`agents/${name}.md`, `${body}\n`);
      } catch (e) {
        toast?.show(
          `Could not save ${name}: ${e instanceof Error ? e.message : String(e)}`,
          "error",
        );
        return;
      }

      toast?.show(`${name} sub-agent created!`, "success");
      textareaInputRef.current?.setText("");
      return;
    }

    if (text.trim() || attachments.length > 0) {
      textareaInputRef.current?.setText("");
      action({ query: text, attachments });
      setAttachments([]);
    }
  };

  const [, forceRender] = useState(0);
  useEffect(() => orchestrator.onQuestionsChange(() => forceRender((n) => n + 1)), []);
  const showQuestionnaire = orchestrator.questions.length > 0 && !orchestrator.isAnswered;

  // Anything a slash command can leave open. While one of these is on screen the
  // full command menu stays closed: overlapping the menu on top of a picker made
  // the two impossible to use together.
  const commandActive =
    currentDialog !== null ||
    isThemePickerOpen ||
    isSubAgentPickerOpen ||
    isUsageOpen ||
    isProviderPickerOpen ||
    isLspPickerOpen ||
    isSessionPickerOpen ||
    isLoginOpen ||
    isHelpOpen ||
    showQuestionnaire;
  const menuBlockedAtRef = useRef(0);

  // Closing the active command restores the menu if "/" is still in the prompt.
  // Opening one hides it, even if the command forgot to clear the input.
  useEffect(() => {
    if (commandActive) {
      setIsMenuEnable(false);
      return;
    }
    const value = textareaInputRef.current?.plainText ?? "";
    const wantsMenu = value.startsWith("/");
    setIsMenuEnable(wantsMenu);
    if (wantsMenu) setQuery(value);
  }, [commandActive]);

  useEffect(() => {}, [isSubAgentPickerOpen]);
  return (
    <box width="100%" alignItems="center">
      <box width="100%">
        <StatusBar />
        {signedOut && !isMinimalist && (
          <box flexDirection="row" paddingX={2} paddingY={1}>
            <text fg={"#f5b83d"}>⚠ You're signed out</text>
            <text fg={t.inkMuted}> · run /login to sign in, or /signup to create an account</text>
          </box>
        )}
        <box
          width="100%"
          borderColor={!isMinimalist ? t.line : t.inkMuted}
          border={["top", "bottom"]}
          backgroundColor="transparent"
        >
          {showQuestionnaire && (
            <QuestionnaireContext.Provider
              value={{
                questions: orchestrator.questions,
                currentQuestionIndex: 0,
                isOpen: showQuestionnaire,
                onComplete: (answers: string[]) => {
                  // ACP elicitations resume the in-flight agent request directly;
                  // starting a new user turn would duplicate the answer.
                  const elicitation = orchestrator.isElicitationPending;
                  orchestrator.answerQuestions(answers);
                  if (!elicitation) action({ query: "Here are my answers." });
                },
              }}
            >
              <Questionnaire />
            </QuestionnaireContext.Provider>
          )}
          {isUsageOpen && <UsageModal />}
          <LoginDialog />
          <HelpDialog />
          <ModelProviderPicker />
          <LspServerPicker />
          <SessionPicker />
          {isThemePickerOpen && <ThemePicker />}
          {isSubAgentPickerOpen && <AgentPicker />}
          {attachments.length > 0 && (
            <box paddingY={1} paddingX={3}>
              <text>Hit [ctrl+x] to remove the most recent attachment</text>
            </box>
          )}
          {attachments.length > 0 && (
            <box flexDirection="row" gap={1} paddingX={2}>
              {attachments.map((a) => (
                <box key={a.id} flexDirection="row" paddingX={1} border borderColor={t.line}>
                  <text fg={t.ink}>
                    {a.kind === "image" ? "🖼 " : a.kind === "pdf" ? "📄 " : "📎 "}
                    {a.name}
                  </text>
                </box>
              ))}
            </box>
          )}
          {steering.length > 0 && (
            <box flexDirection="column" paddingX={3} paddingTop={1}>
              <text fg={t.inkMuted}>
                {steering.length === 1
                  ? "1 correction queued for the next step"
                  : `${steering.length} corrections queued for the next step`}
              </text>
              {steering.map((text, i) => (
                <text key={`${i}-${text}`} fg={t.inkFaint}>
                  {`  ⎿ ${text}`}
                </text>
              ))}
            </box>
          )}
          <box paddingX={3} width="100%" gap={0.5}>
            <box position="relative" justifyContent="center">
              <box flexDirection="row" gap={2}>
                <text fg={t.inkMuted}>❯</text>
                <textarea
                  ref={textareaInputRef}
                  placeholder={signedOut ? "Run /login to sign in to Tensor" : placeHolderText}
                  placeholderColor={t.inkFaint}
                  // Without these the draft renders in the terminal's default foreground, which is
                  // the one colour the theme does not control.
                  minHeight={1}
                  maxHeight={8}
                  wrapMode="word"
                  textColor={t.ink}
                  focusedTextColor={t.inkStrong}
                  onContentChange={() => {
                    const value = textareaInputRef.current?.plainText ?? "";
                    const wantsMenu = value.startsWith("/");

                    if (wantsMenu && commandActive) {
                      // Keep the menu hidden while a picker/dialog owns the screen,
                      // and explain why "/" appears to do nothing.
                      setIsMenuEnable(false);
                      const now = Date.now();
                      if (now - menuBlockedAtRef.current > 1500) {
                        menuBlockedAtRef.current = now;
                        toast?.show(
                          "Close the current command first, then type / to see the menu",
                          "error",
                        );
                      }
                      return;
                    }

                    setIsMenuEnable(wantsMenu);
                    if (wantsMenu) setQuery(value);
                  }}
                  onSubmit={handleSubmit}
                  width="100%"
                  keyBindings={
                    isMenuEnable || currentDialog ? [] : [{ name: "return", action: "submit" }]
                  }
                />
              </box>
            </box>
          </box>
        </box>
      </box>
      {isMenuEnable && (
        <Menu
          targetCommand={textareaInputRef.current?.plainText as string}
          scrollBoxIndex={scrollBoxIndex}
          setScrollBoxIndex={setScrollBoxIndex}
          textareaInputRef={textareaInputRef}
        />
      )}
      <box
        flexDirection="row"
        justifyContent={isMinimalist ? "flex-end" : "space-between"}
        alignItems="center"
        width="100%"
        paddingX={1}
        paddingY={0}
      >
        {!isMinimalist && (
          <text fg={t.inkFaint}>
            {sessionCharCount > 2000
              ? `~/${projectName}`
              : `/ commands  ·  Tab ${isPlanMode ? "build" : "plan"}  ·  /help`}
          </text>
        )}
        <text fg={t.inkFaint}>
          {segments.map((seg, i) => (
            <span key={i}>
              {i > 0 ? <span fg={t.inkFaint}>  ·  </span> : null}
              {seg}
            </span>
          ))}
        </text>
      </box>
    </box>
  );
};

export default index;
