/**
 * Minimal ACP agent fixture used by `acp.test.ts`.
 *
 * It implements just enough of the protocol to exercise Tensor's text backend:
 * initialize, session/new, config selection, a permission request, streamed
 * message chunks, session/close and session/delete.
 *
 * Set `FAKE_ACP_NO_DELETE=1` to omit the `session/delete` capability, and
 * `FAKE_ACP_DELETE_LOG` to record close/delete calls in a file.
 */

import { appendFileSync } from "node:fs";

type JsonRpcRequest = {
  jsonrpc: "2.0";
  id: number | string;
  method: string;
  params?: unknown;
};

type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: number | string;
  result?: unknown;
  error?: { code: number; message: string };
};

let buffer = "";
const sessions = new Map<string, { promptId: number | string }>();
const canDelete = process.env.FAKE_ACP_NO_DELETE !== "1";
const deleteLog = process.env.FAKE_ACP_DELETE_LOG;
const mode = process.env.FAKE_ACP_MODE ?? "default";

const logSessionLifecycle = (entry: string): void => {
  if (!deleteLog) return;
  try {
    appendFileSync(deleteLog, `${entry}\n`);
  } catch {
    // Logging is a test convenience; never fail the protocol because of it.
  }
};

const write = (message: unknown): void => {
  process.stdout.write(`${JSON.stringify(message)}\n`);
};

const respond = (id: number | string, result: unknown): void => {
  write({ jsonrpc: "2.0", id, result });
};

const update = (sessionId: string, payload: unknown): void => {
  write({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId, update: payload },
  });
};

const handle = (message: JsonRpcRequest): void => {
  switch (message.method) {
    case "initialize":
      respond(message.id, {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: false,
          sessionCapabilities: {
            close: {},
            ...(canDelete ? { delete: {} } : {}),
          },
        },
        agentInfo: { name: "Fake Antigravity ACP", version: "0.0.0" },
        authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
      });
      return;

    case "session/new": {
      const params = (message.params ?? {}) as { mcpServers?: Array<{ name?: string }> };
      const mcpServers = Array.isArray(params.mcpServers) ? params.mcpServers : [];
      const hasTensorLsp = mcpServers.some((srv) => srv?.name === "tensor-lsp");
      if (mode === "reject-tensor-lsp" && hasTensorLsp) {
        write({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "tensor-lsp not supported" } });
        return;
      }
      if (mode === "reject-mcp-any" && mcpServers.length > 0) {
        write({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "MCP servers not supported" } });
        return;
      }
      const sessionId = "fake-session";
      sessions.set(sessionId, { promptId: -1 });
      respond(message.id, {
        sessionId,
        models: {
          availableModels: [
            { modelId: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)" },
            { modelId: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
          ],
          currentModelId: "gemini-3.8-flash-high",
        },
        modes: {
          currentModeId: "default",
          availableModes: [{ id: "default", name: "Default" }],
        },
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "gemini-3.8-flash",
            options: [{ value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" }],
          },
        ],
      });
      return;
    }

    case "session/set_config_option":
      respond(message.id, { configOptions: [] });
      return;

    case "session/prompt": {
      const params = message.params as {
        sessionId?: string;
        prompt?: Array<{ type?: string; text?: string }>;
      };
      const sessionId = params.sessionId ?? "fake-session";
      const session = sessions.get(sessionId);
      if (!session) {
        respond(message.id, { stopReason: "refusal" });
        return;
      }
      session.promptId = message.id;

      const text = (params.prompt ?? [])
        .map((part) => (part.type === "text" ? (part.text ?? "") : ""))
        .join(" ");

      // Emulate the live server: report exhausted usage as message text and
      // never settle the prompt, so the client must stop on the notice itself.
      if (text.includes("quota-exhausted")) {
        update(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 150h0m0s.\n",
          },
        });
        return;
      }

      // First a read-only tool, which the client should allow, then a command,
      // which it must reject.
      write({
        jsonrpc: "2.0",
        id: "perm-read",
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: { toolCallId: "tool-1", title: "Read a file", kind: "read" },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "reject", name: "Reject", kind: "reject_once" },
          ],
        },
      });
      return;
    }

    case "session/close": {
      const params = message.params as { sessionId?: string };
      logSessionLifecycle(`close:${params.sessionId ?? "fake-session"}`);
      respond(message.id, {});
      return;
    }

    case "session/delete": {
      const params = message.params as { sessionId?: string };
      logSessionLifecycle(`delete:${params.sessionId ?? "fake-session"}`);
      respond(message.id, {});
      return;
    }

    case "session/cancel":
      return;

    default:
      respond(message.id, {});
  }
};

const handlePermission = (message: JsonRpcResponse): void => {
  const result = message.result as
    | { outcome?: { outcome?: string; optionId?: string } }
    | undefined;
  const outcome = result?.outcome;
  const sessionId = "fake-session";
  const session = sessions.get(sessionId);
  if (!session) return;

  const selected = (optionId: string): boolean =>
    outcome?.outcome === "selected" && outcome.optionId === optionId;

  if (message.id === "perm-read") {
    if (!selected("allow")) {
      respond(session.promptId, { stopReason: "cancelled" });
      return;
    }
    // The read was allowed; now ask for something the client must refuse.
    write({
      jsonrpc: "2.0",
      id: "perm-exec",
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall: { toolCallId: "tool-2", title: "Run a command", kind: "execute" },
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      },
    });
    return;
  }

  if (message.id === "perm-exec" && selected("reject")) {
    update(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Hello" },
    });
    update(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: " world" },
    });
    respond(session.promptId, { stopReason: "end_turn" });
    return;
  }

  respond(session.promptId, { stopReason: "cancelled" });
};

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let newline = buffer.indexOf("\n");
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line) {
      try {
        const message = JSON.parse(line) as JsonRpcRequest | JsonRpcResponse;
        if ("method" in message) handle(message);
        else handlePermission(message);
      } catch {
        // Ignore malformed lines; the real server would too.
      }
    }
    newline = buffer.indexOf("\n");
  }
});
