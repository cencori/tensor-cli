import { describe, expect, test } from "bun:test";
import { copyOnSelectDisabled, copyText, type Osc52Renderer, selectionCopyText } from "./clipboard";

const renderer = (supported: boolean, works = true): Osc52Renderer => ({
  isOsc52Supported: () => supported,
  copyToClipboardOSC52: () => works,
});

const selection = (
  anchor: { x: number; y: number },
  focus: { x: number; y: number },
  text: string,
) => ({ anchor, focus, getSelectedText: () => text });

describe("copyText", () => {
  test("writes OSC 52 and mirrors to the platform clipboard when supported", async () => {
    const written: string[] = [];
    const method = await copyText("hello", {
      renderer: renderer(true),
      fallback: (text) => {
        written.push(text);
      },
    });

    expect(method).toBe("osc52");
    expect(written).toEqual(["hello"]);
  });

  test("still succeeds when the OSC 52 mirror cannot reach a local clipboard", async () => {
    const method = await copyText("hello", {
      renderer: renderer(true),
      fallback: () => {
        throw new Error("no clipboard helper");
      },
    });

    expect(method).toBe("osc52");
  });

  test("falls back to the platform clipboard when OSC 52 is unsupported", async () => {
    const written: string[] = [];
    const method = await copyText("hello", {
      renderer: renderer(false),
      fallback: (text) => {
        written.push(text);
      },
    });

    expect(method).toBe("fallback");
    expect(written).toEqual(["hello"]);
  });

  test("retries OSC 52 when the platform fallback fails", async () => {
    let attempts = 0;
    const method = await copyText("hello", {
      renderer: {
        isOsc52Supported: () => false,
        copyToClipboardOSC52: () => {
          attempts++;
          return true;
        },
      },
      fallback: () => {
        throw new Error("no clipboard helper");
      },
    });

    expect(method).toBe("osc52");
    expect(attempts).toBe(1);
  });

  test("throws when neither path works", async () => {
    await expect(
      copyText("hello", {
        renderer: renderer(true, false),
        fallback: () => {
          throw new Error("no clipboard helper");
        },
      }),
    ).rejects.toThrow("clipboard unavailable");
  });

  test("refuses to copy an empty string", async () => {
    await expect(copyText("")).rejects.toThrow("nothing to copy");
  });
});

describe("selectionCopyText", () => {
  test("copies a real drag selection exactly", () => {
    expect(selectionCopyText(selection({ x: 2, y: 4 }, { x: 18, y: 4 }, "const value = 1;"))).toBe(
      "const value = 1;",
    );
  });

  test("ignores a click that never moved", () => {
    expect(selectionCopyText(selection({ x: 5, y: 9 }, { x: 5, y: 9 }, "x"))).toBeNull();
  });

  test("ignores whitespace-only selections", () => {
    expect(selectionCopyText(selection({ x: 1, y: 1 }, { x: 4, y: 1 }, "   \n"))).toBeNull();
  });
});

describe("copyOnSelectDisabled", () => {
  test("only the explicit opt-out disables it", () => {
    expect(copyOnSelectDisabled({ TENSOR_DISABLE_COPY_ON_SELECT: "1" })).toBe(true);
    expect(copyOnSelectDisabled({ TENSOR_DISABLE_COPY_ON_SELECT: "0" })).toBe(false);
    expect(copyOnSelectDisabled({})).toBe(false);
  });
});
