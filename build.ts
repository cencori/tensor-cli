import path from "node:path";
import dotenv from "dotenv";

dotenv.config({ path: path.resolve(process.cwd(), ".env.local") });

const baseUrl = process.env.CENCORI_BASE_URL || "https://api.cencori.com/v1";
const activeModel = process.env.ACTIVE_MODEL || "ACTIVE_AGENT.json";
const repoMapId = process.env.REPO_MAP_ID || "REPO_MAP.json";
const readmeId = process.env.BASECODE_README_ID || "TENSOR.md";
const theme = process.env.ACTIVE_THEME || "THEME.json";
// FIX: these two were read via process.env in providers/index.ts,
// google/plugin.ts, and harness-utils.ts, but were never added to the
// define block below. Bun.build's `define` does static replacement at
// build time — anything left out stays as a literal `process.env.X`
// reference in the compiled output, which resolves to undefined at
// runtime unless the shell environment happens to have it set too.
// GEMINI_MODELS_ENDPOINT being undefined meant fetchGeminiModels was
// fetching "undefined?key=..." in the built binary, which fails and
// makes findMatchingModel treat Google as not serving any model —
// another path back to the Cencori fallback, separate from the id-
// matching and provider-key bugs fixed earlier.
const geminiModelsEndpoint =
  process.env.GEMINI_MODELS_ENDPOINT || "https://generativelanguage.googleapis.com/v1beta/models";
const providerKeyStore = process.env.PROVIDER_KEY_STORE || "PROVIDERS.json";
const jevApiBaseUrl = process.env.JEV_API_BASE_URL || "";
const TENSOR_BIN = process.env.TENSOR_BIN || "tensor";
await Bun.build({
  entrypoints: ["./src/cli.ts"],
  outdir: "./dist",
  target: "bun",
  // Prevent Bun from trying to statically resolve cross-platform native binaries
  external: [
    "@opentui/core",
    "@opentui/core-darwin-x64",
    "@opentui/core-darwin-arm64",
    "@opentui/core-linux-x64-gnu",
    "@opentui/core-linux-x64-musl",
    "@opentui/core-linux-arm64",
    "@opentui/core-linux-arm64-musl",
    "@opentui/core-win32-x64",
    "@opentui/core-win32-arm64",
  ],
  define: {
    // Never inline API keys. Bun.build replaces these literals at build time, so
    // a key from .env.local used to be copied into dist/cli.js and the published
    // package. Keys must come from the environment or ~/.tensor/PROVIDERS.json
    // at runtime; leaving them out keeps `process.env.*` as a runtime lookup.
    "process.env.CENCORI_BASE_URL": JSON.stringify(baseUrl),
    "process.env.ACTIVE_MODEL": JSON.stringify(activeModel),
    "process.env.REPO_MAP_ID": JSON.stringify(repoMapId),
    "process.env.BASECODE_README_ID": JSON.stringify(readmeId),
    "process.env.ACTIVE_THEME": JSON.stringify(theme),
    "process.env.GEMINI_MODELS_ENDPOINT": JSON.stringify(geminiModelsEndpoint),
    "process.env.PROVIDER_KEY_STORE": JSON.stringify(providerKeyStore),
    "process.env.JEV_API_BASE_URL": JSON.stringify(jevApiBaseUrl),
    "process.env.TENSOR_BIN": JSON.stringify(TENSOR_BIN),
  },
});
console.log("\x1b[32mSuccessfully built dist/index.js!\x1b[0m");
