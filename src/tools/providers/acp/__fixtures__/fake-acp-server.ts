/**
 * Minimal ACP agent fixture for the generic subscription backend.
 *
 * Modes:
 *   - default: models are advertised via `models.availableModels`
 *   - `config`: models are advertised only via the `model` config option
 *   - `auth-required`: `session/new` fails with an auth error
 *   - `require-set-model`: prompts are refused unless `session/set_model` ran
 *   - `echo-prompt`: the reply is the prompt text prefixed with the number of
 *     sessions created so far, so tests can see what the adapter received
 *   - `no-delete`: `session/delete` is not advertised, so the client must fall
 *     back to `session/close`
 *
 * Set `FAKE_ACP_DELETE_LOG` to a file path to record session close/delete calls.
 */

import { appendFileSync } from "node:fs";

type JsonRpcRequest = {
  jsonrpc: "2.0";
  id: number | string;
  method: string;
  params?: unknown;
};

let buffer = "";
let modelSelected = false;
let sessionCount = 0;
const sessions = new Map<string, { promptId: number | string }>();
const mode = process.env.FAKE_ACP_MODE ?? "models";
const deleteLog = process.env.FAKE_ACP_DELETE_LOG;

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
            ...(mode === "no-delete" ? {} : { delete: {} }),
          },
        },
        agentInfo: { name: "Fake Subscription ACP", version: "0.0.0" },
        authMethods: [{ id: "chat-gpt", name: "ChatGPT" }],
      });
      return;

    case "session/new": {
      if (mode === "auth-required") {
        write({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32000, message: "Authentication required" },
        });
        return;
      }
      const params = (message.params ?? {}) as { mcpServers?: Array<{ name?: string }> };
      const mcpServers = Array.isArray(params.mcpServers) ? params.mcpServers : [];
      const hasTensorLsp = mcpServers.some((s) => s?.name === "tensor-lsp");
      if (mode === "reject-mcp-any" && mcpServers.length > 0) {
        write({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "MCP servers not supported" } });
        return;
      }
      if (mode === "reject-tensor-lsp" && hasTensorLsp) {
        write({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "tensor-lsp not supported" } });
        return;
      }
      const sessionId = "fake-session";
      sessionCount++;
      sessions.set(sessionId, { promptId: -1 });
      modelSelected = false;
      const models = {
        availableModels: [
          { modelId: "gpt-test[high]", name: "GPT Test High" },
          { modelId: "gpt-test[low]", name: "GPT Test Low" },
        ],
        currentModelId: "gpt-test[high]",
      };
      const configOptions = [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "gpt-test[high]",
          options: [
            { value: "gpt-test[high]", name: "GPT Test High" },
            { value: "gpt-test[low]", name: "GPT Test Low" },
          ],
        },
      ];
      respond(message.id, {
        sessionId,
        ...(mode === "config" ? {} : { models }),
        configOptions,
      });
      return;
    }

    case "session/set_config_option":
      respond(message.id, { configOptions: [] });
      return;

    case "session/set_model":
      modelSelected = true;
      respond(message.id, {});
      return;

    case "session/prompt": {
      const params = message.params as {
        sessionId?: string;
        prompt?: Array<{ type?: string; text?: string }>;
      };
      const sessionId = params.sessionId ?? "fake-session";
      const session = sessions.get(sessionId);
      if (!session || (mode === "require-set-model" && !modelSelected)) {
        respond(message.id, { stopReason: "refusal" });
        return;
      }
      session.promptId = message.id;
      if (mode === "echo-prompt") {
        const text = (params.prompt ?? []).map((part) => part.text ?? "").join("");
        update(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `sessions=${sessionCount}\n${text}` },
        });
        respond(message.id, { stopReason: "end_turn" });
        return;
      }
      update(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Hello" },
      });
      update(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: " world" },
      });
      respond(message.id, { stopReason: "end_turn" });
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

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let newline = buffer.indexOf("\n");
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line) {
      try {
        const message = JSON.parse(line) as JsonRpcRequest;
        if ("method" in message) handle(message);
      } catch {
        // Ignore malformed lines; the real server would too.
      }
    }
    newline = buffer.indexOf("\n");
  }
});
