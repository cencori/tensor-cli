import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HarnessHash } from "./harness-hash";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const workspace = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "tensor-hash-"));
  dirs.push(dir);
  return dir;
};

describe("HarnessHash", () => {
  test("detects created, changed, unchanged, deleted and absent files", async () => {
    const dir = await workspace();
    const file = join(dir, "a.ts");
    const hashes = new HarnessHash(dir);

    await hashes.snapshot(file);
    expect(await hashes.compare(file)).toMatchObject({ status: "absent" });

    await writeFile(file, "one\n");
    await hashes.snapshot(file);
    await writeFile(file, "two\n");
    expect(await hashes.compare(file)).toMatchObject({ status: "changed" });

    await hashes.snapshot(file);
    expect(await hashes.compare(file)).toMatchObject({ status: "unchanged" });

    await unlink(file);
    await hashes.snapshot(file);
    await writeFile(file, "back\n");
    expect(await hashes.compare(file)).toMatchObject({ status: "created" });

    await hashes.snapshot(file);
    await unlink(file);
    expect(await hashes.compare(file)).toMatchObject({ status: "deleted" });
  });

  test("trackEdit snapshots and compares around an edit", async () => {
    const dir = await workspace();
    const file = join(dir, "a.ts");
    await writeFile(file, "before\n");
    const hashes = new HarnessHash(dir);

    const result = await hashes.trackEdit(file, () => writeFile(file, "after\n"));
    expect(result.status).toBe("changed");
  });

  test("compare requires a snapshot", async () => {
    const dir = await workspace();
    const hashes = new HarnessHash(dir);
    await expect(hashes.compare(join(dir, "missing.ts"))).rejects.toThrow("No snapshot");
  });
});
