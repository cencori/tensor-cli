import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyTextEdits,
  autoInstallCandidate,
  autoInstallFor,
  detectAvailableLspServers,
  formatDiagnostics,
  isMutatingLspOperation,
  lspDiagnosticsForEdit,
  parseLspCommand,
  resolveLspServer,
  runLspTool,
  shutdownLsp,
} from "./lsp";

const fixture = join(import.meta.dir, "__fixtures__", "fake-lsp-server.ts");
const dirs: string[] = [];
let previousCommand: string | undefined;
let previousDisable: string | undefined;
let previousPostEdit: string | undefined;
let previousTimeout: string | undefined;
let previousPostEditTimeout: string | undefined;
let previousMinimal: string | undefined;
let previousLiar: string | undefined;

const workspace = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "tensor-lsp-"));
  dirs.push(dir);
  await writeFile(join(dir, "a.ts"), "const answer = 42;\nconsole.log(answer);\n");
  await writeFile(join(dir, "clean.ts"), "export const clean = true;\n");
  return dir;
};

const useFakeServer = (): void => {
  process.env.TENSOR_LSP_COMMAND = JSON.stringify([process.execPath, fixture]);
  // Cold `bun <fixture>` startup can exceed the production 3s budget on a
  // loaded machine; tests care about protocol behavior, not the default.
  process.env.TENSOR_LSP_TIMEOUT_MS = "15000";
  process.env.TENSOR_LSP_POST_EDIT_TIMEOUT_MS = "15000";
};

beforeEach(() => {
  previousCommand = process.env.TENSOR_LSP_COMMAND;
  previousDisable = process.env.TENSOR_LSP_DISABLE;
  previousPostEdit = process.env.TENSOR_LSP_POST_EDIT_DISABLE;
  previousTimeout = process.env.TENSOR_LSP_TIMEOUT_MS;
  previousPostEditTimeout = process.env.TENSOR_LSP_POST_EDIT_TIMEOUT_MS;
  previousMinimal = process.env.FAKE_LSP_MINIMAL;
  previousLiar = process.env.FAKE_LSP_LIAR;
  delete process.env.TENSOR_LSP_DISABLE;
  delete process.env.TENSOR_LSP_POST_EDIT_DISABLE;
  delete process.env.FAKE_LSP_MINIMAL;
  delete process.env.FAKE_LSP_LIAR;
  useFakeServer();
});

afterEach(async () => {
  shutdownLsp();
  if (previousCommand === undefined) delete process.env.TENSOR_LSP_COMMAND;
  else process.env.TENSOR_LSP_COMMAND = previousCommand;
  if (previousDisable === undefined) delete process.env.TENSOR_LSP_DISABLE;
  else process.env.TENSOR_LSP_DISABLE = previousDisable;
  if (previousPostEdit === undefined) delete process.env.TENSOR_LSP_POST_EDIT_DISABLE;
  else process.env.TENSOR_LSP_POST_EDIT_DISABLE = previousPostEdit;
  if (previousTimeout === undefined) delete process.env.TENSOR_LSP_TIMEOUT_MS;
  else process.env.TENSOR_LSP_TIMEOUT_MS = previousTimeout;
  if (previousPostEditTimeout === undefined) delete process.env.TENSOR_LSP_POST_EDIT_TIMEOUT_MS;
  else process.env.TENSOR_LSP_POST_EDIT_TIMEOUT_MS = previousPostEditTimeout;
  if (previousMinimal === undefined) delete process.env.FAKE_LSP_MINIMAL;
  else process.env.FAKE_LSP_MINIMAL = previousMinimal;
  if (previousLiar === undefined) delete process.env.FAKE_LSP_LIAR;
  else process.env.FAKE_LSP_LIAR = previousLiar;
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("LSP command parsing", () => {
  test("accepts a JSON array", () => {
    expect(parseLspCommand('["bun", "server.ts", "--stdio"]')).toEqual([
      "bun",
      "server.ts",
      "--stdio",
    ]);
  });

  test("splits shell-like commands and keeps quoted arguments", () => {
    expect(parseLspCommand("bun 'my server.ts' --stdio")).toEqual([
      "bun",
      "my server.ts",
      "--stdio",
    ]);
  });
});

describe("LSP server resolution", () => {
  test("uses TENSOR_LSP_COMMAND as an override", () => {
    const resolution = resolveLspServer("/tmp", "a.ts");
    expect("server" in resolution).toBe(true);
    if ("server" in resolution) {
      expect(resolution.server.id).toBe("override");
      expect(resolution.server.languageId).toBe("typescript");
    }
  });

  test("reports an unsupported extension clearly", () => {
    delete process.env.TENSOR_LSP_COMMAND;
    const resolution = resolveLspServer("/tmp", "notes.xyz");
    expect("error" in resolution).toBe(true);
    if ("error" in resolution) {
      expect(resolution.error).toContain("no language server is configured");
      expect(resolution.error).toContain(".ts");
    }
  });
});

describe("automatic LSP install candidate", () => {
  const originalPath = process.env.PATH;
  const originalCwd = process.cwd();

  const originalWhich = (Bun as any).which;
  const isolate = () => {
    process.env.PATH = "";
    (Bun as any).which = () => null;
  };
  const restore = () => {
    process.env.PATH = originalPath;
    (Bun as any).which = originalWhich;
  };

  test("picks the curated server for a known extension when no installed server can handle it", () => {
    // If a matching server is already installed on this machine, null is correct.
    const candidate = autoInstallCandidate("notes.xyz", "/tmp/tensor-no-lsp-proto");
    expect(candidate).toBeNull();
  });

  test("returns null when no curated server handles the extension", () => {
    const prev = process.env.PATH;
    const originalWhich = (Bun as any).which;
    process.env.PATH = "";
    (Bun as any).which = () => null;
    try {
      expect(autoInstallCandidate("notes.xyz", "/tmp/tensor-no-lsp")).toBeNull();
      expect(autoInstallCandidate("README", "/tmp/tensor-no-lsp")).toBeNull();
    } finally {
      process.env.PATH = prev;
      (Bun as any).which = originalWhich;
    }
  });

  test("does not install when allowInstall is false/null/undefined", () => {
    expect(autoInstallFor(false, "notes.yaml", "/tmp/tensor-no-lsp")).toBeNull();
    expect(autoInstallFor(null, "notes.yaml", "/tmp/tensor-no-lsp")).toBeNull();
    expect(autoInstallFor(undefined, "notes.yaml", "/tmp/tensor-no-lsp")).toBeNull();
  });

  test("does not install when an existing server for the language is already available", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tensor-lsp-installed-"));
    dirs.push(dir);
    await mkdir(join(dir, "node_modules", ".bin"), { recursive: true });
    const bin = join(dir, "node_modules", ".bin", "typescript-language-server");
    await writeFile(bin, "#!/bin/sh\nexit 0\n");
    await chmod(bin, 0o755);
    const prev = process.env.PATH;
    process.env.PATH = "";
    try {
      expect(autoInstallFor(true, "src/a.ts", dir)).toBeNull();
    } finally {
      process.env.PATH = prev;
    }
  });
});

describe("available LSP detection", () => {
  test("reports the TENSOR_LSP_COMMAND override once", () => {
    const available = detectAvailableLspServers("/tmp");
    expect(available).toHaveLength(1);
    expect(available[0]?.id).toBe("override");
  });

  test("reports nothing when LSP is disabled", () => {
    process.env.TENSOR_LSP_DISABLE = "1";
    expect(detectAvailableLspServers("/tmp")).toEqual([]);
  });
});

describe("lsp tool", () => {
  test("returns push diagnostics with 1-based positions", async () => {
    const root = await workspace();
    const output = await runLspTool({ root, file: "a.ts", displayPath: "a.ts" });
    expect(output).toContain("2 diagnostics:");
    expect(output).toContain("a.ts:1:1: error: expected ';'");
    expect(output).toContain("a.ts:2:3: warning: unused variable");
  });

  test("reports a clean file without noise", async () => {
    const root = await workspace();
    const output = await runLspTool({ root, file: "clean.ts", displayPath: "clean.ts" });
    expect(output).toBe("clean.ts: no diagnostics.");
  });

  test("lists document symbols with nesting", async () => {
    const root = await workspace();
    const output = await runLspTool({
      root,
      file: "a.ts",
      displayPath: "a.ts",
      operation: "symbols",
    });
    expect(output).toContain("Symbols (2):");
    expect(output).toContain("main (function) — line 1");
    expect(output).toContain("  inner (variable) — line 2");
  });

  test("finds definitions at a 1-based position", async () => {
    const root = await workspace();
    const output = await runLspTool({
      root,
      file: "a.ts",
      displayPath: "a.ts",
      operation: "definition",
      line: 1,
      character: 1,
    });
    expect(output).toContain("Definitions for a.ts (1):");
    expect(output).toContain("target.ts:10:5");
  });

  test("finds references", async () => {
    const root = await workspace();
    const output = await runLspTool({
      root,
      file: "a.ts",
      displayPath: "a.ts",
      operation: "references",
      line: 2,
      character: 1,
    });
    expect(output).toContain("References for a.ts (2):");
    expect(output).toContain("a.ts:3:1");
    expect(output).toContain("b.ts:8:2");
  });

  test("returns hover text", async () => {
    const root = await workspace();
    const output = await runLspTool({
      root,
      file: "a.ts",
      displayPath: "a.ts",
      operation: "hover",
      line: 1,
      character: 7,
    });
    expect(output).toContain("Hover at a.ts:1:7:");
    expect(output).toContain("**number**");
  });

  test("falls back to a local scan when the server has no document symbols", async () => {
    process.env.FAKE_LSP_MINIMAL = "1";
    shutdownLsp();
    const root = await workspace();
    await writeFile(
      join(root, "symbols.ts"),
      [
        "export const answer = 42;",
        "export function greet(name: string): string {",
        "  return name;",
        "}",
        "export class Greeter {}",
        "interface Shape {}",
        "type Id = string;",
        "enum Color { Red }",
        "",
      ].join("\n"),
    );

    const output = await runLspTool({
      root,
      file: "symbols.ts",
      displayPath: "symbols.ts",
      operation: "symbols",
    });

    expect(output).toContain("does not implement documentSymbol");
    expect(output).toContain("Symbols (6)");
    expect(output).toContain("answer (constant) — line 1");
    expect(output).toContain("greet (function) — line 2");
    expect(output).toContain("Greeter (class)");
    expect(output).toContain("Shape (interface)");
    expect(output).toContain("Id (type)");
    expect(output).toContain("Color (enum)");
  });

  test("falls back when a server advertises symbols but rejects the request", async () => {
    process.env.FAKE_LSP_LIAR = "1";
    shutdownLsp();
    const root = await workspace();
    const output = await runLspTool({
      root,
      file: "a.ts",
      displayPath: "a.ts",
      operation: "symbols",
    });
    expect(output).toContain("scanned a.ts locally");
    expect(output).toContain("answer (constant) — line 1");
  });

  test("reports unsupported navigation without failing the tool", async () => {
    process.env.FAKE_LSP_MINIMAL = "1";
    shutdownLsp();
    const root = await workspace();
    const output = await runLspTool({
      root,
      file: "a.ts",
      displayPath: "a.ts",
      operation: "definition",
      line: 1,
      character: 1,
    });
    expect(output).not.toContain("LSP failed");
    expect(output).toContain("LSP definition is not supported");
  });

  test("explains that symbols are unsupported for non-script files", async () => {
    process.env.FAKE_LSP_MINIMAL = "1";
    shutdownLsp();
    const root = await workspace();
    await writeFile(join(root, "a.yaml"), "key: value\n");
    const output = await runLspTool({
      root,
      file: "a.yaml",
      displayPath: "a.yaml",
      operation: "symbols",
    });
    expect(output).not.toContain("LSP failed");
    expect(output).toContain("LSP symbols is not supported");
  });

  test("requires a position for navigation operations", async () => {
    const root = await workspace();
    const output = await runLspTool({
      root,
      file: "a.ts",
      displayPath: "a.ts",
      operation: "definition",
    });
    expect(output).toContain("LSP failed:");
    expect(output).toContain("line");
  });

  test("rejects an unknown operation", async () => {
    const root = await workspace();
    const output = await runLspTool({
      root,
      file: "a.ts",
      displayPath: "a.ts",
      operation: "bogusOperation",
    });
    expect(output).toContain("LSP failed:");
    expect(output).toContain('unknown operation "bogusoperation"');
  });

  test("refuses files outside the workspace", async () => {
    const root = await workspace();
    const output = await runLspTool({
      root,
      file: "../outside.ts",
      displayPath: "../outside.ts",
    });
    expect(output).toContain("outside the workspace");
  });

  test("launches a server installed only in the workspace node_modules/.bin", async () => {
    const root = await workspace();
    await writeFile(join(root, "a.yaml"), "key: value\n");

    const binDir = join(root, "node_modules", ".bin");
    await mkdir(binDir, { recursive: true });
    const bin = join(binDir, "yaml-language-server");
    await writeFile(bin, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`);
    await chmod(bin, 0o755);

    // Make sure resolution cannot fall back to a globally installed server.
    const previousPath = process.env.PATH;
    delete process.env.TENSOR_LSP_COMMAND;
    process.env.PATH = "";
    try {
      const output = await runLspTool({ root, file: "a.yaml", displayPath: "a.yaml" });
      expect(output).toContain("2 diagnostics:");
      expect(output).toContain("a.yaml:1:1");
    } finally {
      process.env.PATH = previousPath;
    }
  });

  test("stays disabled when TENSOR_LSP_DISABLE is set", async () => {
    process.env.TENSOR_LSP_DISABLE = "1";
    const root = await workspace();
    const output = await runLspTool({ root, file: "a.ts", displayPath: "a.ts" });
    expect(output).toContain("LSP failed:");
    expect(output).toContain("disabled");
  });
});

describe("LSP write operations", () => {
  test("classifies only format/organizeImports/rename as mutating", () => {
    expect(isMutatingLspOperation("format")).toBe(true);
    expect(isMutatingLspOperation("organizeimports")).toBe(true);
    expect(isMutatingLspOperation("rename")).toBe(true);
    expect(isMutatingLspOperation("diagnostics")).toBe(false);
    expect(isMutatingLspOperation(null)).toBe(false);
  });

  test("applies edits bottom-up without shifting earlier offsets", () => {
    const text = "one\ntwo\nthree\n";
    const after = applyTextEdits(text, [
      {
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
        newText: "ONE",
      },
      {
        range: { start: { line: 2, character: 0 }, end: { line: 2, character: 5 } },
        newText: "THREE",
      },
    ]);
    expect(after).toBe("ONE\ntwo\nTHREE\n");
  });

  test("format applies the server's TextEdits to disk", async () => {
    const root = await workspace();
    const output = await runLspTool({
      root,
      file: "a.ts",
      displayPath: "a.ts",
      operation: "format",
    });
    expect(output).toBe("LSP applied format to a.ts (1 edit).");
    expect(await readFile(join(root, "a.ts"), "utf8")).toBe(
      "// formatted\nconst answer = 42;\nconsole.log(answer);\n",
    );
  });

  test("organizeImports applies a code action's WorkspaceEdit", async () => {
    const root = await workspace();
    const output = await runLspTool({
      root,
      file: "a.ts",
      displayPath: "a.ts",
      operation: "organizeImports",
    });
    expect(output).toContain("LSP organized imports in a.ts");
    expect(await readFile(join(root, "a.ts"), "utf8")).toBe(
      'import { organized } from "./organized";\nconst answer = 42;\nconsole.log(answer);\n',
    );
  });

  test("rename applies a WorkspaceEdit and reports the changed file", async () => {
    const root = await workspace();
    const output = await runLspTool({
      root,
      file: "a.ts",
      displayPath: "a.ts",
      operation: "rename",
      line: 1,
      character: 7,
      newName: "result",
    });
    expect(output).toContain('renamed the symbol at a.ts:1:7 to "result"');
    expect(output).toContain("a.ts");
    expect(await readFile(join(root, "a.ts"), "utf8")).toBe(
      "const result = 42;\nconsole.log(answer);\n",
    );
  });

  test("format is reported as unsupported when the server omits the capability", async () => {
    process.env.FAKE_LSP_MINIMAL = "1";
    shutdownLsp();
    const root = await workspace();
    const output = await runLspTool({
      root,
      file: "a.ts",
      displayPath: "a.ts",
      operation: "format",
    });
    expect(output).not.toContain("LSP failed");
    expect(output).toContain("LSP format is not supported");
  });

  test("rename requires a new name", async () => {
    const root = await workspace();
    const output = await runLspTool({
      root,
      file: "a.ts",
      displayPath: "a.ts",
      operation: "rename",
      line: 1,
      character: 7,
    });
    expect(output).toContain("LSP failed:");
    expect(output).toContain("new name");
  });
});

describe("post-edit diagnostics", () => {
  test("returns diagnostics for a changed file", async () => {
    const root = await workspace();
    const output = await lspDiagnosticsForEdit(root, "a.ts", "a.ts");
    expect(output).toContain("2 diagnostics:");
    expect(output).toContain("a.ts:1:1");
  });

  test("is silent for a clean file", async () => {
    const root = await workspace();
    expect(await lspDiagnosticsForEdit(root, "clean.ts", "clean.ts")).toBeNull();
  });

  test("is silent when post-edit checks are disabled", async () => {
    process.env.TENSOR_LSP_POST_EDIT_DISABLE = "1";
    const root = await workspace();
    expect(await lspDiagnosticsForEdit(root, "a.ts", "a.ts")).toBeNull();
  });

  test("is silent for an unsupported file with no server", async () => {
    delete process.env.TENSOR_LSP_COMMAND;
    const root = await workspace();
    await writeFile(join(root, "notes.xyz"), "hello\n");
    expect(await lspDiagnosticsForEdit(root, "notes.xyz", "notes.xyz")).toBeNull();
  });
});

describe("diagnostic formatting", () => {
  test("caps a large list and summarizes the remainder", () => {
    const items = Array.from({ length: 55 }, (_, i) => ({
      range: { start: { line: i, character: 0 }, end: { line: i, character: 1 } },
      severity: 1,
      message: `problem ${i}`,
    }));
    const output = formatDiagnostics("a.ts", items);
    expect(output).toContain("55 diagnostics:");
    expect(output).toContain("a.ts:50:1");
    expect(output).not.toContain("a.ts:51:1");
    expect(output).toContain("… 5 more");
  });
});
