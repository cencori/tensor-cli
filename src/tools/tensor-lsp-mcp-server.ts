import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { runLspTool } from "../agent/tools/lsp";

// stdout is reserved for MCP JSON-RPC.
console.log = (...args: unknown[]) => console.error(...args);
console.info = (...args: unknown[]) => console.error(...args);

const root = process.env.TENSOR_LSP_ROOT || process.cwd();

const server = new McpServer({
  name: "tensor-lsp",
  version: "1.0.0",
});

server.registerTool(
  "lsp",
  {
    description:
      "Use Tensor's local LSP integration (same backend as Tensor's native lsp tool). " +
      "Operations: diagnostics, symbols, definition, references, implementation, typeDefinition, hover, workspaceSymbol, quickfix, format, organizeImports, rename. " +
      "For symbol operations pass 1-based line/character. For workspaceSymbol pass query. For rename pass newName. " +
      "file may be absolute or workspace-relative.",
    inputSchema: {
      file: z.string().optional().describe("File path, absolute or relative to the workspace root."),
      path: z.string().optional().describe("Alias for file."),
      operation: z
        .string()
        .optional()
        .describe(
          "diagnostics | symbols | definition | references | implementation | typeDefinition | hover | workspaceSymbol | quickfix | format | organizeImports | rename",
        ),
      line: z.number().int().positive().optional().describe("1-based line for symbol operations."),
      character: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("1-based character/column for symbol operations."),
      query: z.string().optional().describe("Symbol query for workspaceSymbol."),
      newName: z.string().optional().describe("New name for rename."),
    },
  },
  async ({ file, path: filePath, operation, line, character, query, newName }) => {
    try {
      const targetFile = (file ?? filePath ?? "").trim();
      if (!targetFile) {
        return {
          content: [{ type: "text" as const, text: "LSP error: `file` (or `path`) is required." }],
          isError: true,
        };
      }
      const op = (operation ?? "symbols").trim();
      const opNorm = op.toLowerCase().replace(/[_-]/g, "");
      const resolvedNewName =
        newName?.trim() ||
        (opNorm === "workspacesymbol" ? query?.trim() || "" : "") ||
        null;
      const result = await runLspTool({
        root,
        file: targetFile,
        displayPath: targetFile,
        operation: op,
        line: line ?? null,
        character: character ?? null,
        newName: resolvedNewName,
        allowInstall: false,
      });
      const text = String(result ?? "");
      const isError =
        text.startsWith("LSP failed:") ||
        text.startsWith("LSP unsupported:") ||
        text.startsWith("LSP error:");
      return {
        content: [{ type: "text" as const, text }],
        ...(isError ? { isError: true } : {}),
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        content: [{ type: "text" as const, text: `LSP error: ${msg}` }],
        isError: true,
      };
    }
  },
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((error) => {
  const msg = error instanceof Error ? error.stack || error.message : String(error);
  process.stderr.write(`${msg}\n`);
  process.exit(1);
});
