import type strict from "node:assert/strict";
import { promises as fs } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import path, { extname, join, relative } from "node:path";

const SECRET_FILE_PATTERNS = [
  /^\.env(\..*)?$/,
  /\.pem$/,
  /\.key$/,
  /^id_rsa/,
  /\.p12$/,
  /\.pfx$/,
  /credentials\.json$/i,
];

export const isSecretFile = (name: string): boolean =>
  SECRET_FILE_PATTERNS.some((p) => p.test(name));

// --- Virtualenv detection -------------------------------------------------
// Some venv layouts (e.g. `python -m venv .` run in-place, or certain
// Windows-style venvs) put `bin`/`lib`/`include`/etc. directly in a project
// root rather than inside a wrapping `venv/` folder. Those names are also
// completely ordinary in plenty of non-venv repos (build output, static
// libs, CLI scripts), so we can't exclude them by name alone — that would
// wrongly hide real source directories elsewhere.
//
// Instead, a directory's `bin`/`lib`/etc. children are only treated as venv
// internals when a `pyvenv.cfg` marker file sits in that same directory,
// which is what `python -m venv` always writes at the env root.
const VENV_MARKER_FILE = "pyvenv.cfg";
const VENV_STRUCTURAL_DIRS = new Set(["bin", "include", "lib", "lib64", "share", "Scripts", "Lib"]);

const isVenvRoot = (entries: { name: string; isFile: () => boolean }[]): boolean =>
  entries.some((e) => e.isFile() && e.name === VENV_MARKER_FILE);

const EXCLUDED_DIRS = new Set([
  // JS/TS
  "node_modules",
  ".git",
  "dist",
  ".next",
  "build",
  "out",
  ".turbo",
  ".cache",
  "coverage",
  // Rust / Maven
  "target",
  "python",
  "python3.11",
  // Go / PHP / Ruby (vendor)
  "vendor",
  // Python — unambiguous venv/tooling names (safe to exclude everywhere)
  "venv",
  "env",
  "virtualenv",
  ".venv",
  ".tox",
  ".nox",
  "__pycache__",
  "site-packages",
  ".eggs",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  // Ruby
  ".bundle",
  // Java/Kotlin
  ".gradle",
  ".m2",
  // Elixir/Erlang
  "_build",
  "deps",
  // Haskell
  ".stack-work",
  // Elm
  "elm-stuff",
]);

const EXCLUDED_FILES = new Set([
  // --- Lock Files ---
  "package-lock.json",
  "bun.lockb",
  "bun.lock",
  "yarn.lock",
  "pnpm-lock.yaml",
  "poetry.lock",
  "Pipfile.lock",
  "uv.lock",
  "composer.lock",
  "Gemfile.lock",
  "Cargo.lock",
  "go.sum",
  "mix.lock",
  "packages.lock.json",
  "NuGet.lock",
  "deps.edn",

  // --- Logs & Debug Outputs ---
  "npm-debug.log",
  "yarn-error.log",
  "yarn-debug.log",
  "pnpm-debug.log",
  "bun-error.log",
  "debug.log",
  "error.log",
  "access.log",
  "app.log",

  // --- Environment & Venv Metadata ---
  "pyvenv.cfg",
  ".DS_Store",
  "Thumbs.db",
  "desktop.ini",

  // --- Databases & Heavy Data Dumps ---
  "database.sqlite",
  "database.sqlite3",
  "dump.sql",
  "data.sql",
  "schema.sql",

  // --- Common Heavy Build Artifacts / Bundles ---
  "bundle.js",
  "bundle.js.map",
  "main.js",
  "main.js.map",
  "vendor.js",
  "vendor.js.map",

  "",
]);
const EXCLUDED_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".svg",
  ".webp",
  ".ico",
  ".bmp",
  ".tiff",
  ".mp4",
  ".mov",
  ".avi",
  ".mp3",
  ".wav",
  ".ogg",
  ".webm",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
  ".zip",
  ".tar",
  ".gz",
  ".rar",
  ".7z",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".wasm",
  ".node",
  ".pdf",
  ".docx",
  ".xlsx",
  ".sqlite",
  ".db",
  // Python compiled/packaged artifacts
  ".pyc",
  ".pyo",
  ".pyd",
  ".whl",
  ".egg",
]);

const MAX_FILE_SIZE = 500 * 1024;

const fileExists = async (filePath: string): Promise<boolean> => {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
};

export const writeToFile = async (filePath: string, content: string): Promise<void> => {
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.mkdir(path?.dirname(filePath), { recursive: true });
    await fs.writeFile(tempPath, content, "utf-8");
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.unlink(tempPath).catch(() => { });
    throw new Error(`Failed to write to ${filePath}`, { cause: error });
  }
};

export const readFromFile = async (filePath: string): Promise<string> => {
  try {
    return await fs.readFile(filePath, "utf-8");
  } catch (error) {
    console.error(`Failed to read from ${filePath}:`, error);
    throw error;
  }
};

export const scanRepository = async (
  dir: string,
  baseDir: string = dir,
): Promise<Array<{ path: string; content: string }>> => {
  const entries = await readdir(dir, { withFileTypes: true });
  const venvHere = isVenvRoot(entries);
  const results: Array<{ path: string; content: string }> = [];

  for (const entry of entries) {
    const fullPath = join(dir, entry.name);

    if (entry.isDirectory()) {
      if (
        EXCLUDED_DIRS.has(entry.name) ||
        entry.name.startsWith(".") ||
        isSecretFile(entry.name) ||
        (venvHere && VENV_STRUCTURAL_DIRS.has(entry.name))
      )
        continue;
      const subFiles = await scanRepository(fullPath, baseDir);
      results.push(...subFiles);
      continue;
    }

    if (!entry.isFile()) continue;
    if (EXCLUDED_FILES.has(entry.name)) continue;

    const ext = extname(entry.name).toLowerCase();
    if (EXCLUDED_EXTENSIONS.has(ext)) continue;

    try {
      const stats = await stat(fullPath);
      if (stats.size > MAX_FILE_SIZE) continue;

      const content = await fs.readFile(fullPath, "utf-8");

      // Cheap binary sniff: text files shouldn't contain null bytes
      if (content.includes("\u0000")) continue;

      results.push({
        path: relative(baseDir, fullPath),
        content,
      });
    } catch (e) {
      console.error(`Failed to read file ${fullPath}:`, e);
    }
  }

  return results;
};

export type RepoEntry =
  | { path: string; type: "file" }
  | { path: string; type: "directory"; children: RepoEntry[] };

export const scanRepositoryNames = async (
  dir: string,
  baseDir: string = dir,
): Promise<RepoEntry[]> => {
  const entries = await readdir(dir, { withFileTypes: true });
  const venvHere = isVenvRoot(entries);
  const results: RepoEntry[] = [];

  for (const entry of entries) {
    const fullPath = join(dir, entry.name);

    if (entry.isDirectory()) {
      if (
        EXCLUDED_DIRS.has(entry.name) ||
        entry.name.startsWith(".") ||
        isSecretFile(entry.name) ||
        (venvHere && VENV_STRUCTURAL_DIRS.has(entry.name))
      )
        continue;
      const children = await scanRepositoryNames(fullPath, baseDir);
      results.push({
        path: relative(baseDir, fullPath),
        type: "directory",
        children,
      });
      continue;
    }

    if (!entry.isFile()) continue;
    if (EXCLUDED_FILES.has(entry.name)) continue;

    const ext = extname(entry.name).toLowerCase();
    if (EXCLUDED_EXTENSIONS.has(ext)) continue;

    results.push({
      path: relative(baseDir, fullPath),
      type: "file",
    });
  }

  return results;
};

export const appendFileContent = async (filePath: string, content: string): Promise<void> => {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.appendFile(filePath, content, "utf-8");
};

export const readFileContent = async (filePath: string): Promise<string> => {
  if (!(await fileExists(filePath))) {
    throw new Error(`File not found: ${filePath}`);
  }
  return await fs.readFile(filePath, "utf-8");
};

export const editFileContent = async (
  filePath: string,
  target: string,
  replacement: string,
): Promise<void> => {
  if (!(await fileExists(filePath))) {
    throw new Error(`File not found: ${filePath}`);
  }
  const content = await fs.readFile(filePath, "utf-8");

  const occurrences = content.split(target).length - 1;
  if (occurrences === 0) {
    throw new Error(`Target string not found in ${filePath}`);
  }
  if (occurrences > 1) {
    throw new Error(
      `Target string is not unique in ${filePath} (found ${occurrences} occurrences). ` +
      `Include more surrounding context in "target" so it matches exactly one location.`,
    );
  }

  const updatedContent = content.replace(target, replacement);
  await fs.writeFile(filePath, updatedContent, "utf-8");
};

export const writeFileContent = async (
  filePath: string,
  content: string,
  options: { overwrite?: boolean } = {},
): Promise<void> => {
  if (!options.overwrite && (await fileExists(filePath))) {
    throw new Error(`File already exists: ${filePath}. Pass { overwrite: true } to replace it.`);
  }
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf-8");
};

export interface SearchResult {
  path: string;
  type: "file" | "directory";
}

export interface SearchOptions {
  caseSensitive?: boolean;
  matchType?: "exact" | "partial";
}

export const searchRepository = async (
  dir: string,
  query: string,
  options: SearchOptions & { baseDir?: string } = {},
): Promise<SearchResult[]> => {
  const { caseSensitive = false, matchType = "partial", baseDir = dir } = options;
  const normalizedQuery = caseSensitive ? query : query.toLowerCase();

  const matches = (name: string): boolean => {
    const normalizedName = caseSensitive ? name : name.toLowerCase();
    return matchType === "exact"
      ? normalizedName === normalizedQuery
      : normalizedName.includes(normalizedQuery);
  };

  const entries = await readdir(dir, { withFileTypes: true });
  const venvHere = isVenvRoot(entries);
  const results: SearchResult[] = [];

  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    const relPath = relative(baseDir, fullPath);

    if (entry.isDirectory()) {
      if (
        EXCLUDED_DIRS.has(entry.name) ||
        entry.name.startsWith(".") ||
        isSecretFile(entry.name) ||
        (venvHere && VENV_STRUCTURAL_DIRS.has(entry.name))
      )
        continue;

      if (matches(entry.name)) {
        results.push({ path: relPath, type: "directory" });
      }

      const subResults = await searchRepository(fullPath, query, {
        ...options,
        baseDir,
      });
      results.push(...subResults);
      continue;
    }

    if (!entry.isFile()) continue;
    if (EXCLUDED_FILES.has(entry.name)) continue;

    const ext = extname(entry.name).toLowerCase();
    if (EXCLUDED_EXTENSIONS.has(ext)) continue;

    if (matches(entry.name)) {
      results.push({ path: relPath, type: "file" });
    }
  }

  return results;
};
export const getDirectoryContents = async (dirPath: string) => {
  const entries = await readdir(dirPath, { withFileTypes: true });

  return entries.filter((entry) => entry.isFile()).map(({ name }) => path.parse(name).name);
};
