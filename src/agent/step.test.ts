import { describe, expect, test } from "bun:test";
import { nextStepSchema } from "../tools/harness-schemas";
import {
  decisionRequestsMoreSteps,
  normalizeToolSurface,
  parseDecisionResponse,
  parseXmlToolCall,
  parseXmlToolCalls,
  stripDecisionFence,
  withStepDefaults,
} from "./step";

describe("parseDecisionResponse", () => {
  test("parses a plain JSON decision", () => {
    const out = parseDecisionResponse('{"tool":"read","targetFile":"a.ts"}');
    expect(out.kind).toBe("json");
    if (out.kind !== "json") return;
    expect(out.value).toEqual({ tool: "read", targetFile: "a.ts" });
  });

  test("strips a ```json fence", () => {
    const out = parseDecisionResponse('```json\n{"tool":"read","targetFile":"a.ts"}\n```');
    expect(out.kind).toBe("json");
  });

  test("salvages a truncated read decision with a valid tool and path", () => {
    const out = parseDecisionResponse('{"tool":"read","targetFile":"src/a.ts","content":"trunc');
    expect(out.kind).toBe("salvaged");
    if (out.kind !== "salvaged") return;
    expect(out.value.tool).toBe("read");
    expect(out.value.targetFile).toBe("src/a.ts");
    expect(out.value.content).toBe("");
  });

  test("does not salvage a decision without enough information", () => {
    expect(parseDecisionResponse('{"tool":"read","content":"trunc').kind).toBe("unparseable");
    expect(parseDecisionResponse("I will now read the file").kind).toBe("unparseable");
  });

  test("recovers a tool_code block written as fs.readFile", () => {
    const out = parseDecisionResponse("tool_code\nfs.readFile('hello.ts', 'utf8')");
    expect(out.kind).toBe("salvaged");
    if (out.kind !== "salvaged") return;
    expect(out.value.tool).toBe("read");
    expect(out.value.targetFile).toBe("hello.ts");
  });

  test("recovers a fenced tool_code write with its content", () => {
    const out = parseDecisionResponse(
      "```tool_code\nfs.writeFileSync('hello.ts', 'console.log(\"hi\")')\n```",
    );
    expect(out.kind).toBe("salvaged");
    if (out.kind !== "salvaged") return;
    expect(out.value.tool).toBe("write");
    expect(out.value.targetFile).toBe("hello.ts");
    expect(out.value.content).toBe('console.log("hi")');
  });

  test("recovers a bare fs call and a default_api wrapper", () => {
    const bare = parseDecisionResponse("fs.readFileSync('src/a.ts', 'utf8')");
    expect(bare.kind).toBe("salvaged");
    if (bare.kind === "salvaged") expect(bare.value.targetFile).toBe("src/a.ts");

    const wrapped = parseDecisionResponse(
      "```tool_code\nprint(default_api.read_file(path='src/b.ts'))\n```",
    );
    expect(wrapped.kind).toBe("salvaged");
    if (wrapped.kind === "salvaged") expect(wrapped.value.targetFile).toBe("src/b.ts");
  });

  test("recovers a standalone write_file call with named arguments", () => {
    const out = parseDecisionResponse('write_file(path="a.ts", content="x")');
    expect(out.kind).toBe("salvaged");
    if (out.kind !== "salvaged") return;
    expect(out.value).toMatchObject({ tool: "write", targetFile: "a.ts", content: "x" });
  });

  test("recovers a tool_call-labelled write or read", () => {
    const write = parseDecisionResponse('tool_call: write_file(path="hello.ts", content="hi")');
    expect(write.kind).toBe("salvaged");
    if (write.kind === "salvaged") {
      expect(write.value).toMatchObject({ tool: "write", targetFile: "hello.ts", content: "hi" });
    }

    const read = parseDecisionResponse('tool_call: read_file(path="hello.ts")');
    expect(read.kind).toBe("salvaged");
    if (read.kind === "salvaged") {
      expect(read.value).toMatchObject({ tool: "read", targetFile: "hello.ts" });
    }
  });

  test("recovers edit and shell calls from a tool_code block", () => {
    const edit = parseDecisionResponse(
      '```tool_code\nedit_file(path="a.ts", old_string="a", new_string="b")\n```',
    );
    expect(edit.kind).toBe("salvaged");
    if (edit.kind === "salvaged") {
      expect(edit.value).toMatchObject({
        tool: "edit",
        targetFile: "a.ts",
        target: "a",
        replacement: "b",
      });
    }

    const shell = parseDecisionResponse('```tool_code\nexec("ls -la")\n```');
    expect(shell.kind).toBe("salvaged");
    if (shell.kind === "salvaged")
      expect(shell.value).toMatchObject({ tool: "shell", cmd: "ls -la" });
  });

  test("does not treat ordinary prose as a pseudo call", () => {
    expect(parseDecisionResponse("Use `read(path)` to inspect a file.").kind).toBe("unparseable");
  });
});

describe("withStepDefaults", () => {
  test("folds a pseudo call hidden in a shell cmd", () => {
    expect(
      withStepDefaults({ tool: "shell", cmd: "fs.readFile('hello.ts', 'utf8')" }),
    ).toMatchObject({
      tool: "read",
      targetFile: "hello.ts",
      cmd: null,
    });
    expect(
      withStepDefaults({ tool: "shell", cmd: "write_file(path='a.ts', content='x')" }),
    ).toMatchObject({ tool: "write", targetFile: "a.ts", content: "x", cmd: null });
    expect(withStepDefaults({ tool: "shell", cmd: "exec('ls -la')" })).toMatchObject({
      tool: "shell",
      cmd: "ls -la",
    });
    expect(withStepDefaults({ tool: "shell", cmd: "ls -la" })).toMatchObject({
      tool: "shell",
      cmd: "ls -la",
    });
    expect(withStepDefaults({ tool: "shell", cmd: "python -c \"open('a','w')\"" })).toMatchObject({
      tool: "shell",
    });
  });

  test("fills omitted fields and normalises tool:none", () => {
    const out = withStepDefaults({ tool: "none" }) as Record<string, unknown>;
    expect(out.tool).toBeNull();
    expect(out.targetFile).toBeNull();
    expect(out.requires_confirmation).toBe(false);
    expect(out.need_more_steps).toBe(false);
  });

  test("accepts a plan as a numbered string", () => {
    const out = withStepDefaults({ tool: "write", plan: "1. read\n2. write" }) as {
      plan: string[];
    };
    expect(out.plan).toEqual(["read", "write"]);
  });

  test("strips list markers from an array plan so rendering does not double-number", () => {
    const out = withStepDefaults({
      tool: "write",
      plan: ["1. Overwrite hello.ts", "2) Verify the content", "- Run the tests"],
    }) as { plan: string[] };
    expect(out.plan).toEqual(["Overwrite hello.ts", "Verify the content", "Run the tests"]);
  });

  test("trims, drops empties and caps the plan at eight steps", () => {
    const out = withStepDefaults({
      tool: "write",
      plan: [" one ", "", 3, ...Array.from({ length: 10 }, (_, i) => `step ${i}`)],
    }) as { plan: string[] };
    expect(out.plan[0]).toBe("one");
    expect(out.plan.length).toBe(8);
  });

  test("keeps a fully batchable calls array", () => {
    const out = withStepDefaults({
      tool: null,
      calls: [
        { tool: "read", targetFile: "a.ts" },
        { tool: "grep", content: "foo" },
      ],
    }) as { calls: unknown[] | null };
    expect(out.calls).toHaveLength(2);
  });

  test("drops a calls array that contains a mutation or is malformed", () => {
    const mixed = withStepDefaults({
      tool: "write",
      calls: [
        { tool: "read", targetFile: "a.ts" },
        { tool: "write", targetFile: "b.ts" },
      ],
    }) as { calls: unknown[] | null };
    expect(mixed.calls).toBeNull();
    expect(
      (withStepDefaults({ calls: [{ tool: "read" }] }) as { calls: unknown[] | null }).calls,
    ).toBeNull();
    expect(
      (withStepDefaults({ calls: "read a.ts" }) as { calls: unknown[] | null }).calls,
    ).toBeNull();
  });

  test("normalizes an alternative action/action_input tool call", () => {
    const out = withStepDefaults({
      action: "dts_run_command",
      action_input: { cmd: "ls -l hello.ts && node hello.ts" },
    }) as Record<string, unknown>;
    expect(out.tool).toBe("shell");
    expect(out.cmd).toBe("ls -l hello.ts && node hello.ts");
  });

  test("normalized action decisions satisfy the decision schema", () => {
    const parsed = nextStepSchema.parse(
      withStepDefaults({
        action: "dts_run_command",
        action_input: { cmd: "ls -l hello.ts && node hello.ts" },
      }),
    );
    expect(parsed.tool).toBe("shell");
    expect(parsed.cmd).toBe("ls -l hello.ts && node hello.ts");
    expect(parsed.targetFile).toBeNull();
  });

  test("normalizes a JSON-string arguments field", () => {
    const out = withStepDefaults({
      action: "read_file",
      arguments: '{"file_path":"src/a.ts"}',
    }) as Record<string, unknown>;
    expect(out.tool).toBe("read");
    expect(out.targetFile).toBe("src/a.ts");
  });

  test("normalizes an OpenAI-style tool name in the tool field", () => {
    const out = withStepDefaults({
      tool: "write_file",
      path: "hello.ts",
      content: 'console.log("hi");',
    }) as Record<string, unknown>;
    expect(out.tool).toBe("write");
    expect(out.targetFile).toBe("hello.ts");
    expect(out.content).toBe('console.log("hi");');
  });

  test("normalizes read_file and edit_file tool names with their arguments", () => {
    const read = withStepDefaults({ tool: "read_file", file_path: "src/a.ts" }) as Record<
      string,
      unknown
    >;
    expect(read.tool).toBe("read");
    expect(read.targetFile).toBe("src/a.ts");

    const edit = withStepDefaults({
      tool: "edit_file",
      path: "src/a.ts",
      old_string: "before",
      new_string: "after",
    }) as Record<string, unknown>;
    expect(edit.tool).toBe("edit");
    expect(edit.targetFile).toBe("src/a.ts");
    expect(edit.target).toBe("before");
    expect(edit.replacement).toBe("after");
  });

  test("keeps an empty new_string for a canonical edit as a deletion", () => {
    const out = withStepDefaults({
      tool: "edit",
      path: "src/a.ts",
      old_string: "remove me",
      new_string: "",
    }) as Record<string, unknown>;
    expect(out.tool).toBe("edit");
    expect(out.target).toBe("remove me");
    expect(out.replacement).toBe("");
  });

  test("keeps an explicit tool over an alternative action field", () => {
    const out = withStepDefaults({ tool: "grep", action: "run_command" }) as Record<
      string,
      unknown
    >;
    expect(out.tool).toBe("grep");
    expect(out.cmd).toBeNull();
  });

  test("leaves an unknown action as no tool", () => {
    const out = withStepDefaults({ action: "delete_everything" }) as Record<string, unknown>;
    expect(out.tool).toBeNull();
  });

  test("leaves non-objects untouched", () => {
    expect(withStepDefaults("nope")).toBe("nope");
    expect(withStepDefaults(null)).toBeNull();
  });
});

describe("normalizeToolSurface", () => {
  test("folds write + mode append into the append tool", () => {
    const out = withStepDefaults({
      tool: "write",
      targetFile: "a.ts",
      content: "more",
      mode: "append",
    }) as Record<string, unknown>;
    expect(out.tool).toBe("append");
  });

  test("leaves write alone in overwrite mode or with no mode", () => {
    expect(
      (
        withStepDefaults({
          tool: "write",
          targetFile: "a.ts",
          content: "x",
          mode: "overwrite",
        }) as {
          tool: unknown;
        }
      ).tool,
    ).toBe("write");
    expect(
      (withStepDefaults({ tool: "write", targetFile: "a.ts", content: "x" }) as { tool: unknown })
        .tool,
    ).toBe("write");
  });

  test("folds every bg action into its internal tool", () => {
    const cases: Array<[string, string]> = [
      ["start", "bg_start"],
      ["list", "bg_list"],
      ["logs", "bg_logs"],
      ["kill", "bg_kill"],
    ];
    for (const [action, internal] of cases) {
      const out = withStepDefaults({ tool: "bg", action, target: "dev" }) as Record<
        string,
        unknown
      >;
      expect(out.tool).toBe(internal);
      expect(out.target).toBe("dev");
    }
  });

  test("folds every ui action into its internal tool", () => {
    const cases: Array<[string, string]> = [
      ["browser", "browser"],
      ["figma", "figma"],
      ["compare", "design_compare"],
      ["design_compare", "design_compare"],
    ];
    for (const [action, internal] of cases) {
      const out = withStepDefaults({ tool: "ui", action, content: "x" }) as Record<string, unknown>;
      expect(out.tool).toBe(internal);
    }
  });

  test("normalises case and whitespace in the action", () => {
    const record: Record<string, unknown> = { tool: "bg", action: " Start " };
    normalizeToolSurface(record);
    expect(record.tool).toBe("bg_start");
    expect(record.action).toBe("start");
  });

  test("normalises an uppercase append mode so the schema still parses", () => {
    const parsed = nextStepSchema.parse(
      withStepDefaults({ tool: "write", mode: " APPEND ", content: "x" }),
    );
    expect(parsed.tool).toBe("append");
    expect(parsed.mode).toBe("append");
  });

  test("leaves an unknown action unnormalised instead of guessing", () => {
    const record: Record<string, unknown> = { tool: "bg", action: "restart" };
    normalizeToolSurface(record);
    expect(record.tool).toBe("bg");
  });

  test("does nothing for an internal tool or a missing tool", () => {
    const internal: Record<string, unknown> = { tool: "bg_start", action: "kill" };
    normalizeToolSurface(internal);
    expect(internal.tool).toBe("bg_start");
    const none: Record<string, unknown> = { action: "start" };
    normalizeToolSurface(none);
    expect(none.tool).toBeUndefined();
  });

  test("normalised decisions satisfy the shared schema", () => {
    const bg = nextStepSchema.parse(
      withStepDefaults({ intent: "RUN", tool: "bg", action: "start", cmd: "bun run dev" }),
    );
    expect(bg.tool).toBe("bg_start");
    expect(bg.cmd).toBe("bun run dev");

    const ui = nextStepSchema.parse(
      withStepDefaults({ intent: "READ", tool: "ui", action: "browser", operation: "snapshot" }),
    );
    expect(ui.tool).toBe("browser");

    const append = nextStepSchema.parse(
      withStepDefaults({ intent: "CHANGE", tool: "write", mode: "append", content: "x" }),
    );
    expect(append.tool).toBe("append");
  });
});

describe("decisionRequestsMoreSteps", () => {
  test("accepts both spellings", () => {
    expect(decisionRequestsMoreSteps({ need_more_steps: true })).toBe(true);
    expect(decisionRequestsMoreSteps({ needs_more_steps: true })).toBe(true);
    expect(decisionRequestsMoreSteps({ need_more_steps: false })).toBe(false);
    expect(decisionRequestsMoreSteps(null)).toBe(false);
  });
});

describe("stripDecisionFence", () => {
  test("removes only cosmetic fences", () => {
    expect(stripDecisionFence('```json\n{"a":1}\n```').trim()).toBe('{"a":1}');
    expect(stripDecisionFence('{"a":1}')).toBe('{"a":1}');
  });
});

describe("parseXmlToolCall", () => {
  test("parses the pipe-delimited DSML invoke dialect", () => {
    const raw = [
      "<| | DSML | | calls>",
      '<| | DSML | | invoke name="glob">',
      '<| | DSML | | parameter name="pattern" string="true">**/*.ts</ | | DSML | | parameter>',
      "</ | | DSML | | invoke>",
      "</ | | DSML | | calls>",
    ].join("\n");

    expect(parseXmlToolCall(raw)).toEqual({ name: "glob", args: { pattern: "**/*.ts" } });
  });

  test("parses the exact screenshot DSML call with a wildcard parameter", () => {
    const raw = [
      "<| | DSML | | calls>",
      '<| | DSML | | invoke name="glob">',
      '<| | DSML | | parameter name="pattern" string="true">*</ | | DSML | | parameter>',
      "</ | | DSML | | invoke>",
      "</ | | DSML | | calls>",
    ].join("\n");

    expect(parseXmlToolCall(raw)).toEqual({ name: "glob", args: { pattern: "*" } });
  });

  test("parses the Cencori tool-calls/tool-invoke dialect", () => {
    const raw = [
      "<tool calls>",
      '<tool invoke name="shell">',
      '<tool parameter name="command" string="true">git status --short</tool parameter>',
      "</tool invoke>",
      "</tool calls>",
    ].join("\n");

    expect(parseXmlToolCall(raw)).toEqual({
      name: "shell",
      args: { command: "git status --short" },
    });
  });

  test("parses the Cencori call tag with an unquoted JSON args object", () => {
    const raw = [
      '<call tool="read" args={"path":"src/agent/loop.ts"}>',
      "</call>",
      '<call tool="grep" args={"pattern":"harness-orchestrator","path":"src/agent"}>',
      "</call>",
    ].join("\n");

    expect(parseXmlToolCall(raw)).toEqual({
      name: "read",
      args: { path: "src/agent/loop.ts" },
    });
  });

  test("parses a self-closing call tag", () => {
    expect(parseXmlToolCall('<call tool="glob" args={"pattern":"**/*.ts"} />')).toEqual({
      name: "glob",
      args: { pattern: "**/*.ts" },
    });
  });

  test("parses the angle-pipe tool dialect", () => {
    const raw = '<| tool |>shell</| tool | >{"command":"git status --short"}';
    expect(parseXmlToolCall(raw)).toEqual({
      name: "shell",
      args: { command: "git status --short" },
    });
  });

  test("parses multiple angle-pipe tool calls", () => {
    const raw = [
      '<| tool |>read</| tool | >{"path":"src/agent/loop.ts"}',
      '<| tool |>grep</| tool | >{"pattern":"harness","path":"src"}',
    ].join("\n");
    expect(parseXmlToolCalls(raw)).toEqual([
      { name: "read", args: { path: "src/agent/loop.ts" } },
      { name: "grep", args: { pattern: "harness", path: "src" } },
    ]);
  });

  test("parses fullwidth angle-pipe tool calls like Cencori emits", () => {
    const raw = [
      '●<｜tool｜>shell</｜tool｜>{"command":"pwd"}',
      '<｜tool｜>read</｜tool｜>{"path":"TENSOR.md"}',
    ].join("\n");
    expect(parseXmlToolCalls(raw)).toEqual([
      { name: "shell", args: { command: "pwd" } },
      { name: "read", args: { path: "TENSOR.md" } },
    ]);
  });

  test("strips a bare DSML delimiter from a parameter value", () => {
    expect(
      parseXmlToolCall(
        '<｜｜DSML｜｜invoke name="grep"><｜｜DSML｜｜parameter name="pattern">sandbox</｜｜｜DSML｜｜｜> </｜｜DSML｜｜parameter></｜｜DSML｜｜invoke>',
      ),
    ).toEqual({ name: "grep", args: { pattern: "sandbox" } });
  });

  test("parses the fullwidth-bar DSML dialect DeepSeek emits", () => {
    const raw = [
      "<｜DSML｜calls>",
      '<｜DSML｜invoke name="glob">',
      '<｜DSML｜parameter name="pattern" string="true">**/*.md</｜DSML｜parameter>',
      '<｜DSML｜parameter name="path" string="true">.</｜DSML｜parameter>',
      "</｜DSML｜invoke>",
      "</｜DSML｜calls>",
    ].join("\n");

    expect(parseXmlToolCall(raw)).toEqual({
      name: "glob",
      args: { pattern: "**/*.md", path: "." },
    });
  });

  test("parses a truncated DSML invoke without its closing tags", () => {
    const raw = [
      "<| | DSML | | calls>",
      '<| | DSML | | invoke name="read">',
      '<| | DSML | | parameter name="path" string="true">src/a.ts',
    ].join("\n");

    expect(parseXmlToolCall(raw)).toEqual({ name: "read", args: { path: "src/a.ts" } });
  });

  test("decodes non-string DSML parameters as JSON", () => {
    const raw = [
      '<| | DSML | | invoke name="lsp">',
      '<| | DSML | | parameter name="line" string="false">12</ | | DSML | | parameter>',
      "</ | | DSML | | invoke>",
    ].join("\n");

    expect(parseXmlToolCall(raw)).toEqual({ name: "lsp", args: { line: 12 } });
  });

  test("parses an Anthropic function_calls block", () => {
    const raw =
      '<function_calls><invoke name="read"><parameter name="path">src/a.ts</parameter></invoke></function_calls>';

    expect(parseXmlToolCall(raw)).toEqual({ name: "read", args: { path: "src/a.ts" } });
  });

  test("parses a GLM tool_call with arg_key/arg_value", () => {
    const raw = "<tool_call>read<arg_key>path</arg_key><arg_value>hello.ts</arg_value></tool_call>";

    expect(parseXmlToolCall(raw)).toEqual({ name: "read", args: { path: "hello.ts" } });
  });

  test("parses a Qwen function= block", () => {
    const raw =
      "<tool_call><function=grep><parameter=pattern>needle</parameter></function></tool_call>";

    expect(parseXmlToolCall(raw)).toEqual({ name: "grep", args: { pattern: "needle" } });
  });

  test("keeps an empty parameter and rejects unknown tools", () => {
    const raw =
      '<function_calls><invoke name="glob"><parameter name="pattern"></parameter></invoke></function_calls>';

    expect(parseXmlToolCall(raw)).toEqual({ name: "glob", args: { pattern: "" } });
    expect(
      parseXmlToolCall('<function_calls><invoke name="nope"></invoke></function_calls>'),
    ).toBeNull();
    expect(parseXmlToolCall("plain prose")).toBeNull();
  });

  test("parseDecisionResponse recovers a DSML call", () => {
    const raw = [
      "<| | DSML | | calls>",
      '<| | DSML | | invoke name="read">',
      '<| | DSML | | parameter name="path" string="true">a.ts</ | | DSML | | parameter>',
      "</ | | DSML | | invoke>",
      "</ | | DSML | | calls>",
    ].join("\n");

    const out = parseDecisionResponse(raw);
    expect(out.kind).toBe("salvaged");
    if (out.kind !== "salvaged") return;
    expect(out.value.tool).toBe("read");
    expect(out.value.targetFile).toBe("a.ts");
  });
});
