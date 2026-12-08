import type { useNavigate } from "react-router";
import { type Effort, effortHelp, parseEffort } from "../../agent/effort";
import { signOut } from "../../auth/session";
import { toggleSessionFanout, isSessionFanoutEnabled } from "../../providers/session-fanout";
import type { DialogContextValue } from "../../providers/DialogProvider";
import type { UndoCommandResult } from "../../providers/ModelProvider";
import type { ToastContextValue } from "../../providers/ToastProvider";
import type { Model } from "../../server/Models";
import { orchestrator } from "../../tools/harness-orchestrator";
import {
  addMcpServer,
  describeInputSchema,
  formatMcpStatus,
  listMcpTools,
  loadMcpConfig,
  type McpServerConfig,
  mcpDisconnected,
  mcpServerStatuses,
  removeMcpServer,
  resetMcpConnection,
  resolveMcpConfigPath,
} from "../../tools/mcp";
import { formatMcpStats } from "../../tools/mcp-stats";
import {
  addSkillToStash,
  createStash,
  findStash,
  loadStashStore,
  parseStashArgs,
  STASH_HELP,
  STASH_INFO,
  saveStashStore,
  setAutoLoad,
  skillFromFile,
} from "../../tools/stash";
import { textareaInputRef } from "../InputBar/promptRef";
import type { MessageType } from "../Message";
import ScrollablePicker from "../ScrollablePicker";
import StashPicker from "../StashPicker";
import type { Command } from "./types";

type NavigateFunction = ReturnType<typeof useNavigate>;

export type CommandContext = {
  toast: ToastContextValue | null;
  /** Everything typed after the command value, trimmed. */
  args: string;
  dialog: DialogContextValue | null;
  activeModel: Model | null;
  clearInputBar: () => void;
  activeProviders: number;
  models: Model[];
  providers: string[];
  clearContext: () => void;
  /** Create a fresh session tab and switch to it. */
  newSession: () => Promise<void>;
  toggleAgentPicker: () => void;
  toggleSessionPicker: () => void;
  togglePicker: () => void;
  toggleUsagePicker: () => void;
  toggleProviderPicker: () => void;
  toggleLspPicker: () => void;
  togglePermissionViewer: () => void;
  openLogin: (mode?: "signin" | "signup") => void;
  openHelp: () => void;
  isMinimalist: boolean;
  toggleMinimalist: () => void;
  /** Provider reasoning effort for the session. */
  effort: Effort;
  setEffort: (effort: Effort) => void;
  navig: NavigateFunction;
  setThinking: (state: boolean) => void;
  sessionMessages: MessageType[];
  mutateSessionMessages: (data: MessageType, type?: string) => void;
  refreshModels: () => Promise<void>;
  undoLastTurn: () => UndoCommandResult;
  redoLastTurn: () => UndoCommandResult;
  requestCompaction: () => { ok: boolean; message: string };
  getActiveSessionId?: () => string | null;
  appendMessageToSession?: (sessionId: string, message: MessageType) => Promise<void>;
};

/** Post a bot message for a command result and clear the prompt. */
function postCommandResult(ctx: CommandContext, title: string, body: string): void {
  ctx.clearInputBar();
  const msg: MessageType = {
    type: "bot",
    msg: `${title}\n\n${body}`,
    model: ctx.activeModel?.id,
    id: Date.now(),
  };
  const originSessionId = (ctx as CommandContext & { __originSessionId?: string | null }).__originSessionId
    ?? ctx.getActiveSessionId?.()
    ?? null;
  const activeSessionId = ctx.getActiveSessionId?.() ?? null;
  if (originSessionId && activeSessionId && originSessionId !== activeSessionId && ctx.appendMessageToSession) {
    void ctx.appendMessageToSession(originSessionId, msg);
    return;
  }
  if (originSessionId && ctx.appendMessageToSession) {
    void ctx.appendMessageToSession(originSessionId, msg);
    return;
  }
  ctx.mutateSessionMessages(msg);
}

/**
 * MCP commands post their result into the session transcript, and several of
 * them wait on a cold server boot (npx/uvx) or a network round trip. Switch to
 * the session screen first so the transcript is visible even when the command
 * was run from Home, and hold the thinking bar for the duration of the work.
 */
function withMcpFeedback(
  action: (ctx: CommandContext) => Promise<void>,
): (ctx: CommandContext) => Promise<void> {
  return async (ctx) => {
    const originSessionId = ctx.getActiveSessionId?.() ?? null;
    const scopedCtx = { ...ctx, __originSessionId: originSessionId } as CommandContext & { __originSessionId?: string | null };
    ctx.clearInputBar();
    ctx.navig("/new-session", { replace: true });
    ctx.setThinking(true);
    try {
      await action(scopedCtx);
    } finally {
      ctx.setThinking(false);
    }
  };
}

/**
 * Split a command line into arguments, honoring single and double quotes so a
 * path with spaces stays one argument. Backslashes are literal, so Windows
 * paths survive unchanged. Returns null for an unbalanced quote.
 */
function splitCommandArgs(input: string): string[] | null {
  const out: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;

  for (const char of input) {
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current) {
        out.push(current);
        current = "";
      }
      continue;
    }
    current += char;
  }

  if (quote) return null;
  if (current) out.push(current);
  return out;
}

/**
 * `/mcp-add <name> <url>` or `/mcp-add <name> <command> [args…]`.
 * `--env KEY=VALUE` is pulled out of the arguments and written to the server's
 * env, so a key does not have to appear in the spawned process's argv.
 */
export function parseMcpAdd(args: string): { name: string; config: McpServerConfig } | null {
  const parsed = splitCommandArgs(args.trim());
  if (!parsed || parsed.length === 0) return null;
  const parts = [...parsed];
  const name = parts.shift();
  if (!name || parts.length === 0) return null;

  const env: Record<string, string> = {};
  const headers: Record<string, string> = {};
  const rest: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part !== "--env" && part !== "--header") {
      rest.push(part as string);
      continue;
    }
    const pair = parts[i + 1];
    if (!pair) return null;
    const at = pair.indexOf("=");
    if (at < 0) return null;
    const key = pair.slice(0, at);
    if (!key) return null;
    const value = pair.slice(at + 1);
    if (part === "--env") env[key] = value;
    else headers[key] = value;
    i += 1;
  }
  if (rest.length === 0) return null;

  const httpConfig = (url: string): McpServerConfig => ({
    type: "http",
    url,
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
  });

  if (rest[0] === "--url") {
    const url = rest[1];
    return url ? { name, config: httpConfig(url) } : null;
  }
  if (rest[0] === "--command") {
    const command = rest[1];
    return command
      ? {
          name,
          config: {
            type: "stdio",
            command,
            args: rest.slice(2),
            ...(Object.keys(env).length > 0 ? { env } : {}),
          },
        }
      : null;
  }
  if (/^https?:\/\//i.test(rest[0] ?? "")) {
    return { name, config: httpConfig(rest[0] as string) };
  }
  // A leading flag means the user forgot the executable, e.g.
  // `/mcp-add bunx -y pkg` (the name was taken from the launcher). A scoped
  // package name is not executable, e.g. `/mcp-add files @scope/server`.
  if ((rest[0] as string).startsWith("-") || (rest[0] as string).startsWith("@")) return null;
  return {
    name,
    config: {
      type: "stdio",
      command: rest[0] as string,
      args: rest.slice(1),
      ...(Object.keys(env).length > 0 ? { env } : {}),
    },
  };
}

export const MCP_EXAMPLES =
  "Examples:\n" +
  "/mcp-add file-mcp npx -y @modelcontextprotocol/server-filesystem /abs/path/one /abs/path/two\n" +
  "/mcp-add github npx -y @modelcontextprotocol/server-github --env GITHUB_PERSONAL_ACCESS_TOKEN=ghp_xxx\n" +
  "/mcp-add figma http://127.0.0.1:3845/mcp\n" +
  "/mcp-add notes node /absolute/path/build/index.js";

const MCP_USAGE =
  "/mcp-add <name> <url>          connect an HTTP MCP server (add --header KEY=VALUE)\n" +
  "/mcp-add <name> <command> [args…]  install/run a stdio MCP server\n" +
  "                               add --env KEY=VALUE to set an env var\n" +
  "/mcp-remove <name>             disconnect and remove\n" +
  "/mcp-auth <name>               reconnect and re-check auth\n" +
  "/mcp-tools [name]              list tools and their arguments\n" +
  "/mcp-stats                     show calls, success rate and p50 latency\n\n" +
  MCP_EXAMPLES;

const Commands: Command<CommandContext>[] = [
  // Session
  {
    title: "New",
    value: "/new",
    description: "Create new session",
    category: "session",
    action: (ctx: CommandContext) => {
      ctx?.toast?.show("New Session!");
      void ctx?.newSession();
      ctx?.clearInputBar();
    },
  },
  {
    title: "Resume",
    value: "/resume",
    description: "Resume a previous session",
    category: "session",
    action: (ctx: CommandContext) => {
      ctx?.toggleSessionPicker();
      ctx?.clearInputBar();
    },
  },
  {
    title: "Clear",
    value: "/clear",
    description: "Clear current conversation context",
    category: "session",
    action: (ctx: CommandContext) => {
      ctx?.clearContext();
      ctx?.clearInputBar();
    },
  },
  {
    title: "Undo",
    value: "/undo",
    description: "Remove the last message and revert the files it changed",
    category: "session",
    action: (ctx: CommandContext) => {
      ctx.clearInputBar();
      const result = ctx.undoLastTurn();
      if (!result.ok) {
        ctx.toast?.show(result.message, "error");
        return;
      }
      // OpenCode puts the removed prompt back in the composer so it can be
      // edited and resent instead of retyped.
      if (result.prompt) textareaInputRef.current?.setText(result.prompt);
      ctx.toast?.show(result.message, "success");
    },
  },
  {
    title: "Redo",
    value: "/redo",
    description: "Restore the message and files removed by /undo",
    category: "session",
    action: (ctx: CommandContext) => {
      ctx.clearInputBar();
      const result = ctx.redoLastTurn();
      ctx.toast?.show(result.message, result.ok ? "success" : "error");
    },
  },
  {
    title: "Compact",
    value: "/compact",
    description: "Compact session context into a structured handoff summary",
    category: "session",
    aliases: ["/compaction"],
    action: (ctx: CommandContext) => {
      ctx.clearInputBar();
      const result = ctx.requestCompaction();
      if (result.ok) {
        ctx.navig("/new-session", { replace: true });
      }
      ctx.toast?.show(result.message, result.ok ? "success" : "error");
    },
  },
  /*
  {
    title: "Export",
    value: "/export",
    description: "Export session transcript to file",
    category: "session",
    action: () => {},
  },
  */
  {
    title: "Models",
    value: "/models",
    description: "Switch the active model",
    category: "agent",
    action: (ctx: CommandContext) => {
      ctx?.dialog?.setDialog({
        title: `Select From Cencori ${ctx.activeProviders > 0 ? `+${ctx.activeProviders} other provider` : ""} ${ctx?.models?.length ?? 0} Models`,
        children: (
          <ScrollablePicker
            models={ctx.models ?? []}
            searchPlaceHolder="Search Model..."
            type="models"
          />
        ),
      });
      ctx?.clearInputBar();
    },
  },
  {
    title: "Effort",
    value: "/effort",
    description: "Set the provider's reasoning effort (local reflection is always deep)",
    category: "agent",
    action: (ctx: CommandContext) => {
      ctx.clearInputBar();
      const wanted = ctx.args.trim();
      if (!wanted) {
        // A dialog is guaranteed to be visible from Home; the transcript post is
        // the fallback for tests and for callers without a dialog provider.
        const body = effortHelp(ctx.effort);
        if (ctx.dialog) {
          ctx.dialog.setDialog({ title: "Effort", type: "text", children: body });
        } else {
          postCommandResult(ctx, "Effort", body);
        }
        return;
      }
      const effort = parseEffort(wanted);
      if (!effort) {
        ctx.toast?.show(
          `Unknown effort "${wanted}". Use low, medium, high, max or ultra.`,
          "error",
        );
        return;
      }
      ctx.setEffort(effort);
      ctx.toast?.show(`Effort set to ${effort}`, "success");
    },
  },
  {
    title: "Configure Providers",
    value: "/config",
    description: "Configure a model a provider",
    category: "agent",
    action: (ctx: CommandContext) => {
      ctx?.dialog?.setDialog({
        title: `Select From ${ctx.providers.length} Model Providers`,
        children: (
          <ScrollablePicker
            models={ctx.providers ?? []}
            searchPlaceHolder="Search Model Provider..."
            type="providers"
          />
        ),
      });
      ctx?.clearInputBar();
    },
  },
  {
    title: "Stash",
    value: "/stash",
    description: "Create skill stashes and load a stashed skill into the agent",
    category: "context",
    action: async (ctx: CommandContext) => {
      const command = parseStashArgs(ctx.args);
      ctx.clearInputBar();

      if (command.kind === "open") {
        ctx.dialog?.setDialog({
          title: "Stash skills",
          children: <StashPicker />,
        });
        return;
      }

      if (command.kind === "help" || command.kind === "invalid") {
        if (command.kind === "invalid") ctx.toast?.show(command.error, "error");
        postCommandResult(ctx, "Stash", STASH_HELP);
        return;
      }

      if (command.kind === "clear") {
        orchestrator.clearLoadedSkills();
        ctx.toast?.show("Unloaded every stashed skill", "success");
        return;
      }

      if (command.kind === "auto") {
        const store = await loadStashStore();
        if (command.enabled === null) {
          postCommandResult(
            ctx,
            "Stash discovery",
            store.autoLoad
              ? "Automatic skill discovery is on. The agent sees saved skill names and loads one only when it needs it."
              : "Automatic skill discovery is off. Saved skills stay hidden until /stash auto on or /stash load.",
          );
          return;
        }
        try {
          await saveStashStore(setAutoLoad(store, command.enabled));
        } catch (error) {
          ctx.toast?.show(
            `Could not save stashes: ${error instanceof Error ? error.message : String(error)}`,
            "error",
          );
          return;
        }
        ctx.toast?.show(
          command.enabled ? "Automatic skill discovery on" : "Automatic skill discovery off",
          "success",
        );
        return;
      }

      const store = await loadStashStore();
      const persist = async (next: typeof store): Promise<boolean> => {
        try {
          await saveStashStore(next);
          return true;
        } catch (error) {
          ctx.toast?.show(
            `Could not save stashes: ${error instanceof Error ? error.message : String(error)}`,
            "error",
          );
          return false;
        }
      };

      if (command.kind === "new") {
        const result = createStash(store, command.name);
        if (!result.ok) {
          ctx.toast?.show(result.error, "error");
          return;
        }
        if (!(await persist(result.store))) return;
        ctx.toast?.show(`Created stash "${result.stash.name}"`, "success");
        return;
      }

      if (command.kind === "add") {
        const file = skillFromFile(command.file);
        if (!file.ok) {
          ctx.toast?.show(file.error, "error");
          return;
        }
        const result = addSkillToStash(store, command.stash, {
          name: file.skill.name,
          content: file.skill.content,
          source: file.skill.file,
          description: file.skill.description,
          triggers: file.skill.triggers,
          auto: file.skill.auto,
        });
        if (!result.ok) {
          ctx.toast?.show(result.error, "error");
          return;
        }
        if (!(await persist(result.store))) return;
        ctx.toast?.show(`Added "${file.skill.name}" to "${result.stash.name}"`, "success");
        return;
      }

      if (command.kind === "load") {
        const stash = findStash(store, command.stash);
        if (!stash) {
          ctx.toast?.show(`No stash named "${command.stash}"`, "error");
          return;
        }
        const skill = stash.skills.find(
          (entry) => entry.name.toLowerCase() === command.skill.trim().toLowerCase(),
        );
        if (!skill) {
          ctx.toast?.show(`No skill named "${command.skill}" in "${stash.name}"`, "error");
          return;
        }
        orchestrator.addLoadedSkill(skill.name, skill.content);
        ctx.toast?.show(`Loaded "${skill.name}" into the agent context`, "success");
        return;
      }

      const lines = store.stashes.map((entry) => {
        const skills = entry.skills
          .map((skill) => {
            const detail = skill.description ? ` — ${skill.description}` : "";
            const triggers = skill.triggers?.length
              ? ` [triggers: ${skill.triggers.join(", ")}]`
              : "";
            const manual = skill.auto === false ? " (manual only)" : "";
            return `  - ${skill.name}${detail}${triggers}${manual}`;
          })
          .join("\n");
        return `${entry.name}${skills ? `\n${skills}` : "\n  (no skills)"}`;
      });
      const state = store.autoLoad
        ? "Automatic discovery: on (the agent sees names and loads one only when needed)."
        : "Automatic discovery: off (use /stash auto on to re-enable).";
      postCommandResult(
        ctx,
        "Stashes",
        `${state}\n\n${
          lines.length > 0 ? lines.join("\n\n") : "No stashes yet. Run /stash to create one."
        }`,
      );
    },
  },
  {
    title: "Stash Info",
    value: "/stash-info",
    description: "Show every way to interact with /stash and how discovery works",
    category: "context",
    action: (ctx: CommandContext) => {
      postCommandResult(ctx, "Stash guide", STASH_INFO);
    },
  },
  /*
  {
    title: "Agents",
    value: "/agents",
    description: "List and manage sub-agents",
    category: "agent",
    action: () => {},
  },
  {
    title: "Spawn",
    value: "/spawn",
    description: "Spawn a sub-agent for a delegated task",
    category: "agent",
    action: () => {},
  },

  */

  // MCP
  {
    title: "mcp",
    value: "/mcp",
    description: "List configured MCP servers and their status",
    category: "mcp",
    action: withMcpFeedback(async (ctx) => {
      const statuses = await mcpServerStatuses();
      if (statuses.length === 0) {
        postCommandResult(
          ctx,
          "MCP servers",
          `No servers configured.\n\n${MCP_USAGE}\n\nConfig: ${resolveMcpConfigPath()}`,
        );
        return;
      }
      postCommandResult(
        ctx,
        `MCP servers (${statuses.length})`,
        `${statuses.map(formatMcpStatus).join("\n")}\n\nConfig: ${resolveMcpConfigPath()}\n\n${MCP_EXAMPLES}`,
      );
    }),
  },
  {
    title: "mcp add",
    value: "/mcp-add",
    description: "Add and connect a new MCP server",
    category: "mcp",
    aliases: ["/mcp:add"],
    action: withMcpFeedback(async (ctx) => {
      const parsed = parseMcpAdd(ctx.args);
      if (!parsed) {
        postCommandResult(
          ctx,
          "MCP add",
          "Missing server name or command. The name comes first, then the executable or URL.\n\n" +
            `${MCP_USAGE}`,
        );
        return;
      }
      addMcpServer(parsed.name, parsed.config);
      try {
        const tools = await listMcpTools(parsed.name, parsed.config);
        postCommandResult(
          ctx,
          `MCP server "${parsed.name}" connected`,
          `${tools.length} tool${tools.length === 1 ? "" : "s"}: ${tools.map((tool) => tool.name).join(", ") || "(none)"}\n\n${MCP_EXAMPLES}`,
        );
      } catch {
        postCommandResult(
          ctx,
          `MCP server "${parsed.name}" disconnected`,
          `Use /mcp-auth ${parsed.name} to reconnect.\n\n${MCP_EXAMPLES}`,
        );
      }
    }),
  },
  {
    title: "mcp remove",
    value: "/mcp-remove",
    description: "Disconnect and remove an MCP server",
    category: "mcp",
    aliases: ["/mcp:remove"],
    action: withMcpFeedback(async (ctx) => {
      const name = ctx.args.trim().split(/\s+/)[0] ?? "";
      if (!name) {
        postCommandResult(ctx, "MCP remove", `Usage: /mcp-remove <name>\n\n${MCP_USAGE}`);
        return;
      }
      const removed = await removeMcpServer(name);
      postCommandResult(
        ctx,
        removed ? `Removed MCP server "${name}"` : `No MCP server named "${name}"`,
        removed ? "The config entry and cached connection are gone." : MCP_USAGE,
      );
    }),
  },
  {
    title: "mcp auth",
    value: "/mcp-auth",
    description: "Re-authenticate an MCP server connection",
    category: "mcp",
    aliases: ["/mcp:auth"],
    action: withMcpFeedback(async (ctx) => {
      const name = ctx.args.trim().split(/\s+/)[0] ?? "";
      if (!name) {
        postCommandResult(ctx, "MCP auth", `Usage: /mcp-auth <name>\n\n${MCP_USAGE}`);
        return;
      }
      const config = loadMcpConfig().mcpServers[name];
      if (!config) {
        postCommandResult(ctx, `No MCP server named "${name}"`, MCP_USAGE);
        return;
      }
      await resetMcpConnection(name, true);
      try {
        const tools = await listMcpTools(name, config);
        postCommandResult(
          ctx,
          `MCP server "${name}" reconnected`,
          `${tools.length} tool${tools.length === 1 ? "" : "s"} available.`,
        );
      } catch {
        postCommandResult(
          ctx,
          `MCP server "${name}" disconnected`,
          `Use /mcp-auth ${name} to reconnect once the server is running.`,
        );
      }
    }),
  },
  {
    title: "mcp tools",
    value: "/mcp-tools",
    description: "List tools exposed by connected MCP servers",
    category: "mcp",
    aliases: ["/mcp:tools", "/mcp tools"],
    action: withMcpFeedback(async (ctx) => {
      const wanted = ctx.args.trim().split(/\s+/)[0] ?? "";
      const config = loadMcpConfig();
      const names = wanted ? [wanted] : Object.keys(config.mcpServers);
      if (names.length === 0) {
        postCommandResult(ctx, "MCP tools", `No servers configured.\n\n${MCP_USAGE}`);
        return;
      }
      const lines: string[] = [];
      for (const name of names) {
        const entry = config.mcpServers[name];
        if (!entry) {
          lines.push(`${name}: no such server`);
          continue;
        }
        try {
          const tools = await listMcpTools(name, entry);
          lines.push(`# ${name}`);
          for (const tool of tools) {
            const args = describeInputSchema(tool.inputSchema);
            lines.push(
              `- ${tool.name}${args ? ` (${args})` : ""}${tool.description ? ` — ${tool.description}` : ""}`,
            );
          }
        } catch {
          lines.push(`# ${name} · ${mcpDisconnected(name)}`);
        }
      }
      postCommandResult(ctx, "MCP tools", lines.join("\n"));
    }),
  },
  {
    title: "mcp stats",
    value: "/mcp-stats",
    description: "Show MCP call counts, success rate and latency",
    category: "mcp",
    aliases: ["/mcp:stats", "/mcp stats"],
    action: withMcpFeedback(async (ctx) => {
      postCommandResult(ctx, "MCP stats", formatMcpStats());
    }),
  },

  // Context / memory
  {
    title: "Init",
    value: "/init",
    description: "Scan project and generate an agent context file",
    category: "context",
    action: async (ctx: CommandContext) => {
      ctx?.clearInputBar();
      ctx?.mutateSessionMessages({
        type: "user",
        msg: "Scan this project and generate a TENSOR.md file with concrete, project-specific context (overview, key files, commands, conventions, and gotchas). Read the codebase first; do not guess.",
        model: ctx?.activeModel?.id,
        id: ctx?.sessionMessages.length + 1,
      });
      ctx?.navig("/new-session", { replace: true });
    },
  },
  {
    title: "Login",
    value: "/login",
    description: "Sign in to Tensor to use the models on your plan",
    category: "meta",
    action: async (ctx: CommandContext) => {
      ctx?.clearInputBar();
      ctx.openLogin("signin");
    },
  },
  {
    title: "Lsp Servers",
    value: "/lsp-servers",
    description: "View detected and currently running lsp servers on your machine",
    category: "meta",
    action: async (ctx: CommandContext) => {
      ctx?.clearInputBar();
      ctx.toggleLspPicker();
    },
  },
  {
    title: "Signup",
    value: "/signup",
    description: "Create a Tensor account",
    category: "meta",
    action: async (ctx: CommandContext) => {
      ctx?.clearInputBar();
      ctx.openLogin("signup");
    },
  },
  {
    title: "Logout",
    value: "/logout",
    description: "Sign out of Tensor",
    category: "meta",
    action: async (ctx: CommandContext) => {
      ctx?.clearInputBar();
      await signOut();
      ctx?.toast?.show("Signed out of Tensor", "notification");
      await ctx?.refreshModels();
    },
  },
  {
    title: "Help",
    value: "/help",
    description: "Show keyboard shortcuts and quick actions",
    category: "meta",
    aliases: ["/shortcuts", "/?"],
    action: (ctx: CommandContext) => {
      ctx.clearInputBar();
      ctx.openHelp();
    },
  },
  {
    title: "Usage",
    value: "/usage",
    description: "Your Tensor usage and account details",
    category: "context",
    action: (ctx: CommandContext) => {
      ctx.toggleUsagePicker();
      ctx?.clearInputBar();
    },
  },
  {
    title: "Agent Skills",
    value: "/agents-skills",
    description: "List and manage reusable agent skill personas (formerly /agents)",
    category: "context",
    aliases: ["/agents"],
    action: (ctx: CommandContext) => {
      ctx.toggleAgentPicker();
      ctx?.clearInputBar();
    },
  },
  {
    title: "Toggle Session Fanout",
    value: "/toggle-session-fanout",
    description: "Enable or disable fan-out child sessions/sidebar",
    category: "meta",
    action: (ctx: CommandContext) => {
      const enabled = toggleSessionFanout();
      ctx.clearInputBar();
      ctx?.toast?.show(enabled ? "Session fan-out enabled" : "Session fan-out disabled", "notification");
    },
  } /*
  {
    title: "Skills",
    value: "/skills",
    description: "Pick from your skills stash to load into your agent.",
    category: "context",
    action: () => {},
  },
  {
    title: "Memory",
    value: "/memory",
    description: "View or edit persistent agent memory",
    category: "context",
    action: () => {},
  },

  // Tools / permissions
  {
    title: "Permissions",
    value: "/permissions",
    description: "Manage tool and file access permissions",
    category: "tools",
    action: () => {},
  },
  */,
  {
    title: "Permissions",
    value: "/permissions",
    description: "View and manage saved terminal/command permission rules",
    category: "tools",
    action: (ctx: CommandContext) => {
      ctx.togglePermissionViewer();
      ctx?.clearInputBar();
    },
  },
  {
    title: "Themes",
    value: "/themes",
    description: "List all themes available",
    category: "tools",
    action: (ctx: CommandContext) => {
      ctx.togglePicker();
      ctx?.clearInputBar();
    },
  },
  {
    title: "Minimalist",
    value: "/minimalist",

    description: "Toggle a transparent, distraction-free layout",
    category: "tools",
    action: (ctx: CommandContext) => {
      ctx?.toggleMinimalist();
      ctx?.toast?.show(
        ctx?.isMinimalist ? "Minimalist mode off" : "Minimalist mode on",
        "notification",
      );
      ctx?.clearInputBar();
    },
  },
  /*
  {
    title: "Tools",
    value: "/tools",
    description: "List all available tools and their scopes",
    category: "tools",
    action: () => {},
  },
  */
  {
    title: "Provider",
    value: "/providers",
    description: "List all available ai models providers",
    category: "tools",
    action: (ctx: CommandContext) => {
      ctx.toggleProviderPicker();
      ctx?.clearInputBar();
    },
  },
  /*
  {
    title: "Sandbox",
    value: "/sandbox",
    description: "Toggle sandboxed execution mode",
    category: "tools",
    action: () => {},
  },

  // Git / VCS
  {
    title: "Diff",
    value: "/diff",
    description: "Show pending changes made by the agent",
    category: "vcs",
    action: () => {},
  },
  {
    title: "Review",
    value: "/review",
    description: "Review agent-generated changes before applying",
    category: "vcs",
    action: () => {},
  },
  {
    title: "PR",
    value: "/pr",
    description: "Open a pull request for the current branch",
    category: "vcs",
    action: () => {},
  },

  // Meta / utility
  {
    title: "Cost",
    value: "/cost",
    description: "Show token usage and cost for this session",
    category: "meta",
    action: () => {},
  },

  {
    title: "Doctor",
    value: "/doctor",
    description: "Run diagnostics on the harness setup",
    category: "meta",
    action: () => {},
  },

  {
    title: "Help",
    value: "/help",
    description: "Show available commands",
    category: "meta",
    action: () => {},
  },
  {
    title: "Bug",
    value: "/bug",
    description: "Report a bug to the maintainers",
    category: "meta",
    action: () => {},
  },
  */
];
export const getFilteredCommands = (targetCmd: string) => {
  const raw = targetCmd.toLowerCase().trim();
  // A command with arguments ("/mcp-add http://…") still has to match its
  // command; compare the first token, but prefer an exact full-value match so
  // hyphenated commands may still be selected in full.
  const exact = Commands.filter((cmd) =>
    [cmd.value, ...(cmd.aliases ?? [])].some((value) => value.toLowerCase() === raw),
  );
  if (exact.length > 0) return exact;

  const first = raw.split(/\s+/)[0] ?? "";
  const filteredCMDS = Commands.filter((cmd) =>
    [cmd.value, ...(cmd.aliases ?? [])].some((value) => value.toLowerCase().startsWith(first)),
  );
  return filteredCMDS.length > 0 ? filteredCMDS : Commands;
};

export default Commands;
