import type { Graph } from "@maxgraph/core";

/**
 * Genuine draw.io (.drawio / mxfile) interchange for the maxGraph canvas.
 *
 * maxGraph's own ModelXmlSerializer exports a maxGraph-native format
 * (<GraphDataModel>/<Cell>) which diagrams.net cannot open, and its import
 * only accepts a bare <mxGraphModel> — not the <mxfile> envelope real
 * .drawio files use. These helpers bridge both directions using only the
 * fixed style keys the topology canvas writes.
 */

function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function styleToString(style: unknown): string {
  if (!style || typeof style !== "object") return "";
  const parts: string[] = [];
  for (const [k, v] of Object.entries(style as Record<string, unknown>)) {
    if (v === undefined || v === null || v === "") continue;
    if (typeof v === "boolean") {
      parts.push(`${k}=${v ? "1" : "0"}`);
    } else {
      parts.push(`${k}=${String(v)}`);
    }
  }
  return parts.join(";");
}

interface SerializedCell {
  id: string;
  value?: string;
  vertex?: boolean;
  edge?: boolean;
  parent?: string;
  source?: string;
  target?: string;
  geometry?: {
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    points?: { x: number; y: number }[];
  };
  style?: unknown;
}

/**
 * Read the live graph model and return a .drawio (mxfile) XML string that
 * opens directly in diagrams.net / draw.io desktop.
 */
export function exportModelToDrawioXml(graph: Graph): string {
  const model = graph.getDataModel();
  // Collect cells in a stable order (parents before children).
  const cells: SerializedCell[] = [];
  const walk = (cell: unknown) => {
    const c = cell as {
      getId?: () => string;
      getValue?: () => unknown;
      isVertex?: () => boolean;
      isEdge?: () => boolean;
      getParent?: () => unknown;
      getTerminal?: (source: boolean) => unknown;
      getGeometry?: () => unknown;
      getStyle?: () => unknown;
      getChildCount?: () => number;
      getChildAt?: (i: number) => unknown;
    };
    const id = c.getId?.() ?? "";
    const rawValue = c.getValue?.();
    const value =
      rawValue === undefined || rawValue === null ? undefined : String(rawValue);
    const parent = c.getParent?.() as { getId?: () => string } | null;
    const geo = c.getGeometry?.() as {
      x?: number;
      y?: number;
      width?: number;
      height?: number;
      points?: { x: number; y: number }[] | null;
    } | null;
    const entry: SerializedCell = {
      id,
      value,
      vertex: c.isVertex?.() ? true : undefined,
      edge: c.isEdge?.() ? true : undefined,
      parent: parent?.getId?.(),
      style: c.getStyle?.(),
    };
    if (entry.edge) {
      const src = c.getTerminal?.(true) as { getId?: () => string } | null;
      const tgt = c.getTerminal?.(false) as { getId?: () => string } | null;
      if (src?.getId) entry.source = src.getId();
      if (tgt?.getId) entry.target = tgt.getId();
    }
    if (geo) {
      entry.geometry = {
        x: geo.x,
        y: geo.y,
        width: geo.width,
        height: geo.height,
        points: geo.points ? [...geo.points] : undefined,
      };
    }
    cells.push(entry);
    const n = c.getChildCount?.() ?? 0;
    for (let i = 0; i < n; i++) walk(c.getChildAt?.(i));
  };
  const root = model.getRoot?.() as unknown;
  if (root) walk(root);

  let xml =
    `<mxfile host="tailscale-visualizer">\n` +
    `  <diagram name="Tailscale Topology">\n` +
    `    <mxGraphModel>\n` +
    `      <root>\n`;
  for (const cell of cells) {
    const attrs = [`id="${escapeXml(cell.id)}"`];
    if (cell.value !== undefined) attrs.push(`value="${escapeXml(cell.value)}"`);
    if (cell.vertex) attrs.push(`vertex="1"`);
    if (cell.edge) attrs.push(`edge="1"`);
    if (cell.parent !== undefined) attrs.push(`parent="${escapeXml(cell.parent)}"`);
    if (cell.source !== undefined) attrs.push(`source="${escapeXml(cell.source)}"`);
    if (cell.target !== undefined) attrs.push(`target="${escapeXml(cell.target)}"`);
    const styleStr = styleToString(cell.style);
    if (styleStr) attrs.push(`style="${escapeXml(styleStr)}"`);
    const g = cell.geometry;
    if (!g) {
      xml += `        <mxCell ${attrs.join(" ")} />\n`;
      continue;
    }
    xml += `        <mxCell ${attrs.join(" ")}>\n`;
    const gAttrs: string[] = [];
    if (Number.isFinite(g.x)) gAttrs.push(`x="${g.x}"`);
    if (Number.isFinite(g.y)) gAttrs.push(`y="${g.y}"`);
    if (Number.isFinite(g.width)) gAttrs.push(`width="${g.width}"`);
    if (Number.isFinite(g.height)) gAttrs.push(`height="${g.height}"`);
    gAttrs.push(`as="geometry"`);
    const wps = Array.isArray(g.points) ? g.points : [];
    if (wps.length > 0) {
      xml += `          <mxGeometry ${gAttrs.join(" ")}>\n`;
      xml += `            <Array as="points">\n`;
      for (const p of wps) {
        if (Number.isFinite(p.x) && Number.isFinite(p.y)) {
          xml += `              <mxPoint x="${p.x}" y="${p.y}" />\n`;
        }
      }
      xml += `            </Array>\n`;
      xml += `          </mxGeometry>\n`;
    } else {
      xml += `          <mxGeometry ${gAttrs.join(" ")} />\n`;
    }
    xml += `        </mxCell>\n`;
  }
  xml += `      </root>\n    </mxGraphModel>\n  </diagram>\n</mxfile>\n`;
  return xml;
}

/**
 * Unwrap user-supplied XML to a bare <mxGraphModel>…</mxGraphModel> string
 * for ModelXmlSerializer.import. Accepts: full mxfile envelopes (first
 * <diagram> wins), bare mxGraphModels, and XML declarations. Throws when
 * the content is compressed/unsupported so the caller can explain it.
 */
export function extractMxGraphModel(input: string): string {
  const text = input.trim();
  if (!text) throw new Error("Empty file");
  if (text.includes("<mxGraphModel")) {
    const start = text.indexOf("<mxGraphModel");
    const end = text.indexOf("</mxGraphModel>");
    if (end < 0) throw new Error("Unterminated <mxGraphModel>");
    return text.slice(start, end + "</mxGraphModel>".length);
  }
  if (text.includes("<diagram")) {
    throw new Error(
      "No plain-text diagram found (draw.io files saved with compression are not supported yet — re-save without compression).",
    );
  }
  throw new Error("Not a draw.io diagram (no <mxGraphModel> found).");
}

export interface EdgeWaypoint {
  x: number;
  y: number;
}

const WAYPOINT_STORE_KEY = "maxgraph-edge-waypoints-v3";
const MAX_STORED_POINTS = 12;

/** User-arranged edge waypoints, keyed by stable edge id. Survives reloads. */
export function loadEdgeWaypoints(): Record<string, EdgeWaypoint[]> {
  try {
    const raw = localStorage.getItem(WAYPOINT_STORE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<string, EdgeWaypoint[]> = {};
    for (const [id, pts] of Object.entries(parsed)) {
      if (!Array.isArray(pts) || pts.length === 0 || pts.length > MAX_STORED_POINTS) continue;
      const clean = pts.filter(
        (p): p is EdgeWaypoint =>
          !!p &&
          typeof (p as EdgeWaypoint).x === "number" &&
          typeof (p as EdgeWaypoint).y === "number" &&
          Number.isFinite((p as EdgeWaypoint).x) &&
          Number.isFinite((p as EdgeWaypoint).y),
      );
      if (clean.length === pts.length) out[id] = clean;
    }
    return out;
  } catch {
    return {};
  }
}

/** Persist user-arranged edge waypoints (overwrites the previous map). */
export function saveEdgeWaypoints(map: Record<string, EdgeWaypoint[]>): void {
  try {
    localStorage.setItem(WAYPOINT_STORE_KEY, JSON.stringify(map));
  } catch {
    // Private browsing etc. — waypoints simply don't persist.
  }
}

/** Drop all persisted waypoints (fresh draft requested). */
export function clearEdgeWaypoints(): void {
  try {
    localStorage.removeItem(WAYPOINT_STORE_KEY);
  } catch {
    // Nothing to clear.
  }
}
