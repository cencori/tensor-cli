import { z } from "zod";

/** One operation inside an `edit` call with `mode: "multi"`. */
export const editOperationSchema = z.object({
  targetFile: z.string().nullable().optional(),
  target: z.string().nullable().optional(),
  replacement: z.string().nullable().optional(),
  mode: z.enum(["replace", "symbol", "range"]).nullable().optional(),
  symbol: z.string().nullable().optional(),
  startLine: z.number().nullable().optional(),
  endLine: z.number().nullable().optional(),
  expectedHash: z.string().nullable().optional(),
});

export type EditOperation = z.infer<typeof editOperationSchema>;

export const toolDecisionSchema = z.object({
  needsTool: z.boolean(),
  confidence: z.number().finite(),
  tool: z
    .enum([
      "read",
      "grep",
      "glob",
      "lsp",
      "bg",
      "ui",
      "lsp_install",
      "edit",
      "delete",
      "write",
      "append",
      "shell",
      "web_search",
      "bg_start",
      "bg_kill",
      "bg_logs",
      "bg_list",
      "browser",
      "figma",
      "design_compare",
      "mcp",
      "load_skill",
      "check",
      "ask_user_question",
      "tool_help",
    ])
    .nullable(),
  targetFiles: z.array(z.string()),
  target: z.string().optional().nullable(),
  replacement: z.string().optional().nullable(),
  reasoning: z.string(),
});

export type ToolDecision = z.infer<typeof toolDecisionSchema>;

export const fileActionSchema = z.object({
  type: z
    .enum([
      "read",
      "grep",
      "glob",
      "lsp",
      "bg",
      "ui",
      "lsp_install",
      "write",
      "append",
      "edit",
      "delete",
      "shell",
      "web_search",
      "bg_start",
      "bg_kill",
      "bg_logs",
      "bg_list",
      "browser",
      "figma",
      "design_compare",
      "mcp",
      "load_skill",
      "check",
      "ask_user_question",
      "tool_help",
    ])
    .nullable(),
  path: z.string().min(1, "Path cannot be empty"),
  target: z.string().nullable().optional(),
  replacement: z.string().nullable().optional(),
  cmd: z.string().nullable().optional(),
  content: z.string().nullable().optional(),
  reasoning: z.string(),
});

export type FileAction = z.infer<typeof fileActionSchema>;

export const actionPlanSchema = z.object({
  needsChanges: z.boolean(),
  actions: z.array(fileActionSchema),
  reasoning: z.string(),
});

export type ActionPlan = z.infer<typeof actionPlanSchema>;

export const nextStepCallSchema = z.object({
  intent: z.enum(["FIND", "READ", "CHANGE", "RUN", "ASK"]).nullable().optional(),
  tool: z
    .enum([
      "read",
      "grep",
      "glob",
      "lsp",
      "bg",
      "ui",
      "lsp_install",
      "write",
      "edit",
      "append",
      "delete",
      "shell",
      "web_search",
      "bg_start",
      "bg_kill",
      "bg_logs",
      "bg_list",
      "browser",
      "figma",
      "design_compare",
      "mcp",
      "load_skill",
      "check",
      "ask_user_question",
      "tool_help",
    ])
    .nullable(),
  targetFile: z.string().nullable().optional(),
  content: z.string().nullable().optional(),
  target: z.string().nullable().optional(),
  replacement: z.string().nullable().optional(),
  cmd: z.string().nullable().optional(),
  operation: z.string().nullable().optional(),
  /** `write`: overwrite (default), append or create. */
  mode: z.enum(["overwrite", "append", "create"]).nullable().optional(),
  /** `bg`: start | list | logs | kill. `ui`: browser | figma | compare. */
  action: z.string().nullable().optional(),
  line: z.number().nullable().optional(),
  character: z.number().nullable().optional(),
  /** `edit`: replace (default) | symbol | range | multi. */
  editMode: z.enum(["replace", "symbol", "range", "multi"]).nullable().optional(),
  /** `edit`/`read` symbol mode: exact symbol name. */
  symbol: z.string().nullable().optional(),
  /** `edit`/`read` range mode: 1-based inclusive line range. */
  startLine: z.number().nullable().optional(),
  endLine: z.number().nullable().optional(),
  /** Optimistic concurrency: hash returned by read or the last mutation. */
  expectedHash: z.string().nullable().optional(),
  /** `edit` multi mode: several replace/symbol/range operations in one call. */
  edits: z.array(editOperationSchema).nullable().optional(),
  /** `read`: full (default) | symbol | range | outline. */
  readMode: z.enum(["full", "symbol", "range", "outline"]).nullable().optional(),
  /** `lsp diagnostics`: include warnings as well as errors. */
  includeWarnings: z.boolean().optional(),
  /** `delete`: proceed even when LSP reports external references. */
  force: z.boolean().optional(),
  reasoning: z.string().optional(),
});

export type NextStepCall = z.infer<typeof nextStepCallSchema>;

export const nextStepSchema = z.object({
  /** Operation the model committed to before choosing a tool. */
  intent: z.enum(["FIND", "READ", "CHANGE", "RUN", "ASK"]).nullable().optional(),
  tool: z
    .enum([
      "read",
      "grep",
      "glob",
      "lsp",
      "bg",
      "ui",
      "lsp_install",
      "write",
      "edit",
      "append",
      "delete",
      "shell",
      "web_search",
      "bg_start",
      "bg_kill",
      "bg_logs",
      "bg_list",
      "browser",
      "figma",
      "design_compare",
      "mcp",
      "load_skill",
      "check",
      "ask_user_question",
      "tool_help",
    ])
    .nullable(),
  targetFile: z.string().nullable(),
  content: z.string().nullable().optional(),
  target: z.string().optional().nullable(),
  replacement: z.string().optional().nullable(),
  cmd: z.string().nullable().optional(),
  /** LSP operation: diagnostics (default), symbols, definition, references, implementation, typeDefinition, hover, workspaceSymbol, format, organizeImports, rename. */
  operation: z.string().nullable().optional(),
  /** `write`: overwrite (default), append or create. */
  mode: z.enum(["overwrite", "append", "create"]).nullable().optional(),
  /** `bg`: start | list | logs | kill. `ui`: browser | figma | compare. */
  action: z.string().nullable().optional(),
  /** 1-based line for definition/references/implementation/typeDefinition/hover/rename. */
  line: z.number().nullable().optional(),
  /** 1-based column for definition/references/implementation/typeDefinition/hover/rename. */
  character: z.number().nullable().optional(),
  /** `edit`: replace (default) | symbol | range | multi. */
  editMode: z.enum(["replace", "symbol", "range", "multi"]).nullable().optional(),
  /** `edit`/`read` symbol mode: exact symbol name. */
  symbol: z.string().nullable().optional(),
  /** `edit`/`read` range mode: 1-based inclusive line range. */
  startLine: z.number().nullable().optional(),
  endLine: z.number().nullable().optional(),
  /** Optimistic concurrency: hash returned by read or the last mutation. */
  expectedHash: z.string().nullable().optional(),
  /** `edit` multi mode: several replace/symbol/range operations in one call. */
  edits: z.array(editOperationSchema).nullable().optional(),
  /** `read`: full (default) | symbol | range | outline. */
  readMode: z.enum(["full", "symbol", "range", "outline"]).nullable().optional(),
  /** `lsp diagnostics`: include warnings as well as errors. */
  includeWarnings: z.boolean().optional(),
  /** `delete`: proceed even when LSP reports external references. */
  force: z.boolean().optional(),
  /** 2–6 steps, set before the first workspace-changing action and then persisted. */
  plan: z.array(z.string()).nullable().optional(),
  reasoning: z.string(),
  /** One-line takeaway from this reflection, fed to the next step as a delta. */
  conclusion: z.string().optional(),
  /** Independent read-only calls to run in this step (read/grep/glob/lsp). */
  calls: z.array(nextStepCallSchema).nullable().optional(),
  needs_more_steps: z.boolean().optional(),
  requires_confirmation: z.boolean().optional(),
});

export type NextStepDecision = z.infer<typeof nextStepSchema>;
