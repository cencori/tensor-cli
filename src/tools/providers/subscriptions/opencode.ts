/**
 * OpenCode CLI subscription support.
 *
 * Tensor talks to OpenCode through its built-in ACP server (`opencode acp`).
 * OpenCode uses the provider credentials it already has; Tensor never handles
 * them. A user-installed `opencode` is preferred, with the published npm
 * package as a fallback when only `npx`/`bunx` is available.
 */

import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { findExecutable, isTermux, termuxSearchDirs } from "../../platform";
import type { AcpBackendConfig } from "../acp/backend";
import {
  commandExists,
  firstCommandToken,
  parseCommand,
  resolveCommand,
  runCommandCapture,
  runCommandInherit,
} from "../acp/command";

/** Provider key used by the provider store / routing table. */
export const OPENCODE_PROVIDER_KEY = "OPENCODE";
/** Tensor-only prefix so OpenCode ids never collide with native provider ids. */
export const OPENCODE_MODEL_PREFIX = "opencode-";
/** Sentinel "API key"; routing only checks that a value exists. */
export const OPENCODE_API_KEY_SENTINEL = "opencode-auth";

const OPENCODE_NPM_PACKAGE = "opencode-ai";

/** The upstream command name. */
const OPENCODE_COMMANDS = ["opencode"] as const;
/**
 * Names used by native Termux/Android ports. Community builds install as
 * `opencode` (v1/v2 mainline) or, to coexist, `opencode2` / `opencode1`;
 * some installers use `opencode-termux`.
 */
const TERMUX_OPENCODE_COMMANDS = ["opencode", "opencode2", "opencode1", "opencode-termux"] as const;

/**
 * Locate a runnable OpenCode.
 *
 * On Termux, upstream's npm installer selects a Linux (glibc/musl) binary that
 * bionic cannot execute, so prefer any native Android port first. `resolveCommand`
 * already covers `$PREFIX/bin` and the usual per-user bins that Termux
 * installers use but that are not always on PATH.
 */
function findOpenCodeCommand(): string | null {
  const names = isTermux() ? TERMUX_OPENCODE_COMMANDS : OPENCODE_COMMANDS;
  for (const name of names) {
    const resolved = resolveCommand(name);
    if (resolved) return resolved;
  }
  return isTermux() ? findExecutable(names, termuxSearchDirs()) : null;
}

/** The CLI prefix used when the installed binary is absent. */
function opencodeCliPrefix(): string[] {
  const found = findOpenCodeCommand();
  if (found) return [found];
  // On Android, a repo-local npm install and npx/bunx all fetch glibc/musl
  // Linux binaries that bionic cannot run. Returning the canonical name makes
  // availability fail cleanly instead of launching a binary that dies with
  // "ACP connection closed".
  if (isTermux()) return ["opencode"];
  // A repo-local install is common; keep using it when Tensor runs in that repo.
  const local = join(process.cwd(), "node_modules", ".bin", "opencode");
  if (existsSync(local)) return [local];
  if (commandExists("npx")) return ["npx", "-y", OPENCODE_NPM_PACKAGE];
  if (commandExists("bunx")) return ["bunx", OPENCODE_NPM_PACKAGE];
  return ["opencode"];
}

/** The command Tensor launches for the OpenCode ACP server. */
export function opencodeAcpCommand(): string {
  const override = process.env.TENSOR_OPENCODE_ACP_COMMAND?.trim();
  if (override) return override;
  return [...opencodeCliPrefix(), "acp"].join(" ");
}

/** True when the ACP command is resolvable. Does not start or authenticate it. */
export function opencodeAcpEnabled(): boolean {
  return commandExists(firstCommandToken(opencodeAcpCommand()));
}

/** True when OpenCode can be offered to the user. */
export function opencodeAvailable(): boolean {
  return opencodeAcpEnabled();
}

/**
 * Environment for the OpenCode ACP process.
 *
 * OpenCode's interactive app and its CLI share one database. That database can
 * drift from the schema the installed CLI expects (for example after an app
 * update), and then `opencode acp` fails before it can list any models with
 * errors like `no such column: project_id` — even though the user's
 * credentials are perfectly valid. Give Tensor's ACP traffic its own database
 * so a stale or incompatible app database cannot hide the OpenCode catalogue.
 *
 * Credentials live in `auth.json`, not this database, so the signed-in
 * catalogue is unchanged. An explicit `OPENCODE_DB` is always respected.
 */
export function opencodeAcpEnv(): Record<string, string> {
  const env: Record<string, string> = {};

  if (!process.env.OPENCODE_DB?.trim()) {
    const dbPath = join(homedir(), ".tensor", "opencode-acp.db");
    try {
      mkdirSync(dirname(dbPath), { recursive: true });
      env.OPENCODE_DB = dbPath;
    } catch {
      // Fall back to OpenCode's default database if Tensor cannot create its own.
    }
  }

  // Termux binaries/wrappers spawn helpers (rg, node, the ACP background
  // server). Make sure the Termux bins are visible even when Tensor was started
  // outside an interactive shell, where `$PREFIX/bin` may not be on PATH.
  if (isTermux()) {
    const current = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
    env.PATH = [...new Set([...termuxSearchDirs(), ...current])].join(delimiter);
  }

  return env;
}

/** Backend configuration consumed by the generic ACP client. */
export const opencodeAcpConfig = (): AcpBackendConfig => ({
  key: OPENCODE_PROVIDER_KEY,
  label: "OpenCode",
  modelPrefix: OPENCODE_MODEL_PREFIX,
  command: opencodeAcpCommand,
  env: opencodeAcpEnv,
});

/** OpenCode sign-in command. The CLI owns the provider/browser flow. */
export function opencodeLoginArgv(): string[] {
  const override = process.env.TENSOR_OPENCODE_LOGIN_COMMAND?.trim();
  if (override) return parseCommand(override);
  return [...opencodeCliPrefix(), "auth", "login"];
}

/** Human-readable sign-in command, for errors and docs. */
export const opencodeLoginLabel = (): string => opencodeLoginArgv().join(" ");

/** Command that reports which credentials OpenCode already has. */
export function opencodeStatusArgv(): string[] {
  const override = process.env.TENSOR_OPENCODE_STATUS_COMMAND?.trim();
  if (override) return parseCommand(override);
  return [...opencodeCliPrefix(), "auth", "list", "--format", "json"];
}

/**
 * Parse `opencode auth list --format json`.
 *
 * OpenCode filters integrations with no connections, so a non-empty array
 * means at least one credential exists. Older CLIs without `--format json`
 * return a human table; those stay `undefined` and fall back to the ACP probe.
 */
export function parseOpenCodeAuthList(stdout: string): boolean | undefined {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(parsed)) return undefined;
    return parsed.length > 0;
  } catch {
    return undefined;
  }
}

/**
 * Whether OpenCode has a usable provider credential.
 *
 * `true`/`false` are definitive; `undefined` means the status command is not
 * supported, so the caller should fall back to an ACP session probe.
 */
export async function opencodeLoginStatus(cwd = process.cwd()): Promise<boolean | undefined> {
  const result = await runCommandCapture(opencodeStatusArgv(), cwd, 20_000);
  if (result.spawnError) return undefined;
  return parseOpenCodeAuthList(result.stdout);
}

export interface OpenCodeLoginResult {
  ok: boolean;
  error?: string;
}

/** Run the interactive OpenCode sign-in. The CLI owns the provider flow. */
export async function runOpenCodeLogin(cwd = process.cwd()): Promise<OpenCodeLoginResult> {
  const argv = opencodeLoginArgv();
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
