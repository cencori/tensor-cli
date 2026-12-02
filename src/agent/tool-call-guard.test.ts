import { describe, expect, test } from "bun:test";
import {
  callSignature,
  DUPLICATE_SKIP_AT,
  FAILURE_NUDGE_AT,
  FAILURE_STOP_AT,
  READ_ONLY_NUDGE_AT,
  READ_ONLY_STOP_AT,
  ToolCallGuard,
} from "./tool-call-guard";

const ok = { failed: false, mutated: false };
const mutated = { failed: false, mutated: true };
const failed = { failed: true, mutated: false };

describe("callSignature", () => {
  test("ignores JSON key order and whitespace", () => {
    const a = callSignature("edit", '{"path":"a.ts","old_string":"x","new_string":"y"}');
    const b = callSignature("edit", '{ "new_string": "y", "old_string": "x", "path": "a.ts" }');
    expect(a).toBe(b);
  });

  test("keeps different arguments apart", () => {
    expect(callSignature("read", '{"path":"a.ts"}')).not.toBe(
      callSignature("read", '{"path":"b.ts"}'),
    );
  });

  test("falls back to normalised text for invalid JSON", () => {
    expect(callSignature("shell", "  ls   -la ")).toBe("shell:ls -la");
  });
});

describe("ToolCallGuard duplicates", () => {
  test("allows a successful call until the duplicate limit", () => {
    const guard = new ToolCallGuard();
    const signature = callSignature("read", '{"path":"a.ts"}');

    for (let i = 0; i < DUPLICATE_SKIP_AT; i++) {
      expect(guard.before(signature).action).toBe("run");
      expect(guard.after(signature, ok).action).toBe("ok");
    }

    const skipped = guard.before(signature);
    expect(skipped.action).toBe("skip");
    if (skipped.action === "skip") {
      expect(skipped.failed).toBe(false);
      expect(skipped.reason).toContain("already ran");
    }
  });

  test("skips a third identical failed call instead of executing it again", () => {
    const guard = new ToolCallGuard();
    const signature = callSignature("edit", '{"path":"a.ts","old_string":"x","new_string":"y"}');

    expect(guard.before(signature).action).toBe("run");
    guard.after(signature, failed);
    expect(guard.before(signature).action).toBe("run");
    guard.after(signature, failed);

    const skipped = guard.before(signature);
    expect(skipped.action).toBe("skip");
    if (skipped.action === "skip") {
      expect(skipped.failed).toBe(true);
      expect(skipped.reason).toContain("already failed 2 times");
    }
  });
});

describe("ToolCallGuard failures", () => {
  test("nudges after consecutive failures and stops at the hard limit", () => {
    const guard = new ToolCallGuard();
    const signatures = Array.from({ length: FAILURE_STOP_AT }, (_, i) =>
      callSignature("read", JSON.stringify({ path: `missing-${i}.ts` })),
    );

    for (let i = 0; i < FAILURE_NUDGE_AT - 1; i++) {
      expect(guard.after(signatures[i] ?? "", failed).action).toBe("ok");
    }
    expect(guard.after(signatures[FAILURE_NUDGE_AT - 1] ?? "", failed).action).toBe("nudge");

    // Only one nudge per streak; the next failure is the stop.
    for (let i = FAILURE_NUDGE_AT; i < FAILURE_STOP_AT - 1; i++) {
      expect(guard.after(signatures[i] ?? "", failed).action).toBe("ok");
    }
    expect(guard.after(signatures[FAILURE_STOP_AT - 1] ?? "", failed).action).toBe("stop");
  });

  test("a success resets the failure streak", () => {
    const guard = new ToolCallGuard();
    guard.after("a", failed);
    guard.after("b", failed);
    guard.after("c", ok);
    expect(guard.after("d", failed).action).toBe("ok");
  });
});

describe("ToolCallGuard read-only budget", () => {
  test("nudges and then stops a build-mode turn that never writes", () => {
    const guard = new ToolCallGuard();
    for (let i = 0; i < READ_ONLY_NUDGE_AT - 1; i++) {
      expect(guard.after(`read-${i}`, ok).action).toBe("ok");
    }
    expect(guard.after("read-nudge", ok).action).toBe("nudge");

    for (let i = READ_ONLY_NUDGE_AT; i < READ_ONLY_STOP_AT - 1; i++) {
      expect(guard.after(`read-${i}`, ok).action).toBe("ok");
    }
    const stopped = guard.after("read-stop", ok);
    expect(stopped.action).toBe("stop");
    if (stopped.action === "stop") expect(stopped.reason).toContain("without changing a file");
  });

  test("a mutation resets the read-only streak", () => {
    const guard = new ToolCallGuard();
    for (let i = 0; i < READ_ONLY_NUDGE_AT; i++) guard.after(`read-${i}`, ok);
    expect(guard.after("edit", mutated).action).toBe("ok");

    // The budget starts again, so the next read-only call is not a stop.
    expect(guard.after("read-after", ok).action).toBe("ok");
  });

  test("a mutation clears duplicate counts so a stale result can be refreshed", () => {
    const guard = new ToolCallGuard();
    const read = callSignature("read", '{"path":"a.ts"}');

    for (let i = 0; i < DUPLICATE_SKIP_AT; i++) {
      expect(guard.before(read).action).toBe("run");
      guard.after(read, ok);
    }
    expect(guard.before(read).action).toBe("skip");

    // The file changed, so the transcript's copy is stale and the same read
    // must run again instead of being skipped.
    guard.after(callSignature("edit", '{"path":"a.ts"}'), mutated);
    expect(guard.before(read).action).toBe("run");
  });

  test("plan mode does not trip the no-write guard", () => {
    const guard = new ToolCallGuard();
    guard.notePlanMode(true);
    for (let i = 0; i < READ_ONLY_STOP_AT * 2; i++) {
      expect(guard.after(`read-${i}`, ok).action).toBe("ok");
    }
  });
});
