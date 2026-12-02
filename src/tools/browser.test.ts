import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  cdpEndpoint,
  findSystemBrowser,
  isReadOnlyBrowserOp,
  resetBrowserSessionsForTest,
  runBrowserTool,
  uiArtifactDir,
} from "./browser";

afterEach(() => {
  resetBrowserSessionsForTest();
});

describe("browser helpers", () => {
  test("read-only ops are limited to inspection", () => {
    for (const op of ["snapshot", "screenshot", "console", "network", "tabs", "url"]) {
      expect(isReadOnlyBrowserOp(op)).toBe(true);
    }
    for (const op of ["open", "click", "type", "press", "eval", "scroll", "close"]) {
      expect(isReadOnlyBrowserOp(op)).toBe(false);
    }
  });

  test("artifact directory follows the workspace basename", () => {
    const previous = process.env.TENSOR_UI_HOME;
    process.env.TENSOR_UI_HOME = "/tmp/tensor-ui-test";
    try {
      expect(uiArtifactDir("/home/me/projects/shop")).toBe("/tmp/tensor-ui-test/shop/artifacts/ui");
    } finally {
      if (previous === undefined) delete process.env.TENSOR_UI_HOME;
      else process.env.TENSOR_UI_HOME = previous;
    }
  });

  test("CDP endpoint has no trailing slash", () => {
    const previous = process.env.TENSOR_BROWSER_CDP;
    process.env.TENSOR_BROWSER_CDP = "http://127.0.0.1:9333///";
    try {
      expect(cdpEndpoint()).toBe("http://127.0.0.1:9333");
    } finally {
      if (previous === undefined) delete process.env.TENSOR_BROWSER_CDP;
      else process.env.TENSOR_BROWSER_CDP = previous;
    }
  });

  test("finds a system browser or reports none", () => {
    const browser = findSystemBrowser();
    expect(browser === null || existsSync(browser)).toBe(true);
  });

  test("unknown operations fail with the usable list", async () => {
    const result = await runBrowserTool({
      localDir: process.cwd(),
      operation: "teleport",
    });
    expect(result.ok).toBe(false);
    expect(result.output).toContain("Unknown ui browser operation");
    expect(result.output).toContain("snapshot");
  });
});

/**
 * Opt-in real-browser check. It launches the installed Chrome, so it stays out
 * of the default suite: TENSOR_BROWSER_INTEGRATION=1 bun test src/tools/browser.test.ts
 */
const integration = process.env.TENSOR_BROWSER_INTEGRATION === "1" ? test : test.skip;

describe("browser integration", () => {
  integration(
    "opens a data URL, snapshots it and saves a screenshot",
    async () => {
      const previousHome = process.env.TENSOR_UI_HOME;
      const home = join("/tmp", `tensor-browser-test-${Date.now()}`);
      process.env.TENSOR_UI_HOME = home;
      try {
        const opened = await runBrowserTool({
          localDir: process.cwd(),
          operation: "open",
          content: "data:text/html,<h1>Hello Tensor</h1><button>Buy now</button>",
        });
        expect(opened.ok).toBe(true);

        const snapshot = await runBrowserTool({
          localDir: process.cwd(),
          operation: "snapshot",
        });
        expect(snapshot.ok).toBe(true);
        expect(snapshot.output).toContain("Hello Tensor");

        const shot = await runBrowserTool({
          localDir: process.cwd(),
          operation: "screenshot",
        });
        expect(shot.ok).toBe(true);
        expect(shot.artifact && existsSync(shot.artifact)).toBe(true);
      } finally {
        await runBrowserTool({ localDir: process.cwd(), operation: "close" });
        rmSync(home, { recursive: true, force: true });
        if (previousHome === undefined) delete process.env.TENSOR_UI_HOME;
        else process.env.TENSOR_UI_HOME = previousHome;
      }
    },
    60_000,
  );
});
