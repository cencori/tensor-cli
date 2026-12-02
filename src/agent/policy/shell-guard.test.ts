import { describe, expect, test } from "bun:test";
import {
  detectShellMisuse,
  detectShellMutation,
  type GuardedTool,
  isShellMutation,
  parseShellGuardMode,
  shellGuardMessage,
  shellMutationTargets,
} from "./shell-guard";

describe("shell guard", () => {
  test("flags file edits through shell", () => {
    const cases: Array<[string, GuardedTool]> = [
      ["sed -i 's/a/b/' src/a.ts", "edit"],
      ["sed --in-place 's/a/b/' src/a.ts", "edit"],
      ["perl -pi -e 's/a/b/' src/a.ts", "edit"],
      ["echo hi > src/a.ts", "write"],
      ["printf x >> README.md", "write"],
      ["cat > note.txt <<'EOF'\nhello\nEOF", "write"],
      ["echo hi | tee src/a.ts", "write"],
      ["python -c \"open('src/a.ts','w').write('x')\"", "write"],
      ["node -e \"require('fs').writeFileSync('a.ts','x')\"", "write"],
    ];
    for (const [cmd, tool] of cases) expect(detectShellMisuse(cmd)?.tool).toBe(tool);
  });

  test("flags file reads and searches through shell", () => {
    const cases: Array<[string, GuardedTool]> = [
      ["cat src/a.ts", "read"],
      ["head -n 20 src/a.ts", "read"],
      ["tail -f log.txt", "read"],
      ["sed -n '1,20p' src/a.ts", "read"],
      ["grep -rn foo src", "grep"],
      ["rg 'useMemo' src", "grep"],
      ["find . -name '*.ts'", "glob"],
    ];
    for (const [cmd, tool] of cases) expect(detectShellMisuse(cmd)?.tool).toBe(tool);
  });

  test("does not flag harmless or program-executing commands", () => {
    const commands = [
      "bun test",
      "bun test 2>&1 | tail -20",
      "npm run build > build.log",
      "bun run typecheck",
      "echo done > /dev/null",
      "echo done 2>/dev/null",
      "echo hi | grep h",
      "git status",
      "git diff --stat",
      "git grep foo",
      "bun -e 'console.log(1)'",
      "ls -la src",
      "node --version",
      "mkdir -p dist",
      "rm -f old.log",
      "rmdir empty-dir",
      "unlink stale.ts",
    ];
    for (const cmd of commands) expect(detectShellMisuse(cmd)).toBeNull();
  });

  test("separates file mutations from reads and deletes", () => {
    const mutations = [
      "sed -i 's/a/b/' src/a.ts",
      "echo hi > src/a.ts",
      "printf x >> README.md",
      "cat > note.txt <<'EOF'\nhello\nEOF",
      "echo hi | tee src/a.ts",
      "python -c \"open('src/a.ts','w').write('x')\"",
    ];
    for (const cmd of mutations) {
      const hit = detectShellMutation(cmd);
      expect(hit).not.toBeNull();
      if (hit) expect(isShellMutation(hit)).toBe(true);
    }

    const allowed = [
      "cat src/a.ts",
      "head -n 20 src/a.ts",
      "sed -n '1,20p' src/a.ts",
      "grep -rn foo src",
      "find . -name '*.ts'",
      "rm -f old.log",
      "rmdir empty-dir",
      "unlink stale.ts",
      "bun test",
    ];
    for (const cmd of allowed) expect(detectShellMutation(cmd)).toBeNull();
  });

  test("ignores operators inside quoted strings", () => {
    expect(detectShellMisuse('echo "a > b"')).toBeNull();
    expect(detectShellMisuse("printf 'x << y'")).toBeNull();
  });

  test("parses all three modes, defaulting to warn", () => {
    expect(parseShellGuardMode(undefined)).toBe("warn");
    expect(parseShellGuardMode("off")).toBe("off");
    expect(parseShellGuardMode("ENFORCE")).toBe("enforce");
    expect(parseShellGuardMode("nonsense")).toBe("warn");
  });

  test("names the files a mutating command writes", () => {
    expect(shellMutationTargets("sed -i 's/a/b/' src/a.ts")).toEqual([
      { path: "src/a.ts", mayCreate: false },
    ]);
    // -e's argument is the script, not a file operand.
    expect(shellMutationTargets("sed -i -e 's/a/b/' src/a.ts")).toEqual([
      { path: "src/a.ts", mayCreate: false },
    ]);
    expect(shellMutationTargets("perl -pi -e 's/a/b/' src/a.ts")).toEqual([
      { path: "src/a.ts", mayCreate: false },
    ]);
    expect(shellMutationTargets("echo hi > note.txt")).toEqual([
      { path: "note.txt", mayCreate: true },
    ]);
    expect(shellMutationTargets("echo hi | tee a.txt b.txt")).toEqual([
      { path: "a.txt", mayCreate: true },
      { path: "b.txt", mayCreate: true },
    ]);
    expect(shellMutationTargets("printf x >> README.md")).toEqual([
      { path: "README.md", mayCreate: true },
    ]);
  });

  test("skips targets it cannot pin to one file", () => {
    // Inline scripts have no static operand; the caller falls back to a tree diff.
    expect(shellMutationTargets("python -c \"open('a.ts','w').write('x')\"")).toEqual([]);
    expect(shellMutationTargets("echo hi > /dev/null")).toEqual([]);
    expect(shellMutationTargets("echo hi > $OUT")).toEqual([]);
    expect(shellMutationTargets("cat src/a.ts")).toEqual([]);
    // A deletion is not a content mutation here.
    expect(shellMutationTargets("rm -f old.log")).toEqual([]);
  });

  test("the message names the correct tool and its schema", () => {
    const hit = detectShellMisuse("sed -i 's/a/b/' src/a.ts");
    expect(hit).not.toBeNull();
    if (!hit) return;
    const warned = shellGuardMessage(hit, "warn");
    expect(warned).toContain("edit");
    expect(warned).toContain("targetFile");
    expect(warned).toContain("will run");
    const refused = shellGuardMessage(hit, "enforce");
    expect(refused).toContain("NOT run");
    expect(refused).toContain("target");
    expect(refused).toContain("writing and editing");
    expect(refused).toContain("deleting files");
    expect(refused).toContain("Do not retry");
  });
});
