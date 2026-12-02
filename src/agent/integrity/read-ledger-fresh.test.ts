import { describe, expect, test } from "bun:test";
import { hashContent, ReadLedger } from "./read-ledger";

const read = (ledger: ReadLedger, path: string, body: string) =>
  ledger.recordRead({
    path,
    startLine: 1,
    endLine: Math.max(1, body.split("\n").length),
    totalLines: Math.max(1, body.split("\n").length),
    hash: hashContent(body),
    truncated: false,
  });

describe("read ledger freshness", () => {
  test("a full read with matching bytes is fresh", () => {
    const ledger = new ReadLedger("enforce");
    read(ledger, "/tmp/a.ts", "body");
    expect(ledger.isFreshRead("/tmp/a.ts", hashContent("body"))).toBe(true);
    expect(ledger.isFullyRead("/tmp/a.ts")).toBe(true);
  });

  test("changed bytes make the record stale so a re-read is allowed", () => {
    const ledger = new ReadLedger("enforce");
    read(ledger, "/tmp/a.ts", "old");
    expect(ledger.isFreshRead("/tmp/a.ts", hashContent("new"))).toBe(false);
    expect(ledger.isFullyRead("/tmp/a.ts")).toBe(true);
  });

  test("lost records are restored by a re-read", () => {
    const ledger = new ReadLedger("enforce");
    read(ledger, "/tmp/a.ts", "body");
    ledger.invalidate("/tmp/a.ts");
    expect(ledger.isFreshRead("/tmp/a.ts", hashContent("body"))).toBe(false);
    expect(
      ledger.checkMutation({
        path: "/tmp/a.ts",
        exists: true,
        currentHash: hashContent("body"),
        tool: "edit",
      }).status,
    ).toBe("missing");

    read(ledger, "/tmp/a.ts", "body");
    expect(ledger.isFreshRead("/tmp/a.ts", hashContent("body"))).toBe(true);
    expect(
      ledger.checkMutation({
        path: "/tmp/a.ts",
        exists: true,
        currentHash: hashContent("body"),
        tool: "edit",
      }).allowed,
    ).toBe(true);
  });

  test("a partial or truncated read is never fresh", () => {
    const ledger = new ReadLedger("enforce");
    ledger.recordRead({
      path: "/tmp/partial.ts",
      startLine: 1,
      endLine: 2,
      totalLines: 10,
      hash: hashContent("body"),
      truncated: false,
    });
    expect(ledger.isFreshRead("/tmp/partial.ts", hashContent("body"))).toBe(false);

    ledger.recordRead({
      path: "/tmp/truncated.ts",
      startLine: 1,
      endLine: 1,
      totalLines: 1,
      hash: hashContent("body"),
      truncated: true,
    });
    expect(ledger.isFreshRead("/tmp/truncated.ts", hashContent("body"))).toBe(false);
  });
});
