/**
 * Figma-to-browser comparison.
 *
 * This is the loop that makes UI work measurable:
 *   1. read the Figma node and render it at 1x,
 *   2. render the live page at the same viewport (or screenshot the matching
 *      element),
 *   3. diff the two images and report changed pixels plus a bounding box.
 *
 * Pixel diff is a signal, not a pass/fail: fonts, remote images and animation
 * can move it. Use it to find drift, then inspect the node spec for the exact
 * value that is wrong.
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { getBrowserSession, uiArtifactDir } from "./browser";
import { captureFigmaScreenshot, type FigmaNodeSpec, parseFigmaTarget } from "./figma";

/**
 * `sharp` ships a prebuilt native binary per platform and throws at import time
 * when none matches (notably Termux/Android, where there is no bionic build).
 * Load it on demand so the CLI/TUI still starts and every non-image tool works;
 * only `design_compare` reports the missing-camera problem.
 */
type SharpFactory = typeof import("sharp").default;
let sharpPromise: Promise<SharpFactory> | null = null;
async function loadSharp(): Promise<SharpFactory> {
  sharpPromise ??= import("sharp").then((mod) => mod.default);
  return sharpPromise;
}

export type ImageDiff = {
  width: number;
  height: number;
  changedPixels: number;
  totalPixels: number;
  percent: number;
  meanDelta: number;
  bbox: { x: number; y: number; width: number; height: number } | null;
};

export type DesignCompareInput = {
  localDir: string;
  /** Figma file URL or fileKey#nodeId. */
  content?: string | null;
  /** Live page URL. */
  target?: string | null;
  /** CSS selector for the element to compare; defaults to the full page. */
  replacement?: string | null;
};

export type DesignCompareResult = {
  ok: boolean;
  output: string;
  artifact?: string;
};

export async function compareImages(
  expectedPath: string,
  actualPath: string,
  outputPath?: string,
  threshold = 18,
): Promise<ImageDiff> {
  const sharp = await loadSharp();
  const expected = await sharp(expectedPath)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { width, height } = expected.info;
  const actual = await sharp(actualPath)
    .resize(width, height, {
      fit: "contain",
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    })
    .ensureAlpha()
    .raw()
    .toBuffer();

  const totalPixels = width * height;
  let changedPixels = 0;
  let deltaSum = 0;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  const overlay = Buffer.alloc(totalPixels * 4);

  for (let i = 0; i < totalPixels; i += 1) {
    const offset = i * 4;
    const dr = Math.abs((expected.data[offset] ?? 0) - (actual[offset] ?? 0));
    const dg = Math.abs((expected.data[offset + 1] ?? 0) - (actual[offset + 1] ?? 0));
    const db = Math.abs((expected.data[offset + 2] ?? 0) - (actual[offset + 2] ?? 0));
    const da = Math.abs((expected.data[offset + 3] ?? 0) - (actual[offset + 3] ?? 0));
    const delta = (dr + dg + db + da) / 4;
    deltaSum += delta;
    if (delta > threshold) {
      changedPixels += 1;
      const x = i % width;
      const y = Math.floor(i / width);
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      overlay[offset] = 255;
      overlay[offset + 1] = 0;
      overlay[offset + 2] = 0;
      overlay[offset + 3] = 170;
    }
  }

  const diff: ImageDiff = {
    width,
    height,
    changedPixels,
    totalPixels,
    percent: totalPixels ? (changedPixels / totalPixels) * 100 : 0,
    meanDelta: totalPixels ? deltaSum / totalPixels : 0,
    bbox: maxX >= 0 ? { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 } : null,
  };

  if (outputPath) {
    await sharp(expectedPath)
      .ensureAlpha()
      .composite([{ input: overlay, raw: { width, height, channels: 4 } }])
      .png()
      .toFile(outputPath);
  }

  return diff;
}

export async function runDesignCompareTool(
  input: DesignCompareInput,
): Promise<DesignCompareResult> {
  const content = (input.content ?? "").trim();
  const target = (input.target ?? "").trim();
  const selector = (input.replacement ?? "").trim();
  if (!content) {
    return { ok: false, output: "ui action compare needs a Figma URL in content." };
  }
  if (!target) {
    return { ok: false, output: "ui action compare needs the live page URL in target." };
  }

  const figmaTarget = parseFigmaTarget(content);
  if (!figmaTarget) {
    return { ok: false, output: "ui action compare could not parse the Figma URL." };
  }
  if (!figmaTarget.nodeId) {
    return {
      ok: false,
      output:
        "ui action compare needs a specific Figma frame. Add ?node-id=… to the URL and select the frame in Figma desktop, then retry.",
    };
  }

  try {
    const sharp = await loadSharp();
    // Figma Dev Mode MCP renders the selected frame; that render is the
    // expected image. The file must be open in Figma desktop.
    const shot = await captureFigmaScreenshot(figmaTarget, input.localDir);
    const meta = await sharp(shot.path).metadata();
    const expectedImage = shot.path;
    const frame = {
      name: figmaTarget.nodeId,
      type: "figma-mcp",
      width: meta.width ?? 1440,
      height: meta.height ?? 900,
    };

    const session = getBrowserSession(input.localDir);
    await session.open(target);

    let actualImage: string;
    if (selector) {
      actualImage = (await session.screenshot(selector)).path;
    } else {
      const width = Math.max(200, Math.min(2_400, frame.width));
      const height = Math.max(200, Math.min(2_400, frame.height));
      await session.resize(width, height);
      actualImage = (await session.screenshot()).path;
    }

    const dir = uiArtifactDir(input.localDir);
    mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const diffPath = join(dir, `${stamp}-diff.png`);
    const diff = await compareImages(expectedImage, actualImage, diffPath);

    const verdict =
      diff.percent < 2 ? "close match" : diff.percent < 8 ? "visible drift" : "major mismatch";

    return {
      ok: true,
      artifact: diffPath,
      output: [
        `ui compare: ${verdict}`,
        `Figma:   ${expectedImage}`,
        `Browser: ${actualImage}`,
        `Diff:    ${diffPath}`,
        `Pixels:  ${diff.changedPixels}/${diff.totalPixels} changed (${diff.percent.toFixed(2)}%), mean delta ${diff.meanDelta.toFixed(1)}`,
        diff.bbox
          ? `Changed region: x=${diff.bbox.x} y=${diff.bbox.y} w=${diff.bbox.width} h=${diff.bbox.height}`
          : "Changed region: none",
        "",
        `Figma frame: ${frame.name} (${frame.type}) ${frame.width}×${frame.height}`,
        "If the diff is high, use `ui` action figma operation node and operation tokens for the exact context, then fix the largest changed region first.",
      ].join("\n"),
    };
  } catch (error) {
    return {
      ok: false,
      output: `ui compare failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export type { FigmaNodeSpec };
