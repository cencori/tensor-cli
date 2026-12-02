import { describe, expect, test } from "bun:test";
import { isReadOnlyShellCommand } from "./read-only-shell";

describe("isReadOnlyShellCommand", () => {
  test.each([
    "ls",
    "ls -la src",
    "rg -n TODO src",
    "grep -R foo .",
    "find . -name '*.ts'",
    "cat package.json",
    "sed -n '1,40p' src/cli.ts",
    "head -20 README.md",
    "wc -l src/agent/loop.ts",
    "git status",
    "git diff --stat",
    "git log --oneline -5",
    "git show HEAD:package.json",
    "pwd",
    "which bun",
    "cd src && ls",
    "ls | sort",
    "rg foo src || true",
    "FOO=1 ls",
    "bun --version",
  ])("allows read-only command %p", (cmd) => {
    expect(isReadOnlyShellCommand(cmd)).toBe(true);
  });

  test.each([
    "",
    "   ",
    "rm -rf src",
    "mv a b",
    "touch new-file",
    "echo hi",
    "echo hi > out.txt",
    "cat file >> out.txt",
    "npm install",
    "git commit -m wip",
    "git checkout .",
    "ls &",
    "ls; rm -rf src",
    "ls && npm install",
    "ls $(whoami)",
    "ls `whoami`",
    "cat < input",
    "sudo rm -rf src",
  ])("rejects mutating or unsafe command %p", (cmd) => {
    expect(isReadOnlyShellCommand(cmd)).toBe(false);
  });
});
