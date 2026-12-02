import { describe, expect, test } from "bun:test";
import { prematureCompletionFollowUp } from "./completion-guard";

describe("prematureCompletionFollowUp", () => {
  test("research promises survive a neutral closing explanation", () => {
    for (const message of [
      "The API includes sessions and tools. I’m pulling the architecture pages next so the recommendation reflects its actual control plane, not just the overview.",
      "I’ll isolate which markdown endpoints are reachable, capture the successful pages, and build the scope comparison. This avoids letting one slow endpoint block the research again.",
      "I’m writing the report now. The budget claims will be clearly labeled.",
      "I'll verify the fourth endpoint. That will complete the comparison.",
    ]) expect(prematureCompletionFollowUp(message)).not.toBeNull();
  });

  test("completed answers do not inherit their opening promises", () => {
    for (const message of [
      "I'll read the docs. Done. The comparison is complete.",
      "I’m checking both options.\n\nThe first option supports sessions; the second supports stateless requests.",
      "I'll explain the fix. The parser now distinguishes commentary from a final answer.",
      "I’ll pull the docs. I cannot continue because access requires your approval. The request needs a signed-in account.",
      "Tell me which option you prefer and I'll implement it. Both are supported.",
      "Done — the background is now navy blue. Not verified: the rendered pixel itself. Tell me the vibe and I'll tune the values.",
    ]) expect(prematureCompletionFollowUp(message)).toBeNull();
  });
  test("catches the dangling-preamble stall", () => {
    expect(
      prematureCompletionFollowUp("I'll take a look at the workspace to see what the project is."),
    ).not.toBeNull();
  });

  test("catches explicit promises to keep working", () => {
    for (const message of [
      "Let me fix that.",
      "Let me find the desktop app's system prompt first.",
      "Almost — I'll verify the full diff and then give you the summary.",
      "The patch is in. I still need to run the focused tests.",
      "The implementation is not finished.",
      "The tests are still failing.",
      "Remaining work:\n- repair the parser\n- run the tests",
    ]) {
      expect(prematureCompletionFollowUp(message)).not.toBeNull();
    }
  });

  test("accepts real terminal handoffs", () => {
    for (const message of [
      "Done. The tests pass.",
      "I found the cause and documented it; no files were changed.",
      "I can't continue because the signing certificate is missing. Please provide it.",
      "The tests pass. Want me to explain any part of the implementation?",
      "Thanks — let me know if you want a walkthrough.",
    ]) {
      expect(prematureCompletionFollowUp(message)).toBeNull();
    }
  });

  test("accepts a turn that ends by asking the user to choose", () => {
    expect(
      prematureCompletionFollowUp(
        "The agent is configured and running. What would you like to do next?",
      ),
    ).toBeNull();
  });

  test("ignores promises that are only quoted or in code", () => {
    for (const message of [
      "> I'll run the tests next.\n\nThat quoted response caused the premature stop.",
      "```text\nLet me fix that.\n```\nThe parser test now passes.",
    ]) {
      expect(prematureCompletionFollowUp(message)).toBeNull();
    }
  });

  test("a promise after a filename is still a promise", () => {
    expect(
      prematureCompletionFollowUp(
        "That explains it. I'll update package.json and rerun the install.",
      ),
    ).not.toBeNull();
  });

  test("an offer conditional on the user is a finished answer", () => {
    expect(
      prematureCompletionFollowUp("Send me the failing test and I'll take a look."),
    ).toBeNull();
  });
});
