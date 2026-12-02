import { describe, expect, test } from "bun:test";
import {
  changeVerificationMessage,
  changeWarningMessage,
  findUnchangedChangeClaims,
} from "./change-claims";
import type { ChangeCheck } from "./falsification";

const check = (over: Partial<ChangeCheck> = {}): ChangeCheck => ({
  path: "/workspace/hello.ts",
  status: "unchanged",
  changed: false,
  before: "abc",
  after: "abc",
  ...over,
});

describe("change claims", () => {
  test("a claimed edit with an unchanged hash is a claim to correct", () => {
    const claims = findUnchangedChangeClaims(
      "I have removed the first line from `hello.ts`. The file now contains the rest.",
      [check()],
    );
    expect(claims).toHaveLength(1);
    expect(claims[0]?.path).toBe("hello.ts");
    expect(changeVerificationMessage(claims)).toContain("identical to the start of this turn");
    expect(changeVerificationMessage(claims)).toContain("read-only verification phase");
    expect(changeVerificationMessage(claims)).toContain(
      "I have removed the first line from `hello.ts`",
    );
    expect(changeWarningMessage(claims)).toContain("cannot verify");
  });

  test("a claim on a file that actually changed is accepted", () => {
    const claims = findUnchangedChangeClaims("I updated hello.ts.", [
      check({ status: "changed", changed: true, after: "def" }),
    ]);
    expect(claims).toEqual([]);
  });

  test("created and deleted files count as changes", () => {
    const created = check({
      path: "/workspace/new.ts",
      status: "created",
      changed: true,
      before: null,
    });
    const deleted = check({
      path: "/workspace/old.ts",
      status: "deleted",
      changed: true,
      after: null,
    });
    expect(
      findUnchangedChangeClaims("I created new.ts and deleted old.ts.", [created, deleted]),
    ).toEqual([]);
  });

  test("plans, negations and questions do not trigger", () => {
    const message = [
      "I will remove the line from hello.ts.",
      "I did not change hello.ts.",
      "Should I change hello.ts?",
    ].join("\n");
    expect(findUnchangedChangeClaims(message, [check()])).toEqual([]);
  });

  test("a path the user did not name is not checked at turn level", () => {
    const claims = findUnchangedChangeClaims("I edited other.ts.", [check()]);
    expect(claims).toEqual([]);
  });

  test("matches a nested path by suffix", () => {
    const claims = findUnchangedChangeClaims("I fixed src/hello.ts.", [
      check({ path: "/workspace/src/hello.ts" }),
    ]);
    expect(claims).toHaveLength(1);
  });
});
