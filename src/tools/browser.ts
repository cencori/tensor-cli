/**
 * Browser control for UI work.
 *
 * Two modes, chosen automatically:
 *   - attach: if a Chrome DevTools endpoint is reachable (TENSOR_BROWSER_CDP,
 *     or the default 127.0.0.1:9222), drive the browser the user already has
 *     open. This is the useful mode: the user can watch the agent work and the
 *     Figma tab is already there.
 *   - managed: otherwise launch the system Chrome/Chromium with a Tensor-owned
 *     profile. No browser download: playwright-core drives the installed
 *     binary.
 *
 * The session is a module singleton keyed by workspace, so `open` in one step
 * and `screenshot` in the next talk to the same tab. Artifacts are written
 * under ~/.tensor/<workspace>/artifacts/ui.
 */

import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { Browser, BrowserContext, Page } from "playwright-core";

export type BrowserOp =
  | "open"
  | "snapshot"
  | "screenshot"
  | "click"
  | "type"
  | "press"
  | "scroll"
  | "eval"
  | "tabs"
  | "select"
  | "back"
  | "forward"
  | "reload"
  | "resize"
  | "console"
  | "network"
  | "url"
  | "close";

/** Plan mode may inspect but not drive the page. */
export const READ_ONLY_BROWSER_OPS: ReadonlySet<BrowserOp> = new Set([
  "snapshot",
  "screenshot",
  "console",
  "network",
  "tabs",
  "url",
]);

/** True for ops that only read the page. Used by the plan-mode guard. */
export const isReadOnlyBrowserOp = (op: string): boolean =>
  READ_ONLY_BROWSER_OPS.has(op.trim().toLowerCase() as BrowserOp);

export const BROWSER_OPS: readonly BrowserOp[] = [
  "open",
  "snapshot",
  "screenshot",
  "click",
  "type",
  "press",
  "scroll",
  "eval",
  "tabs",
  "select",
  "back",
  "forward",
  "reload",
  "resize",
  "console",
  "network",
  "url",
  "close",
];

export type BrowserToolInput = {
  localDir: string;
  operation?: string | null;
  content?: string | null;
  target?: string | null;
};

export type BrowserToolResult = {
  ok: boolean;
  output: string;
  /** Absolute path of a saved artifact, when one was produced. */
  artifact?: string;
};

const VIEWPORT = { width: 1440, height: 900 };
const CONSOLE_CAP = 120;
const NETWORK_CAP = 120;
const SNAPSHOT_CHAR_CAP = 14_000;

// ---------------------------------------------------------------------------
// Paths and browser discovery
// ---------------------------------------------------------------------------

export function uiArtifactDir(localDir: string): string {
  const root = (process.env.TENSOR_UI_HOME ?? "").trim() || join(homedir(), ".tensor");
  const folder = basename(resolve(localDir)) || "workspace";
  return join(root, folder, "artifacts", "ui");
}

function artifactPath(localDir: string, kind: string, ext = "png"): string {
  const dir = uiArtifactDir(localDir);
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const rand = Math.random().toString(36).slice(2, 8);
  return join(dir, `${stamp}-${kind}-${rand}.${ext}`);
}

const LINUX_BROWSERS = [
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/snap/bin/chromium",
];

const DARWIN_BROWSERS = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
];

const WINDOWS_BROWSERS = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
];

/** Installed Chrome/Chromium, or null. TENSOR_BROWSER_PATH wins. */
export function findSystemBrowser(): string | null {
  const configured = (process.env.TENSOR_BROWSER_PATH ?? "").trim();
  if (configured) return existsSync(configured) ? configured : null;
  const candidates =
    process.platform === "darwin"
      ? DARWIN_BROWSERS
      : process.platform === "win32"
        ? WINDOWS_BROWSERS
        : LINUX_BROWSERS;
  return candidates.find((path) => existsSync(path)) ?? null;
}

export function cdpEndpoint(): string {
  return ((process.env.TENSOR_BROWSER_CDP ?? "").trim() || "http://127.0.0.1:9222").replace(
    /\/+$/,
    "",
  );
}

async function cdpIsReachable(endpoint: string): Promise<boolean> {
  try {
    const response = await fetch(`${endpoint}/json/version`, {
      signal: AbortSignal.timeout(600),
    });
    return response.ok;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

type Logged = { at: string; level: string; text: string };

export class BrowserSession {
  readonly localDir: string;
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private attached = false;
  private launching: Promise<void> | null = null;
  private wired = new WeakSet<Page>();
  private consoleLogs: Logged[] = [];
  private networkLogs: Logged[] = [];

  constructor(localDir: string) {
    this.localDir = resolve(localDir);
  }

  async ensure(): Promise<Page> {
    if (this.page && !this.page.isClosed()) return this.page;
    if (this.launching) {
      await this.launching;
      if (this.page && !this.page.isClosed()) return this.page;
    }
    this.launching = this.connect();
    try {
      await this.launching;
    } finally {
      this.launching = null;
    }
    if (!this.page || this.page.isClosed()) {
      throw new Error("No browser page is available.");
    }
    return this.page;
  }

  private async connect(): Promise<void> {
    const { chromium } = await import("playwright-core");
    const endpoint = cdpEndpoint();

    if (await cdpIsReachable(endpoint)) {
      this.browser = await chromium.connectOverCDP(endpoint);
      this.attached = true;
      this.context = this.browser.contexts()[0] ?? (await this.browser.newContext());
      this.page = this.context.pages()[0] ?? (await this.context.newPage());
      await this.wire(this.page);
      return;
    }

    const executablePath = findSystemBrowser();
    if (!executablePath) {
      throw new Error(
        "No Chrome/Chromium found. Install one, set TENSOR_BROWSER_PATH, or start Chrome with " +
          "--remote-debugging-port=9222 and set TENSOR_BROWSER_CDP.",
      );
    }

    const workspace = basename(this.localDir) || "workspace";
    const profile = join(
      (process.env.TENSOR_UI_HOME ?? "").trim() || join(homedir(), ".tensor"),
      workspace,
      "browser-profile",
    );
    mkdirSync(profile, { recursive: true });

    this.browser = await chromium.launch({
      executablePath,
      headless: /^(1|true|yes)$/i.test((process.env.TENSOR_BROWSER_HEADLESS ?? "").trim()),
      args: ["--no-first-run", "--no-default-browser-check", "--disable-dev-shm-usage"],
      timeout: 30_000,
    });
    this.context = await this.browser.newContext({
      viewport: VIEWPORT,
      deviceScaleFactor: 1,
    });
    this.page = await this.context.newPage();
    await this.wire(this.page);
  }

  private async wire(page: Page): Promise<void> {
    if (this.wired.has(page)) return;
    this.wired.add(page);
    page.on("console", (message) => {
      if (message.type() === "debug") return;
      this.consoleLogs.push({
        at: new Date().toISOString(),
        level: message.type(),
        text: message.text().slice(0, 500),
      });
      if (this.consoleLogs.length > CONSOLE_CAP) this.consoleLogs.shift();
    });
    page.on("pageerror", (error) => {
      this.consoleLogs.push({
        at: new Date().toISOString(),
        level: "pageerror",
        text: String(error.message ?? error).slice(0, 500),
      });
      if (this.consoleLogs.length > CONSOLE_CAP) this.consoleLogs.shift();
    });
    page.on("requestfailed", (request) => {
      this.networkLogs.push({
        at: new Date().toISOString(),
        level: "failed",
        text: `${request.method()} ${request.url()} — ${request.failure()?.errorText ?? "failed"}`.slice(
          0,
          500,
        ),
      });
      if (this.networkLogs.length > NETWORK_CAP) this.networkLogs.shift();
    });
    page.on("response", (response) => {
      if (response.status() < 400) return;
      this.networkLogs.push({
        at: new Date().toISOString(),
        level: String(response.status()),
        text: `${response.request().method()} ${response.url()}`.slice(0, 500),
      });
      if (this.networkLogs.length > NETWORK_CAP) this.networkLogs.shift();
    });
  }

  private async setPage(page: Page): Promise<void> {
    this.page = page;
    await this.wire(page);
  }

  async open(url: string): Promise<string> {
    const page = await this.ensure();
    const target = normalizeUrl(url);
    await page.goto(target, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForLoadState("networkidle", { timeout: 6_000 }).catch(() => {});
    return this.describePage(page);
  }

  /**
   * Open a URL in a NEW tab and switch to it. Used when the agent must inspect
   * a link without disturbing the page the user is already on.
   */
  async openTab(url: string): Promise<string> {
    await this.ensure();
    if (!this.context) throw new Error("No browser context is available.");
    const page = await this.context.newPage();
    await this.setPage(page);
    const target = normalizeUrl(url);
    await page.goto(target, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForLoadState("networkidle", { timeout: 6_000 }).catch(() => {});
    await page.bringToFront().catch(() => {});
    return this.describePage(page);
  }

  private describePage(page: Page): string {
    const viewport = page.viewportSize() ?? VIEWPORT;
    return `${page.url()}\n${viewport.width}×${viewport.height}${this.attached ? " · attached to your browser" : " · managed Tensor browser"}`;
  }

  async snapshot(): Promise<string> {
    const page = await this.ensure();
    const aria = await page
      .locator("body")
      .ariaSnapshot({ timeout: 5_000 })
      .catch(() => "");
    const outline = await page
      .evaluate(() => {
        const g = globalThis as unknown as {
          document: any;
          location: { href: string };
          window: { innerWidth: number; innerHeight: number };
          getComputedStyle: (element: any) => any;
        };
        const interesting =
          "a,button,input,select,textarea,label,form,nav,main,header,footer,img,svg,[role],[data-testid],h1,h2,h3,h4,p,li";
        const seen = new Set<unknown>();
        const nodes: Array<Record<string, unknown>> = [];
        for (const element of Array.from(g.document.querySelectorAll(interesting)) as any[]) {
          if (seen.has(element) || nodes.length >= 260) continue;
          seen.add(element);
          const rect = element.getBoundingClientRect();
          const style = g.getComputedStyle(element);
          if (rect.width === 0 && rect.height === 0) continue;
          const text = String(element.innerText ?? "")
            .replace(/\s+/g, " ")
            .trim();
          nodes.push({
            tag: String(element.tagName ?? "").toLowerCase(),
            role: element.getAttribute("role") ?? undefined,
            id: element.id || undefined,
            testid: element.getAttribute("data-testid") ?? undefined,
            label:
              element.getAttribute("aria-label") ??
              element.getAttribute("alt") ??
              element.getAttribute("placeholder") ??
              undefined,
            text: text ? text.slice(0, 100) : undefined,
            box: [
              Math.round(rect.x),
              Math.round(rect.y),
              Math.round(rect.width),
              Math.round(rect.height),
            ],
            style: {
              color: style.color,
              background: style.backgroundColor,
              font: `${style.fontWeight} ${style.fontSize}/${style.lineHeight} ${
                String(style.fontFamily ?? "").split(",")[0]
              }`,
              radius: style.borderRadius,
              display: style.display,
              gap: style.gap,
              padding: style.padding,
            },
          });
        }
        return {
          title: g.document.title,
          url: g.location.href,
          viewport: [g.window.innerWidth, g.window.innerHeight],
          scroll: [g.document.documentElement.scrollWidth, g.document.documentElement.scrollHeight],
          nodes,
        };
      })
      .catch(() => null);

    const parts = [`Page: ${page.url()}`, `Title: ${await page.title().catch(() => "")}`];
    if (aria) parts.push(`\nAccessibility tree:\n${aria}`);
    if (outline) parts.push(`\nDOM outline:\n${JSON.stringify(outline, null, 2)}`);
    const errors = this.consoleLogs.filter((entry) => entry.level !== "log");
    if (errors.length) {
      parts.push(`\nConsole (last ${errors.length}):\n${formatLogs(errors.slice(-12))}`);
    }
    return cap(parts.join("\n"), SNAPSHOT_CHAR_CAP);
  }

  async screenshot(selector?: string | null): Promise<{ path: string; output: string }> {
    const page = await this.ensure();
    const path = artifactPath(this.localDir, selector ? "element" : "page");
    if (selector?.trim()) {
      await page.locator(selector.trim()).screenshot({ path, timeout: 10_000 });
      return {
        path,
        output: `Captured ${selector.trim()} → ${path}`,
      };
    }
    await page.screenshot({ path, fullPage: false, timeout: 15_000 });
    const viewport = page.viewportSize() ?? VIEWPORT;
    return {
      path,
      output: `Captured ${page.url()} at ${viewport.width}×${viewport.height} → ${path}`,
    };
  }

  async click(selector: string): Promise<string> {
    const page = await this.ensure();
    await page.locator(selector).click({ timeout: 8_000 });
    await page.waitForLoadState("domcontentloaded", { timeout: 3_000 }).catch(() => {});
    return `Clicked ${selector} → ${page.url()}`;
  }

  async type(selector: string, value: string): Promise<string> {
    const page = await this.ensure();
    const locator = page.locator(selector);
    await locator.fill(value, { timeout: 8_000 });
    return `Filled ${selector} with ${value.length} character(s).`;
  }

  async press(key: string): Promise<string> {
    const page = await this.ensure();
    await page.keyboard.press(key);
    return `Pressed ${key}.`;
  }

  async scroll(amount: number | null, selector?: string | null): Promise<string> {
    const page = await this.ensure();
    if (selector?.trim()) {
      await page.locator(selector.trim()).scrollIntoViewIfNeeded({ timeout: 8_000 });
      return `Scrolled ${selector.trim()} into view.`;
    }
    const delta = amount ?? 800;
    await page.mouse.wheel(0, delta);
    return `Scrolled ${delta}px.`;
  }

  async evaluate(expression: string): Promise<string> {
    const page = await this.ensure();
    const value = await page.evaluate((source) => globalThis.eval(source), expression);
    if (typeof value === "string") return cap(value, 12_000);
    try {
      return cap(JSON.stringify(value, null, 2), 12_000);
    } catch {
      return cap(String(value), 12_000);
    }
  }

  async tabs(): Promise<string> {
    await this.ensure();
    const pages = this.context?.pages() ?? [];
    const rows = await Promise.all(
      pages.map(async (page, index) => {
        const title = await page.title().catch(() => "");
        return `${index === pages.indexOf(this.page as Page) ? "*" : " "} [${index}] ${title || "(untitled)"} — ${page.url()}`;
      }),
    );
    return rows.join("\n") || "No tabs.";
  }

  async selectTab(input: string): Promise<string> {
    await this.ensure();
    const pages = this.context?.pages() ?? [];
    const index = Number.parseInt(input, 10);
    const page = Number.isFinite(index)
      ? pages[index]
      : pages.find((candidate) => candidate.url().includes(input));
    if (!page)
      throw new Error(
        `No tab matches "${input}". Use ui action browser operation tabs to list them.`,
      );
    await this.setPage(page);
    await page.bringToFront().catch(() => {});
    return this.describePage(page);
  }

  async back(): Promise<string> {
    const page = await this.ensure();
    await page.goBack({ waitUntil: "domcontentloaded", timeout: 15_000 });
    return this.describePage(page);
  }

  async forward(): Promise<string> {
    const page = await this.ensure();
    await page.goForward({ waitUntil: "domcontentloaded", timeout: 15_000 });
    return this.describePage(page);
  }

  async reload(): Promise<string> {
    const page = await this.ensure();
    await page.reload({ waitUntil: "domcontentloaded", timeout: 20_000 });
    await page.waitForLoadState("networkidle", { timeout: 6_000 }).catch(() => {});
    return this.describePage(page);
  }

  async resize(width: number, height: number): Promise<string> {
    const page = await this.ensure();
    await page.setViewportSize({ width, height });
    return `Viewport set to ${width}×${height}.`;
  }

  consoleTail(): string {
    return this.consoleLogs.length
      ? formatLogs(this.consoleLogs.slice(-40))
      : "No console output recorded.";
  }

  networkTail(): string {
    return this.networkLogs.length
      ? formatLogs(this.networkLogs.slice(-40))
      : "No failed or 4xx/5xx requests recorded.";
  }

  async pageUrl(): Promise<string> {
    const page = await this.ensure();
    return `${await page.title().catch(() => "")}\n${page.url()}`;
  }

  async close(): Promise<void> {
    if (this.browser && !this.attached) await this.browser.close().catch(() => {});
    // An attached browser is the user's browser: disconnect, never close it.
    this.browser = null;
    this.context = null;
    this.page = null;
    this.consoleLogs = [];
    this.networkLogs = [];
  }
}

const sessions = new Map<string, BrowserSession>();

export function getBrowserSession(localDir: string): BrowserSession {
  const key = resolve(localDir);
  let session = sessions.get(key);
  if (!session) {
    session = new BrowserSession(key);
    sessions.set(key, session);
  }
  return session;
}

export async function closeBrowserSession(localDir: string): Promise<void> {
  const key = resolve(localDir);
  const session = sessions.get(key);
  if (!session) return;
  await session.close();
  sessions.delete(key);
}

function normalizeUrl(input: string): string {
  const value = input.trim();
  if (!value) throw new Error("ui action browser operation open needs a URL in content.");
  // Browser-scheme URLs (data:, about:, file:, view-source:) are complete.
  if (/^(https?|file|data|about|chrome|view-source):/i.test(value)) return value;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return value;
  // localhost:3000 and example.com/path are hosts, not schemes.
  return `http://${value}`;
}

function formatLogs(logs: Logged[]): string {
  return logs.map((entry) => `[${entry.level}] ${entry.text}`).join("\n");
}

function cap(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n…[truncated: ${text.length - limit} more chars]`;
}

// ---------------------------------------------------------------------------
// Tool entry point
// ---------------------------------------------------------------------------

export async function runBrowserTool(input: BrowserToolInput): Promise<BrowserToolResult> {
  const op = ((input.operation ?? "snapshot").trim().toLowerCase() || "snapshot") as BrowserOp;
  const content = (input.content ?? "").trim();
  const target = (input.target ?? "").trim();

  if (!BROWSER_OPS.includes(op)) {
    return {
      ok: false,
      output: `Unknown ui browser operation "${op}". Use one of: ${BROWSER_OPS.join(", ")}.`,
    };
  }

  const session = getBrowserSession(input.localDir);
  try {
    switch (op) {
      case "open": {
        const output = await session.open(content);
        return { ok: true, output: `Opened ${output}` };
      }
      case "snapshot":
        return { ok: true, output: await session.snapshot() };
      case "screenshot": {
        const shot = await session.screenshot(content || null);
        return { ok: true, output: shot.output, artifact: shot.path };
      }
      case "click": {
        if (!content) throw new Error("click needs a selector in content.");
        return { ok: true, output: await session.click(content) };
      }
      case "type": {
        if (!content) throw new Error("type needs a selector in content.");
        return { ok: true, output: await session.type(content, target) };
      }
      case "press": {
        if (!content) throw new Error("press needs a key in content.");
        return { ok: true, output: await session.press(content) };
      }
      case "scroll": {
        const amount = Number.parseInt(content || target, 10);
        return {
          ok: true,
          output: await session.scroll(Number.isFinite(amount) ? amount : null, target || null),
        };
      }
      case "eval": {
        if (!content) throw new Error("eval needs JavaScript in content.");
        return { ok: true, output: await session.evaluate(content) };
      }
      case "tabs":
        return { ok: true, output: await session.tabs() };
      case "select": {
        if (!content) throw new Error("select needs a tab index or URL fragment in content.");
        return { ok: true, output: `Selected ${await session.selectTab(content)}` };
      }
      case "back":
        return { ok: true, output: `Back → ${await session.back()}` };
      case "forward":
        return { ok: true, output: `Forward → ${await session.forward()}` };
      case "reload":
        return { ok: true, output: `Reloaded → ${await session.reload()}` };
      case "resize": {
        const match = /(\d+)\s*[x×,\s]\s*(\d+)/i.exec(content || target);
        if (!match) throw new Error("resize needs WIDTHxHEIGHT in content, e.g. 1440x900.");
        return {
          ok: true,
          output: await session.resize(Number(match[1]), Number(match[2])),
        };
      }
      case "console":
        return { ok: true, output: session.consoleTail() };
      case "network":
        return { ok: true, output: session.networkTail() };
      case "url":
        return { ok: true, output: await session.pageUrl() };
      case "close": {
        await closeBrowserSession(input.localDir);
        return { ok: true, output: "Browser session closed." };
      }
    }
  } catch (error) {
    return {
      ok: false,
      output: `Browser ${op} failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** Test hook: throw away every cached session without launching anything. */
export function resetBrowserSessionsForTest(): void {
  sessions.clear();
}
