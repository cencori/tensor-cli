/**
 * Codex CLI subscription support.
 *
 * Tensor talks to the Codex CLI through the official ACP adapter
 * (`@agentclientprotocol/codex-acp`). The adapter owns ChatGPT sign-in and
 * account refresh; Tensor never handles those credentials.
 *
 * ACP-only by design: Tensor must not implement/direct OAuth PKCE for Codex.
 * Sign-in is delegated to the Codex CLI/adapter flow to avoid account-ban risk.
 *
 * The adapter ships a compatible `@openai/codex`, so Tensor does not require a
 * separate Codex install. A user-installed `codex` is preferred when present.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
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
export const CODEX_PROVIDER_KEY = "CODEX";
/** Tensor-only prefix so Codex ids never collide with native OpenAI ids. */
export const CODEX_MODEL_PREFIX = "codex-";
/** Sentinel "API key"; routing only checks that a value exists. */
export const CODEX_API_KEY_SENTINEL = "codex-oauth";

const CODEX_ACP_PACKAGE = "@agentclientprotocol/codex-acp";

/** The command Tensor launches for the Codex ACP server. */
export function codexAcpCommand(): string {
  const override = process.env.TENSOR_CODEX_ACP_COMMAND?.trim();
  if (override) return override;
  // Prefer shipped/local binary so Tensor can run without npx cache issues.
  const localBin = join(process.cwd(), "node_modules", ".bin", "codex-acp");
  if (existsSync(localBin)) return localBin;
  if (commandExists("codex-acp")) return "codex-acp";
  return packageRunnerCommand(CODEX_ACP_PACKAGE);
}

/** True when the ACP command is resolvable. Does not start or authenticate it. */
export function codexAcpEnabled(): boolean {
  return commandExists(firstCommandToken(codexAcpCommand()));
}

/** True when Codex can be offered to the user. */
export function codexAvailable(): boolean {
  return codexAcpEnabled();
}

/** Backend configuration consumed by the generic ACP client. */
export const codexAcpConfig = (): AcpBackendConfig => ({
  key: CODEX_PROVIDER_KEY,
  label: "Codex",
  modelPrefix: CODEX_MODEL_PREFIX,
  command: codexAcpCommand,
});

/**
 * Codex sign-in command.
 *
 * Prefer the user's `codex` binary; otherwise use the adapter's `cli`
 * subcommand, which runs the Codex binary bundled with the adapter.
 */
export function codexLoginArgv(): string[] {
  const override = process.env.TENSOR_CODEX_LOGIN_COMMAND?.trim();
  if (override) return parseCommand(override);
  if (commandExists("codex")) return ["codex", "login"];
  return [...parseCommand(codexAcpCommand()), "cli", "login"];
}

/** Human-readable sign-in command, for errors and docs. */
export const codexLoginLabel = (): string => codexLoginArgv().join(" ");

/** Command that reports whether Codex already has a usable login. */
export function codexStatusArgv(): string[] {
  const override = process.env.TENSOR_CODEX_STATUS_COMMAND?.trim();
  if (override) return parseCommand(override);
  if (commandExists("codex")) return ["codex", "login", "status"];
  return [...parseCommand(codexAcpCommand()), "cli", "login", "status"];
}

/**
 * Whether Codex is signed in.
 *
 * `true`/`false` are definitive; `undefined` means the status command is not
 * supported, so the caller should fall back to an ACP session probe.
 */
export async function codexLoginStatus(cwd = process.cwd()): Promise<boolean | undefined> {
  const result = await runCommandCapture(codexStatusArgv(), cwd, 20_000);
  if (result.spawnError) return undefined;
  if (result.code === 0) return true;

  const detail = `${result.stdout}\n${result.stderr}`.toLowerCase();
  // Older Codex versions have no `login status`; let the ACP probe decide.
  if (/unknown|unrecognized|unexpected argument|not a valid|usage:/.test(detail)) {
    return undefined;
  }
  return false;
}

export interface CodexLoginResult {
  ok: boolean;
  error?: string;
}

/** Codex sign-in is ACP/CLI-managed outside Tensor. Tensor must not launch PKCE browser login. */
export async function runCodexLogin(_cwd = process.cwd()): Promise<CodexLoginResult> {
  return {
    ok: false,
    error:
      "Codex login is ACP-only in Tensor (no PKCE/browser OAuth auto-launch). " +
      "Sign in using your Codex CLI/ACP setup outside Tensor, then retry.",
  };
}
