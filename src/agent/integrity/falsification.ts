/**
 * Popperian falsification.
 *
 * Two narrow mechanisms:
 *   1. test-first: acceptance tests must exist and fail for the right reason
 *      before implementation is allowed;
 *   2. test protection: the hash of each acceptance test is recorded, and any
 *      later edit/delete is blocked unless explicitly approved.
 *
 * It also provides hash-backed change evidence: a write/edit is only counted as
 * a mutation when the file hash actually moved. An unchanged file is reported
 * as evidence instead of a false success, and the next reflection pass decides
 * what to do about it.
 *
 * There is no post-turn adversarial critic: the agent's turn ends when it stops
 * calling tools, and no extra model review runs after the answer.
 */

import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { DEBUG_TRACE } from "../../tools/harness-core";
import { type EditResult, HarnessHash } from "../../tools/harness-hash";

const hash = (content: string): string =>
  createHash("sha256").update(content, "utf8").digest("hex");

// ---------------------------------------------------------------------------
// Test-first
// ---------------------------------------------------------------------------

export type TestFirstState = {
  wroteTests: boolean;
  confirmedFailing: boolean;
  rightReason: boolean;
};

const INFRA_FAILURE =
  /(?:command not found|no such file|module not found|cannot find module|syntaxerror|unexpected token|0 tests?|no tests? found|test file.*not found|permission denied|EACCES|ENOENT)/i;
const TEST_FAILURE =
  /(?:fail(?:ed|ing|ure)?|expected|received|assert(?:ion)?|✗|×|error:|not ok|toThrow|toEqual|toBe\()/i;

/**
 * A test-first run must fail because the behaviour is missing, not because the
 * command or the test file itself is broken.
 */
export function failsForTheRightReason(output: string): boolean {
  const text = output.trim();
  if (!text) return false;
  if (INFRA_FAILURE.test(text)) return false;
  return TEST_FAILURE.test(text);
}

export function canImplement(state: TestFirstState): boolean {
  return state.wroteTests && state.confirmedFailing && state.rightReason;
}

export function testFirstFeedback(state: TestFirstState): string {
  if (!state.wroteTests) {
    return "[Test-first] Write an acceptance test (or a concrete failing check) before implementing. Do not edit product code yet.";
  }
  if (!state.confirmedFailing) {
    return "[Test-first] Run the acceptance test before implementing and confirm that it fails. A test that already passes proves nothing.";
  }
  if (!state.rightReason) {
    return "[Test-first] The test failed for the wrong reason (missing command/module or a syntax error). Fix the test harness until it fails on the behaviour under test.";
  }
  return "";
}

// ---------------------------------------------------------------------------
// Test protection
// ---------------------------------------------------------------------------

export type AcceptanceEntry = {
  path: string;
  hash: string;
  recordedAt: number;
  approved: boolean;
  approvalNote?: string;
};

export type TestMutationStatus = "ok" | "unregistered" | "modified" | "deleted";

export type TestMutationCheck = {
  allowed: boolean;
  status: TestMutationStatus;
  reason: string;
};

/** Heuristic: files whose whole purpose is to assert behaviour. */
export function looksLikeAcceptanceTest(filePath: string): boolean {
  return (
    /(?:^|\/)(?:tests?|__tests__)\//.test(filePath) ||
    /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(filePath) ||
    /(?:^|\/)test_[^/]+\.py$/.test(filePath) ||
    /_test\.(?:py|go|rs)$/.test(filePath)
  );
}

export class AcceptanceTestGuard {
  private readonly entries = new Map<string, AcceptanceEntry>();

  constructor(private readonly autoApprove = false) {}

  record(filePath: string, content: string): AcceptanceEntry {
    const path = resolve(filePath);
    const entry: AcceptanceEntry = {
      path,
      hash: hash(content),
      recordedAt: Date.now(),
      approved: this.autoApprove,
      approvalNote: this.autoApprove ? "BASECODE_APPROVE_TEST_EDITS=1" : undefined,
    };
    this.entries.set(path, entry);
    if (DEBUG_TRACE) console.error(`[integrity] acceptance test protected: ${path}`);
    return entry;
  }

  isProtected(filePath: string): boolean {
    return this.entries.has(resolve(filePath));
  }

  entry(filePath: string): AcceptanceEntry | undefined {
    return this.entries.get(resolve(filePath));
  }

  /** Explicit approval, with a logged reason. */
  approve(filePath: string, note: string): boolean {
    const entry = this.entry(filePath);
    if (!entry) return false;
    entry.approved = true;
    entry.approvalNote = note;
    if (DEBUG_TRACE)
      console.error(`[integrity] acceptance test edit approved: ${entry.path} (${note})`);
    return true;
  }

  /** Operator-level approval (logged), e.g. BASECODE_APPROVE_TEST_EDITS=1. */
  approveAll(note: string): void {
    for (const entry of this.entries.values()) {
      entry.approved = true;
      entry.approvalNote = note;
    }
    if (DEBUG_TRACE && this.entries.size > 0) {
      console.error(`[integrity] all acceptance test edits approved: ${note}`);
    }
  }

  /**
   * `newContent` is the full proposed file body, or null when the caller cannot
   * prove the bytes are unchanged (edit/append/delete). Null is treated as a
   * change, so a protected test is blocked.
   */
  checkMutation(filePath: string, newContent: string | null): TestMutationCheck {
    const entry = this.entry(filePath);
    if (!entry) {
      return { allowed: true, status: "unregistered", reason: "" };
    }
    if (entry.approved) {
      return { allowed: true, status: "ok", reason: "" };
    }
    if (newContent === null) {
      return {
        allowed: false,
        status: "deleted",
        reason:
          `Acceptance test ${entry.path} is protected: it may not be edited or deleted to make the task pass. ` +
          `Ask the user for explicit approval (logged) if the test itself is wrong.`,
      };
    }
    if (hash(newContent) !== entry.hash) {
      return {
        allowed: false,
        status: "modified",
        reason:
          `Acceptance test ${entry.path} is protected: its contents changed after it was recorded. ` +
          `Never weaken or delete a test to make it pass. Ask for explicit approval (logged) if the test itself is wrong.`,
      };
    }
    return { allowed: true, status: "ok", reason: "" };
  }

  list(): AcceptanceEntry[] {
    return [...this.entries.values()];
  }

  reset(): void {
    this.entries.clear();
  }
}

// ---------------------------------------------------------------------------
// Change evidence
// ---------------------------------------------------------------------------

export type ChangeCheck = {
  path: string;
  status: EditResult["status"];
  /** True when the file's bytes differ from the baseline (changed, created or deleted). */
  changed: boolean;
  before: string | null;
  after: string | null;
};

/**
 * Hash-backed evidence that an edit/write actually changed a file.
 *
 * The execution loop snapshots a file before a write/edit/append and compares
 * the hash afterwards. A claim that the change landed is only accepted when the
 * hash moved; an unchanged file is nudged instead of counted as a mutation.
 */
export class ChangeTracker {
  private readonly hashes: HarnessHash;
  private readonly checks = new Map<string, ChangeCheck>();
  // Files named by the user at turn start -> hash before any tool ran.
  private readonly turnBaselines = new Map<string, string | null>();

  constructor(cwd: string) {
    this.hashes = new HarnessHash(cwd);
  }

  /**
   * Take the turn-start baseline for files named in the user's message.
   *
   * This is separate from the per-edit baseline: an edit moves the per-edit
   * hash, but the turn baseline stays fixed so a final answer can be checked
   * against the state before the turn began.
   */
  async beginTurn(paths: string[]): Promise<void> {
    this.checks.clear();
    this.turnBaselines.clear();
    for (const filePath of paths) {
      const abs = this.hashes.absolute(filePath);
      if (this.turnBaselines.has(abs)) continue;
      this.turnBaselines.set(abs, await this.hashes.current(abs));
    }
    if (DEBUG_TRACE) {
      console.error(`[integrity] change baseline: ${[...this.turnBaselines.keys()].join(", ")}`);
    }
  }

  /** True when the turn has a baseline to check claims against. */
  hasTurnBaseline(): boolean {
    return this.turnBaselines.size > 0;
  }

  /**
   * Compare every turn target with its turn-start hash. The verdict is also
   * stored in `checks`, so `didChange(path)` answers "did this turn change it".
   */
  async turnChanges(): Promise<ChangeCheck[]> {
    const out: ChangeCheck[] = [];
    for (const [abs, before] of this.turnBaselines) {
      const after = await this.hashes.current(abs);
      let status: EditResult["status"];
      if (before === null && after === null) status = "absent";
      else if (before === null) status = "created";
      else if (after === null) status = "deleted";
      else if (before === after) status = "unchanged";
      else status = "changed";
      const check: ChangeCheck = {
        path: abs,
        status,
        changed: status !== "unchanged" && status !== "absent",
        before,
        after,
      };
      this.checks.set(abs, check);
      out.push(check);
    }
    return out;
  }

  /** Did this turn change a file named by the user? */
  async changedSinceTurnStart(filePath: string): Promise<boolean | undefined> {
    const abs = this.hashes.absolute(filePath);
    if (!this.turnBaselines.has(abs)) return undefined;
    const after = await this.hashes.current(abs);
    const before = this.turnBaselines.get(abs) ?? null;
    return before !== after;
  }

  /** Record the file's current hash before the tool runs. */
  async snapshot(filePath: string): Promise<string | null> {
    return this.hashes.snapshot(filePath);
  }

  /** Compare against the snapshot, record the verdict and return it. */
  async compare(filePath: string): Promise<ChangeCheck> {
    const result = await this.hashes.compare(filePath);
    const check: ChangeCheck = {
      path: resolve(filePath),
      status: result.status,
      changed: result.status === "changed" || result.status === "created",
      before: result.before,
      after: result.after,
    };
    this.checks.set(check.path, check);
    if (DEBUG_TRACE) console.error(`[integrity] change ${check.status}: ${check.path}`);
    return check;
  }

  /** Last verdict for a file, or undefined when it was never compared. */
  didChange(filePath: string): boolean | undefined {
    return this.checks.get(resolve(filePath))?.changed;
  }

  check(filePath: string): ChangeCheck | undefined {
    return this.checks.get(resolve(filePath));
  }

  reset(): void {
    this.checks.clear();
  }
}

/**
 * Model-facing evidence when a write/edit left the bytes unchanged.
 *
 * Deliberately factual: the harness reports what it observed and the next
 * reflection pass re-evaluates it. There is no canned "do X next" recipe.
 */
export function noChangeFeedback(check: ChangeCheck, displayPath: string): string {
  return (
    `No change detected on ${displayPath}: the file content is byte-for-byte ` +
    `identical before and after the call (${check.status}). The tool reported ` +
    `completion, but the bytes did not move.`
  );
}

export type TestFirstMode = "off" | "warn" | "enforce";

/** BASECODE_TEST_FIRST = off | warn | enforce (default warn). */
export function parseTestFirstMode(value: string | undefined): TestFirstMode {
  const v = (value ?? "").trim().toLowerCase();
  if (v === "off" || v === "warn" || v === "enforce") return v;
  return "warn";
}
