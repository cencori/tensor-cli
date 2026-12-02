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
      "Use Tensor's LSP integration. Operations: symbols, definition, references, implementation, typeDefinition, hover, diagnostics, workspaceSymbol, rename, format, organizeImports. Pass 1-based line and character for symbol operations.",
    inputSchema: {
      file: z.string().describe("File path, absolute or relative to workspace root."),
      operation: z
        .string()
        .optional()
        .describe(
          "symbols, definition, references, implementation, typeDefinition, hover, diagnostics, workspaceSymbol, rename, format, organizeImports",
        ),
      line: z.number().int().optional().describe("1-based line for symbol operations."),
      character: z.number().int().optional().describe("1-based character for symbol operations."),
      newName: z.string().optional().describe("New name for rename."),
    },
  },
  async ({ file, operation, line, character, newName }) => {
    try {
      const result = await runLspTool({
        root,
        file,
        displayPath: file,
        operation: operation ?? "symbols",
        line: line ?? null,
        character: character ?? null,
        newName: newName ?? null,
        allowInstall: false,
      });
      return { content: [{ type: "text" as const, text: String(result ?? "") }] };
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
