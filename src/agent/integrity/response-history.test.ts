import { describe, expect, test } from "bun:test";
import {
  normalizeResponse,
  RESPONSE_HISTORY_SIZE,
  ResponseHistory,
  suppressRepeatedResponse,
} from "./response-history";

const streamOf = async function* (
  ...chunks: string[]
): AsyncGenerator<{ delta: string }, void, void> {
  for (const delta of chunks) yield { delta };
};

const collect = async (stream: AsyncGenerator<{ delta: string }, void, void>): Promise<string> => {
  let out = "";
  for await (const chunk of stream) out += chunk.delta;
  return out;
};

describe("ResponseHistory", () => {
  test("word-for-word repeats match, including whitespace differences", () => {
    const history = new ResponseHistory();
    history.record("  I removed the line from hello.ts.  ");
    expect(history.isDuplicate("I removed the line from hello.ts.")).toBe(true);
    expect(history.isDuplicate("I   removed the\nline from hello.ts.")).toBe(true);
    expect(history.isDuplicate("I removed a different line from hello.ts.")).toBe(false);
  });

  test("only the most recent answers are remembered", () => {
    const history = new ResponseHistory(2);
    history.record("one");
    history.record("two");
    history.record("three");
    expect(history.isDuplicate("one")).toBe(false);
    expect(history.isDuplicate("two")).toBe(true);
    expect(history.isDuplicate("three")).toBe(true);
  });

  test("recording the same answer twice does not grow the history", () => {
    const history = new ResponseHistory();
    history.record("same");
    history.record("same");
    expect(history.entries()).toHaveLength(1);
  });

  test("normalization collapses repeated whitespace", () => {
    expect(normalizeResponse("  a\n\tb  ")).toBe("a b");
  });
});

describe("suppressRepeatedResponse", () => {
  test("an exact repeat is never yielded or recorded again", async () => {
    const history = new ResponseHistory();
    history.record("I removed the line from hello.ts.");
    const before = history.entries().length;

    const out = await collect(
      suppressRepeatedResponse(history, streamOf("I removed the ", "line from hello.ts.")),
    );

    expect(out).toBe("");
    expect(history.entries()).toHaveLength(before);
  });

  test("a fresh answer streams through and becomes the newest fingerprint", async () => {
    const history = new ResponseHistory();
    const answer = "Done. The file now has two lines.";
    const out = await collect(
      suppressRepeatedResponse(history, streamOf("Done. ", "The file now has two lines.")),
    );
    expect(out).toBe(answer);
    expect(history.isDuplicate(answer)).toBe(true);

    const repeat = await collect(
      suppressRepeatedResponse(history, streamOf("Done. The file now has two lines.")),
    );
    expect(repeat).toBe("");
  });

  test("a shared prefix that diverges is flushed, not swallowed", async () => {
    const history = new ResponseHistory();
    history.record("hello world");

    const out = await collect(suppressRepeatedResponse(history, streamOf("hello ", "there")));

    expect(out).toBe("hello there");
    expect(history.isDuplicate("hello there")).toBe(true);
  });

  test("a different first chunk streams immediately", async () => {
    const history = new ResponseHistory();
    history.record("hello world");

    const out = await collect(suppressRepeatedResponse(history, streamOf("Goodbye.")));

    expect(out).toBe("Goodbye.");
  });

  test("the default window is small and bounded", () => {
    expect(RESPONSE_HISTORY_SIZE).toBeLessThanOrEqual(5);
  });
});
