import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadMcpConfig, saveMcpConfig, setMcpClientFactoryForTest } from "../../tools/mcp";
import { textareaInputRef } from "../InputBar/promptRef";
import Commands, {
  type CommandContext,
  getFilteredCommands,
  MCP_EXAMPLES,
  parseMcpAdd,
} from "./commands";

const dirs: string[] = [];

afterEach(() => {
  setMcpClientFactoryForTest(null);
  delete process.env.TENSOR_MCP_CONFIG;
  textareaInputRef.current = null;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("command menu filtering", () => {
  test("an exact hyphenated command is preferred", () => {
    expect(getFilteredCommands("/mcp-tools").map((cmd) => cmd.value)).toEqual(["/mcp-tools"]);
  });

  test("arguments still resolve their command", () => {
    expect(
      getFilteredCommands("/mcp-add http://127.0.0.1:3845/mcp").map((cmd) => cmd.value),
    ).toContain("/mcp-add");
    expect(getFilteredCommands("/mcp-remove figma").map((cmd) => cmd.value)).toContain(
      "/mcp-remove",
    );
  });

  test("a partial prefix lists every MCP command", () => {
    const values = getFilteredCommands("/mc").map((cmd) => cmd.value);
    expect(values).toContain("/mcp");
    expect(values).toContain("/mcp-add");
    expect(values).toContain("/mcp-tools");
  });

  test("the old spaced form still resolves to /mcp-tools", () => {
    expect(getFilteredCommands("/mcp tools").map((cmd) => cmd.value)).toEqual(["/mcp-tools"]);
  });
});

describe("/effort command", () => {
  const command = () => {
    const found = Commands.find((entry) => entry.value === "/effort");
    if (!found) throw new Error("missing /effort command");
    return found;
  };

  const withToast = (ctx: CommandContext, events: string[]): CommandContext => ({
    ...ctx,
    toast: {
      show: (message: string | null) => events.push(`toast:${message ?? ""}`),
    } as CommandContext["toast"],
  });

  test("sets a valid level and confirms it", () => {
    const events: string[] = [];
    command().action(withToast(makeCtx("high", events), events));
    expect(events).toEqual(["clear", "effort:high", "toast:Effort set to high"]);
  });

  test("accepts max", () => {
    const events: string[] = [];
    command().action(withToast(makeCtx("max", events), events));
    expect(events).toEqual(["clear", "effort:max", "toast:Effort set to max"]);
  });

  test("accepts ultra", () => {
    const events: string[] = [];
    command().action(withToast(makeCtx("ultra", events), events));
    expect(events).toEqual(["clear", "effort:ultra", "toast:Effort set to ultra"]);
  });

  test("rejects an unknown level without changing the setting", () => {
    const events: string[] = [];
    command().action(withToast(makeCtx("minimal", events), events));
    expect(events).toEqual([
      "clear",
      'toast:Unknown effort "minimal". Use low, medium, high, max or ultra.',
    ]);
  });

  test("with no argument shows the current level and the options", () => {
    const posted: string[] = [];
    command().action(makeCtx("", [], posted));
    expect(posted[0]).toContain("Current effort: medium");
    expect(posted[0]).toContain("/effort low | medium | high | max | ultra");
  });

  test("with no argument prefers the dialog when one is available", () => {
    const dialogs: string[] = [];
    const ctx = {
      ...makeCtx("", []),
      dialog: {
        setDialog: (payload: { children?: unknown }) => dialogs.push(String(payload.children)),
      } as unknown as CommandContext["dialog"],
    };
    command().action(ctx);
    expect(dialogs[0]).toContain("Current effort: medium");
  });
});

describe("MCP help", () => {
  test("lists the copy-paste examples", () => {
    expect(MCP_EXAMPLES).toContain(
      "/mcp-add file-mcp npx -y @modelcontextprotocol/server-filesystem /abs/path/one /abs/path/two",
    );
    expect(MCP_EXAMPLES).toContain(
      "/mcp-add github npx -y @modelcontextprotocol/server-github --env GITHUB_PERSONAL_ACCESS_TOKEN=ghp_xxx",
    );
    expect(MCP_EXAMPLES).toContain("/mcp-add figma http://127.0.0.1:3845/mcp");
    expect(MCP_EXAMPLES).toContain("/mcp-add notes node /absolute/path/build/index.js");
  });
});

describe("parseMcpAdd", () => {
  test("parses a stdio command and its arguments", () => {
    expect(parseMcpAdd("paystack npx -y @paystack/mcp-server --api-key sk_test_x")).toEqual({
      name: "paystack",
      config: {
        type: "stdio",
        command: "npx",
        args: ["-y", "@paystack/mcp-server", "--api-key", "sk_test_x"],
      },
    });
  });

  test("pulls --env out of the arguments", () => {
    expect(
      parseMcpAdd("paystack npx -y @paystack/mcp-server --env PAYSTACK_TEST_SECRET_KEY=sk_test_x"),
    ).toEqual({
      name: "paystack",
      config: {
        type: "stdio",
        command: "npx",
        args: ["-y", "@paystack/mcp-server"],
        env: { PAYSTACK_TEST_SECRET_KEY: "sk_test_x" },
      },
    });
  });

  test("parses HTTP shorthand and flags", () => {
    expect(parseMcpAdd("figma http://127.0.0.1:3845/mcp")).toEqual({
      name: "figma",
      config: { type: "http", url: "http://127.0.0.1:3845/mcp" },
    });
    expect(parseMcpAdd("figma --url http://127.0.0.1:3845/mcp")).toEqual({
      name: "figma",
      config: { type: "http", url: "http://127.0.0.1:3845/mcp" },
    });
  });

  test("parses static HTTP headers", () => {
    expect(
      parseMcpAdd(
        'internal https://mcp.example.com/mcp --header "Authorization=Bearer abc" --header X-Team=platform',
      ),
    ).toEqual({
      name: "internal",
      config: {
        type: "http",
        url: "https://mcp.example.com/mcp",
        headers: { Authorization: "Bearer abc", "X-Team": "platform" },
      },
    });
  });

  test("keeps quoted paths with spaces in one argument", () => {
    expect(
      parseMcpAdd(
        'files npx -y @modelcontextprotocol/server-filesystem "/Users/me/My Documents" /Users/me/Projects',
      ),
    ).toEqual({
      name: "files",
      config: {
        type: "stdio",
        command: "npx",
        args: [
          "-y",
          "@modelcontextprotocol/server-filesystem",
          "/Users/me/My Documents",
          "/Users/me/Projects",
        ],
      },
    });
  });

  test("rejects an unbalanced quote", () => {
    expect(parseMcpAdd('files npx -y pkg "/Users/me/My Documents')).toBeNull();
  });

  test("rejects a launcher used as the server name", () => {
    expect(parseMcpAdd("bunx -y @modelcontextprotocol/server-everything")).toBeNull();
  });

  test("rejects a package name without a launcher", () => {
    expect(parseMcpAdd("files @modelcontextprotocol/server-filesystem /tmp")).toBeNull();
  });

  test("rejects incomplete input", () => {
    expect(parseMcpAdd("paystack")).toBeNull();
    expect(parseMcpAdd("paystack npx --env MISSING_EQUALS")).toBeNull();
  });
});

function makeCtx(args: string, events: string[] = [], posted: string[] = []): CommandContext {
  return {
    args,
    clearInputBar: () => events.push("clear"),
    setThinking: (state: boolean) => events.push(`thinking:${state}`),
    toast: null,
    dialog: null,
    activeModel: null,
    activeProviders: 0,
    models: [],
    providers: [],
    clearContext: () => {},
    toggleAgentPicker: () => {},
    toggleSessionPicker: () => {},
    newSession: async () => {},
    togglePicker: () => {},
    toggleUsagePicker: () => {},
    togglePermissionViewer: () => {},
    toggleProviderPicker: () => {},
    toggleLspPicker: () => {},
    openLogin: () => {},
    openHelp: () => {},
    isMinimalist: false,
    toggleMinimalist: () => {},
    effort: "medium",
    setEffort: (effort) => events.push(`effort:${effort}`),
    navig: ((path: string) => events.push(`navig:${path}`)) as unknown as CommandContext["navig"],
    sessionMessages: [],
    mutateSessionMessages: (message) => posted.push(message.msg),
    refreshModels: async () => {},
    undoLastTurn: () => ({ ok: false, message: "nothing to undo" }),
    redoLastTurn: () => ({ ok: false, message: "nothing to redo" }),
    requestCompaction: () => ({ ok: true, message: "Compaction requested." }),
  };
}

describe("MCP command feedback", () => {
  test("switches to the session screen and shows progress before listing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tensor-cmd-mcp-"));
    dirs.push(dir);
    process.env.TENSOR_MCP_CONFIG = join(dir, "MCP.json");

    const events: string[] = [];
    const posted: string[] = [];
    const command = Commands.find((cmd) => cmd.value === "/mcp");
    if (!command) throw new Error("missing /mcp command");

    await command.action(makeCtx("", events, posted));

    // The result is posted to the transcript, so the user is taken to that
    // screen instead of being left on Home.
    expect(events).toEqual([
      "clear",
      "navig:/new-session",
      "thinking:true",
      "clear",
      "thinking:false",
    ]);
    expect(posted[0]).toContain("No servers configured.");
  });

  test("shows a reconnect hint instead of a raw timeout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tensor-cmd-mcp-"));
    dirs.push(dir);
    process.env.TENSOR_MCP_CONFIG = join(dir, "MCP.json");
    saveMcpConfig({
      mcpServers: { demo: { type: "http", url: "http://127.0.0.1:1/mcp" } },
    });
    setMcpClientFactoryForTest(async () => {
      throw new Error("MCP error -32001: Request timed out");
    });

    const posted: string[] = [];
    const command = Commands.find((cmd) => cmd.value === "/mcp");
    if (!command) throw new Error("missing /mcp command");
    await command.action(makeCtx("", [], posted));

    expect(posted[0]).toContain("MCP disconnected");
    expect(posted[0]).toContain("/mcp-auth demo");
    expect(posted[0]).not.toContain("-32001");
  });

  test("clears the prompt and shows progress until a new server is ready", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tensor-cmd-mcp-"));
    dirs.push(dir);
    process.env.TENSOR_MCP_CONFIG = join(dir, "MCP.json");

    const events: string[] = [];
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    setMcpClientFactoryForTest(async () => ({
      listTools: async () => {
        events.push("listed");
        await gate;
        return { tools: [{ name: "echo" }] };
      },
      callTool: async () => ({}),
    }));

    const command = Commands.find((cmd) => cmd.value === "/mcp-add");
    if (!command) throw new Error("missing /mcp-add command");
    const ctx = makeCtx("demo npx -y fake-server", events);

    const pending = command.action(ctx);
    for (let i = 0; i < 500 && !events.includes("listed"); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }

    // Navigation, the prompt clear, and the progress indicator all happen
    // before the connection finishes, so a slow npx/uvx boot is visible.
    expect(events.slice(0, 4)).toEqual(["clear", "navig:/new-session", "thinking:true", "listed"]);
    expect(events).not.toContain("thinking:false");
    expect(loadMcpConfig().mcpServers.demo).toEqual({
      type: "stdio",
      command: "npx",
      args: ["-y", "fake-server"],
    });

    release();
    await pending;
    expect(events.at(-1)).toBe("thinking:false");
  });
});

describe("/undo and /redo commands", () => {
  const withToast = (ctx: CommandContext, events: string[]): CommandContext => ({
    ...ctx,
    toast: {
      show: (message: string | null) => events.push(`toast:${message ?? ""}`),
    } as CommandContext["toast"],
  });

  test("/undo clears the prompt, restores it, and reports the result", () => {
    const events: string[] = [];
    const ctx = withToast(makeCtx("", events), events);
    ctx.undoLastTurn = () => ({
      ok: true,
      message: "Undid the last message · restored 2 files.",
      prompt: "fix the failing test",
    });
    const command = Commands.find((cmd) => cmd.value === "/undo");
    if (!command) throw new Error("missing /undo command");

    textareaInputRef.current = {
      setText: (text: string) => events.push(`text:${text}`),
    } as unknown as NonNullable<typeof textareaInputRef.current>;

    command.action(ctx);

    expect(events).toEqual([
      "clear",
      "text:fix the failing test",
      "toast:Undid the last message · restored 2 files.",
    ]);
  });

  test("/undo leaves the prompt alone when it is refused", () => {
    const events: string[] = [];
    const ctx = withToast(makeCtx("", events), events);
    ctx.undoLastTurn = () => ({
      ok: false,
      message: "Can't undo while Tensor is working. Stop the turn first.",
    });
    const command = Commands.find((cmd) => cmd.value === "/undo");
    if (!command) throw new Error("missing /undo command");

    command.action(ctx);

    expect(events).toEqual([
      "clear",
      "toast:Can't undo while Tensor is working. Stop the turn first.",
    ]);
  });

  test("/redo reports success and failure", () => {
    const events: string[] = [];
    const ctx = withToast(makeCtx("", events), events);
    const command = Commands.find((cmd) => cmd.value === "/redo");
    if (!command) throw new Error("missing /redo command");

    ctx.redoLastTurn = () => ({ ok: true, message: "Redid the last message." });
    command.action(ctx);
    ctx.redoLastTurn = () => ({ ok: false, message: "Nothing to redo." });
    command.action(ctx);

    expect(events).toEqual([
      "clear",
      "toast:Redid the last message.",
      "clear",
      "toast:Nothing to redo.",
    ]);
  });
});
