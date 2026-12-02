/**
 * Figma reader — MCP-first.
 *
 * Figma desktop runs a Dev Mode MCP server on http://127.0.0.1:3845/mcp. That
 * server reads the file currently open in Figma and returns the real design
 * data: design context/code, a layer outline, variables, styles and a render.
 *
 * A pasted Figma URL still matters — its `node-id` selects the frame — but the
 * file must be open in Figma desktop with the MCP server enabled. There is
 * deliberately no public-link or REST-token fallback: Figma MCP is the one
 * path, so the advice is always "enable the desktop server".
 */

import {
  callFigmaMcp,
  FIGMA_MCP_HELP,
  resolveFigmaMcpUrl,
  rootNodeId,
  saveFigmaMcpImage,
} from "./figma-mcp";

export type FigmaTarget = {
  fileKey: string;
  nodeId: string | null;
  url: string | null;
  /** Community links have no file key; the open Figma file still supplies it. */
  communityId?: string | null;
};

export type FigmaNodeSpec = {
  id: string;
  name: string;
  type: string;
  box?: { x: number; y: number; width: number; height: number };
  layout?: {
    mode: string;
    gap?: number;
    padding?: [number, number, number, number];
    primary?: string;
    counter?: string;
    wrap?: string;
  };
  fills?: string[];
  strokes?: Array<{ color: string; weight?: number }>;
  radius?: number | number[];
  opacity?: number;
  effects?: string[];
  text?: {
    characters: string;
    color?: string;
    fontFamily?: string;
    fontSize?: number;
    fontWeight?: number;
    lineHeight?: number;
    letterSpacing?: number;
    align?: string;
  };
  component?: { id?: string; properties?: Record<string, unknown> };
  children?: FigmaNodeSpec[];
};

export type FigmaToolInput = {
  localDir: string;
  operation?: string | null;
  content?: string | null;
  target?: string | null;
};

export type FigmaToolResult = {
  ok: boolean;
  output: string;
  artifact?: string;
};

const FIGMA_FILE_RE =
  /^https?:\/\/(?:www\.)?figma\.com\/(?:design|file|board|proto|make|slides)\/([A-Za-z0-9]+)(?:\/[^?#\s]*)?(?:[?#].*)?$/i;
const FIGMA_COMMUNITY_RE =
  /^https?:\/\/(?:www\.)?figma\.com\/community\/file\/(\d+)(?:\/[^?#\s]*)?(?:[?#].*)?$/i;
const FIGMA_LINK_RE = /https?:\/\/(?:www\.)?figma\.com\/[^\s)\]"'<>]+/gi;
const RAW_KEY_RE = /^([A-Za-z0-9]{10,})(?:[#:](.+))?$/;
const NODE_ID_RE = /^\d+[:-]\d+$/;

// ---------------------------------------------------------------------------
// URL parsing
// ---------------------------------------------------------------------------

export function parseFigmaTarget(input: string): FigmaTarget | null {
  const value = input.trim();
  if (!value) return null;

  // Community links expose no file key; Figma desktop still knows the open file.
  const community = FIGMA_COMMUNITY_RE.exec(value);
  if (community) {
    return {
      fileKey: "",
      nodeId: readNodeId(value),
      url: value,
      communityId: community[1],
    };
  }

  const url = FIGMA_FILE_RE.exec(value);
  if (url) {
    const fileKey = url[1];
    if (!fileKey) return null;
    return { fileKey, nodeId: readNodeId(value), url: value };
  }

  if (NODE_ID_RE.test(value) && value.includes(":")) {
    return { fileKey: "", nodeId: normalizeNodeId(value), url: null };
  }

  const raw = RAW_KEY_RE.exec(value);
  if (raw) {
    const fileKey = raw[1];
    if (!fileKey) return null;
    return {
      fileKey,
      nodeId: raw[2] ? normalizeNodeId(raw[2]) : null,
      url: null,
    };
  }

  return null;
}

function readNodeId(value: string): string | null {
  try {
    const raw = new URL(value).searchParams.get("node-id");
    return raw ? normalizeNodeId(raw) : null;
  } catch {
    return null;
  }
}

/**
 * Every Figma URL in a free-form user message. Used to flag the turn as UI work
 * and to point the model at the frame, before its first decision.
 */
export function extractFigmaTargets(text: string): FigmaTarget[] {
  const found = new Map<string, FigmaTarget>();
  for (const match of text.matchAll(FIGMA_LINK_RE)) {
    const target = parseFigmaTarget(match[0]);
    if (!target) continue;
    const key = target.url ?? `${target.fileKey}#${target.nodeId ?? ""}`;
    if (!found.has(key)) found.set(key, target);
  }
  return [...found.values()];
}

/** Canonical watch URL for a target, or null for a bare key. */
export function figmaUrl(target: FigmaTarget): string | null {
  if (target.url) return target.url;
  if (target.communityId) {
    return `https://www.figma.com/community/file/${target.communityId}`;
  }
  if (!target.fileKey) return null;
  const base = `https://www.figma.com/design/${target.fileKey}`;
  return target.nodeId ? `${base}?node-id=${target.nodeId.replace(/:/g, "-")}` : base;
}

/** Figma URLs use `12-34`; the MCP tools use `12:34`. */
export function normalizeNodeId(input: string): string {
  const value = decodeURIComponent(input.trim());
  return value.replace(/^id=/, "").replace(/-/g, ":");
}

/** The MCP tools that accept a frame selector. */
const NODE_SCOPED_OPS = new Set([
  "url",
  "node",
  "link",
  "code",
  "image",
  "tokens",
  "metadata",
  "file",
  "styles",
]);

function argsFor(nodeId: string | null): Record<string, unknown> {
  return nodeId ? { nodeId } : {};
}

function labelFor(op: string, target: FigmaTarget): string {
  return `Figma ${op}${target.nodeId ? ` · node ${target.nodeId}` : " · current selection"}`;
}

function mcpText(
  result: { text: string; images: unknown[]; isError: boolean },
  op: string,
): string {
  if (result.isError) return `Figma ${op} failed.\n${result.text || "(no error text)"}`;
  if (!result.text && result.images.length === 0) {
    return "Figma MCP returned no content. Select a frame in Figma desktop and retry with its node id.";
  }
  return result.text;
}
// ---------------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------------

type RawNode = Record<string, unknown>;

const asRecord = (value: unknown): RawNode | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as RawNode) : null;

const asNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const asString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

export function colorToHex(color: unknown): string | null {
  const raw = asRecord(color);
  if (!raw) return null;
  const r = Math.round((asNumber(raw.r) ?? 0) * 255);
  const g = Math.round((asNumber(raw.g) ?? 0) * 255);
  const b = Math.round((asNumber(raw.b) ?? 0) * 255);
  const a = asNumber(raw.a) ?? 1;
  const hex = [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("");
  if (a >= 0.999) return `#${hex}`;
  return `#${hex}${Math.round(a * 255)
    .toString(16)
    .padStart(2, "0")}`;
}

function paintToCss(paint: unknown): string | null {
  const raw = asRecord(paint);
  if (!raw || raw.visible === false) return null;
  const type = asString(raw.type) ?? "";
  if (type === "SOLID") return colorToHex(raw.color);
  if (type.startsWith("GRADIENT")) {
    const stops = Array.isArray(raw.gradientStops) ? raw.gradientStops : [];
    const colors = stops
      .map((stop) => colorToHex(asRecord(stop)?.color))
      .filter((value): value is string => Boolean(value));
    if (colors.length >= 2) return `linear-gradient(${colors.join(", ")})`;
  }
  if (type === "IMAGE") return "image";
  return null;
}

function fillsOf(node: RawNode): string[] {
  const fills = Array.isArray(node.fills) ? node.fills : [];
  return fills.map(paintToCss).filter((value): value is string => Boolean(value));
}

function strokesOf(node: RawNode): Array<{ color: string; weight?: number }> {
  const strokes = Array.isArray(node.strokes) ? node.strokes : [];
  const weight = asNumber(node.strokeWeight);
  const out: Array<{ color: string; weight?: number }> = [];
  for (const stroke of strokes) {
    const color = paintToCss(stroke);
    if (!color) continue;
    out.push(weight !== undefined ? { color, weight } : { color });
  }
  return out;
}

function effectsOf(node: RawNode): string[] {
  const effects = Array.isArray(node.effects) ? node.effects : [];
  return effects
    .map((effect) => {
      const raw = asRecord(effect);
      if (!raw || raw.visible === false) return null;
      const type = asString(raw.type) ?? "";
      const color = colorToHex(raw.color);
      const offset = asRecord(raw.offset);
      const x = asNumber(offset?.x) ?? 0;
      const y = asNumber(offset?.y) ?? 0;
      const radius = asNumber(raw.radius) ?? 0;
      const spread = asNumber(raw.spread) ?? 0;
      if (type === "DROP_SHADOW" || type === "INNER_SHADOW") {
        return `${type === "INNER_SHADOW" ? "inset " : ""}${x} ${y} ${radius} ${spread} ${
          color ?? "#00000033"
        }`;
      }
      if (type === "LAYER_BLUR" || type === "BACKGROUND_BLUR") {
        return `${type === "LAYER_BLUR" ? "blur" : "backdrop-blur"}(${radius}px)`;
      }
      return null;
    })
    .filter((value): value is string => Boolean(value));
}

function boxOf(node: RawNode): FigmaNodeSpec["box"] | undefined {
  const box = asRecord(node.absoluteBoundingBox);
  if (!box) return undefined;
  const width = asNumber(box.width);
  const height = asNumber(box.height);
  if (width === undefined || height === undefined) return undefined;
  return {
    x: Math.round(asNumber(box.x) ?? 0),
    y: Math.round(asNumber(box.y) ?? 0),
    width: Math.round(width),
    height: Math.round(height),
  };
}

function layoutOf(node: RawNode): FigmaNodeSpec["layout"] | undefined {
  const mode = asString(node.layoutMode);
  if (!mode) return undefined;
  const padding: [number, number, number, number] = [
    asNumber(node.paddingTop) ?? 0,
    asNumber(node.paddingRight) ?? 0,
    asNumber(node.paddingBottom) ?? 0,
    asNumber(node.paddingLeft) ?? 0,
  ];
  return {
    mode: mode === "HORIZONTAL" ? "row" : mode === "VERTICAL" ? "column" : mode.toLowerCase(),
    gap: asNumber(node.itemSpacing),
    padding,
    primary: asString(node.primaryAxisAlignItems),
    counter: asString(node.counterAxisAlignItems),
    wrap: asString(node.layoutWrap),
  };
}

function textOf(node: RawNode): FigmaNodeSpec["text"] | undefined {
  if (node.type !== "TEXT") return undefined;
  const style = asRecord(node.style) ?? {};
  const fill = fillsOf(node)[0];
  return {
    characters: asString(node.characters) ?? "",
    color: fill,
    fontFamily: asString(style.fontFamily),
    fontSize: asNumber(style.fontSize),
    fontWeight: asNumber(style.fontWeight),
    lineHeight: asNumber(style.lineHeightPx),
    letterSpacing: asNumber(style.letterSpacing),
    align: asString(style.textAlignHorizontal),
  };
}

function componentOf(node: RawNode): FigmaNodeSpec["component"] | undefined {
  const id = asString(node.componentId);
  const properties = asRecord(node.componentProperties);
  if (!id && !properties) return undefined;
  return { id, properties: properties ?? undefined };
}

export function normalizeFigmaNode(
  input: unknown,
  depth = 0,
  maxDepth = 8,
  budget = { left: 600 },
): FigmaNodeSpec | null {
  const node = asRecord(input);
  if (!node || node.visible === false || budget.left <= 0) return null;
  budget.left -= 1;

  const spec: FigmaNodeSpec = {
    id: asString(node.id) ?? "",
    name: asString(node.name) ?? asString(node.type) ?? "node",
    type: asString(node.type) ?? "UNKNOWN",
  };
  const box = boxOf(node);
  if (box) spec.box = box;
  const layout = layoutOf(node);
  if (layout) spec.layout = layout;
  const fills = fillsOf(node);
  if (fills.length) spec.fills = fills;
  const strokes = strokesOf(node);
  if (strokes.length) spec.strokes = strokes;
  const radius = asNumber(node.cornerRadius);
  if (radius !== undefined) spec.radius = radius;
  else if (Array.isArray(node.rectangleCornerRadii)) {
    spec.radius = node.rectangleCornerRadii.map((value) => asNumber(value) ?? 0);
  }
  const opacity = asNumber(node.opacity);
  if (opacity !== undefined && opacity < 1) spec.opacity = opacity;
  const effects = effectsOf(node);
  if (effects.length) spec.effects = effects;
  const text = textOf(node);
  if (text) spec.text = text;
  const component = componentOf(node);
  if (component) spec.component = component;

  if (depth < maxDepth) {
    const children = Array.isArray(node.children) ? node.children : [];
    const normalized = children
      .map((child) => normalizeFigmaNode(child, depth + 1, maxDepth, budget))
      .filter((child): child is FigmaNodeSpec => Boolean(child));
    if (normalized.length) spec.children = normalized;
  }
  return spec;
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

export function formatFigmaSpec(root: FigmaNodeSpec): string {
  const lines: string[] = [];
  const walk = (node: FigmaNodeSpec, indent: number): void => {
    if (lines.length >= 220) return;
    const pad = "  ".repeat(indent);
    const size = node.box ? ` ${node.box.width}×${node.box.height}` : "";
    lines.push(`${pad}[${node.type}] ${node.name}${size}`);
    if (node.layout) {
      const { mode, gap, padding, primary, counter, wrap } = node.layout;
      const bits = [`layout ${mode}`];
      if (gap !== undefined) bits.push(`gap=${gap}`);
      if (padding?.some((value) => value !== 0)) bits.push(`pad=${padding.join(",")}`);
      if (primary) bits.push(`primary=${primary}`);
      if (counter) bits.push(`counter=${counter}`);
      if (wrap) bits.push(`wrap=${wrap}`);
      lines.push(`${pad}  ${bits.join(" ")}`);
    }
    if (node.fills?.length) lines.push(`${pad}  fill: ${node.fills.join(", ")}`);
    if (node.strokes?.length) {
      lines.push(
        `${pad}  stroke: ${node.strokes
          .map(
            (stroke) => `${stroke.color}${stroke.weight !== undefined ? ` ${stroke.weight}` : ""}`,
          )
          .join(", ")}`,
      );
    }
    if (node.radius !== undefined) {
      lines.push(
        `${pad}  radius: ${Array.isArray(node.radius) ? node.radius.join(",") : node.radius}`,
      );
    }
    if (node.opacity !== undefined) lines.push(`${pad}  opacity: ${node.opacity}`);
    if (node.effects?.length) lines.push(`${pad}  effects: ${node.effects.join("; ")}`);
    if (node.text) {
      const t = node.text;
      const meta = [
        t.fontFamily,
        t.fontSize !== undefined ? `${t.fontSize}px` : undefined,
        t.fontWeight !== undefined ? `w${t.fontWeight}` : undefined,
        t.lineHeight !== undefined ? `${t.lineHeight}px line` : undefined,
        t.letterSpacing !== undefined ? `${t.letterSpacing}px tracking` : undefined,
        t.align,
        t.color,
      ]
        .filter(Boolean)
        .join(" ");
      lines.push(`${pad}  text: ${JSON.stringify(t.characters)}${meta ? ` — ${meta}` : ""}`);
    }
    if (node.component) {
      const props = node.component.properties
        ? ` ${JSON.stringify(node.component.properties).slice(0, 300)}`
        : "";
      lines.push(`${pad}  component: ${node.component.id ?? "instance"}${props}`);
    }
    for (const child of node.children ?? []) walk(child, indent + 1);
  };
  walk(root, 0);
  return lines.join("\n");
}

export type DesignTokens = {
  colors: string[];
  fonts: string[];
  radii: string[];
  spacing: string[];
};

export function summarizeDesignTokens(root: FigmaNodeSpec): DesignTokens {
  const colors = new Set<string>();
  const fonts = new Set<string>();
  const radii = new Set<string>();
  const spacing = new Set<string>();

  const walk = (node: FigmaNodeSpec): void => {
    for (const fill of node.fills ?? []) if (!fill.startsWith("linear-gradient")) colors.add(fill);
    for (const stroke of node.strokes ?? []) colors.add(stroke.color);
    if (node.text?.color) colors.add(node.text.color);
    if (node.text?.fontFamily) {
      const size = node.text.fontSize ? ` ${node.text.fontSize}px` : "";
      const weight = node.text.fontWeight ? ` w${node.text.fontWeight}` : "";
      fonts.add(`${node.text.fontFamily}${size}${weight}`);
    }
    if (node.radius !== undefined) {
      radii.add(Array.isArray(node.radius) ? node.radius.join("/") : String(node.radius));
    }
    if (node.layout?.gap !== undefined) spacing.add(String(node.layout.gap));
    for (const value of node.layout?.padding ?? []) if (value) spacing.add(String(value));
    for (const child of node.children ?? []) walk(child);
  };
  walk(root);

  return {
    colors: [...colors].slice(0, 16),
    fonts: [...fonts].slice(0, 16),
    radii: [...radii].slice(0, 12),
    spacing: [...spacing].sort((a, b) => Number(a) - Number(b)).slice(0, 16),
  };
}

export function formatTokenSummary(tokens: DesignTokens): string {
  return [
    `colors: ${tokens.colors.join(", ") || "(none)"}`,
    `type: ${tokens.fonts.join(", ") || "(none)"}`,
    `radii: ${tokens.radii.join(", ") || "(none)"}`,
    `spacing: ${tokens.spacing.join(", ") || "(none)"}`,
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Tool entry point
// ---------------------------------------------------------------------------

function operationOf(input: FigmaToolInput): string {
  return ((input.operation ?? "node").trim().toLowerCase() || "node").slice(0, 20);
}

/** Save the Figma MCP render for a frame; shared with design_compare. */
export async function captureFigmaScreenshot(
  target: FigmaTarget,
  localDir: string,
): Promise<{ path: string; text: string }> {
  // No node id is fine: Figma's MCP server falls back to the current selection.
  const result = await callFigmaMcp(
    "get_screenshot",
    target.nodeId ? { nodeId: rootNodeId(target.nodeId) } : {},
  );
  const path = await saveFigmaMcpImage(
    result,
    localDir,
    `figma-${target.nodeId?.replace(/:/g, "-") ?? "selection"}`,
  );
  if (!path) {
    throw new Error(
      `Figma MCP returned no image. Select a frame in Figma desktop, add ?node-id=… to the URL, or retry.${result.text ? ` It said: ${result.text.slice(0, 500)}` : ""}`,
    );
  }
  return { path, text: result.text };
}

export async function runFigmaTool(input: FigmaToolInput): Promise<FigmaToolResult> {
  const op = operationOf(input);
  const content = (input.content ?? "").trim();
  const target = (input.target ?? "").trim();

  const parsed = parseFigmaTarget(content) ?? parseFigmaTarget(target);
  if (!parsed) {
    return {
      ok: false,
      output:
        "figma needs a Figma URL (or fileKey#nodeId) in content, e.g. " +
        "https://www.figma.com/design/<fileKey>/<name>?node-id=12-34. " +
        "The file must be open in Figma desktop with the Dev Mode MCP server enabled.",
    };
  }
  // `target` may carry just the frame selector while content is the URL.
  if (!parsed.nodeId && NODE_ID_RE.test(target)) parsed.nodeId = normalizeNodeId(target);

  if (!NODE_SCOPED_OPS.has(op)) {
    return {
      ok: false,
      output: `Unknown figma operation "${op}". Use url | node | code | metadata | tokens | image | file | styles.`,
    };
  }

  try {
    switch (op) {
      case "url":
        return {
          ok: true,
          output: JSON.stringify(
            {
              fileKey: parsed.fileKey,
              communityId: parsed.communityId ?? null,
              nodeId: parsed.nodeId,
              url: figmaUrl(parsed),
              mcpUrl: resolveFigmaMcpUrl(),
              mode: "figma-mcp",
            },
            null,
            2,
          ),
        };

      case "node":
      case "link":
      case "code": {
        const result = await callFigmaMcp("get_design_context", argsFor(parsed.nodeId));
        return {
          ok: result.ok,
          output: [
            labelFor("design context", parsed),
            mcpText(result, "get_design_context"),
            "",
            "Next: `ui` action figma operation tokens for variables, operation metadata for the layer outline, operation image for a render, then `ui` action compare against the live page.",
          ].join("\n"),
        };
      }

      case "metadata":
      case "file": {
        const args = op === "file" ? {} : argsFor(parsed.nodeId);
        const result = await callFigmaMcp("get_metadata", args);
        return {
          ok: result.ok,
          output: [labelFor("metadata", parsed), mcpText(result, "get_metadata")].join("\n"),
        };
      }

      case "tokens":
      case "styles": {
        const result = await callFigmaMcp(
          "get_variable_defs",
          parsed.nodeId ? { nodeId: rootNodeId(parsed.nodeId) } : {},
        );
        return {
          ok: result.ok,
          output: [labelFor("variables", parsed), mcpText(result, "get_variable_defs")].join("\n"),
        };
      }

      case "image": {
        const shot = await captureFigmaScreenshot(parsed, input.localDir);
        return {
          ok: true,
          artifact: shot.path,
          output: [
            `Figma render saved → ${shot.path}`,
            "The coding agent cannot see the PNG directly: `ui` action figma operation node carries the design context, and `ui` action compare uses this render as the expected image.",
          ].join("\n"),
        };
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // The wrapper already appends FIGMA_MCP_HELP; do not repeat it.
    return {
      ok: false,
      output: `Figma ${op} failed: ${message.includes(FIGMA_MCP_HELP) ? message : `${message}\n\n${FIGMA_MCP_HELP}`}`,
    };
  }

  return { ok: false, output: `Figma ${op} is not implemented.` };
}
