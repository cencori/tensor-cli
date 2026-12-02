/**
 * Hermes Agent (Nous Research) subscription support.
 *
 * Tensor talks to Hermes through its built-in ACP server (`hermes acp`). The
 * Hermes CLI owns provider sign-in and model setup; Tensor never handles those
 * credentials. `hermes-acp` is accepted as a fallback binary.
 */

import type { AcpBackendConfig } from "../acp/backend";
import {
  commandExists,
  firstCommandToken,
  parseCommand,
  runCommandCapture,
  runCommandInherit,
} from "../acp/command";

/** Provider key used by the provider store / routing table. */
export const HERMES_PROVIDER_KEY = "HERMES";
/** Tensor-only prefix so Hermes ids never collide with native provider ids. */
export const HERMES_MODEL_PREFIX = "hermes-";
/** Sentinel "API key"; routing only checks that a value exists. */
export const HERMES_API_KEY_SENTINEL = "hermes-auth";

/** The command Tensor launches for the Hermes ACP server. */
export function hermesAcpCommand(): string {
  const override = process.env.TENSOR_HERMES_ACP_COMMAND?.trim();
  if (override) return override;
  if (commandExists("hermes")) return "hermes acp";
  if (commandExists("hermes-acp")) return "hermes-acp";
  return "hermes acp";
}

/** True when the ACP command is resolvable. Does not start or authenticate it. */
export function hermesAcpEnabled(): boolean {
  return commandExists(firstCommandToken(hermesAcpCommand()));
}

/** True when Hermes can be offered to the user. */
export function hermesAvailable(): boolean {
  return hermesAcpEnabled();
}

/** Backend configuration consumed by the generic ACP client. */
export const hermesAcpConfig = (): AcpBackendConfig => ({
  key: HERMES_PROVIDER_KEY,
  label: "Hermes",
  modelPrefix: HERMES_MODEL_PREFIX,
  command: hermesAcpCommand,
  modelSelection: "session-model",
});

/**
 * Hermes sign-in command.
 *
 * `hermes acp --setup` is the ACP terminal-auth flow: it runs Hermes' own
 * provider/model setup in the terminal and then exits.
 */
export function hermesLoginArgv(): string[] {
  const override = process.env.TENSOR_HERMES_LOGIN_COMMAND?.trim();
  if (override) return parseCommand(override);
  if (commandExists("hermes-acp") && !commandExists("hermes")) return ["hermes-acp", "--setup"];
  return ["hermes", "acp", "--setup"];
}

/** Human-readable sign-in command, for errors and docs. */
export const hermesLoginLabel = (): string => hermesLoginArgv().join(" ");

/** Command that reports which providers Hermes already has configured. */
export function hermesStatusArgv(): string[] {
  const override = process.env.TENSOR_HERMES_STATUS_COMMAND?.trim();
  if (override) return parseCommand(override);
  return ["hermes", "status"];
}

/**
 * Parse the `Providers:` row from `hermes status`.
 *
 * The summary prints `Providers:    <names>` or `none connected`, and
 * `unknown` when its own probe fails. The whole report is decorated with ANSI
 * colour, so colour sequences are removed before matching.
 */
const ANSI_ESCAPE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

export function parseHermesStatus(stdout: string): boolean | undefined {
  const clean = stdout.replace(ANSI_ESCAPE, "");
  const match = clean.match(/^\s*Providers:\s*(.+?)\s*$/m);
  if (!match) return undefined;

  const value = (match[1] ?? "").trim();
  if (!value || /^unknown$/i.test(value)) return undefined;
  if (/^none connected$/i.test(value)) return false;
  return true;
}

/**
 * Whether Hermes has a usable provider configured.
 *
 * `true`/`false` are definitive; `undefined` means the status command is not
 * supported, so the caller should fall back to an ACP session probe.
 */
export async function hermesLoginStatus(cwd = process.cwd()): Promise<boolean | undefined> {
  const result = await runCommandCapture(hermesStatusArgv(), cwd, 20_000);
  if (result.spawnError) return undefined;
  return parseHermesStatus(result.stdout);
}

export interface HermesLoginResult {
  ok: boolean;
  error?: string;
}

/** Run Hermes' interactive provider/model setup. */
export async function runHermesLogin(cwd = process.cwd()): Promise<HermesLoginResult> {
  const argv = hermesLoginArgv();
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
