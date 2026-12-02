import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SearchBudget } from "../../tools/webUtils/fireCrawlWebSearch";
import { type ExecuteDeps, executeBuiltinTool } from "../tools/execute";
import {
  formatReadRange,
  hashContent,
  normalizeLedgerPath,
  parseReadIntegrityMode,
  ReadLedger,
} from "./read-ledger";

const dirs: string[] = [];

const workspace = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "tensor-ledger-"));
  dirs.push(dir);
  return dir;
};

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const fullRead = (ledger: ReadLedger, path: string, body: string) =>
  ledger.recordRead({
    path,
    startLine: 1,
    endLine: body.split("\n").length,
    totalLines: body.split("\n").length,
    hash: hashContent(body),
    truncated: false,
  });

describe("read ledger", () => {
  test("normalizes the absolute path and records the full range", () => {
    const ledger = new ReadLedger("enforce");
    const body = "one\ntwo\nthree\n";
    const entry = fullRead(ledger, "src/a.ts", body);
    expect(entry.path).toBe(normalizeLedgerPath("src/a.ts"));
    expect(entry.ranges).toEqual([{ start: 1, end: 4 }]);
    expect(entry.truncated).toBe(false);
    expect(entry.outOfContext).toBe(false);
    expect(ledger.isFullyRead("src/a.ts")).toBe(true);
  });

  test("edit without read is rejected", () => {
    const ledger = new ReadLedger("enforce");
    const check = ledger.checkMutation({
      path: "/tmp/never-read.ts",
      exists: true,
      currentHash: hashContent("x"),
      tool: "edit",
    });
    expect(check.allowed).toBe(false);
    expect(check.status).toBe("missing");
    expect(check.reason).toContain("not read in this session");
  });

  test("a partial read is not counted as full", () => {
    const ledger = new ReadLedger("enforce");
    ledger.recordRead({
      path: "/tmp/partial.ts",
      startLine: 1,
      endLine: 200,
      totalLines: 900,
      hash: hashContent("x"),
      truncated: false,
    });
    expect(ledger.isFullyRead("/tmp/partial.ts")).toBe(false);
    expect(
      ledger.checkMutation({
        path: "/tmp/partial.ts",
        exists: true,
        currentHash: hashContent("x"),
      }).status,
    ).toBe("partial");
  });

  test("a truncated read is not counted as full even when the range looks complete", () => {
    const ledger = new ReadLedger("enforce");
    ledger.recordRead({
      path: "/tmp/truncated.ts",
      startLine: 1,
      endLine: 10,
      totalLines: 10,
      hash: hashContent("x"),
      truncated: true,
    });
    expect(ledger.isFullyRead("/tmp/truncated.ts")).toBe(false);
    expect(
      ledger.checkMutation({
        path: "/tmp/truncated.ts",
        exists: true,
        currentHash: hashContent("x"),
      }).status,
    ).toBe("partial");
  });

  test("an entry is stale when the file hash changes", () => {
    const ledger = new ReadLedger("enforce");
    fullRead(ledger, "/tmp/stale.ts", "old");
    const check = ledger.checkMutation({
      path: "/tmp/stale.ts",
      exists: true,
      currentHash: hashContent("new"),
      tool: "edit",
    });
    expect(check.allowed).toBe(false);
    expect(check.status).toBe("stale");
    expect(check.reason).toContain("changed since it was read");
  });

  test("new files are always allowed", () => {
    const ledger = new ReadLedger("enforce");
    const check = ledger.checkMutation({ path: "/tmp/new.ts", exists: false, tool: "write" });
    expect(check.allowed).toBe(true);
    expect(check.status).toBe("new-file");
  });

  test("a full read allows the edit", () => {
    const ledger = new ReadLedger("enforce");
    fullRead(ledger, "/tmp/ok.ts", "body");
    expect(
      ledger.checkMutation({
        path: "/tmp/ok.ts",
        exists: true,
        currentHash: hashContent("body"),
        tool: "edit",
      }).allowed,
    ).toBe(true);
  });

  test("compaction marks entries out-of-context and a re-read clears it", () => {
    const ledger = new ReadLedger("enforce");
    fullRead(ledger, "/tmp/a.ts", "a");
    fullRead(ledger, "/tmp/b.ts", "b");
    expect(ledger.markAllOutOfContext()).toHaveLength(2);
    expect(ledger.inContextPaths()).toEqual([]);
    expect(
      ledger.checkMutation({
        path: "/tmp/a.ts",
        exists: true,
        currentHash: hashContent("a"),
      }).status,
    ).toBe("out-of-context");
    fullRead(ledger, "/tmp/a.ts", "a");
    expect(ledger.inContextPaths()).toEqual([normalizeLedgerPath("/tmp/a.ts")]);
    expect(
      ledger.checkMutation({
        path: "/tmp/a.ts",
        exists: true,
        currentHash: hashContent("a"),
      }).allowed,
    ).toBe(true);
  });

  test("warn mode allows but flags the warning; off mode is inert", () => {
    const warn = new ReadLedger("warn");
    const warned = warn.checkMutation({ path: "/tmp/x.ts", exists: true, tool: "write" });
    expect(warned.allowed).toBe(true);
    expect(warned.warning).toBe(true);
    expect(warned.status).toBe("missing");

    const off = new ReadLedger("off");
    const skipped = off.checkMutation({ path: "/tmp/x.ts", exists: true, tool: "write" });
    expect(skipped.allowed).toBe(true);
    expect(skipped.warning).toBe(false);
    expect(skipped.status).toBe("off");
  });

  test("mode parsing defaults to enforce", () => {
    expect(parseReadIntegrityMode(undefined)).toBe("enforce");
    expect(parseReadIntegrityMode("nonsense")).toBe("enforce");
    expect(parseReadIntegrityMode("warn")).toBe("warn");
    expect(parseReadIntegrityMode("off")).toBe("off");
  });
});

describe("read output", () => {
  test("states the line range above the body", async () => {
    const dir = await workspace();
    const path = join(dir, "a.ts");
    const body = "one\ntwo\nthree\n";
    await Bun.write(path, body);
    const deps: ExecuteDeps = {
      localDir: dir,
      completedActions: [],
      searchBudget: {} as SearchBudget,
      markRepoMapDirty: () => {},
      onTaskBranch: () => {},
    };
    const gen = executeBuiltinTool(
      {
        tool: "read",
        targetFile: "a.ts",
        displayPath: "a.ts",
        filePath: path,
        content: null,
        target: null,
        replacement: null,
        cmd: null,
        readBody: body,
      },
      deps,
    );
    let next = await gen.next();
    while (!next.done) next = await gen.next();
    const out = next.value;
    expect(out.readOk).toBe(true);
    expect(out.readTruncated).toBe(false);
    expect(out.readRange).toBe("[a.ts: lines 1-3 of 3]");
    expect(out.output).toStartWith(body);
    expect(out.output).toMatch(/\[hash [0-9a-f]{12}\]$/);
  });

  test("formatReadRange makes truncation explicit", () => {
    expect(formatReadRange("src/a.ts", 1, 200, 900, false)).toBe("[src/a.ts: lines 1-200 of 900]");
    expect(formatReadRange("src/a.ts", 1, 200, 900, true)).toBe(
      "[src/a.ts: lines 1-200 of 900, truncated]",
    );
  });
});
