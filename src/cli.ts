#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { abortIfSubAgentMisLaunched } from "./tools/subagent-guard";

const USAGE = `tensor: terminal coding agent

Usage:
  tensor                                          open the TUI
  tensor -p "<prompt>" -m <model> [build|plan]    run once, non-interactively

Options:
  -p, --prompt <text|->      prompt to run ("-" reads it from stdin)
  -m, --model <id>           model id (or set TENSOR_MODEL)
      --decision-model <id>  separate model for tool decisions
      --update               update tensor to the latest published version
      --yes                  let headless runs execute commands that are not plain read-only ones
      --json                 emit JSON lines: text, tool and result events
      --timeout <seconds>    stop the run after this long (exit 124)
      --max-steps <n>        tool steps per run (default 100 in headless)
      --no-web               disable web_search
      --no-memory            do not learn into MEMORY.MD
      --investigation <mode> auto|always|off (default auto: skip recon for short, explicit one-file tasks)
      --no-lazy-tools        keep every tool schema in the decision prompt
      --no-tool-routing      drop the operation-first routing block and intent check
  --ralph                run the outer Ralph loop (one fresh session per task)
  --ralph-max-iterations <n>  cap Ralph iterations
  --ralph-no-progress <n>     stop Ralph after N iterations without progress
      --antigravity-auth     sign in with the Antigravity CLI (or use it for this run)
      --cwd <dir>            run in this directory
      --list-providers       show configured providers
      --set-provider <name> --api-key <key|->   save a provider key ("-" reads it from stdin)
      --list-agents          list saved sub-agents (agents/*.md in the working directory)
      --new-agent <name>     create agents/<name>.md from a template
  -h, --help                 show this help
  -v, --version              show the version

Environment:
  TENSOR_TUI=auto|opentui|repl   force the interface (default auto; repl is the
                                 text mode used when OpenTUI is unavailable)
  TENSOR_OPENTUI_LIB=<path>      Android/bionic libopentui.so for native Termux
`;

const OPTION_NAMES = [
  "--update",
  "--prompt",
  "--model",
  "--decision-model",
  "--yes",
  "--json",
  "--timeout",
  "--max-steps",
  "--no-web",
  "--no-memory",
  "--investigation",
  "--no-lazy-tools",
  "--no-tool-routing",
  "--antigravity-auth",
  "--cwd",
  "--list-providers",
  "--set-provider",
  "--api-key",
  "--list-agents",
  "--new-agent",
  "--help",
  "--version",
];

const PACKAGE_NAME = "tensor-cli"; // confirm this matches package.json "name"

const runUpdate = async (): Promise<number> => {
  const current = await readVersion();

  let latest: string;
  try {
    const res = await fetch(`https://registry.npmjs.org/${PACKAGE_NAME}/latest`, {
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`registry returned HTTP ${res.status}`);
    latest = String(((await res.json()) as { version: string }).version);
  } catch (e) {
    console.error(
      `tensor: could not check for updates: ${e instanceof Error ? e.message : String(e)}`,
    );
    return 1;
  }

  if (latest === current) {
    console.log(`tensor ${current} is already the latest version.`);
    return 0;
  }

  console.log(`Updating tensor ${current} -> ${latest} ...`);
  // process.execPath is the bun binary running this CLI, so no PATH lookup is needed
  const proc = Bun.spawn([process.execPath, "add", "-g", `${PACKAGE_NAME}@${latest}`], {
    stdout: "inherit",
    stderr: "inherit",
  });
  const code = await proc.exited;
  if (code !== 0) {
    console.error(`tensor: update failed (exit ${code}). Try: bun add -g ${PACKAGE_NAME}@latest`);
    return code;
  }
  console.log(`Updated to ${latest}.`);
  return 0;
};

/** Levenshtein distance, capped: only used to spot a near-miss flag like --yess. */
const editDistance = (a: string, b: string): number => {
  const previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  const current = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    current[0] = i;
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(
        (previous[j] ?? 0) + 1,
        (current[j - 1] ?? 0) + 1,
        (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    for (let j = 0; j <= b.length; j++) previous[j] = current[j] ?? 0;
  }
  return previous[b.length] ?? 0;
};

const suggestOption = (unknown: string): string | null => {
  let best: string | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const option of OPTION_NAMES) {
    const distance = editDistance(unknown, option);
    if (distance < bestDistance) {
      best = option;
      bestDistance = distance;
    }
  }
  // One or two characters off is almost certainly a typo, not a different flag.
  return best && bestDistance <= 2 ? best : null;
};

const parse = () => {
  try {
    return parseArgs({
      args: Bun.argv.slice(2),
      allowPositionals: true,
      options: {
        prompt: { type: "string", short: "p" },
        model: { type: "string", short: "m" },
        "decision-model": { type: "string" },
        yes: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        timeout: { type: "string" },
        "max-steps": { type: "string" },
        "no-web": { type: "boolean", default: false },
        "no-memory": { type: "boolean", default: false },
        investigation: { type: "string" },
        "no-lazy-tools": { type: "boolean", default: false },
        "no-tool-routing": { type: "boolean", default: false },
        ralph: { type: "boolean", default: false },
        "ralph-max-iterations": { type: "string" },
        "ralph-no-progress": { type: "string" },
        "antigravity-auth": { type: "boolean", default: false },
        cwd: { type: "string" },
        "list-providers": { type: "boolean", default: false },
        "set-provider": { type: "string" },
        "api-key": { type: "string" },
        "list-agents": { type: "boolean", default: false },
        "new-agent": { type: "string" },
        help: { type: "boolean", short: "h", default: false },
        version: { type: "boolean", short: "v", default: false },
        update: { type: "boolean", short: "u", default: false },
      },
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const unknown = message.match(/Unknown option '(--[^']+)'/)?.[1];
    const suggestion = unknown ? suggestOption(unknown) : null;
    console.error(
      `tensor: ${message}${suggestion ? `\n\nDid you mean ${suggestion}?` : ""}\n\n${USAGE}`,
    );
    return null;
  }
};

const readVersion = async (): Promise<string> => {
  try {
    const pkg = await Bun.file(new URL("../package.json", import.meta.url)).json();
    return String(pkg.version);
  } catch {
    return "unknown";
  }
};

const main = async (): Promise<number> => {
  const parsed = parse();
  if (!parsed) return 2;
  const { values, positionals } = parsed;
  // in main(), after: const { values, positionals } = parsed;
  abortIfSubAgentMisLaunched({
    entry: "cli",
    headless: values.prompt !== undefined || values.json,
    prompt: values.prompt,
    model: values.model,
    mode: positionals[0] ?? "build",
    timeoutSec: values.timeout ? Number(values.timeout) : undefined,
    noMemory: values["no-memory"],
  });

  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  if (values.version) {
    console.log(await readVersion());
    return 0;
  }

  // The orchestrator reads this at import/construction time. Set it before any
  // module that instantiates it is imported.
  if (values["no-lazy-tools"]) process.env.TENSOR_LAZY_TOOLS = "0";
  if (values["no-tool-routing"]) process.env.TENSOR_TOOL_ROUTING = "0";
  if (values.investigation !== undefined) {
    const mode = values.investigation.trim().toLowerCase();
    if (mode !== "auto" && mode !== "always" && mode !== "off") {
      console.error('tensor: --investigation must be "auto", "always", or "off".');
      return 2;
    }
    process.env.TENSOR_INVESTIGATION = mode;
  }

  if (values.update) {
    return runUpdate();
  }

  // Must happen before the orchestrator module loads: it calls init(process.cwd()) at import time.
  if (values.cwd) {
    try {
      process.chdir(values.cwd);
    } catch {
      console.error(`tensor: cannot enter --cwd "${values.cwd}"`);
      return 2;
    }
  }

  // ---- provider management (no TUI, no orchestrator, no repo scan) --------
  if (values["list-providers"]) {
    const { listProviders } = await import("./tools/provider-cli");
    console.log(listProviders());
    return 0;
  }
  if (values["set-provider"]) {
    const key = values["api-key"] === "-" ? (await Bun.stdin.text()).trim() : values["api-key"];
    if (!key) {
      console.error(
        'tensor: --set-provider needs --api-key "<key>" (or --api-key - to read it from stdin)',
      );
      return 2;
    }
    const { setProvider } = await import("./tools/provider-cli");
    const r = setProvider(values["set-provider"], key);
    if (!r.ok) {
      console.error(`tensor: ${r.error}`);
      return 2;
    }
    console.log(`Saved ${r.name} (active).`);
    return 0;
  }

  // ---- saved sub-agents (agents/*.md in the working directory) -------------
  if (values["list-agents"]) {
    const { loadAgentDefs, AGENTS_DIR } = await import("./tools/agent-defs.ts");
    const { agents, problems } = loadAgentDefs();
    if (agents.length === 0) {
      console.log(
        `No saved agents. Create one with: tensor --new-agent <name>   (files live in ${AGENTS_DIR}/)`,
      );
    }
    for (const a of agents)
      console.log(`${a.name.padEnd(18)} ${a.role.padEnd(8)} ${a.description}`);
    for (const p of problems) console.error(`warning: ${p}`);
    return 0;
  }
  if (values["new-agent"]) {
    const { scaffoldAgent } = await import("./tools/agent-defs.ts");
    const r = scaffoldAgent(values["new-agent"]);
    if (!r.ok) {
      console.error(`tensor: ${r.error}`);
      return 2;
    }
    console.log(`Created ${r.path}. Edit the personality, then ask for it by name:`);
    console.log(
      `  tensor -p "use the ${values["new-agent"].trim().toLowerCase()} agent to <task>" -m <model> plan`,
    );
    return 0;
  }

  const headless = values.prompt !== undefined || values.json;

  // `tensor --antigravity-auth` on its own signs in and exits. With a prompt it
  // activates Antigravity for that run, signing in first if necessary.
  if (values["antigravity-auth"] && values.prompt === undefined) {
    const { antigravityBackend } = await import("./tools/providers/subscriptions/antigravity");
    const authMode = (process.env.TENSOR_ANTIGRAVITY_AUTH_MODE ?? "acp").trim().toLowerCase();
    const forcedPkce = authMode === "pkce" || authMode === "oauth";
    const acpBackend = antigravityBackend() === "acp";
    // `agy acp --login` needs the terminal, so a JSON-mode caller must sign in
    // ahead of time instead of having its output interleaved with prompts.
    if (values.json && acpBackend && !forcedPkce) {
      const { probeAntigravityAcp } = await import("./tools/providers/antigravity/acp");
      const probe = await probeAntigravityAcp(process.cwd());
      if (probe.ok) {
        process.stdout.write(
          `${JSON.stringify({ type: "result", ok: true, projectId: "", path: "agy acp" })}\n`,
        );
        return 0;
      }
      process.stdout.write(
        `${JSON.stringify({
          type: "result",
          ok: false,
          error: "antigravity_auth",
          message: "Run `agy acp --login` in a terminal to sign in.",
        })}\n`,
      );
      return 1;
    }
    const usePkce = forcedPkce || !acpBackend;
    if (!values.json) {
      console.log(
        usePkce
          ? "Opening Google sign-in for Antigravity..."
          : "Starting Antigravity CLI sign-in...",
      );
      console.log(
        usePkce
          ? "If your browser does not open, open the URL printed below.\n"
          : "Follow the instructions from the Antigravity CLI.\n",
      );
    }
    const result = usePkce
      ? await (await import("./tools/providers/antigravity/oauth")).runAntigravityLogin({
          onUrl: (url) => {
            if (!values.json) console.log(url);
          },
        })
      : await (await import("./tools/providers/antigravity/acp")).runAntigravityAcpLogin();
    if (!result.ok) {
      if (values.json) {
        process.stdout.write(
          `${JSON.stringify({ type: "result", ok: false, error: "antigravity_auth", message: result.error })}\n`,
        );
      } else {
        console.error(`tensor: ${result.error}`);
      }
      return 1;
    }
    if (values.json) {
      process.stdout.write(
        `${JSON.stringify({
          type: "result",
          ok: true,
          email: result.email,
          projectId: result.projectId,
          path: result.path,
        })}\n`,
      );
    } else {
      console.log(
        `\nSigned in${result.email ? ` as ${result.email}` : ""}. ${usePkce ? `Credentials saved to ${result.path}.` : "The Antigravity CLI now owns the session."}`,
      );
      console.log("Antigravity models are now available in the TUI and in headless runs.");
    }
    return 0;
  }

  // ---- TUI -----------------------------------------------------------------
  if (!headless) {
    if (positionals.length > 0) {
      console.error(
        `tensor: unexpected argument "${positionals[0]}". Use -p "<prompt>" for non-interactive runs.`,
      );
      return 2;
    }
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      console.error(
        'tensor: the TUI needs a terminal. Use `tensor -p "<prompt>"` for non-interactive runs.',
      );
      return 2;
    }

    // Native Termux cannot load the glibc/musl OpenTUI library. If no bionic
    // build is available, keep Tensor usable with the text-mode loop instead of
    // failing at the first import.
    const { openTuiVersion, prepareTermuxOpenTui } = await import("./tools/termux-opentui");
    const forced = (process.env.TENSOR_TUI ?? "").trim().toLowerCase();
    const prep =
      forced === "repl"
        ? ({ mode: "unavailable", reason: "TENSOR_TUI=repl" } as const)
        : await prepareTermuxOpenTui();

    if (prep.mode === "unavailable") {
      if (forced === "opentui") {
        console.error(`tensor: cannot start the OpenTUI interface: ${prep.reason}`);
        return 2;
      }
      const { runRepl } = await import("./repl");
      return runRepl({
        model: values.model,
        notice: prep.reason,
      });
    }

    try {
      await import("./index"); // top-level createCliRenderer only runs on this path
    } catch (error) {
      // A staged library with a mismatched ABI fails here, not in the loader.
      // Leave the alternate screen and fall back instead of dying silently.
      try {
        process.stdin.setRawMode?.(false);
      } catch {
        // Not a TTY any more.
      }
      process.stdout.write("\x1b[?1049l\x1b[?25h");
      const reason = error instanceof Error ? error.message : String(error);
      const version = openTuiVersion() ?? "<version>";
      const hint =
        `OpenTUI failed to start: ${reason}\n` +
        `Tensor is running in text mode. On native Termux, the full TUI needs an Android/bionic libopentui.so matching @opentui/core ${version}.\n` +
        `  mkdir -p ~/.tensor/opentui/${version}\n` +
        `  # place matching libopentui.so there, or set TENSOR_OPENTUI_LIB=/path/to/libopentui.so\n` +
        `  tensor   # or TENSOR_TUI=opentui tensor\n` +
        `In Termux proot (Linux), install Tensor normally and the full TUI works.`;
      if (forced === "opentui") {
        console.error(hint);
        return 2;
      }
      const { runRepl } = await import("./repl");
      return runRepl({
        model: values.model,
        notice: hint,
      });
    }
    return -1; // the TUI owns the process lifetime
  }

  // ---- headless ------------------------------------------------------------
  const modeWord = positionals[0] ?? "build";
  if (positionals.length > 1 || (modeWord !== "build" && modeWord !== "plan")) {
    console.error(`tensor: unknown mode "${positionals.join(" ")}" (use build or plan)`);
    return 2;
  }

  const model = values.model ?? process.env.TENSOR_MODEL; // TODO: fall back to the model the TUI saved with /model
  if (!model) {
    console.error("tensor: no model given. Pass -m <model> or set TENSOR_MODEL.");
    return 2;
  }

  if (values.ralph) {
    let spec = values.prompt ?? "";
    if (spec === "-") spec = (await Bun.stdin.text()).trim();
    const positive = (name: string, value: string | undefined): number | undefined => {
      if (value === undefined) return undefined;
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0) {
        console.error(`tensor: ${name} needs a positive number`);
        return undefined;
      }
      return n;
    };
    const maxIterations = positive("--ralph-max-iterations", values["ralph-max-iterations"]);
    const noProgressLimit = positive("--ralph-no-progress", values["ralph-no-progress"]);
    const { runRalphCli } = await import("./ralph");
    return runRalphCli({
      model,
      decisionModel: values["decision-model"],
      yes: Boolean(values.yes),
      maxSteps: Number(values["max-steps"] ?? 100),
      noWeb: Boolean(values["no-web"]),
      noMemory: Boolean(values["no-memory"]),
      spec: spec || undefined,
      maxIterations,
      noProgressLimit,
    });
  }

  let task = values.prompt ?? "";
  if (task === "-") task = (await Bun.stdin.text()).trim();
  if (!task) {
    console.error('tensor: empty prompt. Use -p "<prompt>".');
    return 2;
  }

  const num = (v: string | undefined): number | undefined =>
    v === undefined ? undefined : Number(v);
  const timeoutSec = num(values.timeout);
  const maxSteps = num(values["max-steps"]);
  for (const [name, n] of [
    ["--timeout", timeoutSec],
    ["--max-steps", maxSteps],
  ] as const) {
    if (n !== undefined && (!Number.isFinite(n) || n <= 0)) {
      console.error(`tensor: ${name} needs a positive number`);
      return 2;
    }
  }

  process.env.TENSOR_HEADLESS = "1"; // read by the orchestrator's init() before headless.ts runs
  // Set before the orchestrator (and therefore the provider catalogue) is imported.
  if (values["antigravity-auth"]) process.env.TENSOR_ANTIGRAVITY_AUTH = "1";

  // A run that asked for Antigravity but has no credential yet signs in first.
  if (values["antigravity-auth"]) {
    const { antigravityBackend, hasAntigravityCredentials } = await import(
      "./tools/providers/subscriptions/antigravity"
    );
    const useAcp = antigravityBackend() === "acp";
    const signedIn = useAcp
      ? (
          await (
            await import("./tools/providers/antigravity/acp")
          ).probeAntigravityAcp(process.cwd())
        ).ok
      : hasAntigravityCredentials();

    if (!signedIn) {
      const authMode = (process.env.TENSOR_ANTIGRAVITY_AUTH_MODE ?? "acp").trim().toLowerCase();
      const forcedPkce = authMode === "pkce" || authMode === "oauth";
      const usePkce = forcedPkce || !useAcp;
      if (values.json && !usePkce) {
        const message = "Run `agy acp --login` in a terminal to sign in.";
        process.stderr.write(`tensor: ${message}\n`);
        process.stdout.write(
          `${JSON.stringify({ type: "result", ok: false, error: "antigravity_auth", message })}\n`,
        );
        return 1;
      }
      console.log("No Antigravity sign-in is available yet. Starting sign-in...\n");
      const result = usePkce
        ? await (await import("./tools/providers/antigravity/oauth")).runAntigravityLogin({
            onUrl: (url) => console.log(url),
          })
        : await (await import("./tools/providers/antigravity/acp")).runAntigravityAcpLogin();
      if (!result.ok) {
        console.error(`tensor: ${result.error}`);
        return 1;
      }
      console.log(`\nSigned in${result.email ? ` as ${result.email}` : ""}. Starting the run...\n`);
    }
  }

  const { runHeadless } = await import("./headless");
  return runHeadless({
    task,
    model,
    decisionModel: values["decision-model"],
    plan: modeWord === "plan",
    json: Boolean(values.json),
    yes: Boolean(values.yes),
    timeoutSec,
    maxSteps: maxSteps ?? 100,
    noWeb: Boolean(values["no-web"]),
    noMemory: Boolean(values["no-memory"]),
    investigation: values.investigation as "auto" | "always" | "off" | undefined,
    lazyTools: !values["no-lazy-tools"],
    toolRouting: !values["no-tool-routing"],
    antigravityAuth: Boolean(values["antigravity-auth"]),
  });
};

main().then(
  (code) => {
    if (code >= 0) process.exit(code);
  },
  (e) => {
    console.error(`tensor: fatal: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    process.exit(1);
  },
);
