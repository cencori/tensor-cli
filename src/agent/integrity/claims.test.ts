import { describe, expect, test } from "bun:test";
import { claimCorrectionMessage, findUnreadReadClaims, MAX_CLAIM_CORRECTIONS } from "./claims";
import { hashContent, normalizeLedgerPath, ReadLedger } from "./read-ledger";

const ledgerWith = (paths: string[], body = "body"): ReadLedger => {
  const ledger = new ReadLedger("enforce");
  for (const path of paths) {
    ledger.recordRead({
      path,
      startLine: 1,
      endLine: 1,
      totalLines: 1,
      hash: hashContent(body),
      truncated: false,
    });
  }
  return ledger;
};

describe("read claims", () => {
  test("an unread-file claim is detected", () => {
    const ledger = ledgerWith([]);
    const claims = findUnreadReadClaims("I read `src/auth.ts` and reviewed src/db.ts.", ledger);
    expect(claims.map((c) => c.path).sort()).toEqual(["src/auth.ts", "src/db.ts"]);
    expect(claimCorrectionMessage(claims)).toContain("no in-context read");
  });

  test("a claim backed by the ledger is accepted", () => {
    const ledger = ledgerWith(["src/auth.ts"]);
    expect(findUnreadReadClaims("I read src/auth.ts.", ledger)).toEqual([]);
    expect(ledger.hasPath("src/auth.ts")).toBe(true);
  });

  test("plans and future tense do not trigger a correction", () => {
    const ledger = ledgerWith([]);
    for (const message of [
      "I will read src/auth.ts next.",
      "Let me check src/auth.ts.",
      "Next I'll review src/db.ts.",
      "I'm going to inspect src/router.ts.",
      "We should read package.json.",
    ]) {
      expect(findUnreadReadClaims(message, ledger)).toEqual([]);
    }
  });

  test("bare path mentions and questions do not trigger a correction", () => {
    const ledger = ledgerWith([]);
    for (const message of [
      "The entry point is src/index.ts.",
      "Did I read src/auth.ts?",
      "I did not read src/auth.ts.",
      "I haven't reviewed src/db.ts yet.",
    ]) {
      expect(findUnreadReadClaims(message, ledger)).toEqual([]);
    }
  });

  test("an out-of-context read must be re-read before claiming it", () => {
    const ledger = ledgerWith(["src/auth.ts"]);
    ledger.markAllOutOfContext();
    expect(findUnreadReadClaims("I read src/auth.ts.", ledger)).toHaveLength(1);
  });

  test("correction budget is two", () => {
    expect(MAX_CLAIM_CORRECTIONS).toBe(2);
  });
});

describe("compaction and the ledger", () => {
  test("entries removed from context are invalidated, kept ones survive", () => {
    const ledger = ledgerWith(["src/a.ts", "src/b.ts"]);
    const changed = ledger.markOutOfContextExcept(["src/a.ts"]);
    expect(changed).toBe(1);
    expect(ledger.hasPath("src/a.ts")).toBe(true);
    expect(ledger.hasPath("src/b.ts")).toBe(false);
    expect(ledger.inContextPaths()).toEqual([normalizeLedgerPath("src/a.ts")]);
  });

  test("the injected summary names the files still in context", () => {
    const ledger = ledgerWith(["src/a.ts", "src/b.ts"]);
    ledger.markOutOfContextExcept(["src/a.ts"]);
    expect(ledger.summary()).toContain(normalizeLedgerPath("src/a.ts"));
    expect(ledger.summary()).not.toContain(normalizeLedgerPath("src/b.ts"));
  });
});
