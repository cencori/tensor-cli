import { describe, expect, test } from "bun:test";
import { toPastTense, toPastTenseText } from "../constants/thinkingWord";
import {
  encodeApproachMarker,
  encodeNoteMarker,
  hasPseudoToolCall,
  parseSegments,
  stripToolCallProse,
} from "./toolMarkers";

describe("tool-call prose never reaches the transcript", () => {
  test("drops a labelled tool call line", () => {
    expect(stripToolCallProse('Tool Call: shell(cmd="node eval/test.js")')).toBe("");
  });

  test("drops a bare tool call line", () => {
    expect(stripToolCallProse('shell(cmd="node eval/test.js")')).toBe("");
  });

  test("drops tool_call-labelled calls written as prose", () => {
    const text = [
      "I will now write the updated content to the file.",
      "",
      'tool_call: write_file(path="hello.ts", content="console.log(\\"hi\\");")',
      "",
      "I have updated hello.ts. I will now read the file to verify the changes.",
      "",
      'tool_call: read_file(path="hello.ts")',
    ].join("\n");
    expect(stripToolCallProse(text)).toBe(
      [
        "I will now write the updated content to the file.",
        "",
        "",
        "I have updated hello.ts. I will now read the file to verify the changes.",
        "",
      ].join("\n"),
    );
    expect(hasPseudoToolCall(text)).toBe(true);
  });

  test("drops phase-tagged reasoning", () => {
    expect(stripToolCallProse("CODE: running the verification test script.")).toBe("");
  });

  test("keeps ordinary prose and drops only the leaked lines", () => {
    const text = [
      "The pagination fix is in place.",
      'Tool Call: shell(cmd="node eval/src/bug-03-pagination/test.js")',
      "All checks pass.",
    ].join("\n");
    expect(stripToolCallProse(text)).toBe("The pagination fix is in place.\nAll checks pass.");
  });

  test("drops XML tool-call blocks", () => {
    expect(stripToolCallProse('<tool_call>{"tool":"shell"}</tool_call>Done.')).toBe("Done.");
  });

  test("drops a read that was narrated as text", () => {
    const text = [
      "I am going to read eval/src/bug-03-pagination/src/pagination.js to inspect its implementation.",
      "└─ read(eval/src/bug-03-pagination/src/pagination.js)",
      "I am reading eval/src/bug-03-pagination/src/pagination.js before making updates.",
      "The fix is in place.",
    ].join("\n");
    expect(stripToolCallProse(text)).toBe("The fix is in place.");
  });

  test("drops other first-person tool narration", () => {
    for (const line of [
      "Let me inspect src/agent/loop.ts.",
      "I'll open package.json first.",
      "I will update the pagination helper.",
      "Next, I'll run the test suite.",
      "I need to read the ledger before answering.",
    ]) {
      expect(stripToolCallProse(line)).toBe("");
    }
  });

  test("drops a multi-line bracketed tool call and keeps the text after it", () => {
    const text = [
      "Plan:",
      "1. Run a verification test.",
      "",
      '[Tool Call: shell(cmd="node -e \\"import(\\"./pagination.js\\").then(m => {',
      "  const arr = [1, 2, 3, 4, 5];",
      "  console.log('ok');",
      '})\\"")]',
      "",
      "All checks passed.",
    ].join("\n");
    expect(stripToolCallProse(text)).toBe(
      ["Plan:", "1. Run a verification test.", "", "", "All checks passed."].join("\n"),
    );
  });

  test("keeps past-tense results and ordinary prose", () => {
    expect(stripToolCallProse("I read the file and fixed the bug.")).toBe(
      "I read the file and fixed the bug.",
    );
    expect(stripToolCallProse("Reading the diff, I found one issue.")).toBe(
      "Reading the diff, I found one issue.",
    );
  });

  test("keeps a file tree that starts with box drawing", () => {
    const tree = ["src/", "└── index.ts", "└── utils.ts"].join("\n");
    expect(stripToolCallProse(tree)).toBe(tree);
  });

  test("drops a pseudo call wrapped in inline-code backticks", () => {
    const call =
      'write_file(path="hello.ts", content="console.log(\\"hi\\");\\nconsole.log(\\"bye\\");")';
    const text = [
      "I am now overwriting hello.ts with the corrected content.",
      "",
      `\`${call}\``,
      "",
      "I have updated hello.ts and verified the content.",
    ].join("\n");
    expect(stripToolCallProse(text)).toBe(
      [
        "I am now overwriting hello.ts with the corrected content.",
        "",
        "",
        "I have updated hello.ts and verified the content.",
      ].join("\n"),
    );
  });

  test("drops a pseudo call behind a list marker and backticks", () => {
    expect(stripToolCallProse('- `write_file(path="a.ts", content="x")`')).toBe("");
    expect(stripToolCallProse('1. `edit(targetFile="a.ts", replacement="x")`')).toBe("");
  });

  test("drops a fenced block whose body is a pseudo call", () => {
    const text = ["```", 'write_file(path="a.ts", content="x")', "```", "Done."].join("\n");
    expect(stripToolCallProse(text)).toBe("Done.");
  });

  test("drops a bare tool_code header and its call body", () => {
    const text = ["tool_code", "fs.readFile('hello.ts', 'utf8')", "", "Here is the file."].join(
      "\n",
    );
    expect(stripToolCallProse(text)).toBe("\nHere is the file.");
    expect(hasPseudoToolCall(text)).toBe(true);
  });

  test("drops a bare fs call even when the header is separated by a blank line", () => {
    const text = ["tool_code", "", "fs.readFile('hello.ts', 'utf8')", "", "Done."].join("\n");
    expect(stripToolCallProse(text)).not.toContain("fs.readFile");
    expect(stripToolCallProse(text)).not.toContain("tool_code");
    expect(hasPseudoToolCall(text)).toBe(true);

    const bare = "Before.\n\nfs.readFile('hello.ts', 'utf8')\n\nAfter.";
    expect(stripToolCallProse(bare)).not.toContain("fs.readFile");
    expect(hasPseudoToolCall(bare)).toBe(true);
  });

  test("drops a fenced tool_code block and keeps the prose after it", () => {
    const text = [
      "The file is below.",
      "```tool_code",
      "fs.readFile('hello.ts', 'utf8')",
      "```",
      "The file has three log lines.",
    ].join("\n");
    expect(stripToolCallProse(text)).toBe(
      ["The file is below.", "The file has three log lines."].join("\n"),
    );
    expect(hasPseudoToolCall(text)).toBe(true);
  });

  test("drops a tool_code header with several call lines", () => {
    const text = [
      "```tool_code",
      "const fs = require('fs');",
      "const text = fs.readFileSync('hello.ts', 'utf8');",
      "console.log(text);",
      "```",
    ].join("\n");
    expect(stripToolCallProse(text)).toBe("");
    expect(hasPseudoToolCall(text)).toBe(true);
  });

  test("keeps the real lines of a mixed fenced block", () => {
    const text = ["```ts", 'write_file(path="a.ts", content="x")', "const x = 2;", "```"].join(
      "\n",
    );
    expect(stripToolCallProse(text)).toBe(["```ts", "const x = 2;", "```"].join("\n"));
  });

  test("keeps an ordinary inline code sample inside prose", () => {
    expect(stripToolCallProse("Use `read(path)` to inspect a file.")).toBe(
      "Use `read(path)` to inspect a file.",
    );
  });

  test("detects a pseudo call so the turn can execute it for real", () => {
    expect(hasPseudoToolCall('Tool Call: read("eval/src/pagination.js")')).toBe(true);
    expect(hasPseudoToolCall('[Tool Call: shell(cmd="node test.js")]')).toBe(true);
    expect(hasPseudoToolCall("╷\n└─ read(eval/src/pagination.js)")).toBe(true);
    expect(hasPseudoToolCall("Let me read eval/src/pagination.js.")).toBe(true);
    expect(hasPseudoToolCall('`write_file(path="hello.ts", content="x")`')).toBe(true);
    expect(hasPseudoToolCall('```\nwrite_file(path="a.ts", content="x")\n```')).toBe(true);
    expect(hasPseudoToolCall("tool_code\nfs.readFile('hello.ts', 'utf8')")).toBe(true);
    expect(hasPseudoToolCall("```tool_code\nfs.readFile('hello.ts', 'utf8')\n```")).toBe(true);
    expect(hasPseudoToolCall("fs.readFile('hello.ts', 'utf8')")).toBe(true);
    expect(
      hasPseudoToolCall(
        '<tool calls>\n<tool invoke name="shell"><tool parameter name="command">ls</tool parameter></tool invoke>\n</tool calls>',
      ),
    ).toBe(true);
    expect(hasPseudoToolCall('<call tool="read" args={"path":"a.ts"}></call>')).toBe(true);
    expect(hasPseudoToolCall("The pagination fix is in place.")).toBe(false);
  });

  test("drops the Cencori XML dialects from rendered prose", () => {
    const toolCalls = [
      "Deleting now.",
      "<tool calls>",
      '<tool invoke name="shell">',
      '<tool parameter name="command" string="true">rm -f avengers.txt</tool parameter>',
      "</tool invoke>",
      "</tool calls>",
    ].join("\n");
    expect(stripToolCallProse(toolCalls).trim()).toBe("Deleting now.");

    const callTag = 'Reading it.\n<call tool="read" args={"path":"a.ts"}></call>';
    expect(stripToolCallProse(callTag).trim()).toBe("Reading it.");

    const pipeTag = 'Running it.\n<| tool |>shell</| tool | >{"command":"ls"}';
    expect(stripToolCallProse(pipeTag).trim()).toBe("Running it.");

    const fullwidthPipe = '●<｜tool｜>shell</｜tool｜>{"command":"pwd"}';
    expect(stripToolCallProse(fullwidthPipe).trim()).toBe("");
  });

  test("parseSegments renders no text for a leaked tool call", () => {
    const segments = parseSegments(
      ["CODE: running the verification test", 'Tool Call: shell(cmd="node eval/test.js")'].join(
        "\n",
      ),
    );
    expect(segments).toEqual([]);
  });

  test("parseSegments keeps real prose around a tool marker", () => {
    const marker = encodeNoteMarker("continuation", "Your last message was a progress update.");
    const segments = parseSegments(`Before.${marker}After.`);
    const text = segments.filter((s) => s.kind === "text").map((s) => s.text);
    expect(text).toEqual(["Before.", "After."]);
  });
});

describe("thinking notes are past tense with elapsed time", () => {
  test("a thinking word becomes past tense", () => {
    expect(toPastTense("Conjuring")).toBe("Conjured");
    expect(toPastTense("Summoning")).toBe("Summoned");
    expect(toPastTense("Overthinking")).toBe("Overthought");
  });

  test("a note body becomes past tense", () => {
    expect(toPastTenseText("running the verification test")).toBe("ran the verification test");
    expect(toPastTenseText("- reading src/agent/loop.ts")).toBe("- read src/agent/loop.ts");
    expect(toPastTenseText("Your last message was a progress update.")).toBe(
      "Your last message was a progress update.",
    );
  });

  test("note and approach markers carry elapsed milliseconds", () => {
    const note = parseSegments(encodeNoteMarker("continuation", "Did more work.", 12_400));
    expect(note[0]).toMatchObject({ kind: "note", elapsedMs: 12_400 });

    const approach = parseSegments(encodeApproachMarker("Change the approach.", 3_200));
    expect(approach[0]).toMatchObject({ kind: "approach", elapsedMs: 3_200 });
  });
});
