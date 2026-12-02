/**
 * Read-only shell allowlist.
 *
 * Used to decide whether a shell call needs a mutation snapshot. The patterns
 * are deliberately conservative: anything with redirection, command
 * substitution, backgrounding, or a non-allowlisted segment is refused.
 */

/** Conservative allowlist: these commands only inspect the workspace. */
export const READ_ONLY_SHELL_COMMANDS: readonly RegExp[] = [
  /^(?:cat|bat|tac|nl|head|tail|sed\s+-n|awk|cut|sort|uniq|wc|tr|column|diff)\b/i,
  /^(?:rg|grep|egrep|fgrep|find|fd|ls|tree|stat|file|pwd|which|type|command\s+-v|realpath|readlink)\b/i,
  /^git\s+(?:status|diff|log|show|grep|ls-files|rev-parse|remote\s+-v|config\s+--get|stash\s+list|tag(?:\s+-l)?|branch(?:\s+--show-current)?)\b/i,
  /^(?:npm\s+(?:ls|list|view)|pnpm\s+(?:ls|list|view)|yarn\s+(?:list|info)|bun\s+(?:pm\s+ls|--version)|node\s+--version|deno\s+--version|python3?\s+--version|pip3?\s+(?:list|show)|cargo\s+metadata|go\s+(?:env|list|version))\b/i,
  /^cd\s+[^;&|<>]+$/i,
  /^(?:true|false)\b/i,
];

/**
 * True when every `&&` / `||` / `;` / `|` segment is a read-only command.
 * Redirection, command substitution and a trailing `&` can write or escape the
 * allowlist, so they are rejected outright.
 */
export function isReadOnlyShellCommand(cmd: string): boolean {
  const trimmed = cmd.trim();
  if (!trimmed) return false;
  if (/[<>`]|\$\(|&\s*$/.test(trimmed)) return false;
  const segments = trimmed
    .split(/\s*(?:&&|\|\||;|\|)\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length === 0) return false;
  return segments.every((segment) => {
    const cleaned = segment
      .replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*/, "")
      .replace(/^sudo\s+/, "")
      .trim();
    return READ_ONLY_SHELL_COMMANDS.some((re) => re.test(cleaned));
  });
}
