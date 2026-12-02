import { describe, expect, test } from "bun:test";
import { AcpSessionTracker } from "./session-tracker";

const user = (text: string) => ({ role: "user", content: text });
const assistant = (text: string) => ({ role: "assistant", content: text });

describe("AcpSessionTracker", () => {
  test("opens a session on the first call and sends the whole transcript", () => {
    const tracker = new AcpSessionTracker();
    const plan = tracker.plan([user("one"), user("two")]);
    expect(plan).toEqual({ action: "new", deltaStart: 0 });
  });

  test("reuses the session and sends only the appended tail", () => {
    const tracker = new AcpSessionTracker();
    const first = [user("one")];
    expect(tracker.plan(first)).toEqual({ action: "new", deltaStart: 0 });
    tracker.noteOpen();
    tracker.noteSent(first);
    tracker.noteOutput("answer one");

    const plan = tracker.plan([user("one"), assistant("answer one"), user("two")]);
    // The assistant echo is skipped, so only the new user message is sent.
    expect(plan).toEqual({ action: "reuse", deltaStart: 2 });
  });

  test("does not skip an assistant message it did not produce", () => {
    const tracker = new AcpSessionTracker();
    const first = [user("one")];
    tracker.plan(first);
    tracker.noteOpen();
    tracker.noteSent(first);
    tracker.noteOutput("answer one");

    const plan = tracker.plan([user("one"), assistant("something else")]);
    expect(plan).toEqual({ action: "reuse", deltaStart: 1 });
  });

  test("resets when the transcript diverges", () => {
    const tracker = new AcpSessionTracker();
    const first = [user("one")];
    tracker.plan(first);
    tracker.noteOpen();
    tracker.noteSent(first);

    const plan = tracker.plan([user("different")]);
    expect(plan).toEqual({ action: "reset", deltaStart: 0 });
  });

  test("resets when compaction shortens the transcript", () => {
    const tracker = new AcpSessionTracker();
    const first = [user("one"), user("two"), user("three")];
    tracker.plan(first);
    tracker.noteOpen();
    tracker.noteSent(first);

    const plan = tracker.plan([user("three")]);
    expect(plan).toEqual({ action: "reset", deltaStart: 0 });
  });

  test("a closed session starts over", () => {
    const tracker = new AcpSessionTracker();
    const first = [user("one")];
    tracker.plan(first);
    tracker.noteOpen();
    tracker.noteSent(first);
    tracker.noteClosed();

    const plan = tracker.plan([user("one"), user("two")]);
    expect(plan).toEqual({ action: "new", deltaStart: 0 });
  });

  test("a failed prompt clears the transcript so nothing is replayed", () => {
    const tracker = new AcpSessionTracker();
    const first = [user("one")];
    tracker.plan(first);
    tracker.noteOpen();
    tracker.noteSent(first);
    // A prompt error calls noteClosed before the next attempt.
    tracker.noteClosed();

    expect(tracker.plan([user("one")])).toEqual({ action: "new", deltaStart: 0 });
  });

  test("planning alone does not claim the transcript was sent", () => {
    const tracker = new AcpSessionTracker();
    tracker.noteOpen();
    tracker.plan([user("one")]);

    // Without noteSent the session holds nothing, so the next call starts over.
    expect(tracker.plan([user("one"), user("two")])).toEqual({ action: "reuse", deltaStart: 0 });
  });

  test("ignores whitespace and key order when fingerprinting", () => {
    const tracker = new AcpSessionTracker();
    const first = [{ role: "user", content: { text: "hi", extra: 1 } }];
    tracker.plan(first);
    tracker.noteOpen();
    tracker.noteSent(first);

    const plan = tracker.plan([{ role: "user", content: { extra: 1, text: "hi" } }, user("next")]);
    expect(plan.action).toBe("reuse");
    expect(plan.deltaStart).toBe(1);
  });
});
