import { extname, isAbsolute, join, relative } from "node:path";
import { pipeline } from "@huggingface/transformers";

declare var self: Worker;

const CODE_EXT = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".rs",
  ".go",
  ".java",
  ".c",
  ".h",
  ".cpp",
  ".sol",
  ".clar",
  ".md",
  ".css",
]);
const MAX_FILE_BYTES = 150_000;
const CHUNK_LINES = 30;
const CHUNK_OVERLAP = 5;
const BATCH = 16;

type Chunk = { file: string; startLine: number; endLine: number; text: string; vec: Float32Array };

const embedderPromise = pipeline("feature-extraction", "Xenova/all-MiniLM-L6-v2", {
  dtype: "q8",
});
const files = new Map<string, Chunk[]>();
let cwd = process.cwd();

async function embedMany(texts: string[]): Promise<Float32Array[]> {
  const embedder = await embedderPromise;
  const out = await embedder(texts, { pooling: "mean", normalize: true });
  const dim = out.dims[1] ?? 384;
  const data = out.data as Float32Array;
  return texts.map((_, i) => data.slice(i * dim, (i + 1) * dim));
}

const dot = (a: Float32Array, b: Float32Array) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += (a[i] ?? 0) * (b[i] ?? 0);
  return s;
};

function chunkLines(text: string) {
  const lines = text.split("\n");
  const step = CHUNK_LINES - CHUNK_OVERLAP;
  const out: { startLine: number; endLine: number; text: string }[] = [];
  for (let i = 0; i < lines.length; i += step) {
    const slice = lines.slice(i, i + CHUNK_LINES);
    const body = slice.join("\n").trim();
    if (body.length > 20) out.push({ startLine: i + 1, endLine: i + slice.length, text: body });
    if (i + CHUNK_LINES >= lines.length) break;
  }
  return out;
}

async function indexFile(path: string): Promise<void> {
  const abs = isAbsolute(path) ? path : join(cwd, path);
  const rel = relative(cwd, abs);
  if (!CODE_EXT.has(extname(rel))) return;

  const f = Bun.file(abs);
  if (!(await f.exists())) {
    files.delete(rel);
    return;
  }
  if (f.size > MAX_FILE_BYTES) return;

  const chunks = chunkLines(await f.text());
  const built: Chunk[] = [];
  for (let i = 0; i < chunks.length; i += BATCH) {
    const batch = chunks.slice(i, i + BATCH);
    // The path is part of the embedded text so "auth" can match auth.ts by name too.
    const vecs = await embedMany(batch.map((c) => `${rel}\n${c.text}`));
    batch.forEach((c, j) => {
      const vec = vecs[j];
      if (vec) built.push({ file: rel, ...c, vec });
    });
  }
  files.set(rel, built); // swap in whole, so searches never see a half-indexed file
}

self.onmessage = async (e: MessageEvent) => {
  const m = e.data;

  if (m.type === "index") {
    cwd = m.cwd;
    for (const p of m.paths as string[]) {
      try {
        await indexFile(p);
      } catch {
        /* unreadable file: skip */
      }
    }
    self.postMessage({ type: "ready" });
    return;
  }

  if (m.type === "reindex") {
    try {
      await indexFile(m.path);
    } catch {}
    return;
  }

  if (m.type === "search") {
    const [q] = await embedMany([m.query]);
    if (!q) return self.postMessage({ reqId: m.reqId, result: [] });
    const hits: {
      file: string;
      startLine: number;
      endLine: number;
      text: string;
      score: number;
    }[] = [];
    for (const chunks of files.values()) {
      for (const c of chunks) {
        hits.push({
          file: c.file,
          startLine: c.startLine,
          endLine: c.endLine,
          text: c.text,
          score: dot(q, c.vec),
        });
      }
    }
    hits.sort((a, b) => b.score - a.score);
    self.postMessage({ reqId: m.reqId, result: hits.slice(0, m.k ?? 5) });
  }
};
