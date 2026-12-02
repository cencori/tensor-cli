import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { compareImages } from "./design-compare";

const dirs: string[] = [];

const tempDir = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "tensor-diff-"));
  dirs.push(dir);
  return dir;
};

const solid = async (
  path: string,
  width: number,
  height: number,
  color: { r: number; g: number; b: number; alpha: number },
): Promise<void> => {
  await sharp({ create: { width, height, channels: 4, background: color } })
    .png()
    .toFile(path);
};

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("image diff", () => {
  test("identical images report no change", async () => {
    const dir = await tempDir();
    const a = join(dir, "a.png");
    const b = join(dir, "b.png");
    await solid(a, 20, 10, { r: 255, g: 255, b: 255, alpha: 1 });
    await solid(b, 20, 10, { r: 255, g: 255, b: 255, alpha: 1 });

    const diff = await compareImages(a, b);
    expect(diff.width).toBe(20);
    expect(diff.height).toBe(10);
    expect(diff.changedPixels).toBe(0);
    expect(diff.percent).toBe(0);
    expect(diff.bbox).toBeNull();
  });

  test("opposite colors report every pixel", async () => {
    const dir = await tempDir();
    const a = join(dir, "a.png");
    const b = join(dir, "b.png");
    const out = join(dir, "diff.png");
    await solid(a, 10, 10, { r: 255, g: 255, b: 255, alpha: 1 });
    await solid(b, 10, 10, { r: 0, g: 0, b: 0, alpha: 1 });

    const diff = await compareImages(a, b, out);
    expect(diff.changedPixels).toBe(100);
    expect(diff.percent).toBe(100);
    expect(diff.meanDelta).toBeGreaterThan(190);
    expect(diff.bbox).toEqual({ x: 0, y: 0, width: 10, height: 10 });
    expect(existsSync(out)).toBe(true);
  });

  test("resizes the actual image to the expected size", async () => {
    const dir = await tempDir();
    const a = join(dir, "a.png");
    const b = join(dir, "b.png");
    await solid(a, 20, 20, { r: 255, g: 255, b: 255, alpha: 1 });
    await solid(b, 5, 5, { r: 255, g: 255, b: 255, alpha: 1 });

    const diff = await compareImages(a, b);
    expect(diff.width).toBe(20);
    expect(diff.percent).toBe(0);
  });

  test("reports a partial changed region", async () => {
    const dir = await tempDir();
    const a = join(dir, "a.png");
    const b = join(dir, "b.png");
    await solid(a, 10, 10, { r: 255, g: 255, b: 255, alpha: 1 });
    // Left half black, right half white.
    const pixels = Buffer.alloc(10 * 10 * 4);
    for (let y = 0; y < 10; y += 1) {
      for (let x = 0; x < 10; x += 1) {
        const offset = (y * 10 + x) * 4;
        const value = x < 5 ? 0 : 255;
        pixels[offset] = value;
        pixels[offset + 1] = value;
        pixels[offset + 2] = value;
        pixels[offset + 3] = 255;
      }
    }
    await sharp(pixels, { raw: { width: 10, height: 10, channels: 4 } }).png().toFile(b);

    const diff = await compareImages(a, b);
    expect(diff.changedPixels).toBe(50);
    expect(diff.bbox).toEqual({ x: 0, y: 0, width: 5, height: 10 });
  });
});
