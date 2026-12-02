/**
 * Claude Code subscription support.
 *
 * Tensor talks to Claude Code through the official ACP adapter
 * (`@agentclientprotocol/claude-agent-acp`). The adapter owns the Claude
 * sign-in and account refresh; Tensor never handles those credentials.
 *
 * The adapter ships a compatible Claude CLI, so Tensor does not require a
 * separate Claude install. A user-installed `claude` is preferred when present.
 */

import type { AcpBackendConfig } from "../acp/backend";
import {
  commandExists,
  firstCommandToken,
  packageRunnerCommand,
  parseCommand,
  runCommandCapture,
  runCommandInherit,
} from "../acp/command";

/** Provider key used by the provider store / routing table. */
export const CLAUDE_CODE_PROVIDER_KEY = "CLAUDE_CODE";
/** Tensor-only prefix so Claude Code ids never collide with native Anthropic ids. */
export const CLAUDE_CODE_MODEL_PREFIX = "claude-code-";
/** Sentinel "API key"; routing only checks that a value exists. */
export const CLAUDE_CODE_API_KEY_SENTINEL = "claude-code-oauth";

const CLAUDE_CODE_ACP_PACKAGE = "@agentclientprotocol/claude-agent-acp";

/** The command Tensor launches for the Claude Code ACP server. */
export function claudeCodeAcpCommand(): string {
  const override = process.env.TENSOR_CLAUDE_CODE_ACP_COMMAND?.trim();
  return override || packageRunnerCommand(CLAUDE_CODE_ACP_PACKAGE);
}

/** True when the ACP command is resolvable. Does not start or authenticate it. */
export function claudeCodeAcpEnabled(): boolean {
  return commandExists(firstCommandToken(claudeCodeAcpCommand()));
}

/** True when Claude Code can be offered to the user. */
export function claudeCodeAvailable(): boolean {
  return claudeCodeAcpEnabled();
}

/** Backend configuration consumed by the generic ACP client. */
export const claudeCodeAcpConfig = (): AcpBackendConfig => ({
  key: CLAUDE_CODE_PROVIDER_KEY,
  label: "Claude Code",
  modelPrefix: CLAUDE_CODE_MODEL_PREFIX,
  command: claudeCodeAcpCommand,
});

/**
 * Claude Code sign-in command.
 *
 * Prefer the user's `claude` binary; otherwise use the adapter's `--cli`
 * passthrough, which runs the Claude CLI bundled with the adapter.
 */
export function claudeCodeLoginArgv(): string[] {
  const override = process.env.TENSOR_CLAUDE_CODE_LOGIN_COMMAND?.trim();
  if (override) return parseCommand(override);
  if (commandExists("claude")) return ["claude", "auth", "login", "--claudeai"];
  return [...parseCommand(claudeCodeAcpCommand()), "--cli", "auth", "login", "--claudeai"];
}

/** Human-readable sign-in command, for errors and docs. */
export const claudeCodeLoginLabel = (): string => claudeCodeLoginArgv().join(" ");

/** Command that reports whether Claude Code already has a usable login. */
export function claudeCodeStatusArgv(): string[] {
  const override = process.env.TENSOR_CLAUDE_CODE_STATUS_COMMAND?.trim();
  if (override) return parseCommand(override);
  if (commandExists("claude")) return ["claude", "auth", "status", "--json"];
  return [...parseCommand(claudeCodeAcpCommand()), "--cli", "auth", "status", "--json"];
}

/** Parse `claude auth status --json` output. */
export function parseClaudeAuthStatus(stdout: string): boolean | undefined {
  try {
    const parsed = JSON.parse(stdout) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    const loggedIn = (parsed as { loggedIn?: unknown }).loggedIn;
    return typeof loggedIn === "boolean" ? loggedIn : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether Claude Code is signed in.
 *
 * `true`/`false` are definitive; `undefined` means the status command is not
 * supported, so the caller should fall back to an ACP session probe.
 */
export async function claudeCodeLoginStatus(cwd = process.cwd()): Promise<boolean | undefined> {
  const result = await runCommandCapture(claudeCodeStatusArgv(), cwd, 20_000);
  if (result.spawnError) return undefined;
  const parsed = parseClaudeAuthStatus(result.stdout);
  if (parsed !== undefined) return parsed;
  if (result.code === 0) return true;
  const detail = `${result.stdout}\n${result.stderr}`.toLowerCase();
  if (/unknown|unrecognized|unexpected argument|not a valid|usage:/.test(detail)) {
    return undefined;
  }
  return false;
}

export interface ClaudeCodeLoginResult {
  ok: boolean;
  error?: string;
}

/** Run the interactive Claude Code sign-in. The CLI owns the browser flow. */
export async function runClaudeCodeLogin(cwd = process.cwd()): Promise<ClaudeCodeLoginResult> {
  const argv = claudeCodeLoginArgv();
  const result = await runCommandInherit(argv, cwd);
  if (result.error) {
    return { ok: false, error: `Could not run \`${argv.join(" ")}\`: ${result.error}` };
  }
  if (result.code !== 0) {
    return {
      ok: false,
      error:
        `\`${argv.join(" ")}\` exited with code ${result.code ?? "unknown"}. ` +
        `Run it in a regular terminal to complete sign-in, then retry /config.`,
    };
  }
  return { ok: true };
}
