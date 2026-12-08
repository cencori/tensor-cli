/**
 * Central permission policy.
 *
 * Every action the agent proposes goes through one `authorize()` call. The
 * engine encodes the session invariants that used to be scattered through the
 * loop (plan mode, unanswered questions, `--no-web`, shell risk tiers, headless
 * approval) as a single base policy, then lets an optional project file widen or
 * narrow it with wildcard rules.
 *
 * Precedence is deliberately simple and safe:
 *
 *   1. session invariants and BLOCKED-tier commands  — never overridable
 *   2. an explicit `deny` rule                       — never overridable
 *   3. an explicit `ask` rule                        — needs approval
 *   4. an explicit `allow` rule                      — pre-approves the call
 *   5. the built-in base policy
 *
 * A rule therefore cannot make a dangerous command run, and an `allow` rule
 * cannot outrank an explicit `deny` for the same call.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { classifyShellRisk, type ShellRiskTier } from "../../tools/harness-jev";
import { isToolAllowedInPlanMode, isToolBlockedWhileQuestionsPending } from "../tools/registry";

export type PermissionAction = "allow" | "ask" | "deny";

export type PermissionDecision = {
  action: PermissionAction;
  /** Machine-readable explanation; also used for the audit log. */
  reason: string;
  /** Stop the tool loop entirely instead of letting the model retry. */
  stop: boolean;
  /** The decision should carry `requires_confirmation: true`. */
  requiresConfirmation: boolean;
  /** Context note pushed when `--yes` pre-approves a call. */
  approvalNote: string | null;
  /** Status note for `settleToolCall` when the call is refused. */
  settleNote: string | null;
  /** User-facing line to yield when the call is refused. */
  userMessage: string | null;
  /** System context message to push when the call is refused. */
  contextMessage: string | null;
};

/** Per-call session facts that change from turn to turn. */
export type PermissionSession = {
  planMode: boolean;
  questionsPending: boolean;
  headless: boolean;
  autoApprove: boolean;
  noWeb: boolean;
};

export type PermissionRequest = {
  tool: string;
  cmd?: string | null;
  targetFile?: string | null;
  /** Pre-computed shell risk tier, when the caller already classified it. */
  riskTier?: ShellRiskTier | null;
  session: PermissionSession;
};

export type PermissionRule = {
  /**
   * `tool` or `tool:glob`. Examples: `read`, `shell:git push*`,
   * `shell:npm install*`, `web_search`, `write:src/generated/*`.
   */
  match: string;
  action: PermissionAction;
  reason?: string;
};

export type PermissionConfig = {
  rules?: PermissionRule[];
  /** Tool names that are always denied, whatever the rules say. */
  denyTools?: string[];
};

export type PermissionAuditEntry = {
  at: number;
  tool: string;
  detail: string;
  action: PermissionAction;
  reason: string;
};

export type PermissionEngineOptions = {
  config?: PermissionConfig | null;
  /** Injected for tests; defaults to the real Jev classifier. */
  classifyRisk?: (cmd: string) => Promise<ShellRiskTier>;
  now?: () => number;
  maxAudit?: number;
  /** Optional sink for every decision, e.g. a debug logger. */
  auditSink?: (entry: PermissionAuditEntry) => void;
};

const DEFAULT_MAX_AUDIT = 200;

const RuleSchema = z.object({
  match: z.string().min(1),
  action: z.enum(["allow", "ask", "deny"]),
  reason: z.string().optional(),
});

const ConfigSchema = z.object({
  rules: z.array(RuleSchema).optional(),
  denyTools: z.array(z.string()).optional(),
});

const BG_TOOLS = new Set(["bg_start", "bg_list", "bg_logs", "bg_kill"]);

const allow = (reason: string, extra: Partial<PermissionDecision> = {}): PermissionDecision => ({
  action: "allow",
  reason,
  stop: false,
  requiresConfirmation: false,
  approvalNote: null,
  settleNote: null,
  userMessage: null,
  contextMessage: null,
  ...extra,
});

const deny = (reason: string, extra: Partial<PermissionDecision> = {}): PermissionDecision => ({
  action: "deny",
  reason,
  stop: false,
  requiresConfirmation: false,
  approvalNote: null,
  settleNote: reason,
  userMessage: null,
  contextMessage: null,
  ...extra,
});

const escapeRegExp = (s: string): string => s.replace(/[.+^${}()|[\]\\]/g, "\\$&");

/** Small glob matcher: `*` is any run of characters, `?` is one character. */
function globMatch(pattern: string, value: string): boolean {
  const source = escapeRegExp(pattern).replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${source}$`, "i").test(value);
}

function ruleMatches(rule: PermissionRule, tool: string, detail: string): boolean {
  const colon = rule.match.indexOf(":");
  if (colon === -1) return globMatch(rule.match.trim(), tool);
  const toolPattern = rule.match.slice(0, colon).trim();
  const detailPattern = rule.match.slice(colon + 1).trim();
  return globMatch(toolPattern, tool) && globMatch(detailPattern, detail);
}

function matchingRules(
  rules: readonly PermissionRule[],
  action: PermissionAction,
  tool: string,
  detail: string,
): PermissionRule[] {
  return rules.filter((r) => r.action === action && ruleMatches(r, tool, detail));
}

/** The behaviour-preserving policy that used to live inline in the loop. */
async function baseRiskDecision(
  req: PermissionRequest,
  tier: ShellRiskTier | null,
): Promise<PermissionDecision | null> {
  const { session } = req;
  const cmd = req.cmd?.trim() || req.tool;
  const isBg = req.tool === "bg_start";
  const approvalKind = isBg ? "bg_start" : "command";

  if (tier === "blocked") {
    return deny("blocked-tier command", {
      settleNote: "blocked-tier command",
      userMessage: `- Refused (blocked-tier command): ${req.cmd}\n\n`,
      contextMessage:
        `[System] The proposed command was classified as BLOCKED-tier and will NOT run: "${req.cmd}". ` +
        `Find a narrower AUTO-tier alternative that achieves a safe subset of the effect, or return ` +
        `{"tool": null} if no safe alternative exists.`,
    });
  }

  if (tier !== "confirm") return null;

  if (session.headless && !session.autoApprove) {
    return deny("needs approval (headless, no --yes)", {
      settleNote: "needs approval (headless, no --yes)",
      userMessage: `- Not run (needs approval, pass --yes to allow): ${req.cmd}\n\n`,
      contextMessage:
        `[System] "${req.cmd}" needs user approval and this is a non-interactive run, so it did NOT run. ` +
        `Use a safer alternative or return {"tool": null}.`,
    });
  }

  if (session.headless && session.autoApprove) {
    return allow("confirm tier pre-approved by --yes", {
      requiresConfirmation: true,
      approvalNote: `[APPROVED BY USER] --yes pre-approved this CONFIRM-tier ${approvalKind}: ${cmd}`,
    });
  }

  return allow("confirm tier requires confirmation", {
    action: "ask",
    requiresConfirmation: true,
  });
}

export class PermissionEngine {
  private readonly config: PermissionConfig | null;
  private readonly classifyRisk: (cmd: string) => Promise<ShellRiskTier>;
  private readonly now: () => number;
  private readonly maxAudit: number;
  private readonly auditSink?: (entry: PermissionAuditEntry) => void;
  private readonly audit: PermissionAuditEntry[] = [];
  /** Ephemeral session grants added by interactive approvals (not persisted). */
  private readonly sessionRules: PermissionRule[] = [];
  /** One-shot allow matches keyed by tool+detail. */
  private readonly onceAllowKeys = new Set<string>();

  constructor(options: PermissionEngineOptions = {}) {
    this.config = options.config ?? null;
    this.classifyRisk =
      options.classifyRisk ?? (async (cmd) => (await classifyShellRisk(cmd)).tier);
    this.now = options.now ?? Date.now;
    this.maxAudit = Math.max(1, options.maxAudit ?? DEFAULT_MAX_AUDIT);
    this.auditSink = options.auditSink;
  }

  /** Every decision made by this engine, oldest first (bounded). */
  entries(): readonly PermissionAuditEntry[] {
    return this.audit;
  }

  clearAudit(): void {
    this.audit.length = 0;
  }

  /** Grant a session-scoped rule (ephemeral). */
  grantSessionRule(rule: PermissionRule): void {
    this.sessionRules.push(rule);
  }

  /** Grant a one-shot allow for the exact request detail. */
  grantOnceAllow(tool: string, detail: string): void {
    this.onceAllowKeys.add(`${tool}\u0000${detail}`);
  }

  private onceKey(tool: string, detail: string): string {
    return `${tool}\u0000${detail}`;
  }

  async authorize(req: PermissionRequest): Promise<PermissionDecision> {
    const decision = await this.evaluate(req);
    this.record(req, decision);
    return decision;
  }

  private async evaluate(req: PermissionRequest): Promise<PermissionDecision> {
    const { tool, session } = req;
    const detail = req.cmd?.trim() || req.targetFile?.trim() || "";

    // ---- 1. Session invariants: not overridable by project rules ----------
    if (session.planMode && !isToolAllowedInPlanMode(tool)) {
      const isBg = BG_TOOLS.has(tool);
      return deny("plan mode", {
        // Plan mode is a hard boundary for this turn: a blocked mutation ends it
        // instead of letting the model retry the same action. The user toggles
        // to build mode with Tab and resends, so no work is lost.
        stop: true,
        settleNote: isBg
          ? "plan mode only allows bg with action list or logs"
          : "plan mode only allows read, grep, glob, lsp, check and web_search",
        userMessage: `- "${tool}" is disabled in plan mode — the turn stopped. Hit Tab to switch to build mode, then resend.\n\n`,
        contextMessage: `[System] Plan mode only allows "read", "grep", "glob", "lsp", "check", "web_search", "bg" (action list or logs), "load_skill" and "ask_user_question". This turn ended at the blocked "${tool}" call. The user can switch to build mode with Tab.`,
      });
    }

    if (session.noWeb && tool === "web_search") {
      return deny("web search disabled (--no-web)", {
        settleNote: "web search disabled (--no-web)",
        contextMessage: `[System] Web search is disabled for this run. Use the repository and local tools only, or return {"tool": null}.`,
      });
    }

    if (session.questionsPending && isToolBlockedWhileQuestionsPending(tool)) {
      return deny("unanswered questions pending", {
        stop: true,
        settleNote: "unanswered questions pending",
        userMessage: `- "${tool}" is on hold until the pending questions are answered or ignored.\n\n`,
        contextMessage: `[System] QUESTIONS: unanswered questions are pending, so write/edit/shell/bg (action start) are on hold. Wait for the user or return {"tool": null}.`,
      });
    }

    // ---- 2. Risk classification (blocked is a hard deny) ------------------
    const isRiskTool = tool === "shell" || tool === "bg_start";
    let tier = isRiskTool ? (req.riskTier ?? null) : null;
    if (tier === null && isRiskTool && req.cmd?.trim()) {
      tier = await this.classifyRisk(req.cmd);
    }
    if (isRiskTool && tier === "blocked") {
      return (await baseRiskDecision(req, tier)) as PermissionDecision;
    }

    const rules = this.config?.rules ?? [];

    // ---- 3. Explicit deny rules: never overridden -------------------------
    const denied = matchingRules(rules, "deny", tool, detail);
    if (denied.length > 0) {
      return deny(denied[0]?.reason ?? `denied by rule "${denied[0]?.match}"`);
    }
    const sessionDenied = matchingRules(this.sessionRules, "deny", tool, detail);
    if (sessionDenied.length > 0) {
      return deny(sessionDenied[0]?.reason ?? `denied by session rule "${sessionDenied[0]?.match}"`);
    }
    if (this.config?.denyTools?.includes(tool)) {
      return deny(`denied by config (${tool})`);
    }

    // ---- 3b. Session one-shot / session allow grants ----------------------
    const onceKey = this.onceKey(tool, detail);
    if (this.onceAllowKeys.has(onceKey)) {
      this.onceAllowKeys.delete(onceKey);
      return allow("allowed once for this session");
    }
    const sessionAllowed = matchingRules(this.sessionRules, "allow", tool, detail);
    if (sessionAllowed.length > 0) {
      return allow(sessionAllowed[0]?.reason ?? `allowed by session rule "${sessionAllowed[0]?.match}"`);
    }

    // ---- 4. Explicit ask rules --------------------------------------------
    const asked = matchingRules(rules, "ask", tool, detail);
    if (asked.length > 0) {
      return this.approvalDecision(
        req,
        asked[0]?.reason ?? `needs approval by rule "${asked[0]?.match}"`,
      );
    }
    const sessionAsked = matchingRules(this.sessionRules, "ask", tool, detail);
    if (sessionAsked.length > 0) {
      return this.approvalDecision(
        req,
        sessionAsked[0]?.reason ?? `needs approval by session rule "${sessionAsked[0]?.match}"`,
      );
    }

    // ---- 5. Explicit allow rules ------------------------------------------
    const allowed = matchingRules(rules, "allow", tool, detail);
    if (allowed.length > 0) {
      return allow(allowed[0]?.reason ?? `allowed by rule "${allowed[0]?.match}"`);
    }

    // ---- 6. Built-in policy ------------------------------------------------
    return (await baseRiskDecision(req, tier)) ?? allow("base policy");
  }

  /** `ask` behaves like a CONFIRM-tier command in every session mode. */
  private approvalDecision(req: PermissionRequest, reason: string): PermissionDecision {
    const { session } = req;
    const cmd = req.cmd?.trim() || req.tool;
    const approvalKind = req.tool === "bg_start" ? "bg_start" : "command";

    if (session.headless && !session.autoApprove) {
      return deny(reason, {
        settleNote: "needs approval (headless, no --yes)",
        userMessage: `- Not run (needs approval, pass --yes to allow): ${cmd}\n\n`,
        contextMessage:
          `[System] "${cmd}" needs user approval and this is a non-interactive run, so it did NOT run. ` +
          `Use a safer alternative or return {"tool": null}.`,
      });
    }

    if (session.headless && session.autoApprove) {
      return allow(reason, {
        requiresConfirmation: true,
        approvalNote: `[APPROVED BY USER] --yes pre-approved this CONFIRM-tier ${approvalKind}: ${cmd}`,
      });
    }

    return allow(reason, { action: "ask", requiresConfirmation: true });
  }

  private record(req: PermissionRequest, decision: PermissionDecision): void {
    const entry: PermissionAuditEntry = {
      at: this.now(),
      tool: req.tool,
      detail: req.cmd?.trim() || req.targetFile?.trim() || "",
      action: decision.action,
      reason: decision.reason,
    };
    this.audit.push(entry);
    if (this.audit.length > this.maxAudit) this.audit.shift();
    try {
      this.auditSink?.(entry);
    } catch {
      // Auditing must never break a tool call.
    }
  }
}

const CONFIG_PATHS = [join(".tensor", "permissions.json"), join(".basecode", "permissions.json")];

/**
 * Load project permission rules from `.tensor/permissions.json` or
 * `.basecode/permissions.json`. A missing or malformed file simply means "no
 * extra rules": the built-in policy still applies.
 */
export async function loadPermissionConfig(localDir: string): Promise<PermissionConfig | null> {
  for (const relative of CONFIG_PATHS) {
    try {
      const raw = await readFile(join(localDir, relative), "utf8");
      const parsed = ConfigSchema.safeParse(JSON.parse(raw));
      if (parsed.success) return parsed.data;
    } catch {
      // Try the next location.
    }
  }
  return null;
}

export async function savePermissionRule(localDir: string, rule: PermissionRule): Promise<void> {
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const dir = path.join(localDir, ".tensor");
  const file = path.join(dir, "permissions.json");
  let config: PermissionConfig = { rules: [] };
  try {
    const raw = await fs.readFile(file, "utf8");
    const parsed = ConfigSchema.safeParse(JSON.parse(raw));
    if (parsed.success) config = parsed.data;
  } catch {
    // start fresh
  }
  const rules = Array.isArray(config.rules) ? [...config.rules] : [];
  const exists = rules.some((r) => r.match === rule.match && r.action === rule.action);
  if (!exists) rules.push(rule);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(file, JSON.stringify({ ...config, rules }, null, 2) + "\n", "utf8");
}

export async function removePermissionRule(localDir: string, rule: PermissionRule): Promise<void> {
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const file = path.join(localDir, ".tensor", "permissions.json");
  let config: PermissionConfig = { rules: [] };
  try {
    const raw = await fs.readFile(file, "utf8");
    const parsed = ConfigSchema.safeParse(JSON.parse(raw));
    if (parsed.success) config = parsed.data;
  } catch {
    return;
  }
  const rules = (Array.isArray(config.rules) ? config.rules : []).filter(
    (r) => !(r.match === rule.match && r.action === rule.action),
  );
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify({ ...config, rules }, null, 2) + "\n", "utf8");
}

export async function clearPermissionRules(localDir: string): Promise<void> {
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const file = path.join(localDir, ".tensor", "permissions.json");
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify({ rules: [] }, null, 2) + "\n", "utf8");
}
