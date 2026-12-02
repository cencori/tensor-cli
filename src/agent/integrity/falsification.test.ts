import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AcceptanceTestGuard,
  ChangeTracker,
  canImplement,
  failsForTheRightReason,
  noChangeFeedback,
  parseTestFirstMode,
  testFirstFeedback,
} from "./falsification";

describe("test-first", () => {
  test("implementation is blocked until a test fails for the right reason", () => {
    expect(canImplement({ wroteTests: false, confirmedFailing: false, rightReason: false })).toBe(
      false,
    );
    expect(canImplement({ wroteTests: true, confirmedFailing: true, rightReason: true })).toBe(
      true,
    );
    expect(
      testFirstFeedback({ wroteTests: false, confirmedFailing: false, rightReason: false }),
    ).toContain("Write an acceptance test");
  });

  test("infrastructure failures are not the right reason", () => {
    expect(failsForTheRightReason("Expected 2, received 1")).toBe(true);
    expect(failsForTheRightReason("AssertionError: expected true")).toBe(true);
    expect(failsForTheRightReason("command not found: vitest")).toBe(false);
    expect(failsForTheRightReason("SyntaxError: Unexpected token")).toBe(false);
    expect(failsForTheRightReason("0 tests found")).toBe(false);
  });
});

describe("acceptance-test protection", () => {
  test("a modified acceptance test is blocked", () => {
    const guard = new AcceptanceTestGuard();
    guard.record("/tmp/acceptance.test.ts", "expect(add(1, 2)).toBe(3);");
    const check = guard.checkMutation("/tmp/acceptance.test.ts", "expect(add(1, 2)).toBe(4);");
    expect(check.allowed).toBe(false);
    expect(check.status).toBe("modified");
    expect(check.reason).toContain("Never weaken or delete a test");
  });

  test("editing or deleting a protected test is blocked until approved", () => {
    const guard = new AcceptanceTestGuard();
    guard.record("/tmp/acceptance.test.ts", "expect(true).toBe(true);");
    expect(guard.checkMutation("/tmp/acceptance.test.ts", null).allowed).toBe(false);
    expect(guard.approve("/tmp/acceptance.test.ts", "spec changed in ticket 42")).toBe(true);
    expect(guard.checkMutation("/tmp/acceptance.test.ts", null).allowed).toBe(true);
  });

  test("unregistered files and unchanged contents are allowed", () => {
    const guard = new AcceptanceTestGuard();
    expect(guard.checkMutation("/tmp/other.test.ts", null).status).toBe("unregistered");
    guard.record("/tmp/acceptance.test.ts", "same");
    expect(guard.checkMutation("/tmp/acceptance.test.ts", "same").allowed).toBe(true);
  });
});

describe("test-first mode", () => {
  test("defaults to warn and accepts enforce/off", () => {
    expect(parseTestFirstMode(undefined)).toBe("warn");
    expect(parseTestFirstMode("nonsense")).toBe("warn");
    expect(parseTestFirstMode("enforce")).toBe("enforce");
    expect(parseTestFirstMode("off")).toBe("off");
  });
});

describe("change evidence", () => {
  test("a claimed change is verified by the hash", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tensor-change-"));
    try {
      const file = join(dir, "a.ts");
      await writeFile(file, "before\n");
      const tracker = new ChangeTracker(dir);

      await tracker.snapshot(file);
      expect(tracker.didChange(file)).toBeUndefined();

      await writeFile(file, "after\n");
      const changed = await tracker.compare(file);
      expect(changed.changed).toBe(true);
      expect(tracker.didChange(file)).toBe(true);

      await tracker.snapshot(file);
      const unchanged = await tracker.compare(file);
      expect(unchanged.changed).toBe(false);
      expect(noChangeFeedback(unchanged, "a.ts")).toContain("No change detected");
      expect(noChangeFeedback(unchanged, "a.ts")).toContain("byte-for-byte");
      expect(noChangeFeedback(unchanged, "a.ts")).toContain("bytes did not move");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("the turn baseline is fixed at the start and survives per-edit snapshots", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tensor-turn-"));
    try {
      const file = join(dir, "a.ts");
      await writeFile(file, "before\n");
      const tracker = new ChangeTracker(dir);

      await tracker.beginTurn(["a.ts"]);
      expect(tracker.hasTurnBaseline()).toBe(true);
      expect((await tracker.turnChanges())[0]).toMatchObject({
        status: "unchanged",
        changed: false,
      });

      await tracker.snapshot(file);
      await writeFile(file, "after\n");
      expect((await tracker.compare(file)).changed).toBe(true);

      // The per-edit baseline moved, but the turn baseline still compares
      // against the state before the turn started.
      expect(await tracker.changedSinceTurnStart("a.ts")).toBe(true);
      expect((await tracker.turnChanges())[0]?.status).toBe("changed");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a file created after the turn started counts as a turn change", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tensor-turn-"));
    try {
      const file = join(dir, "new.ts");
      const tracker = new ChangeTracker(dir);
      await tracker.beginTurn(["new.ts"]);
      expect((await tracker.turnChanges())[0]?.status).toBe("absent");

      await writeFile(file, "created\n");
      expect((await tracker.turnChanges())[0]).toMatchObject({ status: "created", changed: true });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
