import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { diffFailureReason, findRepoGuide, repoGuideFileNames, sumNumstat } from "./harness-utils";

/**
 * `git diff --numstat` parsing. The status bar must keep working when git
 * reports binary files ("-") or when the diff command fails entirely (null).
 */
describe("sumNumstat", () => {
  test("sums additions and deletions and counts files", () => {
    expect(sumNumstat("3\t1\tsrc/a.ts\n10\t0\tsrc/b.ts\n")).toEqual({
      files: 2,
      additions: 13,
      deletions: 1,
    });
  });

  test("treats binary entries as zero-line changes", () => {
    expect(sumNumstat("-\t-\tassets/logo.png\n")).toEqual({
      files: 1,
      additions: 0,
      deletions: 0,
    });
  });

  test("returns zeros when git diff failed", () => {
    expect(sumNumstat(null)).toEqual({ files: 0, additions: 0, deletions: 0 });
    expect(sumNumstat("")).toEqual({ files: 0, additions: 0, deletions: 0 });
  });
});

describe("diffFailureReason", () => {
  test("names the common failure modes", () => {
    expect(
      diffFailureReason("fatal: unable to read eab340ad317a93781642d4ecf1a84dc9edebc23f"),
    ).toBe("corrupt git object");
    expect(diffFailureReason("fatal: bad revision 'HEAD'")).toBe("no commits yet");
    expect(
      diffFailureReason("fatal: not a git repository (or any of the parent directories)"),
    ).toBe("not a git repo");
    expect(diffFailureReason("spawn git ENOENT")).toBe("git unavailable");
    expect(diffFailureReason("something else")).toBe("git diff failed");
  });
});

const withTempRepo = async (
  files: Record<string, string>,
  run: (dir: string) => Promise<void>,
): Promise<void> => {
  const dir = await mkdtemp(join(tmpdir(), "tensor-repo-guide-"));
  try {
    for (const [name, content] of Object.entries(files)) {
      const path = join(dir, name);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, content);
    }
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

describe("findRepoGuide", () => {
  test("looks for TENSOR.md and AGENTS.md by default", () => {
    const names = repoGuideFileNames().map((name) => name.toLowerCase());
    expect(names).toContain("tensor.md");
    expect(names).toContain("agents.md");
  });

  test("loads TENSOR.md from the repo root", async () => {
    await withTempRepo({ "TENSOR.md": "# Tensor\nhello" }, async (dir) => {
      const guide = await findRepoGuide(dir);
      expect(guide?.name).toBe("TENSOR.md");
      expect(guide?.path).toBe("TENSOR.md");
      expect(guide?.content).toContain("# Tensor");
    });
  });

  test("falls back to AGENTS.md when there is no TENSOR.md", async () => {
    await withTempRepo({ "AGENTS.md": "# Agents\nrules" }, async (dir) => {
      const guide = await findRepoGuide(dir);
      expect(guide?.name).toBe("AGENTS.md");
      expect(guide?.path).toBe("AGENTS.md");
      expect(guide?.content).toContain("# Agents");
    });
  });

  test("matches agents.md case-insensitively", async () => {
    await withTempRepo({ "agents.md": "# lower\ncase" }, async (dir) => {
      const guide = await findRepoGuide(dir);
      expect(guide?.name).toBe("agents.md");
      expect(guide?.content).toContain("# lower");
    });
  });

  test("prefers TENSOR.md over AGENTS.md when both exist", async () => {
    await withTempRepo({ "AGENTS.md": "agents", "TENSOR.md": "tensor" }, async (dir) => {
      const guide = await findRepoGuide(dir);
      expect(guide?.name).toBe("TENSOR.md");
      expect(guide?.content).toBe("tensor");
    });
  });

  test("prefers a root guide over a nested one, even across file names", async () => {
    await withTempRepo(
      {
        "AGENTS.md": "root agents",
        "packages/app/TENSOR.md": "nested tensor",
      },
      async (dir) => {
        const guide = await findRepoGuide(dir);
        expect(guide?.name).toBe("AGENTS.md");
        expect(guide?.path).toBe("AGENTS.md");
        expect(guide?.content).toBe("root agents");
      },
    );
  });

  test("returns null when neither file exists", async () => {
    await withTempRepo({ "src/index.ts": "export {};" }, async (dir) => {
      expect(await findRepoGuide(dir)).toBeNull();
    });
  });
});
