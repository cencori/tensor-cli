import { describe, expect, test } from "bun:test";
import {
  allowsConversationalShortCircuit,
  classifyConversational,
  decisionPackageText,
  guardDecisionJson,
  hasConcreteAntecedent,
  isAlternativeToolCallShaped,
  isConversational,
  isDirectExternalAction,
  stripToolCallMarkup,
} from "./harness-core";

async function* streamOf(...parts: string[]): AsyncGenerator<{ delta: string }> {
  for (const delta of parts) yield { delta };
}

async function guardText(...parts: string[]): Promise<string> {
  let out = "";
  for await (const chunk of guardDecisionJson(streamOf(...parts))) out += chunk.delta;
  return out;
}

describe("guardDecisionJson", () => {
  test("hides Tensor's own decision package", async () => {
    expect(await guardText('{"tool":"read","targetFile":"a.ts","reasoning":"Reading a.ts."}')).toBe(
      "Reading a.ts.",
    );
  });

  test("hides an action/action_input tool call instead of printing it", async () => {
    const leaked = '{"action":"dts_run_command","action_input":{"cmd":"ls -l hello.ts"}}';
    expect(await guardText(`Before\n${leaked}\nAfter`)).toBe("Before\n\nAfter");
    expect(await guardText(leaked)).toBe("");
  });

  test("hides an action tool call split across chunks", async () => {
    expect(
      await guardText('{"act', 'ion":"dts_run_', 'command","action_input":{"cmd":"ls"}}'),
    ).toBe("");
  });

  test("hides a fenced action tool call and keeps its reasoning", async () => {
    const text =
      '```json\n{"action":"run_command","action_input":{"cmd":"ls"},"reasoning":"Checking files."}\n```';
    expect(await guardText(text)).toBe("Checking files.");
  });

  test("hides an OpenAI-style name/arguments tool call", async () => {
    const leaked = '{"name":"shell","arguments":{"cmd":"ls -l hello.ts"}}';
    expect(await guardText(leaked)).toBe("");
  });

  test("keeps ordinary JSON that is not a tool call", async () => {
    const json = '{"name":"widget","count":2}';
    expect(await guardText(json)).toBe(json);
  });

  test("recognises the other common tool-call dialects", () => {
    expect(isAlternativeToolCallShaped({ action: "run", action_input: {} })).toBe(true);
    expect(isAlternativeToolCallShaped({ tool_name: "shell", tool_input: {} })).toBe(true);
    expect(isAlternativeToolCallShaped({ tool_calls: [] })).toBe(true);
    expect(isAlternativeToolCallShaped({ function_call: { name: "shell" } })).toBe(true);
    expect(isAlternativeToolCallShaped({ name: "widget", count: 2 })).toBe(false);
  });

  test("decisionPackageText leaves non-tool JSON alone", () => {
    expect(decisionPackageText('{"name":"widget"}')).toBe('{"name":"widget"}');
  });

  test("hides a pipe-delimited DSML tool call", async () => {
    const leaked = [
      "<| | DSML | | calls>",
      '<| | DSML | | invoke name="glob">',
      '<| | DSML | | parameter name="pattern" string="true">**/*.ts</ | | DSML | | parameter>',
      "</ | | DSML | | invoke>",
      "</ | | DSML | | calls>",
    ].join("\n");
    expect(await guardText(leaked)).toBe("");
    expect(await guardText(`Looking now.\n${leaked}\nDone.`)).toBe("Looking now.\n\nDone.");
  });

  test("hides a DSML tool call split across chunks", async () => {
    expect(
      await guardText(
        "<| | DSML | | cal",
        'ls>\n<| | DSML | | invoke name="read">',
        '\n<| | DSML | | parameter name="path">a.ts</ | | DSML | | parameter>',
        "\n</ | | DSML | | invoke>\n</ | | DSML | | calls>",
      ),
    ).toBe("");
  });

  test("hides the fullwidth-bar DSML dialect DeepSeek emits", async () => {
    const leaked = [
      "<｜DSML｜calls>",
      '<｜DSML｜invoke name="glob">',
      '<｜DSML｜parameter name="pattern" string="true">**/*.ts</｜DSML｜parameter>',
      "</｜DSML｜invoke>",
      "</｜DSML｜calls>",
    ].join("\n");
    expect(await guardText(leaked)).toBe("");
    expect(await guardText(`Looking now.\n${leaked}\nDone.`)).toBe("Looking now.\n\nDone.");
  });

  test("hides function_calls and tool_call XML blocks", async () => {
    expect(
      await guardText(
        '<function_calls><invoke name="read"><parameter name="path">a.ts</parameter></invoke></function_calls>',
      ),
    ).toBe("");
    expect(
      await guardText("<tool_call>read<arg_key>path</arg_key><arg_value>a.ts</arg_value></tool_call>"),
    ).toBe("");
  });

  test("keeps ordinary angle-bracket prose", async () => {
    expect(await guardText("Use <div> for the container.")).toBe("Use <div> for the container.");
  });
});

// A true here skips the decision round trip entirely, so a false positive
// silently disables the agent's tools for that turn. Bias is toward false.
describe("isConversational", () => {
  const social = [
    "Hello",
    "hi",
    "hey there",
    "Good morning",
    "thanks!",
    "thank you",
    "bye",
    "ok",
    "sounds good",
    "who are you",
    "what can you do?",
    "what model are you",
    "are you there?",
    "ping",
  ];
  for (const msg of social) {
    test(`short-circuits: ${msg}`, async () => {
      expect(await isConversational(msg)).toBe(true);
    });
  }

  const tasks = [
    "add a dark mode toggle",
    "fix the header",
    "refactor the input bar",
    "what does the harness do in this repo and how are steps counted",
    "hey, add auth to the login page and wire up the session store",
    "read src/index.tsx",
    "okay now write the migration script for the users table",
    "yes, go ahead and delete the unused theme file",
    "update theme.ts",
    "explain `runLocalMemoryAgentWithRepoContext`",
    "",
  ];
  for (const msg of tasks) {
    test(`keeps the tool loop: ${msg || "<empty>"}`, async () => {
      expect(await isConversational(msg)).toBe(false);
    });
  }
});

describe("classifyConversational", () => {
  const cases: Array<[string, ReturnType<typeof classifyConversational>]> = [
    ["hi", "social"],
    ["hey there", "social"],
    ["thanks!", "social"],
    ["ok", "ack"],
    ["sounds good", "ack"],
    ["add a dark mode toggle", "task"],
    ["hey, add auth to the login page", "task"],
    ["continue", "vague"],
    ["do it", "vague"],
    ["make it better", "vague"],
    ["make it pop", "vague"],
    ["do the same", "vague"],
    ["the second one", "vague"],
    ["whatever", "vague"],
    ["sure thing", "ack"],
    ["that's interesting", "ambiguous"],
    ["I don't know, something that makes the UI feel nicer", "vague"],
    ["I don't know why the login button is broken, can you fix it?", "task"],
    ["", "task"],
  ];

  for (const [message, expected] of cases) {
    test(`${JSON.stringify(message)} -> ${expected}`, () => {
      expect(classifyConversational(message)).toBe(expected);
    });
  }
});

describe("isDirectExternalAction", () => {
  const direct = [
    "use the playwright-mcp to start my browser and drive it to google.com",
    "use the playwright mcp to head to instagram.com",
    "navigate to https://demo.playwright.dev/todomvc with playwright",
    "open the browser and take a screenshot",
    "use the figma mcp to read this frame",
    "add several todo items through Playwright MCP interactions",
  ];
  for (const message of direct) {
    test(`skips recon: ${message}`, () => {
      expect(isDirectExternalAction(message)).toBe(true);
    });
  }

  const code = [
    "fix the playwright mcp code",
    "edit src/tools/mcp.ts to add a timeout",
    "add a test for the browser tool",
    "refactor the figma implementation",
    "the browser component throws a type error",
  ];
  for (const message of code) {
    test(`keeps recon: ${message}`, () => {
      expect(isDirectExternalAction(message)).toBe(false);
    });
  }
});

describe("allowsConversationalShortCircuit", () => {
  const base = {
    pendingQuestion: false,
    strongInvokeIntent: false,
    strongBgIntent: false,
    isPlanMode: false,
  };

  test("allows a greeting in an ongoing conversation", () => {
    expect(
      allowsConversationalShortCircuit({
        ...base,
        kind: classifyConversational("hi"),
      }),
    ).toBe(true);
  });

  test("allows a bare acknowledgement when no question is pending", () => {
    expect(
      allowsConversationalShortCircuit({
        ...base,
        kind: classifyConversational("ok"),
      }),
    ).toBe(true);
  });

  test("does not bypass the agent while a question is pending", () => {
    expect(
      allowsConversationalShortCircuit({
        ...base,
        kind: classifyConversational("ok"),
        pendingQuestion: true,
      }),
    ).toBe(false);
  });

  test("keeps the tool loop for a task", () => {
    expect(
      allowsConversationalShortCircuit({
        ...base,
        kind: classifyConversational("add a dark mode toggle"),
      }),
    ).toBe(false);
  });

  test("keeps the tool loop for an ambiguous one-liner without a JEV verdict", () => {
    expect(
      allowsConversationalShortCircuit({
        ...base,
        kind: classifyConversational("that's interesting"),
      }),
    ).toBe(false);
  });

  test("never short-circuits a vague reply", () => {
    expect(
      allowsConversationalShortCircuit({
        ...base,
        kind: classifyConversational("do it"),
      }),
    ).toBe(false);
  });

  test("allows an ambiguous one-liner when JEV says it is chat", () => {
    expect(
      allowsConversationalShortCircuit({
        ...base,
        kind: classifyConversational("that's interesting"),
        ambiguousIsChat: true,
      }),
    ).toBe(true);
  });

  test("a strong invoke or background intent keeps the agent", () => {
    expect(
      allowsConversationalShortCircuit({
        ...base,
        kind: "social",
        strongInvokeIntent: true,
      }),
    ).toBe(false);
    expect(
      allowsConversationalShortCircuit({
        ...base,
        kind: "social",
        strongBgIntent: true,
      }),
    ).toBe(false);
  });
});

describe("hasConcreteAntecedent", () => {
  const assistant = (content: string) => [{ role: "assistant" as const, content }];

  test("a closing question makes a short reply actionable", () => {
    expect(hasConcreteAntecedent(assistant("Should I add the toggle to settings?"))).toBe(true);
  });

  test("an explicit offer counts even without a question mark", () => {
    expect(hasConcreteAntecedent(assistant("Let me know if you want the other variant."))).toBe(
      true,
    );
  });

  test("a completed report does not make a vague reply actionable", () => {
    expect(hasConcreteAntecedent(assistant("Done. The parser now accepts trailing commas."))).toBe(
      false,
    );
  });

  test("only the immediately preceding message counts", () => {
    expect(
      hasConcreteAntecedent([
        { role: "assistant", content: "Should I proceed?" },
        { role: "user", content: "yes" },
        { role: "assistant", content: "Applied the patch." },
      ]),
    ).toBe(false);
    expect(
      hasConcreteAntecedent([
        { role: "assistant", content: "Should I proceed?" },
        { role: "user", content: "yes" },
      ]),
    ).toBe(false);
  });

  test("no assistant message means no antecedent", () => {
    expect(hasConcreteAntecedent([])).toBe(false);
  });
});

describe("stripToolCallMarkup", () => {
  const dsml = [
    "<| | DSML | | calls>",
    '<| | DSML | | invoke name="glob">',
    '<| | DSML | | parameter name="pattern" string="true">*</ | | DSML | | parameter>',
    "</ | | DSML | | invoke>",
    "</ | | DSML | | calls>",
  ].join("\n");

  const fullwidthDsml = [
    "<｜DSML｜calls>",
    '<｜DSML｜invoke name="glob">',
    '<｜DSML｜parameter name="pattern" string="true">*</｜DSML｜parameter>',
    "</｜DSML｜invoke>",
    "</｜DSML｜calls>",
  ].join("\n");

  test("drops a DSML block and keeps the prose before it", () => {
    expect(stripToolCallMarkup(dsml)).toBe("");
    expect(stripToolCallMarkup(`Let me look.\n${dsml}`)).toBe("Let me look.");
  });

  test("drops a fullwidth-bar DSML block", () => {
    expect(stripToolCallMarkup(fullwidthDsml)).toBe("");
    expect(stripToolCallMarkup(`Let me look.\n${fullwidthDsml}`)).toBe("Let me look.");
  });

  test("drops the Cencori tool-calls and call-tag dialects", () => {
    const toolCalls = [
      "<tool calls>",
      '<tool invoke name="shell">',
      '<tool parameter name="command" string="true">rm -f avengers.txt</tool parameter>',
      "</tool invoke>",
      "</tool calls>",
    ].join("\n");
    expect(stripToolCallMarkup(toolCalls)).toBe("");
    expect(stripToolCallMarkup(`Deleting now.\n${toolCalls}`)).toBe("Deleting now.");

    const callTag = '<call tool="read" args={"path":"src/agent/loop.ts"}></call>';
    expect(stripToolCallMarkup(callTag)).toBe("");
    expect(stripToolCallMarkup(`Reading it.\n${callTag}`)).toBe("Reading it.");

    const pipeTag = '<| tool |>shell</| tool | >{"command":"ls"}';
    expect(stripToolCallMarkup(pipeTag)).toBe("");
    expect(stripToolCallMarkup(`Running it.\n${pipeTag}`)).toBe("Running it.");
  });

  test("drops a JSON decision package", () => {
    expect(stripToolCallMarkup('{"tool":"read","targetFile":"a.ts"}')).toBe("");
  });

  test("leaves an ordinary JSON answer intact", () => {
    const answer = 'The config is {"name":"widget","count":2}.';
    expect(stripToolCallMarkup(answer)).toBe(answer);
  });
});
