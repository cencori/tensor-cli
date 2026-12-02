import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ShellRiskTier } from "../../tools/harness-jev";
import {
  loadPermissionConfig,
  type PermissionConfig,
  PermissionEngine,
  type PermissionEngineOptions,
  type PermissionRequest,
  type PermissionSession,
} from "./permissions";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const session = (over: Partial<PermissionSession> = {}): PermissionSession => ({
  planMode: false,
  questionsPending: false,
  headless: false,
  autoApprove: false,
  noWeb: false,
  ...over,
});

const engine = (
  tier: ShellRiskTier = "auto",
  config: PermissionConfig | null = null,
  over: PermissionEngineOptions = {},
) =>
  new PermissionEngine({
    config,
    classifyRisk: async () => tier,
    now: () => 1,
    ...over,
  });

const request = (over: Partial<PermissionRequest> = {}): PermissionRequest => ({
  tool: "read",
  targetFile: "src/a.ts",
  session: session(),
  ...over,
});

describe("base policy", () => {
  test("allows an ordinary read", async () => {
    const d = await engine().authorize(request());
    expect(d.action).toBe("allow");
    expect(d.requiresConfirmation).toBe(false);
  });

  test("denies non-read tools in plan mode and ends the turn", async () => {
    const d = await engine().authorize(
      request({ tool: "write", session: session({ planMode: true }) }),
    );
    expect(d.action).toBe("deny");
    // A blocked mutation ends the turn; the user switches to build mode with
    // Tab and resends instead of the model retrying the same call.
    expect(d.stop).toBe(true);
    expect(d.settleNote).toBe("plan mode only allows read, grep, glob, lsp, check and web_search");
    expect(d.userMessage).toContain("disabled in plan mode");
    expect(d.userMessage).toContain("turn stopped");
    expect(d.userMessage).toContain("Tab");
  });

  test("still allows read in plan mode", async () => {
    const d = await engine().authorize(request({ session: session({ planMode: true }) }));
    expect(d.action).toBe("allow");
  });

  test("allows grep, glob and lsp in plan mode", async () => {
    for (const tool of ["grep", "glob", "lsp"]) {
      const d = await engine().authorize(
        request({
          tool,
          targetFile: tool === "lsp" ? "src/a.ts" : null,
          session: session({ planMode: true }),
        }),
      );
      expect(d.action).toBe("allow");
    }
  });

  test("holds mutating tools while questions are pending", async () => {
    const d = await engine().authorize(
      request({ tool: "shell", cmd: "ls", session: session({ questionsPending: true }) }),
    );
    expect(d.action).toBe("deny");
    expect(d.stop).toBe(true);
    expect(d.settleNote).toBe("unanswered questions pending");
  });

  test("denies web_search when --no-web is set", async () => {
    const d = await engine().authorize(
      request({ tool: "web_search", cmd: "query", session: session({ noWeb: true }) }),
    );
    expect(d.action).toBe("deny");
    expect(d.stop).toBe(false);
    expect(d.settleNote).toBe("web search disabled (--no-web)");
  });
});

describe("shell risk tiers", () => {
  test("blocked is a hard deny with the familiar guidance", async () => {
    const d = await engine("blocked").authorize(request({ tool: "shell", cmd: "rm -rf /" }));
    expect(d.action).toBe("deny");
    expect(d.userMessage).toContain("blocked-tier command");
    expect(d.contextMessage).toContain("BLOCKED-tier");
  });

  test("confirm asks in interactive mode", async () => {
    const d = await engine("confirm").authorize(request({ tool: "shell", cmd: "npm install" }));
    expect(d.action).toBe("ask");
    expect(d.requiresConfirmation).toBe(true);
    expect(d.approvalNote).toBeNull();
  });

  test("confirm is refused in headless without --yes", async () => {
    const d = await engine("confirm").authorize(
      request({ tool: "shell", cmd: "npm install", session: session({ headless: true }) }),
    );
    expect(d.action).toBe("deny");
    expect(d.settleNote).toBe("needs approval (headless, no --yes)");
    expect(d.userMessage).toContain("pass --yes to allow");
  });

  test("confirm is pre-approved in headless with --yes", async () => {
    const d = await engine("confirm").authorize(
      request({
        tool: "shell",
        cmd: "npm install",
        session: session({ headless: true, autoApprove: true }),
      }),
    );
    expect(d.action).toBe("allow");
    expect(d.requiresConfirmation).toBe(true);
    expect(d.approvalNote).toContain("[APPROVED BY USER]");
    expect(d.approvalNote).toContain("command");
  });

  test("uses the bg_start wording for a detached command", async () => {
    const d = await engine("confirm").authorize(
      request({
        tool: "bg_start",
        cmd: "npm run dev",
        session: session({ headless: true, autoApprove: true }),
      }),
    );
    expect(d.approvalNote).toContain("CONFIRM-tier bg_start");
  });

  test("uses a pre-classified tier instead of classifying again", async () => {
    let calls = 0;
    const e = new PermissionEngine({
      classifyRisk: async () => {
        calls++;
        return "blocked";
      },
    });
    const d = await e.authorize(request({ tool: "shell", cmd: "ls", riskTier: "auto" }));
    expect(d.action).toBe("allow");
    expect(calls).toBe(0);
  });
});

describe("project rules", () => {
  test("an allow rule pre-approves a confirm-tier command", async () => {
    const d = await engine("confirm", {
      rules: [{ match: "shell:npm install*", action: "allow" }],
    }).authorize(request({ tool: "shell", cmd: "npm install zod" }));
    expect(d.action).toBe("allow");
    expect(d.requiresConfirmation).toBe(false);
  });

  test("an ask rule turns a safe call into a confirmation", async () => {
    const d = await engine("auto", {
      rules: [{ match: "shell:git push*", action: "ask" }],
    }).authorize(request({ tool: "shell", cmd: "git push origin main" }));
    expect(d.action).toBe("ask");
    expect(d.requiresConfirmation).toBe(true);
  });

  test("an explicit deny cannot be overridden by an allow", async () => {
    const d = await engine("auto", {
      rules: [
        { match: "shell:*", action: "allow" },
        { match: "shell:git push*", action: "deny", reason: "pushing is not allowed" },
      ],
    }).authorize(request({ tool: "shell", cmd: "git push origin main" }));
    expect(d.action).toBe("deny");
    expect(d.reason).toBe("pushing is not allowed");
  });

  test("an allow rule cannot override a BLOCKED-tier command", async () => {
    const d = await engine("blocked", {
      rules: [{ match: "shell:*", action: "allow" }],
    }).authorize(request({ tool: "shell", cmd: "rm -rf /" }));
    expect(d.action).toBe("deny");
  });

  test("an allow rule cannot override plan mode", async () => {
    const d = await engine("auto", {
      rules: [{ match: "write", action: "allow" }],
    }).authorize(
      request({ tool: "write", targetFile: "a.ts", session: session({ planMode: true }) }),
    );
    expect(d.action).toBe("deny");
  });

  test("denyTools is a hard deny", async () => {
    const d = await engine("auto", { denyTools: ["web_search"] }).authorize(
      request({ tool: "web_search", cmd: "query" }),
    );
    expect(d.action).toBe("deny");
    expect(d.reason).toBe("denied by config (web_search)");
  });

  test("glob patterns match both tool and detail", async () => {
    const rules = [{ match: "write:src/generated/*", action: "deny" as const }];
    const hit = await engine("auto", { rules }).authorize(
      request({ tool: "write", targetFile: "src/generated/rows.ts" }),
    );
    const miss = await engine("auto", { rules }).authorize(
      request({ tool: "write", targetFile: "src/app.ts" }),
    );
    expect(hit.action).toBe("deny");
    expect(miss.action).toBe("allow");
  });
});

describe("audit log", () => {
  test("records every decision and bounds the log", async () => {
    const e = new PermissionEngine({ classifyRisk: async () => "auto", maxAudit: 2, now: () => 7 });
    await e.authorize(request({ tool: "read" }));
    await e.authorize(request({ tool: "shell", cmd: "ls" }));
    await e.authorize(request({ tool: "write", targetFile: "a.ts" }));
    const entries = e.entries();
    expect(entries).toHaveLength(2);
    expect(entries[0]?.tool).toBe("shell");
    expect(entries[0]?.at).toBe(7);
    expect(entries[0]?.action).toBe("allow");
  });
});

describe("loadPermissionConfig", () => {
  test("returns null when no file exists", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tensor-perm-"));
    dirs.push(dir);
    expect(await loadPermissionConfig(dir)).toBeNull();
  });

  test("reads .tensor/permissions.json", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tensor-perm-"));
    dirs.push(dir);
    await mkdir(join(dir, ".tensor"));
    await writeFile(
      join(dir, ".tensor", "permissions.json"),
      JSON.stringify({ rules: [{ match: "shell:ls*", action: "allow" }] }),
    );
    const config = await loadPermissionConfig(dir);
    expect(config?.rules?.[0]?.match).toBe("shell:ls*");
  });

  test("ignores malformed files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tensor-perm-"));
    dirs.push(dir);
    await mkdir(join(dir, ".basecode"));
    await writeFile(join(dir, ".basecode", "permissions.json"), "{not json");
    expect(await loadPermissionConfig(dir)).toBeNull();
  });
});
