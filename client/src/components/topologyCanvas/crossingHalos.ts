import type { Graph } from "@maxgraph/core";
import type { LayoutResult, Point2D } from "@/lib/layoutEngine";

const SVG_NS = "http://www.w3.org/2000/svg";

export interface CachedResolvedCrossing {
  hEdgeId: string;
  vEdgeId: string;
  hColor: string;
  hStrokeWidth: number;
  vStrokeWidth: number;
  hDashed: boolean;
  hDashPattern: string | undefined;
  worldX: number;
  worldY: number;
  minDxWorld: number;
  minDyWorld: number;
  nodeIds: [string, string, string, string];
  specKeys: string[];
}

export interface HaloRenderFilter {
  excludeNodeIds?: Set<string> | null;
  activeEdgeIds?: Set<string> | null;
  activeLegendSpec?: string | null;
  hidden?: boolean;
}

interface CrossingSpan {
  x0: number;
  x1: number;
  sy: number;
  underHalfH: number;
  hSw: number;
  hColor: string;
  hDashed: boolean;
  hDashPattern: string | undefined;
}

function isHorizontalAt(edge: LayoutResult["edges"][number], pt: Point2D): boolean {
  const pts = [edge.sourcePort.point, ...edge.waypoints, edge.targetPort.point];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    if (Math.abs(a.y - b.y) <= 0.6 && Math.abs((a.y + b.y) * 0.5 - pt.y) <= 1.2) {
      if (pt.x >= Math.min(a.x, b.x) - 0.5 && pt.x <= Math.max(a.x, b.x) + 0.5) return true;
    }
  }
  return false;
}

function nearestCrossingSpacing(sorted: number[], val: number): number {
  let best = Infinity;
  for (const v of sorted) {
    const d = Math.abs(v - val);
    if (d > 0.5 && d < best) best = d;
  }
  return best;
}

export function resolveCrossingsForScene(res: LayoutResult): CachedResolvedCrossing[] {
  if (res.validation.crossings.length === 0) return [];
  const edgeById = new Map(res.edges.map((e) => [e.id, e]));
  const raw: {
    e1: LayoutResult["edges"][number];
    e2: LayoutResult["edges"][number];
    hEdge: LayoutResult["edges"][number];
    vEdge: LayoutResult["edges"][number];
    pt: Point2D;
  }[] = [];
  const hCrossXs = new Map<string, number[]>();
  const vCrossYs = new Map<string, number[]>();

  for (const x of res.validation.crossings) {
    const e1 = edgeById.get(x.edgeIds[0]);
    const e2 = edgeById.get(x.edgeIds[1]);
    if (!e1 || !e2) continue;
    const hEdge = isHorizontalAt(e1, x.point) ? e1 : isHorizontalAt(e2, x.point) ? e2 : null;
    if (!hEdge) continue;
    const vEdge = hEdge === e1 ? e2 : e1;
    raw.push({ e1, e2, hEdge, vEdge, pt: x.point });
    const xs = hCrossXs.get(hEdge.id) ?? [];
    xs.push(x.point.x);
    hCrossXs.set(hEdge.id, xs);
    const ys = vCrossYs.get(vEdge.id) ?? [];
    ys.push(x.point.y);
    vCrossYs.set(vEdge.id, ys);
  }
  for (const xs of hCrossXs.values()) xs.sort((a, b) => a - b);
  for (const ys of vCrossYs.values()) ys.sort((a, b) => a - b);

  return raw.map(({ e1, e2, hEdge, vEdge, pt }) => ({
    hEdgeId: hEdge.id,
    vEdgeId: vEdge.id,
    hColor: hEdge.color,
    hStrokeWidth: hEdge.strokeWidth,
    vStrokeWidth: vEdge.strokeWidth,
    hDashed: Boolean(hEdge.dashed && hEdge.dashPattern),
    hDashPattern: hEdge.dashPattern,
    worldX: pt.x,
    worldY: pt.y,
    minDxWorld: nearestCrossingSpacing(hCrossXs.get(hEdge.id) ?? [], pt.x),
    minDyWorld: nearestCrossingSpacing(vCrossYs.get(vEdge.id) ?? [], pt.y),
    nodeIds: [e1.sourceId, e1.targetId, e2.sourceId, e2.targetId],
    specKeys: [
      ...(e1.bundleSpecKeys ?? [e1.specKey ?? e1.kind]),
      ...(e2.bundleSpecKeys ?? [e2.specKey ?? e2.kind]),
    ],
  }));
}

function ensureHaloLayer(svgRoot: SVGSVGElement): SVGGElement | null {
  const existing = svgRoot.querySelector<SVGGElement>('g[data-layout-kind="crossing-halos"]');
  if (existing) return existing;
  const firstNodeEl = svgRoot.querySelector('g[data-layout-kind="node"]');
  const drawLayer = firstNodeEl?.parentNode ?? svgRoot.querySelector("g");
  if (!drawLayer) return null;

  const haloLayer = document.createElementNS(SVG_NS, "g");
  haloLayer.setAttribute("data-layout-kind", "crossing-halos");
  haloLayer.setAttribute("pointer-events", "none");

  const edgeEls = svgRoot.querySelectorAll('g[data-layout-kind="edge"]');
  const lastEdgeEl = edgeEls.length > 0 ? edgeEls[edgeEls.length - 1] : null;
  if (lastEdgeEl && lastEdgeEl.parentNode === drawLayer) {
    drawLayer.insertBefore(haloLayer, lastEdgeEl.nextSibling);
  } else if (firstNodeEl && firstNodeEl.parentNode === drawLayer) {
    drawLayer.insertBefore(haloLayer, firstNodeEl);
  } else {
    drawLayer.appendChild(haloLayer);
  }
  return haloLayer;
}

const formatSvg = (v: number): number => Number.parseFloat(v.toFixed(2));
const maxGraphStrokeWidth = (worldSw: number, scale: number): number =>
  Math.max(1, Math.max(0.01, formatSvg(worldSw * scale)));

function computeSpanForCrossing(
  c: CachedResolvedCrossing,
  scale: number,
  tr: { x: number; y: number },
  dpr: number,
  svgOriginX: number,
  baseBreakGap: number,
): CrossingSpan {
  const sx = (c.worldX + tr.x) * scale;
  const sy = formatSvg((c.worldY + tr.y) * scale);
  const hSw = maxGraphStrokeWidth(c.hStrokeWidth, scale);
  const vSw = maxGraphStrokeWidth(c.vStrokeWidth, scale);
  const minDxCss = c.minDxWorld * scale;
  const minDyCss = c.minDyWorld * scale;

  const pitchBreakLimit = Number.isFinite(minDyCss)
    ? Math.max(0.75, minDyCss * 0.30 - hSw * 0.5)
    : baseBreakGap;
  const underHalfH = hSw * 0.5 + Math.min(baseBreakGap, pitchBreakLimit);

  const rawHalfCutW = vSw * 0.5 + 1;
  const pitchCutLimit = Number.isFinite(minDxCss)
    ? Math.max(vSw * 0.5 + 0.25, minDxCss * 0.36)
    : rawHalfCutW;
  const halfCutW = Math.min(rawHalfCutW, pitchCutLimit);
  const cutX0 = Math.floor((svgOriginX + sx + 0.5 - halfCutW) * dpr) / dpr - svgOriginX;
  const cutX1 = Math.ceil((svgOriginX + sx + 0.5 + halfCutW) * dpr) / dpr - svgOriginX;

  return {
    x0: cutX0,
    x1: Math.max(cutX0 + 1 / dpr, cutX1),
    sy,
    underHalfH,
    hSw,
    hColor: c.hColor,
    hDashed: c.hDashed,
    hDashPattern: c.hDashPattern,
  };
}

function mergeRowSpans(row: CrossingSpan[]): CrossingSpan[] {
  if (row.length > 1) row.sort((a, b) => a.x0 - b.x0);
  const merged: CrossingSpan[] = [];
  for (const cur of row) {
    const prev = merged.length > 0 ? merged[merged.length - 1] : null;
    if (prev && cur.x0 <= prev.x1 + 1e-4) {
      prev.x1 = Math.max(prev.x1, cur.x1);
      prev.underHalfH = Math.max(prev.underHalfH, cur.underHalfH);
    } else {
      merged.push({ ...cur });
    }
  }
  return merged;
}

function emitHaloBucket(
  rowsMap: Map<string, CrossingSpan[]>,
  opacity: string | null,
  canvasBg: string,
  scale: number,
): SVGGElement | null {
  if (rowsMap.size === 0) return null;
  const underParts: string[] = [];
  const solidByStyle = new Map<string, { color: string; sw: string; parts: string[] }>();
  const dashedByStyle = new Map<
    string,
    { color: string; sw: string; dash: string; lines: [number, number, number][] }
  >();

  for (const row of rowsMap.values()) {
    for (const span of mergeRowSpans(row)) {
      const localX0 = span.x0 - 0.5;
      const localX1 = span.x1 - 0.5;
      const lxStr = localX0.toFixed(3);
      const lx1Str = localX1.toFixed(3);
      const lwStr = (localX1 - localX0).toFixed(3);
      const uyStr = (span.sy - span.underHalfH).toFixed(2);
      const uhStr = (span.underHalfH * 2).toFixed(2);
      underParts.push(`M${lxStr} ${uyStr}h${lwStr}v${uhStr}h-${lwStr}Z`);

      const swStr = String(span.hSw);
      if (span.hDashed && span.hDashPattern) {
        const dashStr = span.hDashPattern.split(" ").map((v) => formatSvg(Number(v) * scale).toString()).join(" ");
        const key = `${span.hColor}\0${swStr}\0${dashStr}`;
        const grp = dashedByStyle.get(key) ?? { color: span.hColor, sw: swStr, dash: dashStr, lines: [] };
        grp.lines.push([localX0, localX1, span.sy]);
        dashedByStyle.set(key, grp);
      } else {
        const key = `${span.hColor}\0${swStr}`;
        const grp = solidByStyle.get(key) ?? { color: span.hColor, sw: swStr, parts: [] };
        grp.parts.push(`M${lxStr} ${span.sy}L${lx1Str} ${span.sy}`);
        solidByStyle.set(key, grp);
      }
    }
  }
  if (underParts.length === 0) return null;

  const g = document.createElementNS(SVG_NS, "g");
  if (opacity !== null) g.setAttribute("opacity", opacity);

  const underPath = document.createElementNS(SVG_NS, "path");
  underPath.setAttribute("d", underParts.join(""));
  underPath.setAttribute("fill", canvasBg);
  underPath.setAttribute("stroke", "none");
  g.appendChild(underPath);

  for (const grp of solidByStyle.values()) {
    const overPath = document.createElementNS(SVG_NS, "path");
    overPath.setAttribute("d", grp.parts.join(""));
    overPath.setAttribute("fill", "none");
    overPath.setAttribute("stroke", grp.color);
    overPath.setAttribute("stroke-width", grp.sw);
    overPath.setAttribute("stroke-linecap", "butt");
    g.appendChild(overPath);
  }

  for (const grp of dashedByStyle.values()) {
    const dg = document.createElementNS(SVG_NS, "g");
    dg.setAttribute("stroke", grp.color);
    dg.setAttribute("stroke-width", grp.sw);
    dg.setAttribute("stroke-linecap", "butt");
    dg.setAttribute("stroke-dasharray", grp.dash);
    dg.setAttribute("fill", "none");
    for (const [x1, x2, y] of grp.lines) {
      const line = document.createElementNS(SVG_NS, "line");
      line.setAttribute("x1", x1.toFixed(3));
      line.setAttribute("y1", String(y));
      line.setAttribute("x2", x2.toFixed(3));
      line.setAttribute("y2", String(y));
      dg.appendChild(line);
    }
    g.appendChild(dg);
  }
  return g;
}

export function renderBatchedCrossingHalos(
  container: HTMLElement,
  graph: Graph,
  crossings: CachedResolvedCrossing[],
  canvasBg: string,
  showGaps: boolean,
  isOrthoScene: boolean,
  filter: HaloRenderFilter = {},
): void {
  const svgRoot = container.querySelector("svg");
  if (!svgRoot) return;
  const existingLayer = svgRoot.querySelector<SVGGElement>('g[data-layout-kind="crossing-halos"]');
  if (filter.hidden === true || !showGaps || !isOrthoScene || crossings.length === 0) {
    existingLayer?.remove();
    return;
  }

  const haloLayer = ensureHaloLayer(svgRoot);
  if (!haloLayer) return;

  const view = graph.getView();
  const scale = view.scale || 1;
  const tr = (view.translate as unknown as { x: number; y: number } | null | undefined) ?? { x: 0, y: 0 };
  const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
  const svgOriginX = svgRoot.getBoundingClientRect().left;
  const baseBreakGap = Math.max(1.5, 2.2 * scale);

  haloLayer.setAttribute("data-halo-tx", String(tr.x));
  haloLayer.setAttribute("data-halo-ty", String(tr.y));
  haloLayer.setAttribute("data-halo-scale", String(scale));
  haloLayer.setAttribute("transform", "translate(0.5,0.5)");

  const { excludeNodeIds, activeEdgeIds, activeLegendSpec } = filter;
  const hasHighlight =
    Boolean(activeLegendSpec) || Boolean(activeEdgeIds && activeEdgeIds.size > 0);
  const activeSpansByRow = new Map<string, CrossingSpan[]>();
  const dimmedSpansByRow = hasHighlight ? new Map<string, CrossingSpan[]>() : null;

  for (const c of crossings) {
    if (excludeNodeIds && c.nodeIds.some((nid) => excludeNodeIds.has(nid))) continue;
    const span = computeSpanForCrossing(c, scale, tr, dpr, svgOriginX, baseBreakGap);
    const isHighlighted = !dimmedSpansByRow
      ? true
      : activeLegendSpec
        ? c.specKeys.includes(activeLegendSpec)
        : Boolean(activeEdgeIds?.has(c.hEdgeId));
    const targetMap = isHighlighted || !dimmedSpansByRow ? activeSpansByRow : dimmedSpansByRow;
    const rowKey = `${c.hEdgeId}\0${span.sy.toFixed(2)}`;
    const row = targetMap.get(rowKey) ?? [];
    row.push(span);
    targetMap.set(rowKey, row);
  }

  const frag = document.createDocumentFragment();
  if (dimmedSpansByRow) {
    const dimG = emitHaloBucket(dimmedSpansByRow, "0.08", canvasBg, scale);
    if (dimG) frag.appendChild(dimG);
    const actG = emitHaloBucket(activeSpansByRow, activeLegendSpec ? "0.85" : "1", canvasBg, scale);
    if (actG) frag.appendChild(actG);
  } else {
    const normG = emitHaloBucket(activeSpansByRow, null, canvasBg, scale);
    if (normG) frag.appendChild(normG);
  }
  haloLayer.replaceChildren(frag);
}
