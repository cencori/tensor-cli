import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { globWorkspace, grepWorkspace } from "./search";

const dirs: string[] = [];

const workspace = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "tensor-search-"));
  dirs.push(dir);
  return dir;
};

const write = async (root: string, rel: string, body: string): Promise<void> => {
  const full = join(root, rel);
  await mkdir(join(full, ".."), { recursive: true });
  await writeFile(full, body, "utf8");
};

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe("grepWorkspace", () => {
  test("finds matching lines with path and line number", async () => {
    const dir = await workspace();
    await write(dir, "src/a.ts", "const alpha = 1;\nconst beta = 2;\n");
    await write(dir, "src/b.ts", "const alpha = 3;\n");
    const out = await grepWorkspace(dir, "alpha");
    expect(out).toContain("src/a.ts:1: const alpha = 1;");
    expect(out).toContain("src/b.ts:1: const alpha = 3;");
    expect(out).toContain("[grep:");
  });

  test("accepts /pattern/flags syntax", async () => {
    const dir = await workspace();
    await write(dir, "a.ts", "const Alpha = 1;\n");
    expect(await grepWorkspace(dir, "/alpha/i")).toContain("a.ts:1:");
    expect(await grepWorkspace(dir, "/alpha/")).toContain("No matches");
  });

  test("reports invalid regular expressions instead of throwing", async () => {
    const dir = await workspace();
    const out = await grepWorkspace(dir, "(");
    expect(out).toStartWith("Failed to grep:");
  });

  test("limits the search to the given scope", async () => {
    const dir = await workspace();
    await write(dir, "src/a.ts", "needle\n");
    await write(dir, "other/b.ts", "needle\n");
    const out = await grepWorkspace(dir, "needle", "src");
    expect(out).toContain("src/a.ts");
    expect(out).not.toContain("other/b.ts");
  });

  test("refuses a scope outside the workspace", async () => {
    const dir = await workspace();
    const out = await grepWorkspace(dir, "needle", "../");
    expect(out).toContain("outside the workspace");
  });

  test("skips vendored directories and binary files", async () => {
    const dir = await workspace();
    await write(dir, "src/a.ts", "needle\n");
    await write(dir, "node_modules/pkg/b.ts", "needle\n");
    await write(dir, "blob.bin", "needle\u0000binary");
    const out = await grepWorkspace(dir, "needle");
    expect(out).toContain("src/a.ts");
    expect(out).not.toContain("node_modules");
    expect(out).not.toContain("blob.bin");
  });

  test("caps matches", async () => {
    const dir = await workspace();
    await write(dir, "a.ts", Array.from({ length: 20 }, () => "needle").join("\n"));
    const out = await grepWorkspace(dir, "needle", ".", { maxMatches: 5 });
    expect(out.split("\n").filter((l) => l.includes("needle")).length).toBe(5);
    expect(out).toContain("stopped at 5 matches");
  });
});

describe("globWorkspace", () => {
  test("lists matching files relative to the workspace", async () => {
    const dir = await workspace();
    await write(dir, "src/a.ts", "");
    await write(dir, "src/deep/b.ts", "");
    await write(dir, "src/c.txt", "");
    const out = await globWorkspace(dir, "**/*.ts");
    expect(out).toContain("src/a.ts");
    expect(out).toContain("src/deep/b.ts");
    expect(out).not.toContain("src/c.txt");
  });

  test("scopes the glob under the given directory", async () => {
    const dir = await workspace();
    await write(dir, "src/a.ts", "");
    await write(dir, "test/b.ts", "");
    const out = await globWorkspace(dir, "**/*.ts", "src");
    expect(out).toContain("src/a.ts");
    expect(out).not.toContain("test/b.ts");
  });

  test("skips vendored directories", async () => {
    const dir = await workspace();
    await write(dir, "src/a.ts", "");
    await write(dir, "node_modules/b.ts", "");
    const out = await globWorkspace(dir, "**/*.ts");
    expect(out).toContain("src/a.ts");
    expect(out).not.toContain("node_modules");
  });

  test("rejects patterns that escape the workspace", async () => {
    const dir = await workspace();
    expect(await globWorkspace(dir, "../*.ts")).toContain("outside the workspace");
    expect(await globWorkspace(dir, "/etc/*")).toContain("relative to the workspace");
  });

  test("reports an empty pattern", async () => {
    const dir = await workspace();
    expect(await globWorkspace(dir, "  ")).toContain("Failed to glob");
  });

  test("caps the number of files", async () => {
    const dir = await workspace();
    for (let i = 0; i < 10; i++) await write(dir, `f${i}.ts`, "");
    const out = await globWorkspace(dir, "*.ts", ".", { maxMatches: 3 });
    expect(out).toContain("stopped at 3 files");
  });
});
