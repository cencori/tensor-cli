import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";

// ---------------------------------------------------------------------------
// Tool vocabulary
//
// The four background-process tools are handled entirely inside the
// orchestrator (see HarnessOrchestrator.runBgTool). They are parsed here with
// parseBgDecision() BEFORE nextStepSchema, so harness-core / harness-schemas /
// harness-prompts do not need to change.
// ---------------------------------------------------------------------------

export type BgTool = "bg_start" | "bg_list" | "bg_logs" | "bg_kill";
export type BgNeed = BgTool;

export const BG_TOOLS: ReadonlySet<string> = new Set<string>([
  "bg_start",
  "bg_list",
  "bg_logs",
  "bg_kill",
]);
/** Safe to run in plan mode. */
export const BG_READ_ONLY_TOOLS: ReadonlySet<string> = new Set<string>(["bg_list", "bg_logs"]);

export const isBgTool = (t: unknown): t is BgTool => typeof t === "string" && BG_TOOLS.has(t);

export type BgDecision = {
  tool: BgTool;
  /** bg_start: the literal command. */
  cmd: string | null;
  /** bg_start: optional label. bg_logs / bg_kill: process id, name, port or "all". */
  target: string | null;
  reasoning: string;
  needMoreSteps: boolean;
};

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/**
 * Lenient normalizer for a bg_* decision. Models sometimes put the command in
 * "content" or the id in "targetFile"; accept those rather than burn a retry.
 */
export function parseBgDecision(p: Record<string, unknown>): BgDecision | null {
  if (!isBgTool(p.tool)) return null;
  const tool = p.tool;
  const cmd = tool === "bg_start" ? (str(p.cmd) ?? str(p.command) ?? str(p.content)) : null;
  const named =
    str(p.target) ??
    str(p.name) ??
    str(p.label) ??
    str(p.id) ??
    (typeof p.id === "number" ? String(p.id) : null);
  const target = tool === "bg_start" ? named : (named ?? str(p.targetFile) ?? str(p.content));
  return {
    tool,
    cmd,
    target,
    reasoning: (str(p.reasoning) ?? "").slice(0, 1_000),
    needMoreSteps: Boolean(p.need_more_steps || p.needs_more_steps),
  };
}

/**
 * Heuristic: a `shell` command matching this would block until SHELL_TIMEOUT_MS
 * (servers, watchers, trailing `&`), so the orchestrator reroutes it to bg_start.
 * Tune freely; a false positive only means a one-shot command runs detached.
 */
export const LONG_RUNNING_SHELL_RE = new RegExp(
  [
    String.raw`\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:dev|start|serve|watch|preview)\b`,
    String.raw`\bbun\s+(?:--hot|--watch)\b`,
    String.raw`\bnext\s+(?:dev|start)\b`,
    String.raw`\bvite(?:\s+(?:dev|preview|serve))?\s*(?:--\S+\s*)*$`,
    String.raw`\bnodemon\b`,
    String.raw`\bhttp\.server\b`,
    String.raw`\brunserver\b`,
    String.raw`\buvicorn\b`,
    String.raw`\bflask\s+run\b`,
    String.raw`\bnpx\s+serve\b`,
    String.raw`(?:^|&&|;)\s*anvil\b`,
    String.raw`\bhardhat\s+node\b`,
    String.raw`\bsolana-test-validator\b`,
    String.raw`\bngrok\b`,
    String.raw`\bdocker(?:-|\s+)compose\s+up\b(?!.*\s-d\b)`,
    String.raw`\btail\s+-f\b`,
    String.raw`\s--watch\b`,
    String.raw`(?<!&)&\s*$`,
  ].join("|"),
  "i",
);

/** The text injected into every decision call so the model knows the bg tools exist. */
export const BG_TOOL_RULES: string = `BACKGROUND PROCESS TOOLS — extra values for "tool", for servers, watchers and anything that doesn't exit on its own:
- "bg_start": "cmd" = the literal command; "target" = optional short name (e.g. "web"). Returns the first few seconds of output (and any URL) so you can tell whether it came up.
- "bg_list": no other fields.
- "bg_logs": "target" = process id, name or port. Use it to see what a process is doing or why it died.
- "bg_kill": "target" = process id, name or port, or "all".
Rules:
- NEVER run a server/watcher through "shell" (it blocks until it times out). Use "bg_start".
- "start/run/launch the server" -> bg_start. If the user gave no command, "read" package.json (or pyproject.toml, manage.py, foundry.toml, Cargo.toml ...) to find the dev/start script, then bg_start it.
- "stop/kill/shut down/turn off the server" -> bg_kill on the matching tracked process. This always means the tracked process, never the machine, and never "shell". "stop everything" -> target "all".
- "restart X" -> bg_kill X, then bg_start with the same cmd (it is listed under BACKGROUND PROCESSES).
- "what's running / is X up / what's X doing / why did X die" -> answer from BACKGROUND PROCESSES, or bg_list / bg_logs for real output. Never guess.
- If the thing to stop is not tracked (started outside this session), say so; if the user gave a port, "shell" with lsof -ti :PORT can find the owner.
- Never start a duplicate of a running process. After bg_start, if it crashed, bg_logs it, fix the cause, retry.
- For bg_* tools leave "targetFile", "content", "target"/"cmd" not mentioned above as null.`;

// ---------------------------------------------------------------------------
// Prompt intent detection
//
// The LLM chooses tools from the user's words, but three things can derail
// "start the server" / "shut it down": the conversational shortcut, the
// classifier pinning "shell"/"none", and the model ending its turn with
// {"tool": null}. detectBgIntent() spots the request from the raw user message
// so the orchestrator can (a) skip those shortcuts and (b) hand the model an
// explicit note. It is a hint, not a command: the model still picks the
// target and the command, and negations ("don't stop the server") bail out.
// ---------------------------------------------------------------------------

export type BgIntent = {
  /** Tools the user's request still needs, in order. Empty = informational note only. */
  needs: BgNeed[];
  /** start/kill/restart: skip the conversational shortcut and the classifier. */
  strong: boolean;
  note: string;
};

const GAP = String.raw`[^.!?\n]{0,40}?`;
const LEAD = String.raw`(?<!\w)`;
const TRAIL = String.raw`(?!\w)`;

const NEG_RE =
  /\b(?:don'?t|do\s+not|never|no\s+need\s+to|without|instead\s+of|rather\s+than)\b[^.!?\n]{0,25}?\b(?:start|run|launch|stop|kill|shut|restart|spin|boot)/i;

const STOP_V = String.raw`(?:stop|kill|terminate|shut\s*(?:it\s*|them\s*)?(?:down|off)|take\s+(?:it\s+|them\s+)?down|bring\s+(?:it\s+|them\s+)?down|turn\s+(?:it\s+|them\s+)?off|halt)`;
const PROC_N = String.raw`(?:servers?|processes|process|watchers?|daemons?|services?|dev|backend|frontend|api|app|everything|all|bg|background|p\d+|ports?\s*\d+|:\d{2,5}|localhost|anvil|vite|django|flask|uvicorn)`;
const STOP_RE = new RegExp(String.raw`\b${STOP_V}\b${GAP}${LEAD}${PROC_N}${TRAIL}`, "i");
const STOP_PRONOUN_RE =
  /\b(?:stop|kill|terminate|shut\s*(?:it\s*|them\s*)?down|turn\s+(?:it|them)\s+off)\s+(?:it|that|this|them|those)\b/i;
const STOP_BARE_RE =
  /^\s*(?:please\s+)?(?:shut\s*down|stop|kill|terminate)(?:\s+(?:now|please))?\s*[.!]*\s*$/i;
const STOP_EXCLUDE_RE = /\bfrom\s+\w+ing\b|\busing\b|\bbeing\b/i;

const START_V = String.raw`(?:start|run|launch|spin\s*up|boot(?:\s+up)?|fire\s*up|bring\s*up|kick\s*off|serve)`;
const START_N = String.raw`(?:servers?|dev|watcher|backend|frontend|api|app|site|website|anvil|localhost|daemon|in\s+(?:the\s+)?(?:background|bg)|background|bg)`;
const START_RE = new RegExp(String.raw`\b${START_V}\b${GAP}${LEAD}${START_N}${TRAIL}`, "i");
const START_EXCLUDE_RE =
  /\b(?:tests?|specs?|lint|typecheck|build|compile|migrat\w*|install|seed|script|format|generate|check|review|read|look(?:ing)?|by\s+\w+ing)\b/i;
const BACKGROUND_RE = /\bbackground\b|\bbg\b/i;

const RESTART_RE = new RegExp(
  String.raw`\b(?:restart|reboot|relaunch|bounce|cycle)\b${GAP}${LEAD}(?:servers?|dev|watcher|process(?:es)?|backend|frontend|api|app|it|them|everything|p\d+)${TRAIL}`,
  "i",
);
const RESTART_BARE_RE = /^\s*(?:please\s+)?(?:restart|reboot|relaunch)(?:\s+it)?\s*[.!]*\s*$/i;

const LOGS_A_RE = new RegExp(
  String.raw`\b(?:logs?|output|stdout|stderr|tail|what'?s\s+(?:it\s+)?(?:doing|going\s+on|happening)|how(?:'s|\s+is))\b${GAP}${LEAD}(?:server|process|dev|backend|frontend|p\d+|it|anvil|watcher|bg|background)${TRAIL}`,
  "i",
);
const LOGS_B_RE =
  /\b(?:is\s+(?:it|the\s+[\w-]+)\s+(?:up|running|working|alive|crashed|dead)|did\s+(?:it|the\s+[\w-]+)\s+(?:crash|start|fail|die|work))\b/i;
const LIST_RE = new RegExp(
  String.raw`\b(?:what(?:'s|\s+is|\s+are)?|which|show|list|any|are\s+there|see)\b${GAP}${LEAD}(?:running|processes|servers|background|bg)${TRAIL}`,
  "i",
);

const HEAD =
  "USER INTENT (detected from their message; it is a hint, use your judgment if it is wrong):";

const STOP_NOTE = `${HEAD} the user wants to STOP background process(es). Call "bg_kill" now. "target" = the id from BACKGROUND PROCESSES that matches what they named (name, id or port), or "all" if they said everything/all/shut down. If they named nothing and exactly one is running, that one. This means the tracked process, never the machine, and never "shell". If they also asked for something else, do it after.`;
const START_NOTE = `${HEAD} the user wants to START a server / long-running process. Call "bg_start" (never "shell"). If they gave a command, use it verbatim. Otherwise "read" package.json (or the project's equivalent) first, pick the dev/start script, then bg_start with the full runner command (e.g. "bun run dev"). Don't start a duplicate of something already running.`;
const RESTART_NOTE = `${HEAD} the user wants to RESTART a background process. Call "bg_kill" on it first (its cmd is listed under BACKGROUND PROCESSES), then "bg_start" with the same cmd.`;
const LOGS_NOTE = `${HEAD} the user is asking how a background process is doing. Call "bg_logs" for the real output and base your answer on it.`;
const LIST_NOTE = `${HEAD} the user is asking what is running. Answer from BACKGROUND PROCESSES (or "bg_list").`;
const NOTHING_RUNNING_NOTE = `${HEAD} the user wants to stop something, but no background process is running. Say so plainly. If they named a port, a process started outside this session can be found with "shell" lsof -ti :PORT.`;
const NONE_TRACKED_NOTE = `${HEAD} no background processes are tracked in this session. If the user is asking about running servers, say none were started here.`;

export function detectBgIntent(task: string, running: number, known: number): BgIntent | null {
  const t = task.slice(0, 4_000);
  if (!t.trim() || NEG_RE.test(t)) return null;

  const needs: BgNeed[] = [];
  const notes: string[] = [];

  if (RESTART_RE.test(t) || RESTART_BARE_RE.test(t)) {
    if (running > 0) needs.push("bg_kill");
    needs.push("bg_start");
    notes.push(RESTART_NOTE);
  } else {
    const stopM = STOP_RE.exec(t);
    const stopHit =
      (stopM !== null && !STOP_EXCLUDE_RE.test(stopM[0])) ||
      STOP_PRONOUN_RE.test(t) ||
      STOP_BARE_RE.test(t);
    if (stopHit) {
      if (running > 0) {
        needs.push("bg_kill");
        notes.push(STOP_NOTE);
      } else {
        notes.push(NOTHING_RUNNING_NOTE);
      }
    }

    const startM = START_RE.exec(t);
    if (startM && (!START_EXCLUDE_RE.test(startM[0]) || BACKGROUND_RE.test(startM[0]))) {
      needs.push("bg_start");
      notes.push(START_NOTE);
    }
  }

  const strong = needs.includes("bg_start") || needs.includes("bg_kill");

  if (!strong && notes.length === 0) {
    const asksLogs = LOGS_A_RE.test(t) || LOGS_B_RE.test(t);
    if (known > 0) {
      if (asksLogs) {
        needs.push("bg_logs");
        notes.push(LOGS_NOTE);
      } else if (LIST_RE.test(t)) {
        notes.push(LIST_NOTE);
      }
    } else if (asksLogs || LIST_RE.test(t)) {
      notes.push(NONE_TRACKED_NOTE);
    }
  }

  if (notes.length === 0) return null;
  return { needs, strong, note: notes.join("\n") };
}

// ---------------------------------------------------------------------------
// Process manager
// ---------------------------------------------------------------------------

export type BgStatus = "running" | "exited" | "failed" | "killed";

type Managed = {
  id: string;
  label: string;
  cmd: string;
  cwd: string;
  child: ChildProcess;
  pid: number | undefined;
  status: BgStatus;
  startedAt: number;
  endedAt: number | null;
  exitCode: number | null;
  signal: string | null;
  killRequested: boolean;
  /** Exit has been surfaced to the user (or was user/agent-initiated). */
  noticed: boolean;
  /** Rolling, ANSI-stripped, stdout+stderr interleaved. */
  buf: string;
  totalChars: number;
  urls: Set<string>;
  events: EventEmitter;
};

export type StartResult = { kind: "started" | "duplicate" | "crashed"; id: string; report: string };

/** What a process left behind, for callers that need structured state instead of formatted text. */
export type ProcResult = {
  id: string;
  label: string;
  status: BgStatus;
  exitCode: number | null;
  signal: string | null;
  startedAt: number;
  endedAt: number | null;
  /** Last lines of combined stdout+stderr (ANSI stripped, capped). */
  output: string;
};
const LOG_CAP = 64_000; // chars retained per process
const TAIL_CHAR_CAP = 6_000; // chars returned to the model per read
const MAX_RUNNING = 8;
const MAX_FINISHED_KEPT = 10;
const STARTUP_GRACE_MS = 4_000;
const KILL_GRACE_MS = 3_000;
/** After "exit", wait this long for stdio to drain so a crash report has its last lines. */
const EXIT_DRAIN_MS = 120;

// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI escapes
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g;
const READY_RE = /\b(?:ready|listening|compiled|started|local:|on port)\b/i;
const URL_RE = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):\d+[^\s'")]*/gi;
const PORT_RE = /\bport\s*:?\s*(\d{2,5})\b/gi;
const ALL_RE =
  /^(?:all|everything|\*|all\s+(?:the\s+)?(?:servers|processes|background(?:\s+processes)?))$/;
const GENERIC_RE =
  /^(?:the\s+|that\s+|this\s+|my\s+)?(?:dev\s+|web\s+|local\s+|background\s+)?(?:server|process|watcher|app|service|it)$/;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function fmtDur(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${s % 60}s`;
  return `${Math.floor(m / 60)}h${m % 60}m`;
}

function deriveLabel(cmd: string): string {
  const words = cmd.split(/\s+/).filter((w) => w && !/^\w+=/.test(w));
  return clip(words.slice(0, 3).join(" "), 24);
}

const urlSuffix = (m: Managed) => (m.urls.size ? ` · ${[...m.urls].join(", ")}` : "");

export class ProcessManager {
  private procs = new Map<string, Managed>();
  private seq = 0;

  constructor() {
    // Last-resort cleanup: process.kill is synchronous, so this works in an exit handler.
    process.once("exit", () => this.killAllSync());
  }

  /** Tracked processes, running or recently finished. */
  count(): number {
    return this.procs.size;
  }

  runningCount(): number {
    let n = 0;
    for (const p of this.procs.values()) if (p.status === "running") n++;
    return n;
  }
  /** Structured state of one process by exact id, or null if unknown or already pruned. */
  peek(id: string, lines = 200): ProcResult | null {
    const m = this.procs.get(id);
    if (!m) return null;
    return {
      id: m.id,
      label: m.label,
      status: m.status,
      exitCode: m.exitCode,
      signal: m.signal,
      startedAt: m.startedAt,
      endedAt: m.endedAt,
      output: this.tail(m, lines),
    };
  }

  /**
   * Resolves true once the process has exited, or false if `isCancelled()` turned true or
   * `ms` elapsed first. An unknown id resolves true (there is nothing to wait for).
   */
  async wait(
    id: string,
    opts: { isCancelled?: () => boolean; ms?: number } = {},
  ): Promise<boolean> {
    const m = this.procs.get(id);
    if (!m) return true;
    const deadline = opts.ms ? Date.now() + opts.ms : Number.POSITIVE_INFINITY;
    while (m.status === "running") {
      if (opts.isCancelled?.() || Date.now() >= deadline) return false;
      await this.waitForExit(m, 250);
    }
    return true;
  }
  // ---------------------------------------------------------------- start

  async start(opts: {
    cmd: string;
    label?: string | null;
    cwd: string;
    graceMs?: number;
  }): Promise<StartResult> {
    // A trailing `&` would make bash exit immediately and orphan the real process.
    const cmd = opts.cmd
      .trim()
      .replace(/(?<!&)&\s*$/, "")
      .trim();
    if (!cmd) throw new Error("empty command");

    const dup = [...this.procs.values()].find(
      (p) => p.status === "running" && p.cmd === cmd && p.cwd === opts.cwd,
    );
    if (dup) {
      return {
        kind: "duplicate",
        id: dup.id,
        report:
          `Already running as ${dup.id} "${dup.label}" (pid ${dup.pid}, up ${fmtDur(Date.now() - dup.startedAt)})` +
          `${urlSuffix(dup)}. Not starting a second copy; use bg_logs to inspect it or bg_kill to restart it.`,
      };
    }
    if (this.runningCount() >= MAX_RUNNING) {
      throw new Error(`${MAX_RUNNING} background processes already running; kill one first`);
    }

    const id = `p${++this.seq}`;
    const label = (opts.label ?? "").trim().slice(0, 24) || deriveLabel(cmd);

    // detached => the child leads its own process group, so one signal kills the
    // whole tree (bash -> npm -> node -> workers) and Ctrl-C in the pane doesn't
    // hit it. stdin is ignored so it can never grab the terminal. BROWSER=none
    // stops dev servers from popping a browser tab.
    const child = spawn("bash", ["-lc", cmd], {
      cwd: opts.cwd,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1", BROWSER: "none" },
    });

    const m: Managed = {
      id,
      label,
      cmd,
      cwd: opts.cwd,
      child,
      pid: child.pid,
      status: "running",
      startedAt: Date.now(),
      endedAt: null,
      exitCode: null,
      signal: null,
      killRequested: false,
      noticed: false,
      buf: "",
      totalChars: 0,
      urls: new Set(),
      events: new EventEmitter(),
    };
    this.procs.set(id, m);

    const onData = (d: Buffer) => this.append(m, d.toString("utf8"));
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("error", (err) => {
      this.append(m, `[spawn error] ${err.message}\n`);
      this.finish(m, null, null);
    });

    // "exit" can fire before the last stdout chunk is delivered, so give stdio a
    // moment to drain; "close" (stdio fully closed) finalizes immediately.
    let drain: ReturnType<typeof setTimeout> | undefined;
    child.on("exit", (code, signal) => {
      drain = setTimeout(() => this.finish(m, code, signal), EXIT_DRAIN_MS);
    });
    child.on("close", (code, signal) => {
      if (drain) clearTimeout(drain);
      this.finish(m, code, signal);
    });

    // Don't let a live child (or its pipes) keep the harness itself alive.
    try {
      child.unref();
      for (const s of [child.stdout, child.stderr]) {
        (s as unknown as { unref?: () => void } | null)?.unref?.();
      }
    } catch {
      /* best-effort */
    }

    await this.waitForStartup(m, opts.graceMs ?? STARTUP_GRACE_MS);

    if (m.status !== "running") {
      return {
        kind: "crashed",
        id,
        report:
          `${id} "${label}" exited ${m.exitCode !== null ? `with code ${m.exitCode}` : `(${m.signal ?? "unknown"})`} ` +
          `${fmtDur((m.endedAt ?? Date.now()) - m.startedAt)} after starting.\nOutput:\n${this.tail(m, 30)}`,
      };
    }
    return {
      kind: "started",
      id,
      report:
        `Started ${id} "${label}" (pid ${m.pid}) in the background: ${cmd}\n` +
        `Status: running${urlSuffix(m)}\nInitial output:\n${this.tail(m, 25)}\n` +
        `It keeps running after this turn. Refer to it as "${id}" with bg_logs / bg_kill.`,
    };
  }

  // -------------------------------------------------------------- inspect

  formatList(): string {
    if (this.procs.size === 0) return "No background processes.";
    return [...this.procs.values()].map((m) => this.line(m)).join("\n");
  }

  logs(ref: string | null | undefined, lines = 60): string {
    const f = this.find(ref);
    if ("error" in f) return f.error;
    const m = f.m;
    return `${m.id} "${m.label}" [${m.status}] — last ${lines} lines (${m.totalChars} chars emitted in total):\n${this.tail(m, lines)}`;
  }

  /** Compact block injected into model calls. Bounded: all running + 3 latest finished. */
  promptBlock(): string {
    if (this.procs.size === 0) return "";
    const all = [...this.procs.values()];
    const shown = [
      ...all.filter((p) => p.status === "running"),
      ...all.filter((p) => p.status !== "running").slice(-3),
    ];
    return (
      "BACKGROUND PROCESSES (tracked by the harness; they keep running between turns):\n" +
      shown.map((m) => this.line(m)).join("\n") +
      "\nUse bg_logs with the id to see output, bg_kill to stop one. Never start a duplicate of a running process."
    );
  }

  /** Exits nobody has been told about yet. Call once per tool-loop step (and from the TUI if idle). */
  consumeExitNotices(): string[] {
    const out: string[] = [];
    for (const m of this.procs.values()) {
      if (m.status === "running" || m.noticed) continue;
      m.noticed = true;
      let s = `Background ${m.id} "${m.label}" ${m.status === "failed"
          ? `crashed (exit ${m.exitCode ?? m.signal})`
          : `exited (code ${m.exitCode ?? m.signal})`
        }`;
      if (m.status === "failed") {
        const last = m.buf
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean)
          .slice(-2)
          .map((l) => clip(l, 160));
        if (last.length) s += `\n    ${last.join("\n    ")}`;
      }
      out.push(s);
    }
    return out;
  }

  // ----------------------------------------------------------------- kill

  async kill(ref: string | null | undefined): Promise<string> {
    if (ALL_RE.test((ref ?? "").trim().toLowerCase())) return this.killAll();
    const f = this.find(ref);
    if ("error" in f) return f.error;
    const m = f.m;
    if (m.status !== "running") {
      return `${m.id} "${m.label}" is not running (${m.status}, exit ${m.exitCode ?? m.signal}).`;
    }
    const up = fmtDur(Date.now() - m.startedAt);
    await this.terminate(m);
    return `Killed ${m.id} "${m.label}" (pid ${m.pid}, was up ${up}).`;
  }

  async killAll(): Promise<string> {
    const running = [...this.procs.values()].filter((p) => p.status === "running");
    if (running.length === 0) return "No running background processes.";
    await Promise.all(running.map((m) => this.terminate(m)));
    return `Killed ${running.length} background process${running.length > 1 ? "es" : ""}: ${running.map((m) => m.id).join(", ")}.`;
  }

  // ------------------------------------------------------------- internals

  private line(m: Managed): string {
    const when =
      m.status === "running"
        ? `up ${fmtDur(Date.now() - m.startedAt)}`
        : `exit ${m.exitCode ?? m.signal}, ${fmtDur(Date.now() - (m.endedAt ?? Date.now()))} ago`;
    return `${m.id} "${m.label}" [${m.status}] pid ${m.pid ?? "?"} · ${when}${urlSuffix(m)}\n    $ ${clip(m.cmd, 120)}`;
  }

  /**
   * Resolve what the user/model named: id, exact label, port ("3000", ":3000",
   * "localhost:3000"), partial label / command, or a generic "the server" when
   * exactly one process is running.
   */
  private find(ref: string | null | undefined): { m: Managed } | { error: string } {
    const all = [...this.procs.values()];
    if (all.length === 0) return { error: "Failed: no background processes exist." };
    const known = all.map((p) => `${p.id} "${p.label}" [${p.status}]`).join(", ");
    const running = all.filter((p) => p.status === "running");
    const key = (ref ?? "")
      .trim()
      .replace(/^["']|["']$/g, "")
      .toLowerCase();

    if (!key) {
      const only = running.length === 1 ? running[0] : all.length === 1 ? all[0] : undefined;
      return only ? { m: only } : { error: `Failed: specify a process id. Known: ${known}` };
    }

    const byId = all.find((p) => p.id === key);
    if (byId) return { m: byId };
    const exact = [...all].reverse().find((p) => p.label.toLowerCase() === key);
    if (exact) return { m: exact };

    const pick = (cands: Managed[]): { m: Managed } | { error: string } | null => {
      if (cands.length === 0) return null;
      const live = cands.filter((p) => p.status === "running");
      const pool = live.length > 0 ? live : cands;
      if (pool.length === 1) return { m: pool[0] as Managed };
      return {
        error: `Failed: "${ref}" is ambiguous. Candidates: ${pool.map((p) => `${p.id} "${p.label}" [${p.status}]`).join(", ")}`,
      };
    };

    const port = /^(?:.*?[:\s])?(\d{2,5})$/.exec(key)?.[1];
    if (port) {
      const portRe = new RegExp(`\\b${port}\\b`);
      const hit = pick(
        all.filter((p) => [...p.urls].some((u) => u.includes(`:${port}`)) || portRe.test(p.cmd)),
      );
      if (hit) return hit;
    }

    const partial = pick(
      all.filter((p) => {
        const label = p.label.toLowerCase();
        return (
          (label.length >= 3 && (label.includes(key) || key.includes(label))) ||
          p.cmd.toLowerCase().includes(key)
        );
      }),
    );
    if (partial) return partial;

    if (GENERIC_RE.test(key) && running.length === 1) return { m: running[0] as Managed };

    return { error: `Failed: no process "${ref}". Known: ${known}` };
  }

  private append(m: Managed, raw: string): void {
    const text = raw
      .replace(ANSI_RE, "")
      .replace(/\r\n/g, "\n")
      .replace(/[^\n]*\r/g, ""); // drop progress-bar overwrites
    if (!text) return;
    m.totalChars += text.length;
    m.buf += text;
    if (m.buf.length > LOG_CAP) {
      m.buf = m.buf.slice(-LOG_CAP);
      m.buf = m.buf.slice(m.buf.indexOf("\n") + 1); // cut on a line boundary
    }
    for (const u of text.match(URL_RE) ?? []) {
      if (m.urls.size < 5) m.urls.add(u.replace(/[.,;/]+$/, ""));
    }
    for (const pm of text.matchAll(PORT_RE)) {
      const p = pm[1];
      if (p && m.urls.size < 5 && ![...m.urls].some((u) => u.includes(`:${p}`))) {
        m.urls.add(`http://localhost:${p}`);
      }
    }
    if (m.urls.size > 0 || READY_RE.test(text)) m.events.emit("ready");
  }

  private tail(m: Managed, lines: number): string {
    const out = m.buf.split("\n").slice(-lines).join("\n").trim();
    if (!out) return "(no output yet)";
    return out.length > TAIL_CHAR_CAP ? `…${out.slice(-TAIL_CHAR_CAP)}` : out;
  }

  private finish(m: Managed, code: number | null, signal: string | null): void {
    if (m.status !== "running") return;
    m.endedAt = Date.now();
    m.exitCode = code;
    m.signal = signal;
    m.status = m.killRequested ? "killed" : code === 0 ? "exited" : "failed";
    m.noticed = m.killRequested; // we caused it; no need to announce it
    m.events.emit("exit");
    this.prune();
  }

  private prune(): void {
    const finished = [...this.procs.values()].filter((p) => p.status !== "running");
    for (const p of finished.slice(0, Math.max(0, finished.length - MAX_FINISHED_KEPT))) {
      this.procs.delete(p.id);
    }
  }

  /** Resolves on first output that looks like readiness, on exit, or on timeout. */
  private waitForStartup(m: Managed, ms: number): Promise<void> {
    return new Promise((resolve) => {
      if (m.status !== "running") return resolve();
      let settle: ReturnType<typeof setTimeout> | undefined;
      const done = () => {
        clearTimeout(timer);
        if (settle) clearTimeout(settle);
        m.events.off("ready", onReady);
        m.events.off("exit", done);
        resolve();
      };
      const onReady = () => {
        if (!settle) settle = setTimeout(done, 300); // let the rest of the banner arrive
      };
      const timer = setTimeout(done, ms);
      m.events.on("ready", onReady);
      m.events.once("exit", done);
    });
  }

  private waitForExit(m: Managed, ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      if (m.status !== "running") return resolve(true);
      const onExit = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        m.events.off("exit", onExit);
        resolve(false);
      }, ms);
      m.events.once("exit", onExit);
    });
  }

  private signalGroup(m: Managed, sig: NodeJS.Signals): void {
    try {
      if (process.platform !== "win32" && m.pid) process.kill(-m.pid, sig);
      else m.child.kill(sig);
    } catch {
      try {
        m.child.kill(sig);
      } catch {
        /* already gone */
      }
    }
  }

  private async terminate(m: Managed): Promise<void> {
    m.killRequested = true;
    this.signalGroup(m, "SIGTERM");
    if (await this.waitForExit(m, KILL_GRACE_MS + EXIT_DRAIN_MS)) return;
    this.signalGroup(m, "SIGKILL");
    await this.waitForExit(m, 1_000 + EXIT_DRAIN_MS);
  }

  private killAllSync(): void {
    for (const m of this.procs.values()) {
      if (m.status === "running") {
        m.killRequested = true;
        this.signalGroup(m, "SIGTERM");
      }
    }
  }
}
