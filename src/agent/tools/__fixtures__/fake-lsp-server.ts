/**
 * Minimal LSP server fixture for `lsp.test.ts`.
 *
 * It implements just enough of the protocol to exercise Tensor's client:
 * initialize, didOpen/didChange, push diagnostics, and the navigation requests.
 * Set FAKE_LSP_PULL=1 to advertise pull diagnostics instead.
 * Set FAKE_LSP_MINIMAL=1 to omit navigation capabilities (like Biome).
 * Set FAKE_LSP_LIAR=1 to advertise navigation but answer "Method not found".
 */

type JsonRpcMessage = {
  jsonrpc: "2.0";
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: unknown;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const PULL = process.env.FAKE_LSP_PULL === "1";
// FAKE_LSP_MINIMAL: do not advertise navigation providers (like Biome).
// FAKE_LSP_LIAR: advertise them but answer "Method not found".
const MINIMAL = process.env.FAKE_LSP_MINIMAL === "1";
const LIAR = process.env.FAKE_LSP_LIAR === "1";
const navigationFails = MINIMAL || LIAR;
let buffer = Buffer.alloc(0);
/** Text last sent by the client, so write operations can return real edits. */
const docs = new Map<string, string>();

const write = (message: unknown): void => {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
};

const respond = (id: number | string, result: unknown): void => {
  write({ jsonrpc: "2.0", id, result });
};

const respondError = (id: number | string, code: number, message: string): void => {
  write({ jsonrpc: "2.0", id, error: { code, message } });
};

const notify = (method: string, params: unknown): void => {
  write({ jsonrpc: "2.0", method, params });
};

const diagnosticsFor = (uri: string): unknown[] => {
  if (uri.includes("clean")) return [];
  return [
    {
      range: {
        start: { line: 0, character: 0 },
        end: { line: 0, character: 5 },
      },
      severity: 1,
      source: "fake",
      code: "E001",
      message: "expected ';'",
    },
    {
      range: {
        start: { line: 1, character: 2 },
        end: { line: 1, character: 7 },
      },
      severity: 2,
      source: "fake",
      message: "unused variable",
    },
  ];
};

const handle = (message: JsonRpcMessage): void => {
  if (typeof message.id !== "undefined" && !message.method) return;
  const method = message.method ?? "";
  const params = (message.params ?? {}) as Record<string, unknown>;

  switch (method) {
    case "initialize":
      respond(message.id as number | string, {
        capabilities: {
          textDocumentSync: 1,
          ...(MINIMAL
            ? {}
            : {
                definitionProvider: true,
                referencesProvider: true,
                hoverProvider: true,
                documentSymbolProvider: true,
                documentFormattingProvider: true,
                codeActionProvider: true,
                renameProvider: true,
              }),
          ...(PULL
            ? { diagnosticProvider: { interFileDependencies: false, workspaceDiagnostics: false } }
            : {}),
        },
        serverInfo: { name: "fake-lsp", version: "0.0.0" },
      });
      return;

    case "initialized":
      return;

    case "textDocument/didOpen": {
      const doc = (params.textDocument ?? {}) as Record<string, unknown>;
      const uri = typeof doc.uri === "string" ? doc.uri : "";
      if (typeof doc.text === "string") docs.set(uri, doc.text);
      if (uri) notify("textDocument/publishDiagnostics", { uri, diagnostics: diagnosticsFor(uri) });
      return;
    }

    case "textDocument/didChange": {
      const doc = (params.textDocument ?? {}) as Record<string, unknown>;
      const uri = typeof doc.uri === "string" ? doc.uri : "";
      const changes = Array.isArray(params.contentChanges) ? params.contentChanges : [];
      const last = changes[changes.length - 1];
      if (isRecord(last) && typeof last.text === "string") docs.set(uri, last.text);
      if (uri) notify("textDocument/publishDiagnostics", { uri, diagnostics: diagnosticsFor(uri) });
      return;
    }

    case "textDocument/diagnostic": {
      const doc = (params.textDocument ?? {}) as Record<string, unknown>;
      const uri = typeof doc.uri === "string" ? doc.uri : "";
      respond(message.id as number | string, {
        kind: "full",
        items: diagnosticsFor(uri),
      });
      return;
    }

    case "textDocument/documentSymbol":
      if (navigationFails) {
        respondError(message.id as number | string, -32601, "Method not found");
        return;
      }
      respond(message.id as number | string, [
        {
          name: "main",
          kind: 12,
          range: { start: { line: 0, character: 0 }, end: { line: 3, character: 0 } },
          selectionRange: {
            start: { line: 0, character: 9 },
            end: { line: 0, character: 13 },
          },
          children: [
            {
              name: "inner",
              kind: 13,
              range: { start: { line: 1, character: 2 }, end: { line: 1, character: 8 } },
              selectionRange: {
                start: { line: 1, character: 6 },
                end: { line: 1, character: 11 },
              },
            },
          ],
        },
      ]);
      return;

    case "textDocument/definition":
      if (navigationFails) {
        respondError(message.id as number | string, -32601, "Method not found");
        return;
      }
      respond(message.id as number | string, {
        uri: "file:///workspace/src/target.ts",
        range: { start: { line: 9, character: 4 }, end: { line: 9, character: 10 } },
      });
      return;

    case "textDocument/references":
      if (navigationFails) {
        respondError(message.id as number | string, -32601, "Method not found");
        return;
      }
      respond(message.id as number | string, [
        {
          uri: "file:///workspace/src/a.ts",
          range: { start: { line: 2, character: 0 }, end: { line: 2, character: 4 } },
        },
        {
          uri: "file:///workspace/src/b.ts",
          range: { start: { line: 7, character: 1 }, end: { line: 7, character: 5 } },
        },
      ]);
      return;

    case "textDocument/hover":
      if (navigationFails) {
        respondError(message.id as number | string, -32601, "Method not found");
        return;
      }
      respond(message.id as number | string, {
        contents: { kind: "markdown", value: "**number** — the answer" },
      });
      return;

    case "textDocument/formatting": {
      if (navigationFails) {
        respondError(message.id as number | string, -32601, "Method not found");
        return;
      }
      const doc = (params.textDocument ?? {}) as Record<string, unknown>;
      const uri = typeof doc.uri === "string" ? doc.uri : "";
      const text = docs.get(uri) ?? "";
      const newline = text.indexOf("\n");
      const end = newline === -1 ? text.length : newline;
      respond(message.id as number | string, [
        {
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: end } },
          newText: `// formatted\n${text.slice(0, end)}`,
        },
      ]);
      return;
    }

    case "textDocument/codeAction": {
      if (navigationFails) {
        respondError(message.id as number | string, -32601, "Method not found");
        return;
      }
      const doc = (params.textDocument ?? {}) as Record<string, unknown>;
      const uri = typeof doc.uri === "string" ? doc.uri : "";
      respond(message.id as number | string, [
        {
          title: "Organize imports",
          kind: "source.organizeImports",
          edit: {
            changes: {
              [uri]: [
                {
                  range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
                  newText: 'import { organized } from "./organized";\n',
                },
              ],
            },
          },
        },
      ]);
      return;
    }

    case "textDocument/rename": {
      if (navigationFails) {
        respondError(message.id as number | string, -32601, "Method not found");
        return;
      }
      const doc = (params.textDocument ?? {}) as Record<string, unknown>;
      const uri = typeof doc.uri === "string" ? doc.uri : "";
      const newName = typeof params.newName === "string" ? params.newName : "renamed";
      respond(message.id as number | string, {
        changes: {
          [uri]: [
            {
              range: { start: { line: 0, character: 6 }, end: { line: 0, character: 12 } },
              newText: newName,
            },
          ],
        },
      });
      return;
    }

    case "shutdown":
      respond(message.id as number | string, null);
      return;

    case "exit":
      process.exit(0);
      return;

    default:
      if (typeof message.id !== "undefined") respond(message.id as number | string, null);
  }
};

process.stdin.on("data", (chunk: Buffer) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const headerEnd = buffer.indexOf("\r\n\r\n");
    if (headerEnd < 0) return;
    const header = buffer.subarray(0, headerEnd).toString("utf8");
    const match = /Content-Length:\s*(\d+)/i.exec(header);
    const length = match ? Number(match[1]) : -1;
    if (length < 0) {
      buffer = buffer.subarray(headerEnd + 4);
      continue;
    }
    const bodyStart = headerEnd + 4;
    if (buffer.length < bodyStart + length) return;
    const body = buffer.subarray(bodyStart, bodyStart + length).toString("utf8");
    buffer = buffer.subarray(bodyStart + length);
    try {
      handle(JSON.parse(body) as JsonRpcMessage);
    } catch {
      // Ignore malformed frames.
    }
  }
});
