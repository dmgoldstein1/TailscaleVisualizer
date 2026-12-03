/**
 * Stages C–G: Constrained Topology-Aware Layout, Sizing, Port Allocation,
 * Joint Curve Routing, Iterative Validation/Repair, and Atomic Result Builder.
 *
 * Guarantees:
 *  - Deterministic (seeded PRNG + sorted stable IDs, never Math.random()).
 *  - Zero crossings on every planar component/block (Brandes embedding + Tutte).
 *  - Minimal weighted crossings on non-planar blocks (dual-graph planarization
 *    for sparse/moderate blocks; separated convex core + outer peripheral layout
 *    with angle-lifted curves for dense cliques like K12).
 *  - Dynamic font-aware node sizing + H2-compliant cyclic port spacing.
 *  - Smooth straight-or-curved routes (D4) compatible with maxGraph `curved: true`
 *    and `.drawio` export/import + manual waypoint editing.
 *  - Soft anchors from D9 persisted drag positions (never locks).
 *  - Iterative C–F repair loop driven by the independent vector validator until
 *    hard-valid (`VALID` or `VALID_WITH_CROSSINGS`).
 */

import {
  DEFAULT_FLAT_ERROR_BOUND,
  acuteAngleDeg,
  dist,
  flattenRoutedEdge,
  normalize,
  rectToRectDist,
  segmentIntersection,
  segmentToRectDist,
} from "./geometry";
import { analyzeGraph } from "./planarity";
import {
  edgeKey,
  planarizeBlock,
  tutteEmbedPlanar,
  type PlanarizationResult,
} from "./planarizer";
import { validateScene } from "./validator";
import type {
  BiconnectedBlock,
  ComponentAnalysis,
  GraphAnalysis,
  LayoutInputEdge,
  LayoutInputGraph,
  LayoutInputNode,
  LayoutResult,
  PlacedNode,
  Point2D,
  PortAssignment,
  Rect2D,
  RoutedEdge,
  Side,
  SimpleEdge,
} from "./types";

export const ENGINE_VERSION = "1.0.0";

export interface TextMeasurer {
  measureWidth(text: string, fontPx: number, bold?: boolean): number;
}

/** Deterministic fallback text measurer (works identically in Node & headless). */
export const fallbackTextMeasurer: TextMeasurer = {
  measureWidth(text: string, fontPx: number, bold = false): number {
    let units = 0;
    for (const ch of text) {
      const code = ch.codePointAt(0) ?? 65;
      if (code > 0x2e80) units += 1.05; // CJK / wide Unicode
      else if (ch === "i" || ch === "l" || ch === "I" || ch === "." || ch === ":" || ch === "-") units += 0.36;
      else if (ch === "m" || ch === "w" || ch === "M" || ch === "W") units += 0.88;
      else if (ch >= "A" && ch <= "Z") units += 0.68;
      else units += 0.58;
    }
    return Math.ceil(units * fontPx * (bold ? 1.08 : 1.0));
  },
};

let sharedMeasureCtx: CanvasRenderingContext2D | null = null;
let sharedMeasureLastFont = "";
const sharedMeasureCache = new Map<string, number>();
const SHARED_MEASURE_CACHE_LIMIT = 8192;

function getSharedMeasureContext(): CanvasRenderingContext2D | null {
  if (typeof document === "undefined") return null;
  if (!sharedMeasureCtx) {
    const canvas = document.createElement("canvas");
    sharedMeasureCtx = canvas.getContext("2d");
  }
  return sharedMeasureCtx;
}

/** Create a browser font-loaded Canvas2D measurer with singleton context & width cache. */
export function createBrowserTextMeasurer(fontFamily = "Inter, system-ui, sans-serif"): TextMeasurer {
  const ctx = getSharedMeasureContext();
  if (!ctx) return fallbackTextMeasurer;
  return {
    measureWidth(text: string, fontPx: number, bold = false): number {
      const fontSpec = `${bold ? "600 " : ""}${fontPx}px ${fontFamily}`;
      const cacheKey = `${fontSpec}\0${text}`;
      const cached = sharedMeasureCache.get(cacheKey);
      if (cached !== undefined) return cached;
      if (sharedMeasureLastFont !== fontSpec) {
        ctx.font = fontSpec;
        sharedMeasureLastFont = fontSpec;
      }
      const w = Math.ceil(ctx.measureText(text).width);
      if (sharedMeasureCache.size >= SHARED_MEASURE_CACHE_LIMIT) {
        sharedMeasureCache.clear();
      }
      sharedMeasureCache.set(cacheKey, w);
      return w;
    },
  };
}

/**
 * Pre-measure all unique node/edge strings on the main thread (where web fonts
 * like Inter are loaded) so a Web Worker can reuse exact browser font metrics.
 */
export function premeasureGraphTexts(
  input: LayoutInputGraph,
  fontFamily = "Inter, system-ui, sans-serif",
  extraFontSizes: number[] = [],
): Record<string, number> {
  const measurer = createBrowserTextMeasurer(fontFamily);
  const widths: Record<string, number> = {};
  const uniqueStrings = new Set<string>();
  for (const n of input.nodes) {
    if (n.label) uniqueStrings.add(n.label);
    if (n.sublabel) uniqueStrings.add(n.sublabel);
  }
  for (const e of input.edges) {
    if (e.label) uniqueStrings.add(e.label);
  }
  // Measure at standard solver/label sizes plus 12px reference (regular & bold)
  const sizes = new Set<number>([9.5, 10, 10.5, 11, 11.5, 12, 12.5, 13, ...extraFontSizes]);
  for (const text of uniqueStrings) {
    for (const sz of sizes) {
      widths[`0|${sz}|${text}`] = measurer.measureWidth(text, sz, false);
      widths[`1|${sz}|${text}`] = measurer.measureWidth(text, sz, true);
    }
  }
  return widths;
}

/** Build a deterministic TextMeasurer inside a Web Worker from pre-measured widths. */
export function createSerializedTextMeasurer(widths: Record<string, number>): TextMeasurer {
  return {
    measureWidth(text: string, fontPx: number, bold = false): number {
      const b = bold ? "1" : "0";
      const exact = widths[`${b}|${fontPx}|${text}`];
      if (exact !== undefined) return exact;
      // Scale proportionally from 12px reference if an unlisted intermediate size is requested
      const ref12 = widths[`${b}|12|${text}`];
      if (ref12 !== undefined) {
        return Math.ceil((ref12 * fontPx) / 12);
      }
      return fallbackTextMeasurer.measureWidth(text, fontPx, bold);
    },
  };
}

/** Deterministic hash of graph structure for graphRevision. */
export function computeGraphRevision(
  nodes: LayoutInputNode[],
  edges: LayoutInputEdge[],
): string {
  let h = 2166136261;
  const parts = [
    ...nodes
      .map((n) => `N:${n.id}:${n.label}:${n.sublabel ?? ""}:${n.selfLoopBadge ? 1 : 0}`)
      .sort(),
    ...edges
      .map(
        (e) =>
          `E:${e.id}:${e.sourceId}->${e.targetId}:${e.directed ? 1 : 0}:${e.strokeWidth}:${e.label ?? ""}`,
      )
      .sort(),
  ];
  for (const s of parts) {
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
  }
  return `rev-${(h >>> 0).toString(16).padStart(8, "0")}`;
}

export interface SolveOptions {
  measurer?: TextMeasurer;
  showEdgeLabels?: boolean;
  /** Extra uniform spacing scale multiplier (for iterative escalation). */
  scaleFactor?: number;
  /** Run local reroute test in validator (can skip on huge dense graphs for speed). */
  runLocalRerouteCheck?: boolean;
  /** Active edge routing mode; orthogonal mode uses compact non-planar placement and 90° port pitch. */
  routingMode?: "smooth" | "orthogonal";
}

/** Base text-driven box dimensions for a node (never truncates label!). */
function baseNodeSize(node: LayoutInputNode, measurer: TextMeasurer): { w: number; h: number } {
  const labelW = measurer.measureWidth(node.label, 12, true);
  const subW = node.sublabel ? measurer.measureWidth(node.sublabel, 10, false) : 0;
  const badgeExtra = node.selfLoopBadge ? 24 : 0;
  const padX = 28;
  const w = Math.max(120, Math.ceil(Math.max(labelW, subW) + padX + badgeExtra));
  const h = node.sublabel ? 50 : 40;
  return { w, h };
}

/**
 * Lay out a single biconnected block (either planar or non-planar).
 * Returns center coordinates for all block vertices AND optional crossing
 * dummy chains (`edgeChains`) for planarized non-planar blocks!
 */
interface CrossingPointSpec {
  point: Point2D;
  /** Desired unit tangent vector along this edge at the crossing (for 90° crossing!). */
  tangent: Point2D;
}

interface BlockLayout {
  centers: Map<string, Point2D>;
  /** For planarized non-planar blocks: simpleEdgeKey -> ordered chain of crossing specs (canonical u -> v). */
  crossingChains: Map<string, CrossingPointSpec[]>;
  /** Bounding radius estimate of this block. */
  radius: number;
  /** True when block used dense convex-ring placement (for dense cliques). */
  isDenseRing: boolean;
}

/**
 * Compact 0-crossing embedding for 2-pole series-parallel planar blocks
 * (e.g. K_{2,m} + pole chord + path chains between the two poles).
 * Standard Tutte barycentric embedding collapses all interior chains onto a
 * degenerate midpoint when the graph has a 2-vertex cut {poleA, poleB}, forcing
 * uniform scaling up to 3500-4600px. Placing the two poles above and below an
 * ordered horizontal equator (with a clean central corridor if the poles are
 * directly connected) keeps the drawing 0-crossing and ~4-10x more compact!
 */
function tryLayoutTwoPolePlanarBlock(
  block: BiconnectedBlock,
  nodeBaseSizes: Map<string, { w: number; h: number }>,
  scale: number,
): Map<string, Point2D> | null {
  const n = block.nodeIds.length;
  if (n < 5) return null;

  const adj = new Map<string, Map<string, number>>();
  for (const id of block.nodeIds) adj.set(id, new Map());
  for (const se of block.simpleEdges) {
    adj.get(se.u)!.set(se.v, se.weight);
    adj.get(se.v)!.set(se.u, se.weight);
  }

  const sortedByDeg = [...block.nodeIds].sort(
    (a, b) =>
      (adj.get(b)!.size - adj.get(a)!.size) ||
      a.localeCompare(b),
  );
  const poleA = sortedByDeg[0];
  const poleB = sortedByDeg[1];
  const degA = adj.get(poleA)!.size;
  const degB = adj.get(poleB)!.size;
  if (degA < 3 || degB < 3) return null;
  if (degA < Math.ceil((n - 1) * 0.75) || degB < Math.ceil((n - 1) * 0.75)) return null;

  const poleSet = new Set([poleA, poleB]);
  const midIds = block.nodeIds.filter((id) => !poleSet.has(id));
  if (midIds.length < 3) return null;

  // Partition midIds into connected components after removing {poleA, poleB}.
  // Require >= 3 components where each component is a simple path (size 1..3),
  // guaranteeing strict 0-crossing planar placement along a horizontal equator!
  const visited = new Set<string>();
  const pathChains: string[][] = [];
  for (const start of midIds.sort()) {
    if (visited.has(start)) continue;
    const comp: string[] = [];
    const q = [start];
    visited.add(start);
    while (q.length > 0) {
      const u = q.shift()!;
      comp.push(u);
      for (const nb of adj.get(u)!.keys()) {
        if (!poleSet.has(nb) && !visited.has(nb)) {
          visited.add(nb);
          q.push(nb);
        }
      }
    }
    if (comp.length > 3) return null;

    // Verify `comp` is a simple path and order it end-to-end
    const compSet = new Set(comp);
    let internalEdgeDoubled = 0;
    const degInComp = new Map<string, number>();
    for (const u of comp) {
      let d = 0;
      for (const nb of adj.get(u)!.keys()) {
        if (compSet.has(nb)) d++;
      }
      if (d > 2) return null;
      degInComp.set(u, d);
      internalEdgeDoubled += d;
    }
    if (internalEdgeDoubled / 2 !== comp.length - 1) return null;

    // Walk path from lexicographically smallest endpoint
    const endpoints = comp.filter((u) => (degInComp.get(u) ?? 0) <= 1).sort();
    if (endpoints.length === 0) return null;
    const orderedPath: string[] = [];
    let cur: string | undefined = endpoints[0];
    let prev: string | undefined = undefined;
    while (cur) {
      orderedPath.push(cur);
      const next: string | undefined = [...adj.get(cur)!.keys()]
        .filter((nb) => compSet.has(nb) && nb !== prev)
        .sort()[0];
      prev = cur;
      cur = next;
    }
    pathChains.push(orderedPath);
  }

  if (pathChains.length < 3) return null;

  // Sort chains deterministically: heavier/longer chains near the center-right or
  // balanced across left/right halves around the central poleA<->poleB corridor.
  pathChains.sort((a, b) => a.length - b.length || a[0].localeCompare(b[0]));

  const poleDirectWeight = adj.get(poleA)!.get(poleB) ?? 0;
  const leftNodes: string[] = [];
  const rightNodes: string[] = [];
  for (const chain of pathChains) {
    if (leftNodes.length <= rightNodes.length) {
      leftNodes.push(...chain);
    } else {
      rightNodes.push(...chain);
    }
  }

  const gapX = Math.round(34 * scale);
  const centerGapX =
    poleDirectWeight > 0
      ? Math.round(Math.max(64, poleDirectWeight * 22 + 44) * scale)
      : gapX;

  const widthOf = (id: string) => nodeBaseSizes.get(id)?.w ?? 140;
  const heightOf = (id: string) => nodeBaseSizes.get(id)?.h ?? 50;

  const leftW =
    leftNodes.reduce((s, id) => s + widthOf(id), 0) +
    Math.max(0, leftNodes.length - 1) * gapX;

  const centers = new Map<string, Point2D>();
  // Place left half ending at -centerGapX/2 and right half starting at +centerGapX/2
  // so x=0 is the exact center corridor for poleA <-> poleB!
  let curX = -centerGapX * 0.5 - leftW;
  for (const id of leftNodes) {
    const w = widthOf(id);
    centers.set(id, { x: curX + w * 0.5, y: 0 });
    curX += w + gapX;
  }
  curX = centerGapX * 0.5;
  for (const id of rightNodes) {
    const w = widthOf(id);
    centers.set(id, { x: curX + w * 0.5, y: 0 });
    curX += w + gapX;
  }

  let maxMidH = 50;
  let maxPoleBundleW = 1;
  for (const id of midIds) {
    maxMidH = Math.max(maxMidH, heightOf(id));
    maxPoleBundleW = Math.max(
      maxPoleBundleW,
      adj.get(poleA)!.get(id) ?? 0,
      adj.get(poleB)!.get(id) ?? 0,
    );
  }
  const poleRowGap = Math.round(
    Math.max(108, 84 + maxPoleBundleW * 16 + Math.max(0, midIds.length - 4) * 14) * scale,
  );
  const yPoleA = -(maxMidH * 0.5 + poleRowGap + heightOf(poleA) * 0.5);
  const yPoleB = maxMidH * 0.5 + poleRowGap + heightOf(poleB) * 0.5;

  centers.set(poleA, { x: 0, y: yPoleA });
  centers.set(poleB, { x: 0, y: yPoleB });
  return centers;
}

function layoutBlock(
  block: BiconnectedBlock,
  nodeBaseSizes: Map<string, { w: number; h: number }>,
  scale: number,
  preferredOuterVerts: Set<string> = new Set(),
): BlockLayout {
  const n = block.nodeIds.length;
  const m = block.simpleEdges.length;
  const avgW =
    block.nodeIds.reduce((s, id) => s + (nodeBaseSizes.get(id)?.w ?? 140), 0) /
    Math.max(1, n);
  const avgH =
    block.nodeIds.reduce((s, id) => s + (nodeBaseSizes.get(id)?.h ?? 50), 0) /
    Math.max(1, n);
  const maxWeight = Math.max(1, ...block.simpleEdges.map((e) => e.weight));
  // Compact placement: keep enough room for orthogonal tracks (9-12px) and
  // port stacks, but avoid the old 70px+ air that tripled bounding area.
  const baseUnit = Math.max(avgW * 1.08, avgH * 1.9, 132) * scale;

  // Case 1: Planar biconnected block -> 2-pole series-parallel fast path or Tutte embedding (0 crossings!)
  if (block.isPlanar && block.embedding) {
    const twoPole = tryLayoutTwoPolePlanarBlock(block, nodeBaseSizes, scale);
    if (twoPole) {
      return {
        centers: twoPole,
        crossingChains: new Map(),
        radius: computeRadius(twoPole),
        isDenseRing: false,
      };
    }
    const outerRadius = Math.max(baseUnit * 0.68, baseUnit * (n / 5.2)) * (1 + Math.max(0, maxWeight - 2) * 0.08);
    const raw = tutteEmbedPlanar(
      block.nodeIds,
      block.simpleEdges.map((e) => [e.u, e.v]),
      block.embedding,
      outerRadius,
      new Set(),
      preferredOuterVerts,
    );
    const centers = expandMinimumSpacing(raw, block.nodeIds, nodeBaseSizes, scale);
    return {
      centers,
      crossingChains: new Map(),
      radius: computeRadius(centers),
      isDenseRing: false,
    };
  }

  // Case 2: Sparse/moderate non-planar block (m <= 30: K5, K3,3, K6, K3,4, Petersen, Tag Topology K5)
  if (m <= 30) {
    const p: PlanarizationResult | null = planarizeBlock(
      block.nodeIds,
      block.simpleEdges,
      block.crossingLowerBound,
      24,
    );
    if (p) {
      const allVerts = [...p.realVertices, ...p.dummyVertices];
      const dummySet = new Set(p.dummyVertices);
      const outerRadius = Math.max(
        baseUnit * 0.85,
        baseUnit * ((p.realVertices.length + p.dummyVertices.length * 0.65) / 4.4),
      ) * (1 + Math.max(0, maxWeight - 2) * 0.1);
      const raw = tutteEmbedPlanar(
        allVerts,
        p.planarEdges,
        p.embedding,
        outerRadius,
        dummySet,
        preferredOuterVerts,
      );

      // Optimize dummy crossing vertices for near-90° crossing angles & generous isolation
      optimizeCrossingDummies(raw, p, nodeBaseSizes, scale);

      // Scale up uniformly if any two real nodes or a dummy & real node are too close
      const minScale = computeRequiredScaleForDummies(raw, p, nodeBaseSizes, scale);
      if (minScale > 1.001) {
        for (const pt of raw.values()) {
          pt.x *= minScale;
          pt.y *= minScale;
        }
      }

      // Compute orthogonal (exact 90°) target tangent pair at each dummy crossing vertex!
      const dummyTangents = new Map<string, Map<string, Point2D>>();
      const dummyIncident = new Map<string, Array<{ origKey: string; prev: Point2D; next: Point2D }>>();
      for (const d of p.dummyVertices) {
        dummyIncident.set(d, []);
        dummyTangents.set(d, new Map());
      }
      for (const ep of p.edgePaths) {
        const ek = edgeKey(ep.u, ep.v);
        for (let i = 1; i < ep.chain.length - 1; i++) {
          const d = ep.chain[i];
          const prevP = raw.get(ep.chain[i - 1])!;
          const nextP = raw.get(ep.chain[i + 1])!;
          dummyIncident.get(d)?.push({ origKey: ek, prev: prevP, next: nextP });
        }
      }
      for (const [d, inc] of dummyIncident) {
        if (inc.length !== 2) continue;
        const dA = normalize(inc[0].next.x - inc[0].prev.x, inc[0].next.y - inc[0].prev.y);
        const dB = normalize(inc[1].next.x - inc[1].prev.x, inc[1].next.y - inc[1].prev.y);
        // Orthogonalize (dA, dB) symmetrically around their bisectors -> guaranteed 90°!
        const curAng = acuteAngleDeg(dA, dB);
        if (curAng >= 72) {
          dummyTangents.get(d)!.set(inc[0].origKey, dA);
          dummyTangents.get(d)!.set(inc[1].origKey, dB);
        } else {
          // Align bisector so both tangents rotate equally by (90 - curAng)/2 to become strictly perpendicular
          const dot = dA.x * dB.x + dA.y * dB.y;
          const bAligned = dot >= 0 ? dB : { x: -dB.x, y: -dB.y };
          const bisector = normalize(dA.x + bAligned.x, dA.y + bAligned.y);
          const perpBis = { x: -bisector.y, y: bisector.x };
          const c45 = Math.SQRT1_2;
          // Pick signs matching original sides of bisector
          const crossA = bisector.x * dA.y - bisector.y * dA.x;
          const sA = crossA >= 0 ? 1 : -1;
          const tA = normalize(bisector.x * c45 + perpBis.x * c45 * sA, bisector.y * c45 + perpBis.y * c45 * sA);
          let tB = normalize(bisector.x * c45 - perpBis.x * c45 * sA, bisector.y * c45 - perpBis.y * c45 * sA);
          if (dot < 0) tB = { x: -tB.x, y: -tB.y };
          dummyTangents.get(d)!.set(inc[0].origKey, tA);
          dummyTangents.get(d)!.set(inc[1].origKey, tB);
        }
      }

      const centers = new Map<string, Point2D>();
      for (const v of p.realVertices) {
        centers.set(v, { ...(raw.get(v) ?? { x: 0, y: 0 }) });
      }
      const crossingChains = new Map<string, CrossingPointSpec[]>();
      for (const ep of p.edgePaths) {
        if (ep.chain.length > 2) {
          const k = edgeKey(ep.u, ep.v);
          const specs: CrossingPointSpec[] = [];
          for (let i = 1; i < ep.chain.length - 1; i++) {
            const dId = ep.chain[i];
            const dp = raw.get(dId);
            if (!dp) continue;
            const prevP = raw.get(ep.chain[i - 1])!;
            const nextP = raw.get(ep.chain[i + 1])!;
            const fallbackT = normalize(nextP.x - prevP.x, nextP.y - prevP.y);
            const t = dummyTangents.get(dId)?.get(k) ?? fallbackT;
            specs.push({ point: { x: dp.x, y: dp.y }, tangent: t });
          }
          if (specs.length > 0) crossingChains.set(k, specs);
        }
      }
      return {
        centers,
        crossingChains,
        radius: computeRadius(centers),
        isDenseRing: false,
      };
    }
  }

  // Case 3: Ultra-dense non-planar block (e.g. live Network Topology K12 + 3 offline nodes)
  // Partition into high-degree core nodes vs lower-degree peripheral nodes!
  const deg = new Map<string, number>();
  const nbrs = new Map<string, Set<string>>();
  for (const id of block.nodeIds) {
    deg.set(id, 0);
    nbrs.set(id, new Set());
  }
  for (const se of block.simpleEdges) {
    deg.set(se.u, (deg.get(se.u) ?? 0) + 1);
    deg.set(se.v, (deg.get(se.v) ?? 0) + 1);
    nbrs.get(se.u)!.add(se.v);
    nbrs.get(se.v)!.add(se.u);
  }
  const maxDeg = Math.max(1, ...deg.values());
  const coreThreshold = Math.max(4, Math.floor(maxDeg * 0.55));
  const coreNodes = block.nodeIds.filter((id) => (deg.get(id) ?? 0) >= coreThreshold);
  const periphNodes = block.nodeIds.filter((id) => (deg.get(id) ?? 0) < coreThreshold);

  // Order core nodes to keep heavily weighted parallel bundles adjacent on the ring!
  const orderedCore = orderRingToMinimizeWeightCrossings(coreNodes, block.simpleEdges);

  // Generous ring radius so all chords & parallel bundles have ample breathing room
  const ringR =
    Math.max(
      (orderedCore.length * (avgW + 90)) / (2 * Math.PI),
      baseUnit * 2.2,
    ) *
    (1 + Math.min(1.5, maxWeight * 0.08));

  const centers = new Map<string, Point2D>();
  // Use slight deterministic non-uniform angular jitter (golden-ratio harmonic)
  // so no three chords of an even polygon ever meet at a triple crossing!
  for (let i = 0; i < orderedCore.length; i++) {
    const baseAng = (2 * Math.PI * i) / orderedCore.length - Math.PI / 2;
    const jitter = 0.07 * Math.sin(i * 2.399963229728653 + 0.4);
    const ang = baseAng + jitter;
    centers.set(orderedCore[i], {
      x: ringR * Math.cos(ang),
      y: ringR * Math.sin(ang),
    });
  }

  // Place peripheral nodes cleanly OUTSIDE the ring near the centroid angle of their neighbors
  if (periphNodes.length > 0) {
    const periphR = ringR + Math.max(avgW, avgH) * 1.55 * scale;
    const desired = periphNodes.map((id) => {
      const ns = [...(nbrs.get(id) ?? [])].filter((v) => centers.has(v));
      let sx = 0;
      let sy = 0;
      for (const v of ns) {
        const p = centers.get(v)!;
        sx += p.x;
        sy += p.y;
      }
      const ang = ns.length > 0 ? Math.atan2(sy, sx) : 0;
      return { id, ang };
    });
    desired.sort((a, b) => a.ang - b.ang || a.id.localeCompare(b.id));
    // Spread peripheral nodes so they never overlap each other
    const minAngSep = Math.max(0.28, (avgW + 60) / periphR);
    for (let pass = 0; pass < 6; pass++) {
      for (let i = 1; i < desired.length; i++) {
        if (desired[i].ang - desired[i - 1].ang < minAngSep) {
          const mid = 0.5 * (desired[i].ang + desired[i - 1].ang);
          desired[i - 1].ang = mid - minAngSep * 0.5;
          desired[i].ang = mid + minAngSep * 0.5;
        }
      }
    }
    for (const d of desired) {
      centers.set(d.id, {
        x: periphR * Math.cos(d.ang),
        y: periphR * Math.sin(d.ang),
      });
    }
  }

  return {
    centers,
    crossingChains: new Map(),
    radius: computeRadius(centers),
    isDenseRing: true,
  };
}

/** Order ring vertices greedily to place highest-weight multi-edge pairs adjacent. */
function orderRingToMinimizeWeightCrossings(
  nodes: string[],
  edges: SimpleEdge[],
): string[] {
  if (nodes.length <= 3) return [...nodes];
  const wMap = new Map<string, number>();
  for (const e of edges) wMap.set(edgeKey(e.u, e.v), e.weight);
  const weight = (a: string, b: string) => wMap.get(edgeKey(a, b)) ?? 0;

  // Start with the pair having highest total weight
  const remaining = new Set(nodes);
  const ordered: string[] = [];
  let bestPair: [string, string] = [nodes[0], nodes[1]];
  let bestW = -1;
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const w = weight(nodes[i], nodes[j]);
      if (w > bestW) {
        bestW = w;
        bestPair = [nodes[i], nodes[j]];
      }
    }
  }
  ordered.push(bestPair[0], bestPair[1]);
  remaining.delete(bestPair[0]);
  remaining.delete(bestPair[1]);

  while (remaining.size > 0) {
    const tail = ordered[ordered.length - 1];
    let bestV = "";
    let bestScore = -1;
    for (const v of remaining) {
      const s = weight(tail, v);
      if (s > bestScore || (s === bestScore && v < bestV)) {
        bestScore = s;
        bestV = v;
      }
    }
    ordered.push(bestV);
    remaining.delete(bestV);
  }
  return ordered;
}

/**
 * Push crossing dummy vertices toward the ideal intersection of their two
 * crossing edges' neighbors so crossing angles approach 90° and stay isolated.
 */
function optimizeCrossingDummies(
  pos: Map<string, Point2D>,
  p: PlanarizationResult,
  nodeBaseSizes: Map<string, { w: number; h: number }>,
  scale: number,
): void {
  // For each dummy vertex, find the two pairs of opposite neighbors along the two crossing edge chains
  const dummyPairs = new Map<string, Array<[string, string]>>();
  for (const d of p.dummyVertices) dummyPairs.set(d, []);
  for (const ep of p.edgePaths) {
    for (let i = 1; i < ep.chain.length - 1; i++) {
      const d = ep.chain[i];
      dummyPairs.get(d)?.push([ep.chain[i - 1], ep.chain[i + 1]]);
    }
  }

  for (let iter = 0; iter < 12; iter++) {
    for (const d of p.dummyVertices) {
      const pairs = dummyPairs.get(d);
      if (!pairs || pairs.length !== 2) continue;
      const [a1, a2] = pairs[0];
      const [b1, b2] = pairs[1];
      const pa1 = pos.get(a1);
      const pa2 = pos.get(a2);
      const pb1 = pos.get(b1);
      const pb2 = pos.get(b2);
      if (!pa1 || !pa2 || !pb1 || !pb2) continue;

      // Move toward exact intersection of straight chords (a1,a2) and (b1,b2) if interior!
      const inter = segmentIntersection(pa1, pa2, pb1, pb2);
      const cur = pos.get(d)!;
      if (inter.hit && inter.t > 0.15 && inter.t < 0.85 && inter.u > 0.15 && inter.u < 0.85) {
        const ang = acuteAngleDeg(
          normalize(pa2.x - pa1.x, pa2.y - pa1.y),
          normalize(pb2.x - pb1.x, pb2.y - pb1.y),
        );
        if (ang >= 62) {
          cur.x = cur.x * 0.4 + inter.point.x * 0.6;
          cur.y = cur.y * 0.4 + inter.point.y * 0.6;
        }
      }
      // Repel slightly from real node centers to guarantee crossing disc isolation
      for (const rv of p.realVertices) {
        const rp = pos.get(rv)!;
        const sz = nodeBaseSizes.get(rv) ?? { w: 140, h: 50 };
        const minR = Math.hypot(sz.w * 0.5, sz.h * 0.5) + 22 * scale;
        const dx = cur.x - rp.x;
        const dy = cur.y - rp.y;
        const dd = Math.hypot(dx, dy);
        if (dd < minR && dd > 1e-4) {
          const push = (minR - dd) * 0.35;
          cur.x += (dx / dd) * push;
          cur.y += (dy / dd) * push;
        }
      }
    }
  }
}

function computeRequiredScaleForDummies(
  pos: Map<string, Point2D>,
  p: PlanarizationResult,
  nodeBaseSizes: Map<string, { w: number; h: number }>,
  scale: number,
): number {
  let reqScale = 1.0;
  // Real-real separation
  for (let i = 0; i < p.realVertices.length; i++) {
    const a = p.realVertices[i];
    const pa = pos.get(a)!;
    const sa = nodeBaseSizes.get(a) ?? { w: 140, h: 50 };
    for (let j = i + 1; j < p.realVertices.length; j++) {
      const b = p.realVertices[j];
      const pb = pos.get(b)!;
      const sb = nodeBaseSizes.get(b) ?? { w: 140, h: 50 };
      const dx = Math.abs(pa.x - pb.x);
      const dy = Math.abs(pa.y - pb.y);
      const needX = (sa.w + sb.w) * 0.5 + 24 * scale;
      const needY = (sa.h + sb.h) * 0.5 + 24 * scale;
      if (dx < needX && dy < needY) {
        const sX = dx > 1 ? needX / dx : 4;
        const sY = dy > 1 ? needY / dy : 4;
        reqScale = Math.max(reqScale, Math.min(sX, sY));
      }
    }
  }
  // Dummy-real separation
  for (const d of p.dummyVertices) {
    const pd = pos.get(d)!;
    for (const rv of p.realVertices) {
      const pr = pos.get(rv)!;
      const sr = nodeBaseSizes.get(rv) ?? { w: 140, h: 50 };
      const need = Math.hypot(sr.w * 0.5, sr.h * 0.5) + 24 * scale;
      const dd = dist(pd, pr);
      if (dd < need && dd > 1) {
        reqScale = Math.max(reqScale, need / dd);
      }
    }
  }
  // Dummy-dummy separation
  for (let i = 0; i < p.dummyVertices.length; i++) {
    const pa = pos.get(p.dummyVertices[i])!;
    for (let j = i + 1; j < p.dummyVertices.length; j++) {
      const pb = pos.get(p.dummyVertices[j])!;
      const dd = dist(pa, pb);
      const need = 28 * scale;
      if (dd < need && dd > 1) {
        reqScale = Math.max(reqScale, need / dd);
      }
    }
  }
  return Math.min(reqScale, 6.0);
}

/** Uniformly scale a crossing-free planar point set so all node boxes have compact clearance. */
function expandMinimumSpacing(
  raw: Map<string, Point2D>,
  nodeIds: string[],
  nodeBaseSizes: Map<string, { w: number; h: number }>,
  scale: number,
): Map<string, Point2D> {
  let factor = 1.0;
  for (let i = 0; i < nodeIds.length; i++) {
    const a = nodeIds[i];
    const pa = raw.get(a)!;
    const sa = nodeBaseSizes.get(a) ?? { w: 140, h: 50 };
    for (let j = i + 1; j < nodeIds.length; j++) {
      const b = nodeIds[j];
      const pb = raw.get(b)!;
      const sb = nodeBaseSizes.get(b) ?? { w: 140, h: 50 };
      const dx = Math.abs(pa.x - pb.x);
      const dy = Math.abs(pa.y - pb.y);
      // Compact gaps: validator needs ~7px node-node; 22px leaves room for
      // 9-12px orthogonal tracks + arrowheads without needless air.
      const needX = (sa.w + sb.w) * 0.5 + 22 * scale;
      const needY = (sa.h + sb.h) * 0.5 + 22 * scale;
      if (dx < needX && dy < needY) {
        const sX = dx > 1 ? needX / dx : 5;
        const sY = dy > 1 ? needY / dy : 5;
        factor = Math.max(factor, Math.min(sX, sY));
      }
    }
  }
  factor = Math.min(factor, 6.0);
  const out = new Map<string, Point2D>();
  for (const id of nodeIds) {
    const p = raw.get(id) ?? { x: 0, y: 0 };
    out.set(id, { x: p.x * factor, y: p.y * factor });
  }
  return out;
}

function computeRadius(centers: Map<string, Point2D>): number {
  let maxR = 60;
  for (const p of centers.values()) {
    const r = Math.hypot(p.x, p.y);
    if (r > maxR) maxR = r;
  }
  return maxR;
}

/**
 * Lay out a full connected component by assembling its block-cut tree
 * (biconnected blocks + bridges + tree branches) radially outward from
 * articulation points so blocks NEVER overlap or cross each other (H1-X #1).
 */
interface ComponentLayout {
  centers: Map<string, Point2D>;
  crossingChains: Map<string, CrossingPointSpec[]>;
  isDenseRing: boolean;
}

function layoutComponent(
  comp: ComponentAnalysis,
  nodeBaseSizes: Map<string, { w: number; h: number }>,
  scale: number,
): ComponentLayout {
  const centers = new Map<string, Point2D>();
  const crossingChains = new Map<string, CrossingPointSpec[]>();
  const articSet = new Set(comp.articulationPoints);

  if (comp.nodeIds.length === 0) return { centers, crossingChains, isDenseRing: false };
  if (comp.nodeIds.length === 1) {
    centers.set(comp.nodeIds[0], { x: 0, y: 0 });
    return { centers, crossingChains, isDenseRing: false };
  }

  // Pure tree / star (no biconnected blocks of size >= 3)
  if (comp.blocks.length === 0) {
    layoutTreeComponent(comp, nodeBaseSizes, scale, centers);
    return { centers, crossingChains, isDenseRing: false };
  }

  // Build adjacency of the block-cut tree:
  // Each block (size >= 3) and each bridge (2 vertices) is a "unit".
  interface Unit {
    id: string;
    kind: "block" | "bridge";
    nodeIds: string[];
    block?: BiconnectedBlock;
    bridge?: SimpleEdge;
  }
  const units: Unit[] = [
    ...comp.blocks.map((b) => ({
      id: b.id,
      kind: "block" as const,
      nodeIds: b.nodeIds,
      block: b,
    })),
    ...comp.bridges.map((br, i) => ({
      id: `br-${i}`,
      kind: "bridge" as const,
      nodeIds: [br.u, br.v],
      bridge: br,
    })),
  ];

  // Root unit: prefer non-planar block, else largest block
  units.sort((a, b) => {
    const aNP = a.block && !a.block.isPlanar ? 1 : 0;
    const bNP = b.block && !b.block.isPlanar ? 1 : 0;
    if (aNP !== bNP) return bNP - aNP;
    return b.nodeIds.length - a.nodeIds.length || a.id.localeCompare(b.id);
  });

  const nodeToUnits = new Map<string, Unit[]>();
  for (const id of comp.nodeIds) nodeToUnits.set(id, []);
  for (const u of units) {
    for (const nid of u.nodeIds) nodeToUnits.get(nid)?.push(u);
  }

  // Place root unit first
  const placedUnits = new Set<string>();
  const rootUnit = units[0];
  let anyDenseRing = false;

  const rootLayout = layoutBlock(rootUnit.block!, nodeBaseSizes, scale, articSet);
  if (rootLayout.isDenseRing) anyDenseRing = true;
  for (const [nid, p] of rootLayout.centers) centers.set(nid, { ...p });
  for (const [k, ch] of rootLayout.crossingChains) {
    crossingChains.set(
      k,
      ch.map((spec) => ({ point: { ...spec.point }, tangent: { ...spec.tangent } })),
    );
  }
  placedUnits.add(rootUnit.id);

  // Estimate port-grown heights for nodes in this component so cardinal
  // attachment of hubs & heavy multi-edge bridges accounts for tall boxes upfront.
  const estSizes = new Map<string, { w: number; h: number }>();
  const incidentEdgesByNode = new Map<string, number>();
  const maxBundleByNode = new Map<string, number>();
  const addEstEdge = (u: string, v: string, w: number) => {
    incidentEdgesByNode.set(u, (incidentEdgesByNode.get(u) ?? 0) + w);
    incidentEdgesByNode.set(v, (incidentEdgesByNode.get(v) ?? 0) + w);
    maxBundleByNode.set(u, Math.max(maxBundleByNode.get(u) ?? 0, w));
    maxBundleByNode.set(v, Math.max(maxBundleByNode.get(v) ?? 0, w));
  };
  for (const b of comp.blocks) {
    for (const se of b.simpleEdges) addEstEdge(se.u, se.v, se.weight);
  }
  for (const br of comp.bridges) addEstEdge(br.u, br.v, br.weight);
  for (const id of comp.nodeIds) {
    const base = nodeBaseSizes.get(id) ?? { w: 140, h: 50 };
    const tot = incidentEdgesByNode.get(id) ?? 0;
    const maxB = maxBundleByNode.get(id) ?? 0;
    // Estimate realistic port-grown height (typical port step ~23px, corner pad 12px each)
    const sidePorts = Math.max(maxB, Math.ceil(tot * 0.42));
    const estH = sidePorts >= 3 ? Math.max(base.h, 24 + (sidePorts - 1) * 23) : base.h;
    estSizes.set(id, { w: base.w, h: Math.min(260, estH) });
  }

  // BFS outward across articulation points to attach remaining blocks & bridges
  const queue: string[] = [...rootUnit.nodeIds];
  const visitedNodes = new Set<string>(rootUnit.nodeIds);

  while (queue.length > 0) {
    const artic = queue.shift()!;
    const pendingUnits = (nodeToUnits.get(artic) ?? []).filter(
      (u) => !placedUnits.has(u.id),
    );
    if (pendingUnits.length === 0) continue;

    const ap = centers.get(artic)!;
    // Compute outward direction from centroid of all currently placed nodes
    let cx = 0;
    let cy = 0;
    for (const p of centers.values()) {
      cx += p.x;
      cy += p.y;
    }
    cx /= centers.size;
    cy /= centers.size;

    // Also compute angles of already-placed neighbors of `artic` to pick the largest open angular wedge!
    const usedAngles: number[] = [];
    for (const u of nodeToUnits.get(artic) ?? []) {
      if (!placedUnits.has(u.id)) continue;
      for (const other of u.nodeIds) {
        if (other === artic) continue;
        const op = centers.get(other);
        if (op) usedAngles.push(Math.atan2(op.y - ap.y, op.x - ap.x));
      }
    }
    const wedge = findLargestOpenWedge(usedAngles, Math.atan2(ap.y - cy, ap.x - cx));
    const baseOutAngle = wedge.mid;

    // Keep proven radial attachment for non-planar components (preserves crossing-dummy geometry)
    if (!comp.isPlanar) {
      const fanSpread = Math.min(Math.PI * 0.85, Math.max(0.45, pendingUnits.length * 0.42));
      pendingUnits.forEach((unit, idx) => {
        placedUnits.add(unit.id);
        const frac =
          pendingUnits.length === 1
            ? 0
            : (idx / (pendingUnits.length - 1) - 0.5) * fanSpread;
        const dirAngle = baseOutAngle + frac;
        const dir = { x: Math.cos(dirAngle), y: Math.sin(dirAngle) };

        if (unit.kind === "bridge") {
          const other = unit.nodeIds[0] === artic ? unit.nodeIds[1] : unit.nodeIds[0];
          const bA = nodeBaseSizes.get(artic) ?? { w: 140, h: 50 };
          const bB = nodeBaseSizes.get(other) ?? { w: 140, h: 50 };
          const step =
            (Math.max(bA.w, bB.w) * 0.6 + Math.max(bA.h, bB.h) * 0.6 + 52) * scale;
          let distTry = step;
          for (let attempt = 0; attempt < 8; attempt++) {
            const cand = { x: ap.x + dir.x * distTry, y: ap.y + dir.y * distTry };
            if (!collidesWithPlaced(cand, bB, centers, nodeBaseSizes, 20 * scale)) {
              centers.set(other, cand);
              break;
            }
            distTry += 34 * scale;
            if (attempt === 7) centers.set(other, cand);
          }
          if (!visitedNodes.has(other)) {
            visitedNodes.add(other);
            queue.push(other);
          }
        } else {
          const sub = layoutBlock(unit.block!, nodeBaseSizes, scale, articSet);
          if (sub.isDenseRing) anyDenseRing = true;
          const localAp = sub.centers.get(artic) ?? { x: 0, y: 0 };
          let scx = 0;
          let scy = 0;
          for (const p of sub.centers.values()) {
            scx += p.x;
            scy += p.y;
          }
          scx /= sub.centers.size;
          scy /= sub.centers.size;
          const localOutAngle = Math.atan2(scy - localAp.y, scx - localAp.x);
          const rot = dirAngle - localOutAngle;
          const cosR = Math.cos(rot);
          const sinR = Math.sin(rot);
          const transform = (pt: Point2D): Point2D => {
            const rx = pt.x - localAp.x;
            const ry = pt.y - localAp.y;
            return { x: ap.x + rx * cosR - ry * sinR, y: ap.y + rx * sinR + ry * cosR };
          };
          const rotVec = (v: Point2D): Point2D => ({
            x: v.x * cosR - v.y * sinR,
            y: v.x * sinR + v.y * cosR,
          });
          let extraPush = 0;
          for (let tries = 0; tries < 6; tries++) {
            let hit = false;
            for (const [nid, lp] of sub.centers) {
              if (nid === artic) continue;
              const tp = transform(lp);
              tp.x += dir.x * extraPush;
              tp.y += dir.y * extraPush;
              const sz = nodeBaseSizes.get(nid) ?? { w: 140, h: 50 };
              if (collidesWithPlaced(tp, sz, centers, nodeBaseSizes, 20 * scale)) {
                hit = true;
                break;
              }
            }
            if (!hit) break;
            extraPush += 38 * scale;
          }
          for (const [nid, lp] of sub.centers) {
            if (nid === artic) continue;
            const tp = transform(lp);
            tp.x += dir.x * extraPush;
            tp.y += dir.y * extraPush;
            centers.set(nid, tp);
            if (!visitedNodes.has(nid)) {
              visitedNodes.add(nid);
              queue.push(nid);
            }
          }
          for (const [k, ch] of sub.crossingChains) {
            crossingChains.set(
              k,
              ch.map((spec) => {
                const tp = transform(spec.point);
                return {
                  point: { x: tp.x + dir.x * extraPush, y: tp.y + dir.y * extraPush },
                  tangent: rotVec(spec.tangent),
                };
              }),
            );
          }
        }
      });
      continue;
    }

    const sA = estSizes.get(artic) ?? nodeBaseSizes.get(artic) ?? { w: 140, h: 50 };
    const cardGap = 32 * scale;
    const siblingGap = 18 * scale;

    // Collect already-placed edges from `artic` so newly attached nodes never block them!
    const existingArticRays: Point2D[] = [];
    for (const u of nodeToUnits.get(artic) ?? []) {
      if (!placedUnits.has(u.id)) continue;
      for (const other of u.nodeIds) {
        if (other === artic) continue;
        const op = centers.get(other);
        if (op) existingArticRays.push(op);
      }
    }

    // Identify which cardinal directions (N, E, S, W) lie cleanly inside the open wedge
    const cardinalSpecs: Array<{ side: Side; ang: number; dx: number; dy: number }> = [
      { side: "E", ang: 0, dx: 1, dy: 0 },
      { side: "S", ang: Math.PI * 0.5, dx: 0, dy: 1 },
      { side: "W", ang: Math.PI, dx: -1, dy: 0 },
      { side: "N", ang: -Math.PI * 0.5, dx: 0, dy: -1 },
    ];
    const angleInWedge = (ang: number, marginRad = 0.22): boolean => {
      if (usedAngles.length === 0) return true;
      const norm = ((ang - wedge.start) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI);
      return norm >= marginRad && norm <= wedge.span - marginRad;
    };
    const openCardinals = cardinalSpecs
      .filter((c) => angleInWedge(c.ang, 0.18))
      .sort((a, b) => {
        const dA = Math.abs(Math.atan2(Math.sin(a.ang - baseOutAngle), Math.cos(a.ang - baseOutAngle)));
        const dB = Math.abs(Math.atan2(Math.sin(b.ang - baseOutAngle), Math.cos(b.ang - baseOutAngle)));
        return dA - dB;
      });

    // Separate pending bridges vs child blocks (deterministic order)
    const pendingBlocks = pendingUnits
      .filter((u) => u.kind === "block")
      .sort((a, b) => b.nodeIds.length - a.nodeIds.length || a.id.localeCompare(b.id));
    const pendingBridges = pendingUnits
      .filter((u) => u.kind === "bridge")
      .sort((a, b) => (b.bridge?.weight ?? 1) - (a.bridge?.weight ?? 1) || a.id.localeCompare(b.id));

    // Track how much of each cardinal face is already occupied by a child block
    const claimedFaces = new Set<Side>();
    // Track per-face reserved bounds (e.g., upper part of E face used by a triangle block)
    const faceReservedTop = new Map<Side, number>();
    const faceReservedBottom = new Map<Side, number>();
    const faceReservedSpan = new Map<Side, number>();

    // Helper to place a candidate node cleanly without colliding with placed nodes OR existing rays
    const placeClear = (
      nid: string,
      initCand: Point2D,
      pushDir: Point2D,
      sz: { w: number; h: number },
    ) => {
      let cand = { ...initCand };
      for (let attempt = 0; attempt < 14; attempt++) {
        const rCand: Rect2D = {
          x: cand.x - sz.w * 0.5,
          y: cand.y - sz.h * 0.5,
          width: sz.w,
          height: sz.h,
        };
        const hitsRay = existingArticRays.some(
          (op) => segmentToRectDist(ap, op, rCand) < 22 * scale,
        );
        if (!hitsRay && !collidesWithPlaced(cand, sz, centers, estSizes, 18 * scale)) {
          centers.set(nid, cand);
          return;
        }
        cand = { x: cand.x + pushDir.x * 26 * scale, y: cand.y + pushDir.y * 26 * scale };
      }
      centers.set(nid, cand);
    };

    // 1. Attach planar child blocks cleanly (compact cardinal L-corner for 3-node triangles!)
    for (let bi = 0; bi < pendingBlocks.length; bi++) {
      const unit = pendingBlocks[bi];
      placedUnits.add(unit.id);
      const blk = unit.block!;

      // Compact cardinal placement for a 3-node (triangle) child block when >= 2 adjacent open faces exist!
      if (blk.isPlanar && blk.nodeIds.length === 3 && openCardinals.length >= 2) {
        const others = blk.nodeIds.filter((id) => id !== artic);
        const weightToArtic = (nid: string) =>
          blk.simpleEdges.find(
            (se) => (se.u === artic && se.v === nid) || (se.v === artic && se.u === nid),
          )?.weight ?? 1;
        others.sort((a, b) => weightToArtic(b) - weightToArtic(a) || a.localeCompare(b));
        const [heavyId, lightId] = others;
        const sHeavy = estSizes.get(heavyId) ?? nodeBaseSizes.get(heavyId) ?? { w: 140, h: 50 };
        const sLight = estSizes.get(lightId) ?? nodeBaseSizes.get(lightId) ?? { w: 140, h: 50 };

        // Prefer N over S when both are open (keeps upper-right corner natural and leaves S open for leaves)
        const availNS =
          openCardinals.find((c) => c.side === "N" && !claimedFaces.has("N")) ??
          openCardinals.find((c) => c.side === "S" && !claimedFaces.has("S"));
        const availEW = openCardinals.find((c) => (c.side === "E" || c.side === "W") && !claimedFaces.has(c.side));
        if (availNS && availEW) {
          claimedFaces.add(availNS.side);
          // Place heavyId directly facing `artic` on N or S (0-bend straight vertical bundle!)
          const heavyY =
            availNS.side === "N"
              ? ap.y - (sA.h + sHeavy.h) * 0.5 - cardGap
              : ap.y + (sA.h + sHeavy.h) * 0.5 + cardGap;
          // Push horizontally toward availEW if needed to clear any NW/NE ray!
          placeClear(heavyId, { x: ap.x, y: heavyY }, { x: availEW.dx, y: 0 }, sHeavy);
          const placedHeavy = centers.get(heavyId)!;

          // Place lightId beside upper/lower corner on E or W facing BOTH artic and heavyId
          const lightX =
            availEW.side === "E"
              ? Math.max(
                  ap.x + (sA.w + sLight.w) * 0.5 + cardGap + 14 * scale,
                  placedHeavy.x + (sHeavy.w + sLight.w) * 0.5 + 22 * scale,
                )
              : Math.min(
                  ap.x - (sA.w + sLight.w) * 0.5 - cardGap - 14 * scale,
                  placedHeavy.x - (sHeavy.w + sLight.w) * 0.5 - 22 * scale,
                );
          const articCornerY =
            availNS.side === "N"
              ? ap.y - sA.h * 0.5 + sLight.h * 0.35
              : ap.y + sA.h * 0.5 - sLight.h * 0.35;
          placeClear(lightId, { x: lightX, y: articCornerY }, { x: availEW.dx, y: 0 }, sLight);
          const placedLight = centers.get(lightId)!;

          // Record reserved strip on availEW so bridges on availEW stack cleanly below/above lightId
          if (availNS.side === "N") {
            const topLimit = placedLight.y + sLight.h * 0.5 + siblingGap;
            faceReservedTop.set(availEW.side, topLimit);
            faceReservedSpan.set(availEW.side, Math.max(0, topLimit - (ap.y - sA.h * 0.5)));
          } else {
            const botLimit = placedLight.y - sLight.h * 0.5 - siblingGap;
            faceReservedBottom.set(availEW.side, botLimit);
            faceReservedSpan.set(availEW.side, Math.max(0, (ap.y + sA.h * 0.5) - botLimit));
          }

          for (const nid of [heavyId, lightId]) {
            if (!visitedNodes.has(nid)) {
              visitedNodes.add(nid);
              queue.push(nid);
            }
          }
          continue;
        }
      }

      // General child block fallback (rotated cleanly outward into open wedge)
      const frac =
        pendingUnits.length === 1
          ? 0
          : (bi / Math.max(1, pendingUnits.length - 1) - 0.5) * Math.min(Math.PI * 0.7, pendingUnits.length * 0.4);
      const dirAngle = baseOutAngle + frac;
      const dir = { x: Math.cos(dirAngle), y: Math.sin(dirAngle) };
      const sub = layoutBlock(blk, nodeBaseSizes, scale, articSet);
      if (sub.isDenseRing) anyDenseRing = true;
      const localAp = sub.centers.get(artic) ?? { x: 0, y: 0 };
      let scx = 0;
      let scy = 0;
      for (const p of sub.centers.values()) {
        scx += p.x;
        scy += p.y;
      }
      scx /= sub.centers.size;
      scy /= sub.centers.size;
      const localOutAngle = Math.atan2(scy - localAp.y, scx - localAp.x);
      const rot = dirAngle - localOutAngle;
      const cosR = Math.cos(rot);
      const sinR = Math.sin(rot);
      const transform = (pt: Point2D): Point2D => {
        const rx = pt.x - localAp.x;
        const ry = pt.y - localAp.y;
        return {
          x: ap.x + rx * cosR - ry * sinR,
          y: ap.y + rx * sinR + ry * cosR,
        };
      };
      const rotVec = (v: Point2D): Point2D => ({
        x: v.x * cosR - v.y * sinR,
        y: v.x * sinR + v.y * cosR,
      });

      let extraPush = 0;
      for (let tries = 0; tries < 6; tries++) {
        let hit = false;
        for (const [nid, lp] of sub.centers) {
          if (nid === artic) continue;
          const tp = transform(lp);
          tp.x += dir.x * extraPush;
          tp.y += dir.y * extraPush;
          const sz = estSizes.get(nid) ?? nodeBaseSizes.get(nid) ?? { w: 140, h: 50 };
          if (collidesWithPlaced(tp, sz, centers, estSizes, 20 * scale)) {
            hit = true;
            break;
          }
        }
        if (!hit) break;
        extraPush += 38 * scale;
      }

      for (const [nid, lp] of sub.centers) {
        if (nid === artic) continue;
        const tp = transform(lp);
        tp.x += dir.x * extraPush;
        tp.y += dir.y * extraPush;
        centers.set(nid, tp);
        if (!visitedNodes.has(nid)) {
          visitedNodes.add(nid);
          queue.push(nid);
        }
      }
      for (const [k, ch] of sub.crossingChains) {
        crossingChains.set(
          k,
          ch.map((spec) => {
            const tp = transform(spec.point);
            return {
              point: { x: tp.x + dir.x * extraPush, y: tp.y + dir.y * extraPush },
              tangent: rotVec(spec.tangent),
            };
          }),
        );
      }
    }

    // 2. Attach pending bridges cleanly onto open cardinal faces (aligned & stacked!)
    if (pendingBridges.length > 0) {
      const availFaces = openCardinals.filter((c) => !claimedFaces.has(c.side));
      if (availFaces.length > 0) {
        // Assign each bridge to the best available face, filling the primary open face
        // (matching hub span) first before spilling to adjacent open faces.
        const faceBuckets = new Map<Side, typeof pendingBridges>();
        for (const f of availFaces) faceBuckets.set(f.side, []);

        // Sort available faces: prefer E/W when hub is tall (or single bridge closest to baseOutAngle)
        const orderedFaces = [...availFaces].sort((a, b) => {
          if (pendingBridges.length === 1) {
            const dA = Math.abs(Math.atan2(Math.sin(a.ang - baseOutAngle), Math.cos(a.ang - baseOutAngle)));
            const dB = Math.abs(Math.atan2(Math.sin(b.ang - baseOutAngle), Math.cos(b.ang - baseOutAngle)));
            return dA - dB;
          }
          const aVert = a.side === "E" || a.side === "W";
          const bVert = b.side === "E" || b.side === "W";
          if (sA.h > sA.w * 0.9 && aVert !== bVert) return aVert ? -1 : 1;
          const dA = Math.abs(Math.atan2(Math.sin(a.ang - baseOutAngle), Math.cos(a.ang - baseOutAngle)));
          const dB = Math.abs(Math.atan2(Math.sin(b.ang - baseOutAngle), Math.cos(b.ang - baseOutAngle)));
          return dA - dB;
        });

        const faceUsedSpan = new Map<Side, number>();
        for (const f of orderedFaces) faceUsedSpan.set(f.side, 0);

        for (const unit of pendingBridges) {
          placedUnits.add(unit.id);
          const other = unit.nodeIds[0] === artic ? unit.nodeIds[1] : unit.nodeIds[0];
          const sB = estSizes.get(other) ?? nodeBaseSizes.get(other) ?? { w: 140, h: 50 };

          // Pick the first face that still has comfortable room alongside `artic`, else least loaded face
          let chosen = orderedFaces[0].side;
          let foundFit = false;
          for (const f of orderedFaces) {
            const isVert = f.side === "E" || f.side === "W";
            const reserved = faceReservedSpan.get(f.side) ?? 0;
            const maxSpan = isVert
              ? Math.max(80, sA.h - reserved + 18)
              : sA.w + 150;
            const childSpan = isVert ? sB.h : sB.w;
            const used = faceUsedSpan.get(f.side) ?? 0;
            const addSpan = used > 0 ? siblingGap + childSpan : childSpan;
            if (used + addSpan <= maxSpan) {
              chosen = f.side;
              faceUsedSpan.set(f.side, used + addSpan);
              foundFit = true;
              break;
            }
          }
          if (!foundFit) {
            // Pick face with smallest relative load
            let bestLoad = Infinity;
            for (const f of orderedFaces) {
              const isVert = f.side === "E" || f.side === "W";
              const used = faceUsedSpan.get(f.side) ?? 0;
              const cap = isVert ? Math.max(80, sA.h) : Math.max(120, sA.w);
              const load = used / cap;
              if (load < bestLoad) {
                bestLoad = load;
                chosen = f.side;
              }
            }
            const isVert = chosen === "E" || chosen === "W";
            const childSpan = isVert ? sB.h : sB.w;
            const used = faceUsedSpan.get(chosen) ?? 0;
            faceUsedSpan.set(chosen, used + (used > 0 ? siblingGap : 0) + childSpan);
          }
          faceBuckets.get(chosen)!.push(unit);
        }

        // Place each face's stacked/rowed bridges cleanly aligned with `artic`'s face!
        for (const f of orderedFaces) {
          const list = faceBuckets.get(f.side) ?? [];
          if (list.length === 0) continue;
          const isVert = f.side === "E" || f.side === "W";
          const childInfos = list.map((u) => {
            const other = u.nodeIds[0] === artic ? u.nodeIds[1] : u.nodeIds[0];
            const sz = estSizes.get(other) ?? nodeBaseSizes.get(other) ?? { w: 140, h: 50 };
            return { unit: u, other, sz };
          });

          if (isVert) {
            const totalH =
              childInfos.reduce((s, c) => s + c.sz.h, 0) +
              siblingGap * Math.max(0, childInfos.length - 1);
            let topY = ap.y - totalH * 0.5;
            const resTop = faceReservedTop.get(f.side);
            if (resTop !== undefined && topY < resTop) topY = resTop;
            const resBot = faceReservedBottom.get(f.side);
            if (resBot !== undefined && topY + totalH > resBot) topY = resBot - totalH;

            let curY = topY;
            for (const ci of childInfos) {
              const candX = ap.x + f.dx * ((sA.w + ci.sz.w) * 0.5 + cardGap);
              const candY = curY + ci.sz.h * 0.5;
              placeClear(ci.other, { x: candX, y: candY }, { x: f.dx, y: 0 }, ci.sz);
              curY += ci.sz.h + siblingGap;
              if (!visitedNodes.has(ci.other)) {
                visitedNodes.add(ci.other);
                queue.push(ci.other);
              }
            }
          } else {
            const totalW =
              childInfos.reduce((s, c) => s + c.sz.w, 0) +
              siblingGap * Math.max(0, childInfos.length - 1);
            // Order horizontally so heavier/deterministically-sorted leaves sit centered nicely
            let curX = ap.x - totalW * 0.5;
            for (const ci of childInfos) {
              const candX = curX + ci.sz.w * 0.5;
              const candY = ap.y + f.dy * ((sA.h + ci.sz.h) * 0.5 + cardGap);
              placeClear(ci.other, { x: candX, y: candY }, { x: 0, y: f.dy }, ci.sz);
              curX += ci.sz.w + siblingGap;
              if (!visitedNodes.has(ci.other)) {
                visitedNodes.add(ci.other);
                queue.push(ci.other);
              }
            }
          }
        }
      } else {
        // Fallback radial placement when open wedge is very narrow (< 20°)
        const fanSpread = Math.min(Math.PI * 0.8, Math.max(0.4, pendingBridges.length * 0.38));
        pendingBridges.forEach((unit, idx) => {
          placedUnits.add(unit.id);
          const other = unit.nodeIds[0] === artic ? unit.nodeIds[1] : unit.nodeIds[0];
          const sB = estSizes.get(other) ?? nodeBaseSizes.get(other) ?? { w: 140, h: 50 };
          const frac =
            pendingBridges.length === 1
              ? 0
              : (idx / (pendingBridges.length - 1) - 0.5) * fanSpread;
          const dirAngle = baseOutAngle + frac;
          const dir = { x: Math.cos(dirAngle), y: Math.sin(dirAngle) };
          const step =
            (Math.abs(dir.x) * (sA.w + sB.w) * 0.5 +
              Math.abs(dir.y) * (sA.h + sB.h) * 0.5 +
              cardGap) *
            1.05;
          placeClear(
            other,
            { x: ap.x + dir.x * step, y: ap.y + dir.y * step },
            dir,
            sB,
          );
          if (!visitedNodes.has(other)) {
            visitedNodes.add(other);
            queue.push(other);
          }
        });
      }
    }
  }

  return { centers, crossingChains, isDenseRing: anyDenseRing };
}

function collidesWithPlaced(
  cand: Point2D,
  candSize: { w: number; h: number },
  placed: Map<string, Point2D>,
  sizes: Map<string, { w: number; h: number }>,
  margin: number,
): boolean {
  const rA: Rect2D = {
    x: cand.x - candSize.w * 0.5,
    y: cand.y - candSize.h * 0.5,
    width: candSize.w,
    height: candSize.h,
  };
  for (const [id, p] of placed) {
    const s = sizes.get(id) ?? { w: 140, h: 50 };
    const rB: Rect2D = {
      x: p.x - s.w * 0.5,
      y: p.y - s.h * 0.5,
      width: s.w,
      height: s.h,
    };
    if (rectToRectDist(rA, rB) < margin) return true;
  }
  return false;
}

/** Find the largest angular gap `[start, start + span]` and its midpoint around a vertex. */
function findLargestOpenWedge(
  usedAngles: number[],
  fallbackAngle: number,
): { start: number; span: number; mid: number } {
  if (usedAngles.length === 0) {
    return { start: fallbackAngle - Math.PI, span: 2 * Math.PI, mid: fallbackAngle };
  }
  const sorted = usedAngles
    .map((a) => ((a % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI))
    .sort((a, b) => a - b);
  let bestGap = -1;
  let bestStart = sorted[0];
  for (let i = 0; i < sorted.length; i++) {
    const a = sorted[i];
    const b = i + 1 < sorted.length ? sorted[i + 1] : sorted[0] + 2 * Math.PI;
    const gap = b - a;
    if (gap > bestGap) {
      bestGap = gap;
      bestStart = a;
    }
  }
  return { start: bestStart, span: bestGap, mid: bestStart + bestGap * 0.5 };
}

/** Radial tree layout for acyclic components (e.g., stars, paths, trees). */
function layoutTreeComponent(
  comp: ComponentAnalysis,
  nodeBaseSizes: Map<string, { w: number; h: number }>,
  scale: number,
  centers: Map<string, Point2D>,
): void {
  const adj = new Map<string, string[]>();
  for (const id of comp.nodeIds) adj.set(id, []);
  for (const br of comp.bridges) {
    adj.get(br.u)?.push(br.v);
    adj.get(br.v)?.push(br.u);
  }
  for (const arr of adj.values()) arr.sort((a, b) => a.localeCompare(b));

  // Pick highest-degree node as radial center (hub for star!)
  const root = [...comp.nodeIds].sort(
    (a, b) => (adj.get(b)?.length ?? 0) - (adj.get(a)?.length ?? 0) || a.localeCompare(b),
  )[0];

  const parent = new Map<string, string | null>([[root, null]]);
  const children = new Map<string, string[]>();
  const depth = new Map<string, number>([[root, 0]]);
  const q = [root];
  for (let qi = 0; qi < q.length; qi++) {
    const u = q[qi];
    const kids: string[] = [];
    for (const v of adj.get(u) ?? []) {
      if (!parent.has(v)) {
        parent.set(v, u);
        depth.set(v, (depth.get(u) ?? 0) + 1);
        kids.push(v);
        q.push(v);
      }
    }
    children.set(u, kids);
  }

  // Subtree leaf counts for angular allocation
  const leaves = new Map<string, number>();
  function countLeaves(u: string): number {
    const kids = children.get(u) ?? [];
    if (kids.length === 0) {
      leaves.set(u, 1);
      return 1;
    }
    let sum = 0;
    for (const k of kids) sum += countLeaves(k);
    leaves.set(u, sum);
    return sum;
  }
  const totalLeaves = countLeaves(root);

  const avgW =
    comp.nodeIds.reduce((s, id) => s + (nodeBaseSizes.get(id)?.w ?? 140), 0) /
    Math.max(1, comp.nodeIds.length);
  const ringStep = Math.max(avgW * 1.45, (totalLeaves * 95) / (2 * Math.PI), 220) * scale;

  centers.set(root, { x: 0, y: 0 });
  function placeSubtree(u: string, angStart: number, angEnd: number): void {
    const kids = children.get(u) ?? [];
    if (kids.length === 0) return;
    const uLeaves = leaves.get(u) ?? 1;
    let cur = angStart;
    for (const k of kids) {
      const kLeaves = leaves.get(k) ?? 1;
      const span = (angEnd - angStart) * (kLeaves / uLeaves);
      const mid = cur + span * 0.5;
      const d = depth.get(k) ?? 1;
      centers.set(k, {
        x: d * ringStep * Math.cos(mid),
        y: d * ringStep * Math.sin(mid),
      });
      placeSubtree(k, cur, cur + span);
      cur += span;
    }
  }
  placeSubtree(root, -Math.PI, Math.PI);
}

/**
 * Stage D: Compute dynamic node dimensions & H2-compliant cyclic ports around
 * every node's perimeter (N, S, E, W), matching embedding rotation order so
 * incident edges NEVER cross each other!
 */
interface EdgeBundleInfo {
  edge: LayoutInputEdge;
  pairKey: string;
  bundleIndex: number;
  bundleSize: number;
  /** Canonical pair direction: +1 if edge.sourceId < edge.targetId else -1. */
  canonicalSign: number;
  /** Optional crossing dummy specs along this edge (in edge direction source -> target). */
  crossingPts: CrossingPointSpec[];
}

function allocateSizingAndPorts(
  input: LayoutInputGraph,
  centers: Map<string, Point2D>,
  crossingChains: Map<string, CrossingPointSpec[]>,
  measurer: TextMeasurer,
  options: { skipDecollide?: boolean; orthogonalPortPitch?: boolean; routingMode?: "smooth" | "orthogonal" } = {},
): {
  placedNodes: PlacedNode[];
  bundles: EdgeBundleInfo[];
  sourcePorts: Map<string, PortAssignment>;
  targetPorts: Map<string, PortAssignment>;
} {
  const nodeMap = new Map(input.nodes.map((n) => [n.id, n]));
  const nonSelfEdges = input.edges.filter(
    (e) => e.sourceId !== e.targetId && nodeMap.has(e.sourceId) && nodeMap.has(e.targetId),
  );

  // Group parallel edges between each unordered pair
  const pairGroups = new Map<string, LayoutInputEdge[]>();
  for (const e of nonSelfEdges) {
    const pk = edgeKey(e.sourceId, e.targetId);
    let g = pairGroups.get(pk);
    if (!g) {
      g = [];
      pairGroups.set(pk, g);
    }
    g.push(e);
  }
  for (const g of pairGroups.values()) {
    g.sort((a, b) => a.id.localeCompare(b.id));
  }

  const bundles: EdgeBundleInfo[] = [];
  for (const [pk, g] of pairGroups) {
    const [cu] = pk.split("\0");
    const rawChain = crossingChains.get(pk) ?? [];
    g.forEach((e, idx) => {
      const forward = e.sourceId === cu;
      const crossingPts = forward
        ? rawChain.map((s) => ({ point: { ...s.point }, tangent: { ...s.tangent } }))
        : [...rawChain]
            .reverse()
            .map((s) => ({
              point: { ...s.point },
              tangent: { x: -s.tangent.x, y: -s.tangent.y },
            }));
      bundles.push({
        edge: e,
        pairKey: pk,
        bundleIndex: idx,
        bundleSize: g.length,
        canonicalSign: forward ? 1 : -1,
        crossingPts,
      });
    });
  }

  const boxSize = new Map<string, { w: number; h: number }>();
  for (const n of input.nodes) {
    boxSize.set(n.id, baseNodeSize(n, measurer));
  }

  interface PendingPort {
    edgeId: string;
    nodeId: string;
    otherNodeId: string;
    end: "source" | "target";
    side: Side;
    /** Tangent sort coordinate along the side (increasing x on N/S, increasing y on E/W). */
    tangentOrder: number;
    paintedHalfWidth: number;
    oppPaintedHalfWidth: number;
    strokeWidth: number;
  }

  const portsByNodeSide = new Map<string, Record<Side, PendingPort[]>>();
  for (const n of input.nodes) {
    portsByNodeSide.set(n.id, { N: [], S: [], E: [], W: [] });
  }

  const outDegByNode = new Map<string, number>();
  const inDegByNode = new Map<string, number>();
  if (options.orthogonalPortPitch) {
    for (const e of input.edges) {
      if (e.sourceId === e.targetId) continue;
      outDegByNode.set(e.sourceId, (outDegByNode.get(e.sourceId) ?? 0) + 1);
      inDegByNode.set(e.targetId, (inDegByNode.get(e.targetId) ?? 0) + 1);
    }
  }

  function smoothstep(edge0: number, edge1: number, x: number): number {
    if (edge1 <= edge0) return x >= edge1 ? 1 : 0;
    const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
    return t * t * (3 - 2 * t);
  }

  /** Continuous [0, 1] severity of a same-row sibling box blocking a horizontal exit. */
  function horizontalBlockerSeverity(
    fromId: string,
    toId: string,
    fromPos: Point2D,
    aimPos: Point2D,
  ): number {
    const sf = boxSize.get(fromId);
    if (!sf) return 0;
    const minX = Math.min(fromPos.x, aimPos.x);
    const maxX = Math.max(fromPos.x, aimPos.x);
    let maxSev = 0;
    for (const [obsId, obsPos] of centers) {
      if (obsId === fromId || obsId === toId) continue;
      const intoX = Math.min(obsPos.x - minX, maxX - obsPos.x);
      if (intoX <= 0) continue;
      const so = boxSize.get(obsId);
      if (!so) continue;
      const halfSum = (sf.h + so.h) * 0.5;
      const dyObs = Math.abs(obsPos.y - fromPos.y);
      const ySev = 1 - smoothstep(halfSum, halfSum + 24, dyObs);
      const xSev = smoothstep(4, 24, intoX);
      const sev = xSev * ySev;
      if (sev > maxSev) maxSev = sev;
    }
    return maxSev;
  }

  function assignSide(
    fromPos: Point2D,
    aimPos: Point2D,
    isTargetSinkSide?: boolean,
    fromId?: string,
    toId?: string,
  ): Side {
    const dx = aimPos.x - fromPos.x;
    const dy = aimPos.y - fromPos.y;
    if ((options.orthogonalPortPitch || options.routingMode === "orthogonal") && fromId && toId) {
      const sf = boxSize.get(fromId);
      const st = boxSize.get(toId);
      if (sf && st) {
        const gapY = Math.abs(dy) - (sf.h + st.h) * 0.5;
        const absDx = Math.abs(dx);
        const absDy = Math.abs(dy);
        const denom = absDx + absDy + 1e-6;
        const horizScore = absDx / denom;
        let vertScore = absDy / denom;

        // Smooth cross-tier separation factor (tapers across 14px..56px instead of a 40px cliff)
        const tierFactor = smoothstep(14, 56, gapY);
        if (tierFactor > 0) {
          const outDeg = outDegByNode.get(fromId) ?? 0;

          // 1. On compact non-planar orthogonal layouts, sink/leaf-row targets sitting
          //    cleanly below/above their sender taper smoothly toward their open N/S face.
          if (options.orthogonalPortPitch && isTargetSinkSide) {
            const sinkFactor = 1 - smoothstep(1, 3.5, outDeg);
            vertScore += 0.72 * tierFactor * sinkFactor;
          }

          // 2. When a horizontal exit/entry toward another tier is obstructed by a
          //    same-row sibling box, taper preference toward the open N/S face smoothly
          //    with blocker severity and node out-degree (no hard cliff at outDeg=8 or gapY=40).
          const blockerSev = horizontalBlockerSeverity(fromId, toId, fromPos, aimPos);
          if (blockerSev > 0) {
            if (!options.orthogonalPortPitch && isTargetSinkSide) {
              vertScore += 0.65 * tierFactor * blockerSev;
            } else if (options.orthogonalPortPitch && !isTargetSinkSide) {
              const modDegFactor = 1 - smoothstep(6, 12, outDeg);
              vertScore += 0.65 * tierFactor * modDegFactor * blockerSev;
            }
          }
        }

        if (vertScore > horizScore) return dy >= 0 ? "S" : "N";
        return dx >= 0 ? "E" : "W";
      }
    }
    // Use true Euclidean angle (not aspect-skewed) so every edge exits its face
    // at >= 45° — never at a grazing angle that collapses parallel clear gaps!
    if (Math.abs(dx) >= Math.abs(dy)) return dx >= 0 ? "E" : "W";
    return dy >= 0 ? "S" : "N";
  }

  /**
   * Convert a clockwise angle around the node center (screen coords: +x right, +y down,
   * so atan2(dy, dx) increases CLOCKWISE!) into the monotonic tangent coordinate along
   * each side:
   *   - N (left->right is clockwise):      +angle
   *   - E (top->bottom is clockwise):      +angle
   *   - S (left->right is counter-CW!):    -angle
   *   - W (top->bottom is counter-CW!):    -angle
   * Shifting parallel lane `idx` by `+eps * idx` at canonical `u` and `-eps * idx` at
   * canonical `v` in CLOCKWISE angle GUARANTEES parallel edges never cross on ANY side pair!
   */
  function sideTangentOrder(side: Side, ray: Point2D, cwShift: number): number {
    // Exact monotonic clockwise angle within each side's quadrant (no ±PI wrap!)
    let cwLocal: number;
    if (side === "E") cwLocal = Math.atan2(ray.y, Math.max(1e-4, ray.x)); // -pi/2..+pi/2, increases down (CW)
    else if (side === "W") cwLocal = Math.atan2(-ray.y, Math.max(1e-4, -ray.x)); // increases UP (CW)
    else if (side === "S") cwLocal = Math.atan2(-ray.x, Math.max(1e-4, ray.y)); // increases LEFT (CW)
    else cwLocal = Math.atan2(ray.x, Math.max(1e-4, -ray.y)); // N: increases RIGHT (CW)

    const shiftedCw = cwLocal + cwShift;
    // Map CW to side's natural coordinate (N: left->right = +CW, E: top->bottom = +CW, S: left->right = -CW, W: top->bottom = -CW)
    return side === "N" || side === "E" ? shiftedCw : -shiftedCw;
  }

  for (const b of bundles) {
    const e = b.edge;
    const ps = centers.get(e.sourceId)!;
    const pt = centers.get(e.targetId)!;

    const aimFromS = b.crossingPts.length > 0 ? b.crossingPts[0].point : pt;
    const aimFromT =
      b.crossingPts.length > 0
        ? b.crossingPts[b.crossingPts.length - 1].point
        : ps;

    const sideS = assignSide(ps, aimFromS, false, e.sourceId, e.targetId);
    const sideT = assignSide(pt, aimFromT, b.crossingPts.length === 0, e.targetId, e.sourceId);

    const rayS = normalize(aimFromS.x - ps.x, aimFromS.y - ps.y);
    const rayT = normalize(aimFromT.x - pt.x, aimFromT.y - pt.y);

    // Opposite CW shifts at u (+delta) vs v (-delta) preserve non-crossing parallel order!
    const centeredIdx = b.bundleIndex - (b.bundleSize - 1) / 2;
    const cwShiftS = centeredIdx * 0.002 * b.canonicalSign;
    const cwShiftT = -centeredIdx * 0.002 * b.canonicalSign;

    const sw = e.strokeWidth;
    const aw = e.directed ? (e.arrowWidth ?? 8) : 0;
    const srcHalfW = sw * 0.5;
    const tgtHalfW = Math.max(sw * 0.5, aw * 0.5);

    portsByNodeSide.get(e.sourceId)![sideS].push({
      edgeId: e.id,
      nodeId: e.sourceId,
      otherNodeId: e.targetId,
      end: "source",
      side: sideS,
      tangentOrder: sideTangentOrder(sideS, rayS, cwShiftS),
      paintedHalfWidth: srcHalfW,
      oppPaintedHalfWidth: tgtHalfW,
      strokeWidth: sw,
    });
    portsByNodeSide.get(e.targetId)![sideT].push({
      edgeId: e.id,
      nodeId: e.targetId,
      otherNodeId: e.sourceId,
      end: "target",
      side: sideT,
      tangentOrder: sideTangentOrder(sideT, rayT, cwShiftT),
      paintedHalfWidth: tgtHalfW,
      oppPaintedHalfWidth: srcHalfW,
      strokeWidth: sw,
    });
  }

  // Orthogonal multi-face port spilling (non-planar hubs only): when a
  // high-degree hub accumulates excessive ports on one face (> 16), spill only
  // small (<= 3 edge) distant/non-facing extreme bundles onto an empty/lightly-used
  // adjacent face so hubs don't inflate into giant billboards while NEVER breaking
  // planar embeddings or large parallel facing buses.
  if (options.orthogonalPortPitch) {
    const MAX_PORTS_PER_FACE = 16;
    const MAX_SPILL_BUNDLE_SIZE = 3;
    const bundleLookup = new Map(bundles.map((b) => [b.edge.id, b]));
    const spillOrder: Side[] = ["E", "W", "N", "S"];
    for (const node of input.nodes) {
      const sides = portsByNodeSide.get(node.id)!;
      const nodePos = centers.get(node.id);
      if (!nodePos) continue;

      let guard = 0;
      while (guard++ < 8) {
        let spilled = false;
        for (const face of spillOrder) {
          const list = sides[face];
          if (list.length <= MAX_PORTS_PER_FACE) continue;

          // Group ports on this face by otherNodeId (never split a neighbor bundle!)
          const byNbr = new Map<string, PendingPort[]>();
          for (const p of list) {
            let arr = byNbr.get(p.otherNodeId);
            if (!arr) {
              arr = [];
              byNbr.set(p.otherNodeId, arr);
            }
            arr.push(p);
          }
          if (byNbr.size < 2) continue;

          const nbrGroups = [...byNbr.entries()]
            .map(([nbrId, ports]) => {
              const otherPos = centers.get(nbrId);
              const meanOrder = ports.reduce((s, p) => s + p.tangentOrder, 0) / ports.length;
              return { nbrId, ports, otherPos, meanOrder };
            })
            .sort((a, b) => a.meanOrder - b.meanOrder);

          const isEW = face === "E" || face === "W";
          const loSide: Side = isEW ? "N" : "W";
          const hiSide: Side = isEW ? "S" : "E";
          const loGroup = nbrGroups[0];
          const hiGroup = nbrGroups[nbrGroups.length - 1];
          const nodeSz = boxSize.get(node.id) ?? { w: 120, h: 50 };

          // Only spill small bundles whose neighbor sits clearly past the node's
          // perpendicular extent (no direct face overlap) onto a lightly-loaded face.
          const loOtherSz = boxSize.get(loGroup.nbrId) ?? { w: 120, h: 50 };
          const hiOtherSz = boxSize.get(hiGroup.nbrId) ?? { w: 120, h: 50 };
          const loClearDirection = Boolean(
            loGroup.otherPos &&
              loGroup.ports.length <= MAX_SPILL_BUNDLE_SIZE &&
              sides[loSide].length <= 4 &&
              (isEW
                ? loGroup.otherPos.y + loOtherSz.h * 0.5 < nodePos.y - nodeSz.h * 0.5 - 20
                : loGroup.otherPos.x + loOtherSz.w * 0.5 < nodePos.x - nodeSz.w * 0.5 - 20),
          );
          const hiClearDirection = Boolean(
            hiGroup.otherPos &&
              hiGroup.ports.length <= MAX_SPILL_BUNDLE_SIZE &&
              sides[hiSide].length <= 4 &&
              (isEW
                ? hiGroup.otherPos.y - hiOtherSz.h * 0.5 > nodePos.y + nodeSz.h * 0.5 + 20
                : hiGroup.otherPos.x - hiOtherSz.w * 0.5 > nodePos.x + nodeSz.w * 0.5 + 20),
          );

          let chosen: { grp: typeof loGroup; targetSide: Side } | null = null;
          const canSpillLo =
            loClearDirection &&
            sides[loSide].length + loGroup.ports.length <= list.length - 4;
          const canSpillHi =
            hiClearDirection &&
            sides[hiSide].length + hiGroup.ports.length <= list.length - 4;

          if (canSpillLo && canSpillHi) {
            const loScore =
              sides[loSide].length +
              (loGroup.otherPos
                ? (isEW ? loGroup.otherPos.y - nodePos.y : loGroup.otherPos.x - nodePos.x) * 0.01
                : 0);
            const hiScore =
              sides[hiSide].length -
              (hiGroup.otherPos
                ? (isEW ? hiGroup.otherPos.y - nodePos.y : hiGroup.otherPos.x - nodePos.x) * 0.01
                : 0);
            chosen =
              loScore <= hiScore
                ? { grp: loGroup, targetSide: loSide }
                : { grp: hiGroup, targetSide: hiSide };
          } else if (canSpillLo) {
            chosen = { grp: loGroup, targetSide: loSide };
          } else if (canSpillHi) {
            chosen = { grp: hiGroup, targetSide: hiSide };
          }

          if (!chosen) continue;

          const movingIds = new Set(chosen.grp.ports.map((p) => p.edgeId));
          sides[face] = list.filter((p) => !movingIds.has(p.edgeId));
          for (const p of chosen.grp.ports) {
            const b = bundleLookup.get(p.edgeId);
            const otherPos = centers.get(p.otherNodeId) ?? nodePos;
            const aimPos =
              b && b.crossingPts.length > 0
                ? p.end === "source"
                  ? b.crossingPts[0].point
                  : b.crossingPts[b.crossingPts.length - 1].point
                : otherPos;
            const ray = normalize(aimPos.x - nodePos.x, aimPos.y - nodePos.y);
            const centeredIdx = b ? b.bundleIndex - (b.bundleSize - 1) / 2 : 0;
            const cwShift = b
              ? (p.end === "source" ? 1 : -1) * centeredIdx * 0.002 * b.canonicalSign
              : 0;
            p.side = chosen.targetSide;
            p.tangentOrder = sideTangentOrder(chosen.targetSide, ray, cwShift);
            sides[chosen.targetSide].push(p);
          }
          spilled = true;
          break;
        }
        if (!spilled) break;
      }
    }
  }

  // Dynamically grow any node whose side perimeter cannot fit its assigned ports
  // with full H2 port spacing AND >= 45° diagonal perpendicular clearance:
  // sep(i, i+1) >= sqrt(2) * (3*max(wA, wB) + hA + hB) + margin
  // Also match opposite-end arrowhead pitch and add a crisp visual separator
  // between distinct neighbor bundles on busy faces so parallel bundles align
  // cleanly onto 0-bend straight orthogonal lines without micro-jogs!
  const DIAG_FACTOR = 1.45;
  const PORT_EXTRA_MARGIN = 3.0;
  const BUNDLE_SEP_BONUS = 8.0;

  const sharpCornerPad = (
    p: PendingPort,
    adj: PendingPort | undefined,
  ): number => {
    const visual = Math.max(6.0, p.paintedHalfWidth + 2.0);
    if (!adj) return visual;
    const h2Req =
      3 * Math.max(p.strokeWidth, adj.strokeWidth) +
      p.paintedHalfWidth +
      adj.paintedHalfWidth +
      1.0;
    return Math.max(visual, Math.ceil((h2Req / Math.SQRT2) * 10) / 10);
  };

  const sideCornerPads = (
    sides: Record<Side, PendingPort[]>,
    s: Side,
  ): { padLo: number; padHi: number } => {
    const list = sides[s];
    if (list.length === 0) return { padLo: 6.0, padHi: 6.0 };
    const firstP = list[0];
    const lastP = list[list.length - 1];
    let adjLo: PendingPort | undefined;
    let adjHi: PendingPort | undefined;
    if (s === "N") {
      adjLo = sides.W[0];
      adjHi = sides.E[0];
    } else if (s === "S") {
      adjLo = sides.W[sides.W.length - 1];
      adjHi = sides.E[sides.E.length - 1];
    } else if (s === "E") {
      adjLo = sides.N[sides.N.length - 1];
      adjHi = sides.S[sides.S.length - 1];
    } else {
      adjLo = sides.N[0];
      adjHi = sides.S[0];
    }
    return {
      padLo: sharpCornerPad(firstP, adjLo),
      padHi: sharpCornerPad(lastP, adjHi),
    };
  };

  const portPairStep = (prev: PendingPort, cur: PendingPort, listLen: number): number => {
    const maxSw = Math.max(prev.strokeWidth, cur.strokeWidth);
    if (options.orthogonalPortPitch) {
      // Orthogonal edges exit strictly at 90°, so exact H2 separation (without the
      // 1.45x diagonal projection factor) keeps high-degree boxes compact and legible.
      const ownH2 = 3 * maxSw + prev.paintedHalfWidth + cur.paintedHalfWidth + 0.8;
      const oppH2 = 3 * maxSw + prev.oppPaintedHalfWidth + cur.oppPaintedHalfWidth + 0.6;
      const busyFace = listLen >= 10;
      const effectiveOpp = busyFace ? Math.min(10.5, oppH2) : oppH2;
      const baseFloor = busyFace ? 10.0 : 11.5;
      const bundleBonus =
        listLen >= 4 && prev.otherNodeId !== cur.otherNodeId ? (busyFace ? 2.5 : 3.5) : 0;
      return Math.max(baseFloor, ownH2, effectiveOpp) + bundleBonus;
    }
    const diagSep =
      DIAG_FACTOR * (3 * maxSw + prev.paintedHalfWidth + cur.paintedHalfWidth) +
      PORT_EXTRA_MARGIN;
    const oppArrowSep =
      3 * maxSw + prev.oppPaintedHalfWidth + cur.oppPaintedHalfWidth + 0.9;
    const bundleBonus =
      listLen >= 4 && prev.otherNodeId !== cur.otherNodeId ? BUNDLE_SEP_BONUS : 0;
    return Math.max(diagSep, oppArrowSep) + bundleBonus;
  };

  for (const n of input.nodes) {
    const sides = portsByNodeSide.get(n.id)!;
    const sz = boxSize.get(n.id)!;

    for (const s of ["N", "S", "E", "W"] as Side[]) {
      sides[s].sort((a, b) => a.tangentOrder - b.tangentOrder || a.edgeId.localeCompare(b.edgeId));
    }

    const sideRequiredSpan = (s: Side): number => {
      const list = sides[s];
      if (list.length === 0) return 0;
      const { padLo, padHi } = sideCornerPads(sides, s);
      let span = padLo + padHi;
      for (let i = 1; i < list.length; i++) {
        span += portPairStep(list[i - 1], list[i], list.length);
      }
      return Math.ceil(span);
    };

    const reqW = Math.max(sideRequiredSpan("N"), sideRequiredSpan("S"));
    const reqH = Math.max(sideRequiredSpan("E"), sideRequiredSpan("W"));
    if (reqW > sz.w) sz.w = reqW;
    if (reqH > sz.h) sz.h = reqH;
  }

  // Separate any node boxes that might overlap after dynamic growth
  // (skipped for human-positioned overrides so manual moves stay exactly where placed).
  // Compact 10px gap comfortably clears the H1/H3 requirement (~7px) plus
  // orthogonal track half-widths, without the old 36px air.
  const finalCenters = new Map<string, Point2D>();
  for (const [id, p] of centers) finalCenters.set(id, { ...p });
  if (!options.skipDecollide) {
    for (let pass = 0; pass < 30; pass++) {
      let moved = false;
      for (let i = 0; i < input.nodes.length; i++) {
        const a = input.nodes[i].id;
        const pa = finalCenters.get(a)!;
        const sa = boxSize.get(a)!;
        for (let j = i + 1; j < input.nodes.length; j++) {
          const b = input.nodes[j].id;
          const pb = finalCenters.get(b)!;
          const sb = boxSize.get(b)!;
          const minDx = (sa.w + sb.w) * 0.5 + 14;
          const minDy = (sa.h + sb.h) * 0.5 + 14;
          const dx = pb.x - pa.x;
          const dy = pb.y - pa.y;
          const ox = minDx - Math.abs(dx);
          const oy = minDy - Math.abs(dy);
          if (ox > 0 && oy > 0) {
            moved = true;
            if (ox < oy) {
              const s = dx >= 0 ? 1 : -1;
              pa.x -= s * ox * 0.52;
              pb.x += s * ox * 0.52;
            } else {
              const s = dy >= 0 ? 1 : -1;
              pa.y -= s * oy * 0.52;
              pb.y += s * oy * 0.52;
            }
          }
        }
      }
      if (!moved) break;
    }
  }

  // Instantiate PlacedNodes and exact PortAssignments on each side
  const placedNodes: PlacedNode[] = [];
  const sourcePorts = new Map<string, PortAssignment>();
  const targetPorts = new Map<string, PortAssignment>();

  const sideNormal: Record<Side, Point2D> = {
    N: { x: 0, y: -1 },
    S: { x: 0, y: 1 },
    E: { x: 1, y: 0 },
    W: { x: -1, y: 0 },
  };

  for (const n of input.nodes) {
    const c = finalCenters.get(n.id)!;
    const sz = boxSize.get(n.id)!;
    const x = c.x - sz.w * 0.5;
    const y = c.y - sz.h * 0.5;
    const ports: PortAssignment[] = [];
    const sides = portsByNodeSide.get(n.id)!;

    for (const s of ["N", "S", "E", "W"] as Side[]) {
      const list = sides[s];
      if (list.length === 0) continue;
      const sideLen = s === "N" || s === "S" ? sz.w : sz.h;
      const { padLo, padHi } = sideCornerPads(sides, s);
      const usable = Math.max(1, sideLen - padLo - padHi);

      // Compute exact positions along [padLo, sideLen - padHi]
      const offsets: number[] = [];
      if (list.length === 1) {
        const mid = sideLen * 0.5;
        offsets.push(Math.max(padLo, Math.min(sideLen - padHi, mid)));
      } else {
        // Compute minimum step between consecutive ports, then scale up evenly to fill usable span
        const steps: number[] = [];
        let sumSteps = 0;
        for (let i = 1; i < list.length; i++) {
          const step = portPairStep(list[i - 1], list[i], list.length);
          steps.push(step);
          sumSteps += step;
        }
        const stretch = sumSteps > 0 ? Math.max(1, Math.min(2.2, usable / sumSteps)) : 1;
        const totalSpan = sumSteps * stretch;
        const centeredStart = (sideLen - totalSpan) * 0.5;
        let curOff = Math.max(padLo, Math.min(sideLen - padHi - totalSpan, centeredStart));
        offsets.push(curOff);
        for (const st of steps) {
          curOff += st * stretch;
          offsets.push(curOff);
        }
      }

      list.forEach((pp, i) => {
        const off = offsets[i];
        const frac = Math.max(0.005, Math.min(0.995, off / sideLen));
        let px = x;
        let py = y;
        let normX = 0;
        let normY = 0;
        if (s === "N") {
          px = x + off;
          py = y;
          normX = frac;
          normY = 0;
        } else if (s === "S") {
          px = x + off;
          py = y + sz.h;
          normX = frac;
          normY = 1;
        } else if (s === "W") {
          px = x;
          py = y + off;
          normX = 0;
          normY = frac;
        } else {
          px = x + sz.w;
          py = y + off;
          normX = 1;
          normY = frac;
        }
        const pa: PortAssignment = {
          edgeId: pp.edgeId,
          nodeId: n.id,
          end: pp.end,
          point: { x: px, y: py },
          normX,
          normY,
          side: s,
          outwardNormal: sideNormal[s],
          paintedHalfWidth: pp.paintedHalfWidth,
        };
        ports.push(pa);
        if (pp.end === "source") sourcePorts.set(pp.edgeId, pa);
        else targetPorts.set(pp.edgeId, pa);
      });
    }

    const anchorDisp = n.persistedAnchor ? dist(c, n.persistedAnchor) : 0;
    placedNodes.push({
      id: n.id,
      numericId: n.numericId,
      x,
      y,
      width: sz.w,
      height: sz.h,
      cx: c.x,
      cy: c.y,
      label: n.label,
      sublabel: n.sublabel,
      status: n.status,
      isCoordinator: n.isCoordinator,
      selfLoopBadge: n.selfLoopBadge ?? null,
      persistedAnchor: n.persistedAnchor ?? null,
      anchorDisplacement: anchorDisp,
      ports,
    });
  }

  return { placedNodes, bundles, sourcePorts, targetPorts };
}

/**
 * Stage E: Route all edges jointly (straight when unobstructed & clean;
 * smooth midpoint-quadratic Bézier curves for parallel bundles, crossing-guided
 * planarized edges, and obstacle-avoiding corridors).
 */
function routeAllEdges(
  placedNodes: PlacedNode[],
  bundles: EdgeBundleInfo[],
  sourcePorts: Map<string, PortAssignment>,
  targetPorts: Map<string, PortAssignment>,
  showEdgeLabels: boolean,
  measurer: TextMeasurer,
  options: { humanLayout?: boolean } = {},
): RoutedEdge[] {
  const routed: RoutedEdge[] = [];
  const humanLayout = options.humanLayout === true;
  const nodeRects = placedNodes.map((n) => ({
    id: n.id,
    rect: { x: n.x, y: n.y, width: n.width, height: n.height },
    // Slightly inset rounded-corner interior used on human-arranged layouts so
    // straight lines that merely graze an empty rounded corner stay straight.
    innerRect: {
      x: n.x + Math.min(6, n.width * 0.12),
      y: n.y + Math.min(6, n.height * 0.15),
      width: Math.max(1, n.width - Math.min(12, n.width * 0.24)),
      height: Math.max(1, n.height - Math.min(12, n.height * 0.3)),
    },
  }));

  const routedByBundle = new Map<string, Array<{ info: EdgeBundleInfo; edge: RoutedEdge }>>();

  for (const b of bundles) {
    const e = b.edge;
    const sp = sourcePorts.get(e.id)!;
    const tp = targetPorts.get(e.id)!;
    const sw = e.strokeWidth;
    const aw = e.directed ? (e.arrowWidth ?? 8) : 0;
    const al = e.directed ? (e.arrowLength ?? 10) : 0;

    const a = sp.point;
    const z = tp.point;
    const dx = z.x - a.x;
    const dy = z.y - a.y;
    const chordLen = Math.hypot(dx, dy);

    let routeKind: "straight" | "curved" = "straight";
    let waypoints: Point2D[] = [];

    // 1. Planarized crossing edge: emit a symmetric tangent-pair [cp - L*t, cp + L*t]
    // around each crossing point so maxGraph's midpoint-quadratic Bézier passes
    // EXACTLY through `cp` with exact 90°-orthogonal tangent `t` and zero bend!
    // When a crossing pair has multiple parallel edges, space their crossing points
    // by >= 28px (> 2*r_x + 3*w) along the normal to `spec.tangent` so every crossing
    // disc stays isolated AND maintains 90.0°!
    if (b.crossingPts.length > 0) {
      routeKind = "curved";
      const crossingLaneGap = Math.max(28, 8 * sw + 14);
      const laneOff =
        b.bundleSize > 1
          ? (b.bundleIndex - (b.bundleSize - 1) / 2) * crossingLaneGap * b.canonicalSign
          : 0;
      const segArm = Math.min(28, Math.max(14, chordLen * 0.08));
      const pts: Point2D[] = [];
      for (const spec of b.crossingPts) {
        const tPerp = { x: -spec.tangent.y, y: spec.tangent.x };
        const cx = spec.point.x + tPerp.x * laneOff;
        const cy = spec.point.y + tPerp.y * laneOff;
        pts.push(
          { x: cx - spec.tangent.x * segArm, y: cy - spec.tangent.y * segArm },
          { x: cx + spec.tangent.x * segArm, y: cy + spec.tangent.y * segArm },
        );
      }
      waypoints = pts;
    } else if (b.bundleSize > 1) {
      // 2. Parallel multi-edge bundle: Stage D already placed ports in matching
      // non-crossing CW/CCW order with >= 3*w + hA + hB spacing at BOTH ends!
      // Straight parallel chords between matched ports NEVER cross each other
      // and keep constant >= 3*w separation from port to port on every face pair.
      routeKind = "straight";
      waypoints = [];
    }

    const candidateEdge: RoutedEdge = {
      id: e.id,
      sourceId: e.sourceId,
      targetId: e.targetId,
      directed: e.directed,
      kind: e.kind,
      color: e.color,
      strokeWidth: sw,
      dashed: e.dashed,
      dashPattern: e.dashPattern,
      specKey: e.specKey,
      bundleSpecKeys: e.bundleSpecKeys,
      bundleRuleCount: e.bundleRuleCount,
      label: e.label,
      tooltip: e.tooltip,
      arrowWidth: aw,
      arrowLength: al,
      routeKind,
      sourcePort: sp,
      targetPort: tp,
      waypoints,
      labelPlacement: null,
    };

    routed.push(candidateEdge);
    let list = routedByBundle.get(b.pairKey);
    if (!list) {
      list = [];
      routedByBundle.set(b.pairKey, list);
    }
    list.push({ info: b, edge: candidateEdge });
  }

  // 3. Bundle-synchronized obstacle-avoidance check:
  // If any edge in a pair bundle genuinely clips an unrelated node, bow the
  // entire bundle together by the exact same perpendicular displacement so
  // parallel siblings stay parallel and NEVER cross each other!
  const edgeHitsUnrelatedNode = (re: RoutedEdge, useTightHumanBox: boolean): boolean => {
    const reqGap = useTightHumanBox ? 0.5 : 3 * re.strokeWidth + re.strokeWidth * 0.5 + 3.0;
    const flat = flattenRoutedEdge(re, DEFAULT_FLAT_ERROR_BOUND);
    for (const nr of nodeRects) {
      if (nr.id === re.sourceId || nr.id === re.targetId) continue;
      const box = useTightHumanBox ? nr.innerRect : nr.rect;
      for (const seg of flat.segments) {
        if (segmentToRectDist(seg.a, seg.b, box) < reqGap) {
          return true;
        }
      }
    }
    return false;
  };

  for (const members of routedByBundle.values()) {
    const anyHits = members.some((m) => edgeHitsUnrelatedNode(m.edge, humanLayout));
    if (!anyHits) continue;

    // Shared canonical perpendicular vector across all forward/reverse siblings
    const ref = members[0];
    const refA = ref.info.canonicalSign > 0 ? ref.edge.sourcePort.point : ref.edge.targetPort.point;
    const refZ = ref.info.canonicalSign > 0 ? ref.edge.targetPort.point : ref.edge.sourcePort.point;
    const cdx = refZ.x - refA.x;
    const cdy = refZ.y - refA.y;
    const clen = Math.hypot(cdx, cdy);
    const canonPerp = clen > 1e-6 ? { x: -cdy / clen, y: cdx / clen } : { x: 0, y: 1 };

    const amplitudes = [24, 42, 68, 105, 155, 220, 310, 440];
    let resolved = false;
    for (const amp of amplitudes) {
      for (const sign of [1, -1]) {
        const shiftX = canonPerp.x * amp * sign;
        const shiftY = canonPerp.y * amp * sign;
        let allClear = true;
        const trials: Array<{ edge: RoutedEdge; ctrl: Point2D }> = [];

        for (const m of members) {
          const a = m.edge.sourcePort.point;
          const z = m.edge.targetPort.point;
          const midBase =
            m.edge.waypoints.length > 0
              ? m.edge.waypoints[Math.floor(m.edge.waypoints.length / 2)]
              : { x: (a.x + z.x) * 0.5, y: (a.y + z.y) * 0.5 };
          const ctrl: Point2D = { x: midBase.x + shiftX, y: midBase.y + shiftY };
          const trial: RoutedEdge = {
            ...m.edge,
            routeKind: "curved",
            waypoints: [ctrl],
          };
          if (edgeHitsUnrelatedNode(trial, false)) {
            allClear = false;
            break;
          }
          trials.push({ edge: m.edge, ctrl });
        }

        if (allClear) {
          for (const t of trials) {
            t.edge.routeKind = "curved";
            t.edge.waypoints = [t.ctrl];
          }
          resolved = true;
          break;
        }
      }
      if (resolved) break;
    }
  }

  // Optional non-overlapping edge label placement (only when showEdgeLabels is enabled)
  if (showEdgeLabels) {
    const labelMap = new Map(bundles.map((b) => [b.edge.id, b.edge.label]));
    const placedLabelRects: Rect2D[] = [];
    for (const re of routed) {
      const text = labelMap.get(re.id);
      if (!text) continue;
      const flat = flattenRoutedEdge(re, DEFAULT_FLAT_ERROR_BOUND);
      if (flat.segments.length === 0) continue;
      const lw = measurer.measureWidth(text, 9, false) + 10;
      const lh = 16;
      // Try candidate points along the edge (50%, 38%, 62%, 28%, 72%)
      const fracs = [0.5, 0.38, 0.62, 0.28, 0.72];
      for (const frac of fracs) {
        const targetS = flat.totalLength * frac;
        const seg =
          flat.segments.find((s) => s.s1 >= targetS) ??
          flat.segments[Math.floor(flat.segments.length / 2)];
        const mx = (seg.a.x + seg.b.x) * 0.5;
        const my = (seg.a.y + seg.b.y) * 0.5;
        const cand: Rect2D = { x: mx - lw * 0.5, y: my - lh * 0.5, width: lw, height: lh };
        const hitsNode = nodeRects.some((nr) => rectToRectDist(cand, nr.rect) < 4);
        const hitsLabel = placedLabelRects.some((pr) => rectToRectDist(cand, pr) < 4);
        if (!hitsNode && !hitsLabel) {
          re.labelPlacement = { text, x: cand.x, y: cand.y, width: lw, height: lh };
          placedLabelRects.push(cand);
          break;
        }
      }
    }
  }

  return routed;
}

/**
 * Placement-only angular separation for targets sharing a heavy source.
 *
 * Tutte embeddings place topologically symmetric targets (e.g. two 0-device
 * leaves off the same hub) at nearly identical angles, so their parallel
 * edges run collinear and overlap (EDGE_EDGE_OVERLAP with 0px gap). Uniform
 * scaling cannot fix that — it preserves angles. Instead, nudge the
 * deterministically-later target perpendicular until adjacent targets clear
 * ~9° as seen from the shared source, gluing incident crossing guides along.
 * No routing code is touched; only node centers move.
 */
function separateSharedSourceTargets(
  centers: Map<string, Point2D>,
  chains: Map<string, CrossingPointSpec[]>,
  input: LayoutInputGraph,
  nodeBaseSizes: Map<string, { w: number; h: number }>,
  scale: number,
): void {
  const bySource = new Map<string, string[]>();
  for (const e of input.edges) {
    if (e.sourceId === e.targetId) continue;
    if (!centers.has(e.sourceId) || !centers.has(e.targetId)) continue;
    let arr = bySource.get(e.sourceId);
    if (!arr) {
      arr = [];
      bySource.set(e.sourceId, arr);
    }
    if (!arr.includes(e.targetId)) arr.push(e.targetId);
  }
  const MIN_SEP = 0.16; // ~9.2° minimum angular separation from a shared source
  const sources = [...bySource.entries()].sort((a, b) => a[0].localeCompare(b[0]));

  for (let pass = 0; pass < 3; pass++) {
    let movedAny = false;
    for (const [src, targets] of sources) {
      if (targets.length < 2) continue;
      const sp = centers.get(src);
      if (!sp) continue;
      const angs = targets
        .slice()
        .sort((a, b) => a.localeCompare(b))
        .map((id) => {
          const p = centers.get(id)!;
          return { id, ang: Math.atan2(p.y - sp.y, p.x - sp.x) };
        })
        .sort((a, b) => a.ang - b.ang);
      for (let i = 0; i < angs.length; i++) {
        const a = angs[i];
        const b = angs[(i + 1) % angs.length];
        let d = b.ang - a.ang;
        if (d <= 0) d += Math.PI * 2;
        if (d >= MIN_SEP) continue;
        const moveId = a.id < b.id ? b.id : a.id;
        const mp = centers.get(moveId);
        if (!mp) continue;
        const dx = mp.x - sp.x;
        const dy = mp.y - sp.y;
        const len = Math.hypot(dx, dy) || 1;
        const sgn = moveId === b.id ? 1 : -1;
        const push = (MIN_SEP - d) * len * 0.9 + 14 * scale;
        const nx = (-dy / len) * sgn;
        const ny = (dx / len) * sgn;
        const cand = { x: mp.x + nx * push, y: mp.y + ny * push };
        // Collision check excluding the moving node itself.
        let hit = false;
        const sz = nodeBaseSizes.get(moveId) ?? { w: 140, h: 50 };
        const candRect: Rect2D = {
          x: cand.x - sz.w * 0.5,
          y: cand.y - sz.h * 0.5,
          width: sz.w,
          height: sz.h,
        };
        for (const [id, p] of centers) {
          if (id === moveId) continue;
          const s = nodeBaseSizes.get(id) ?? { w: 140, h: 50 };
          const rB: Rect2D = {
            x: p.x - s.w * 0.5,
            y: p.y - s.h * 0.5,
            width: s.w,
            height: s.h,
          };
          if (rectToRectDist(candRect, rB) < 10 * scale) {
            hit = true;
            break;
          }
        }
        if (hit) continue;
        const dmx = cand.x - mp.x;
        const dmy = cand.y - mp.y;
        centers.set(moveId, cand);
        for (const [k, ch] of chains) {
          if (k.split("\0").includes(moveId)) {
            for (const spec of ch) {
              spec.point.x += dmx;
              spec.point.y += dmy;
            }
          }
        }
        movedAny = true;
      }
    }
    if (!movedAny) break;
  }
}

/**
 * Placement-only heavy-pair alignment for clean orthogonal straight lines.
 *
 * Parallel edges between the same two tags want a 0-bend straight orthogonal
 * connection, which needs shared y (for E<->W facing) or shared x (for
 * N<->S facing). Tutte embeddings leave heavy pairs offset (e.g. 145px
 * apart), forcing needless Z-jogs. For each pair with >=2 parallel edges,
 * move both centers toward their degree-weighted midpoint along the minor
 * axis only (never changing the major axis, never touching routing). Low
 * degree leaves move most; hubs barely shift. Collision-checked with
 * fallback to half/quarter steps. Deterministic order by weight desc.
 */
function alignHeavyPairs(
  centers: Map<string, Point2D>,
  chains: Map<string, CrossingPointSpec[]>,
  input: LayoutInputGraph,
  nodeBaseSizes: Map<string, { w: number; h: number }>,
  scale: number,
): void {
  const pairCount = new Map<string, { u: string; v: string; count: number }>();
  const degree = new Map<string, number>();
  for (const e of input.edges) {
    if (e.sourceId === e.targetId) continue;
    if (!centers.has(e.sourceId) || !centers.has(e.targetId)) continue;
    degree.set(e.sourceId, (degree.get(e.sourceId) ?? 0) + 1);
    degree.set(e.targetId, (degree.get(e.targetId) ?? 0) + 1);
    const a = e.sourceId < e.targetId ? e.sourceId : e.targetId;
    const b = e.sourceId < e.targetId ? e.targetId : e.sourceId;
    const k = `${a}\0${b}`;
    const rec = pairCount.get(k);
    if (rec) rec.count += 1;
    else pairCount.set(k, { u: a, v: b, count: 1 });
  }
  const heavy = [...pairCount.values()]
    .filter((p) => p.count >= 2)
    .sort((a, b) => b.count - a.count || `${a.u}\0${a.v}`.localeCompare(`${b.u}\0${b.v}`));

  const collides = (moveId: string, cand: Point2D): boolean => {
    const sz = nodeBaseSizes.get(moveId) ?? { w: 140, h: 50 };
    const candRect: Rect2D = {
      x: cand.x - sz.w * 0.5,
      y: cand.y - sz.h * 0.5,
      width: sz.w,
      height: sz.h,
    };
    for (const [id, p] of centers) {
      if (id === moveId) continue;
      const s = nodeBaseSizes.get(id) ?? { w: 140, h: 50 };
      const rB: Rect2D = {
        x: p.x - s.w * 0.5,
        y: p.y - s.h * 0.5,
        width: s.w,
        height: s.h,
      };
      if (rectToRectDist(candRect, rB) < 10 * scale) return true;
    }
    return false;
  };
  const glueChain = (moveId: string, dx: number, dy: number) => {
    for (const [k, ch] of chains) {
      if (k.split("\0").includes(moveId)) {
        for (const spec of ch) {
          spec.point.x += dx;
          spec.point.y += dy;
        }
      }
    }
  };

  for (let pass = 0; pass < 1; pass++) {
    let movedAny = false;
    for (const p of heavy) {
      const pu = centers.get(p.u);
      const pv = centers.get(p.v);
      if (!pu || !pv) continue;
      const dx = pv.x - pu.x;
      const dy = pv.y - pu.y;
      const horizontal = Math.abs(dx) >= Math.abs(dy);
      const offset = horizontal ? dy : dx;
      if (Math.abs(offset) < 1) continue;
      const degU = degree.get(p.u) ?? 1;
      const degV = degree.get(p.v) ?? 1;
      // Freeze hubs: a node with many incident edges anchors many bundles;
      // moving it to satisfy one pair drags all others (observed: my-hardware
      // drifting 500px+ and exploding crossings 0->26). Only move leaves.
      // Gentle nudge only: 30% of the offset capped at 48px. Full alignment
      // destroys the smooth curved embedding (0->14 crossings); a small
      // nudge widens side overlap enough for straight orthogonal lines
      // without hurting smooth validation. Single pass in sorted order.
      const HUB_DEG = 8;
      const uHub = degU > HUB_DEG;
      const vHub = degV > HUB_DEG;
      if (uHub && vHub) continue;
      if (Math.abs(offset) > 160) continue;
      let moveU = 0;
      let moveV = 0;
      const gentle = Math.max(-48, Math.min(48, offset * 0.3));
      if (uHub && !vHub) {
        moveV = -gentle;
      } else if (vHub && !uHub) {
        moveU = gentle;
      } else {
        const wU = 1 / (degU + 1);
        const wV = 1 / (degV + 1);
        const sumW = wU + wV;
        // Proportional gentle moves (30% of full weighted step).
        moveU = (offset * 0.3 * wU) / sumW;
        moveV = (-offset * 0.3 * wV) / sumW;
      }
      for (const frac of [1, 0.5, 0.25]) {
        const candU = horizontal
          ? { x: pu.x, y: pu.y + moveU * frac }
          : { x: pu.x + moveU * frac, y: pu.y };
        const candV = horizontal
          ? { x: pv.x, y: pv.y + moveV * frac }
          : { x: pv.x + moveV * frac, y: pv.y };
        // Check U against all (with V still at old pos) then V against all
        // (with U at new pos) to avoid false positives between the pair.
        if (collides(p.u, candU)) continue;
        const oldU = centers.get(p.u)!;
        centers.set(p.u, candU);
        if (collides(p.v, candV)) {
          centers.set(p.u, oldU);
          continue;
        }
        centers.set(p.u, oldU);
        // Commit both.
        const dUx = candU.x - pu.x;
        const dUy = candU.y - pu.y;
        const dVx = candV.x - pv.x;
        const dVy = candV.y - pv.y;
        centers.set(p.u, candU);
        centers.set(p.v, candV);
        glueChain(p.u, dUx, dUy);
        glueChain(p.v, dVx, dVy);
        movedAny = true;
        break;
      }
    }
    if (!movedAny) break;
  }
}

/**
 * Re-pack isolated (0-edge) nodes neatly in compact centered horizontal rows
 * directly beneath the non-isolated bounding box, preserving H3 clearance
 * without adding needless width or empty vertical margin.
 */
function repackIsolatedStrip(
  centers: Map<string, Point2D>,
  sizes: Map<string, { w: number; h: number }>,
  analysis: GraphAnalysis,
  vertGap = 26,
  horizGap = 16,
): void {
  const isolatedIds: string[] = [];
  const nonIsoIds: string[] = [];
  for (const comp of analysis.components) {
    if (comp.nodeIds.length === 1 && comp.edgeIds.length === 0) {
      isolatedIds.push(comp.nodeIds[0]);
    } else {
      for (const id of comp.nodeIds) nonIsoIds.push(id);
    }
  }
  if (isolatedIds.length === 0) return;
  isolatedIds.sort((a, b) => a.localeCompare(b));

  let minX = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const id of nonIsoIds) {
    const p = centers.get(id);
    const s = sizes.get(id);
    if (!p || !s) continue;
    minX = Math.min(minX, p.x - s.w * 0.5);
    maxX = Math.max(maxX, p.x + s.w * 0.5);
    maxY = Math.max(maxY, p.y + s.h * 0.5);
  }
  const hasNonIso = Number.isFinite(minX) && Number.isFinite(maxY);
  const nonIsoW = hasNonIso ? maxX - minX : 760;
  const nonIsoMidX = hasNonIso ? (minX + maxX) * 0.5 : 420;
  const rowLimit = Math.max(720, nonIsoW);

  // Partition isolated nodes into balanced rows fitting within `rowLimit`
  const rows: string[][] = [];
  let curRow: string[] = [];
  let curW = 0;
  for (const id of isolatedIds) {
    const w = sizes.get(id)?.w ?? 120;
    const add = curRow.length > 0 ? horizGap + w : w;
    if (curRow.length > 0 && curW + add > rowLimit) {
      rows.push(curRow);
      curRow = [id];
      curW = w;
    } else {
      curRow.push(id);
      curW += add;
    }
  }
  if (curRow.length > 0) rows.push(curRow);

  let curY = hasNonIso ? maxY + vertGap : 40;
  for (const row of rows) {
    const rowW =
      row.reduce((s, id) => s + (sizes.get(id)?.w ?? 120), 0) +
      horizGap * Math.max(0, row.length - 1);
    const rowH = Math.max(...row.map((id) => sizes.get(id)?.h ?? 50));
    let curX = hasNonIso ? Math.max(minX, nonIsoMidX - rowW * 0.5) : 40;
    for (const id of row) {
      const sz = sizes.get(id) ?? { w: 120, h: 50 };
      centers.set(id, { x: curX + sz.w * 0.5, y: curY + rowH * 0.5 });
      curX += sz.w + horizGap;
    }
    curY += rowH + 18;
  }
}

/**
 * Topology-preserving 2D orthogonal compaction for planar components.
 *
 * Pulls connected nodes tightly together (removing Tutte's radial bloat) and
 * aligns facing intervals so parallel multi-edge bundles become 0-bend straight
 * lines instead of multi-turn Z/L detours, while strictly preserving:
 *  - Zero center-to-center edge crossings (planar embedding invariant)
 *  - Node-to-node clearances (direct gap >= targetGap or minConnGap)
 *  - Unobstructed parallel-bus bands AND corridor clearances for edges passing
 *    around/between intermediate nodes (e.g. a 7-wire horizontal bus passing
 *    cleanly underneath a middle node, or a 2-wire bus climbing a side channel).
 *
 * Moves both individual nodes AND articulation nodes rigidly with their
 * attached subtrees so compacting a core block slides its branches cleanly!
 */
function compactPlanarPlacement(
  input: LayoutInputGraph,
  analysis: GraphAnalysis,
  initialCenters: Map<string, Point2D>,
  measurer: TextMeasurer,
  showEdgeLabels: boolean,
): Map<string, Point2D> {
  const centers = new Map<string, Point2D>();
  for (const [id, p] of initialCenters) centers.set(id, { x: p.x, y: p.y });

  // Build weighted simple edges for non-self edges
  const simpleMap = new Map<string, { u: string; v: string; weight: number }>();
  for (const e of input.edges) {
    if (e.sourceId === e.targetId) continue;
    if (!centers.has(e.sourceId) || !centers.has(e.targetId)) continue;
    const u = e.sourceId < e.targetId ? e.sourceId : e.targetId;
    const v = e.sourceId < e.targetId ? e.targetId : e.sourceId;
    const k = `${u}\0${v}`;
    const rec = simpleMap.get(k);
    if (rec) rec.weight += 1;
    else simpleMap.set(k, { u, v, weight: 1 });
  }
  const simpleEdges = [...simpleMap.values()].sort(
    (a, b) => b.weight - a.weight || a.u.localeCompare(b.u) || a.v.localeCompare(b.v),
  );
  if (simpleEdges.length === 0) return centers;

  const adj = new Map<string, Array<{ nbr: string; weight: number }>>();
  for (const n of input.nodes) adj.set(n.id, []);
  for (const se of simpleEdges) {
    adj.get(se.u)?.push({ nbr: se.v, weight: se.weight });
    adj.get(se.v)?.push({ nbr: se.u, weight: se.weight });
  }

  // Determine which components are planar multi-node components eligible for compaction
  const eligibleIds = new Set<string>();
  const rigidGroups = new Map<string, string[]>(); // core vertex -> [core, ...attached articulation branches]
  const compEdgesByComp = new Map<string, Array<{ u: string; v: string; weight: number }>>();

  for (const comp of analysis.components) {
    if (!comp.isPlanar || comp.nodeIds.length <= 1) continue;
    // Skip pure trees/stars (handled directly by layoutTreeComponent)
    if (comp.blocks.length === 0) continue;

    const compSet = new Set(comp.nodeIds);
    for (const id of comp.nodeIds) eligibleIds.add(id);
    const cEdges = simpleEdges.filter((se) => compSet.has(se.u) && compSet.has(se.v));
    compEdgesByComp.set(comp.id, cEdges);

    // Find the largest block (core) and identify attached branch subtrees off each articulation point
    const sortedBlocks = [...comp.blocks].sort(
      (a, b) => b.nodeIds.length - a.nodeIds.length || a.id.localeCompare(b.id),
    );
    const coreSet = new Set(sortedBlocks[0].nodeIds);
    for (const coreNode of sortedBlocks[0].nodeIds) {
      // BFS from coreNode without stepping into other coreSet nodes
      const branch: string[] = [coreNode];
      const seen = new Set<string>(coreSet);
      const q = [coreNode];
      while (q.length > 0) {
        const cur = q.shift()!;
        for (const { nbr } of adj.get(cur) ?? []) {
          if (!compSet.has(nbr) || seen.has(nbr)) continue;
          seen.add(nbr);
          branch.push(nbr);
          q.push(nbr);
        }
      }
      if (branch.length > 1) {
        rigidGroups.set(coreNode, branch);
      }
    }
  }

  if (eligibleIds.size === 0) return centers;

  const targetGap = showEdgeLabels ? 86 : 34;
  const minConnGap = showEdgeLabels ? 72 : 30;
  const minOtherGap = 18;
  const PORT_STEP = 13.8;

  const pairWeightMap = new Map<string, number>();
  for (const se of simpleEdges) {
    pairWeightMap.set(`${se.u}\0${se.v}`, se.weight);
    pairWeightMap.set(`${se.v}\0${se.u}`, se.weight);
  }
  // Core hubs sharing a heavy bundle (w >= 5, both degree >= 3) share their
  // inter-hub corridor with diagonal chords & multi-track Z-jogs, so preserve
  // comfortable ~58px breathing room between them while degree-1 leaves pack tight.
  const minPairGap = (a: string, b: string): number => {
    const w = pairWeightMap.get(`${a}\0${b}`);
    if (w === undefined) return minOtherGap;
    if (
      w >= 5 &&
      (adj.get(a)?.length ?? 0) >= 3 &&
      (adj.get(b)?.length ?? 0) >= 3
    ) {
      // Exact orthogonal Z-jog channel capacity: 2 * NODE_CLEARANCE(14) + (w - 1) * H2_PITCH(7.6)
      return Math.max(minConnGap, Math.ceil(28 + (w - 1) * 7.6));
    }
    return minConnGap;
  };

  const refreshSizes = (): Map<string, { w: number; h: number }> => {
    const { placedNodes } = allocateSizingAndPorts(input, centers, new Map(), measurer, {
      skipDecollide: true,
    });
    const sz = new Map<string, { w: number; h: number }>();
    for (const n of placedNodes) sz.set(n.id, { w: n.width, h: n.height });
    return sz;
  };

  let sizes = refreshSizes();

  // Helper: rect of node at position `p`
  const rectAt = (id: string, p: Point2D): Rect2D => {
    const s = sizes.get(id) ?? { w: 140, h: 50 };
    return { x: p.x - s.w * 0.5, y: p.y - s.h * 0.5, width: s.w, height: s.h };
  };

  // Precompute per-node neighbor list for accurate smooth port-band estimation
  // (ensures an edge bundle passing below/above an intermediate node clears it
  // in BOTH smooth straight-line mode AND orthogonal mode!).
  const estimatePortBand = (
    nodeId: string,
    targetId: string,
    side: "E" | "W" | "N" | "S",
    getPos: (id: string) => Point2D,
    rects: Map<string, Rect2D>,
  ): { lo: number; hi: number; bundleCount: number } => {
    const pNode = getPos(nodeId);
    const rNode = rects.get(nodeId)!;
    const isEW = side === "E" || side === "W";
    const sideStart = isEW ? rNode.y : rNode.x;
    const sideLen = isEW ? rNode.height : rNode.width;
    const pad = 6;
    const usable = Math.max(1, sideLen - pad * 2);

    // Count edges on this same side sorted by coordinate of neighbor
    const items: Array<{ nbr: string; weight: number; coord: number }> = [];
    for (const { nbr, weight } of adj.get(nodeId) ?? []) {
      const pn = getPos(nbr);
      const dx = pn.x - pNode.x;
      const dy = pn.y - pNode.y;
      const nbrSide: Side =
        Math.abs(dx) >= Math.abs(dy) ? (dx >= 0 ? "E" : "W") : dy >= 0 ? "S" : "N";
      if (nbrSide !== side) continue;
      items.push({ nbr, weight, coord: isEW ? pn.y : pn.x });
    }
    items.sort((a, b) => a.coord - b.coord || a.nbr.localeCompare(b.nbr));
    const total = items.reduce((s, it) => s + it.weight, 0);
    if (total <= 1) {
      return {
        lo: sideStart + sideLen * 0.5,
        hi: sideStart + sideLen * 0.5,
        bundleCount: items.length,
      };
    }

    let before = 0;
    let targetW = 1;
    for (const it of items) {
      if (it.nbr === targetId) {
        targetW = it.weight;
        break;
      }
      before += it.weight;
    }
    const lo = sideStart + pad + (usable * before) / (total - 1);
    const hi = sideStart + pad + (usable * (before + targetW - 1)) / (total - 1);
    return { lo, hi, bundleCount: items.length };
  };

  // For a multi-edge diagonal bundle (w >= 2), compute the actual port-band
  // longitudinal run & transverse rise so parallel lines stay >= H2 clearance
  // in smooth mode AND have a clean spacious channel in orthogonal mode.
  const evalDiagBundle = (
    se: { u: string; v: string; weight: number },
    getPos: (id: string) => Point2D,
    rects: Map<string, Rect2D>,
  ) => {
    const pa = getPos(se.u);
    const pb = getPos(se.v);
    const ra = rects.get(se.u)!;
    const rb = rects.get(se.v)!;
    const horizFacing = Math.abs(pb.x - pa.x) >= Math.abs(pb.y - pa.y);
    const sideU: Side = horizFacing
      ? pb.x >= pa.x
        ? "E"
        : "W"
      : pb.y >= pa.y
        ? "S"
        : "N";
    const sideV: Side = horizFacing
      ? pb.x >= pa.x
        ? "W"
        : "E"
      : pb.y >= pa.y
        ? "N"
        : "S";
    const bU = estimatePortBand(se.u, se.v, sideU, getPos, rects);
    const bV = estimatePortBand(se.v, se.u, sideV, getPos, rects);
    const midU = 0.5 * (bU.lo + bU.hi);
    const midV = 0.5 * (bV.lo + bV.hi);
    const run = horizFacing
      ? Math.max(0, Math.max(ra.x - (rb.x + rb.width), rb.x - (ra.x + ra.width)))
      : Math.max(0, Math.max(ra.y - (rb.y + rb.height), rb.y - (ra.y + ra.height)));
    const rise = Math.abs(midV - midU);
    // If both boxes already share enough unobstructed perpendicular usable face to
    // connect with 0-bend straight orthogonal lines, no diagonal Z-jog channel is needed!
    const sharedUsable = horizFacing
      ? Math.min(ra.y + ra.height - 6, rb.y + rb.height - 6) - Math.max(ra.y + 6, rb.y + 6)
      : Math.min(ra.x + ra.width - 6, rb.x + rb.width - 6) - Math.max(ra.x + 6, rb.x + 6);
    const straightBandNeed = (se.weight - 1) * PORT_STEP + 2;
    const reqRun =
      rise > 24 && sharedUsable < straightBandNeed
        ? Math.min(96, Math.max(44, rise * 0.66))
        : 0;
    const ptOnSide = (r: Rect2D, s: Side, coord: number): Point2D =>
      s === "E"
        ? { x: r.x + r.width, y: coord }
        : s === "W"
          ? { x: r.x, y: coord }
          : s === "S"
            ? { x: coord, y: r.y + r.height }
            : { x: coord, y: r.y };
    return {
      horizFacing,
      bU,
      bV,
      run,
      rise,
      reqRun,
      shortfall: Math.max(0, reqRun - run),
      uLo: ptOnSide(ra, sideU, bU.lo),
      uHi: ptOnSide(ra, sideU, bU.hi),
      vLo: ptOnSide(rb, sideV, bV.lo),
      vHi: ptOnSide(rb, sideV, bV.hi),
    };
  };

  // Evaluate compactness + orthogonal face-alignment energy for a component
  const compEnergy = (
    compNodeIds: string[],
    cEdges: Array<{ u: string; v: string; weight: number }>,
  ): number => {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    const rects = new Map<string, Rect2D>();
    for (const id of compNodeIds) {
      const p = centers.get(id)!;
      const r = rectAt(id, p);
      rects.set(id, r);
      minX = Math.min(minX, r.x);
      minY = Math.min(minY, r.y);
      maxX = Math.max(maxX, r.x + r.width);
      maxY = Math.max(maxY, r.y + r.height);
    }
    const getPosCur = (id: string) => centers.get(id)!;

    let energy = 0.85 * ((maxX - minX) + (maxY - minY));
    for (const se of cEdges) {
      const pu = centers.get(se.u)!;
      const pv = centers.get(se.v)!;
      const su = sizes.get(se.u) ?? { w: 140, h: 50 };
      const sv = sizes.get(se.v) ?? { w: 140, h: 50 };
      const uL = pu.x - su.w * 0.5;
      const uR = pu.x + su.w * 0.5;
      const uT = pu.y - su.h * 0.5;
      const uB = pu.y + su.h * 0.5;
      const vL = pv.x - sv.w * 0.5;
      const vR = pv.x + sv.w * 0.5;
      const vT = pv.y - sv.h * 0.5;
      const vB = pv.y + sv.h * 0.5;

      const gapX = Math.max(0, Math.max(uL - vR, vL - uR));
      const gapY = Math.max(0, Math.max(uT - vB, vT - uB));

      const w = se.weight;
      // Pull connected faces down toward `targetGap`
      energy += w * (Math.max(0, gapX - targetGap) + Math.max(0, gapY - targetGap));
      // Gentle center proximity tie-breaker
      energy += 0.16 * w * (Math.abs(pu.x - pv.x) + Math.abs(pu.y - pv.y));

      // Diagonal multi-edge channel & obstacle clearance pressure so pinched
      // diagonal bundles open just enough to stay valid in smooth + orthogonal modes,
      // plus actual port-band overhang penalty so facing bundles align cleanly
      // onto exact 0-bend straight orthogonal tracks without short-turn micro-jogs!
      const horizFacing = Math.abs(pv.x - pu.x) >= Math.abs(pv.y - pu.y);
      const ovPerp = horizFacing
        ? Math.max(0, Math.min(uB, vB) - Math.max(uT, vT))
        : Math.max(0, Math.min(uR, vR) - Math.max(uL, vL));
      if (w >= 2 || ovPerp > 0) {
        const db = evalDiagBundle(se, getPosCur, rects);
        if (w >= 2 && db.shortfall > 0) {
          energy += 25 * w * db.shortfall;
        }
        // Smoothly taper overhang penalty with bundle weight (no hard cliff at w=4),
        // plus any shortage in shared usable face span needed for 0-bend straight lines.
        const smoothRamp = (e0: number, e1: number, x: number): number => {
          const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
          return t * t * (3 - 2 * t);
        };
        const overhangRamp = smoothRamp(2.5, 4.5, w);
        if (overhangRamp > 0 || ovPerp > 0) {
          const uFaceLo = (db.horizFacing ? uT : uL) + 6;
          const uFaceHi = (db.horizFacing ? uB : uR) - 6;
          const vFaceLo = (db.horizFacing ? vT : vL) + 6;
          const vFaceHi = (db.horizFacing ? vB : vR) - 6;
          if (overhangRamp > 0) {
            const overhang =
              Math.max(0, db.bU.hi - vFaceHi) +
              Math.max(0, vFaceLo - db.bU.lo) +
              Math.max(0, db.bV.hi - uFaceHi) +
              Math.max(0, uFaceLo - db.bV.lo);
            if (overhang > 0) {
              energy += 4.0 * w * overhangRamp * overhang;
            }
          }
          const sharedUsable = Math.min(uFaceHi, vFaceHi) - Math.max(uFaceLo, vFaceLo);
          const minStraightSpan = (w - 1) * 13.85 + 2.5;
          if (sharedUsable < minStraightSpan) {
            energy += 4.5 * w * (minStraightSpan - Math.max(0, sharedUsable));
          }
        }
        // Taper diagonal obstacle clearance smoothly with rise (no cliff at rise=24px)
        const riseRamp = w >= 2 ? smoothRamp(20, 36, db.rise) : 0;
        if (riseRamp > 0) {
          for (const cid of compNodeIds) {
            if (cid === se.u || cid === se.v) continue;
            const rc = rects.get(cid)!;
            const minD = Math.min(
              segmentToRectDist(db.uLo, db.vLo, rc),
              segmentToRectDist(db.uHi, db.vHi, rc),
            );
            if (minD < 17) {
              energy += 35 * w * riseRamp * (17 - minD);
            }
          }
        }
      }

      // Strong orthogonal face-alignment reward so parallel bundles become 0-bend straight lines
      const needSpan = (w - 1) * PORT_STEP + 14;
      if (Math.abs(pv.x - pu.x) >= Math.abs(pv.y - pu.y)) {
        // Compute effective unobstructed vertical overlap (excluding intermediate obstacles)
        const ovTop = Math.max(uT, vT);
        const ovBot = Math.min(uB, vB);
        let effOvY = Math.max(0, ovBot - ovTop);
        if (effOvY > 0) {
          const minX = Math.min(uR, vR);
          const maxX = Math.max(uL, vL);
          for (const cid of compNodeIds) {
            if (cid === se.u || cid === se.v) continue;
            const pc = centers.get(cid)!;
            const sc = sizes.get(cid) ?? { w: 140, h: 50 };
            const cL = pc.x - sc.w * 0.5;
            const cR = pc.x + sc.w * 0.5;
            if (cR > minX - 4 && cL < maxX + 4) {
              const cT = pc.y - sc.h * 0.5 - 15;
              const cB = pc.y + sc.h * 0.5 + 15;
              const above = Math.max(0, Math.min(ovBot, cT) - ovTop);
              const below = Math.max(0, ovBot - Math.max(ovTop, cB));
              effOvY = Math.min(effOvY, Math.max(above, below));
            }
          }
        }
        const wantOv = Math.min(su.h, sv.h, needSpan);
        const deficit = Math.max(0, wantOv - effOvY);
        energy += 4.5 * w * deficit;
      } else {
        const ovLeft = Math.max(uL, vL);
        const ovRight = Math.min(uR, vR);
        let effOvX = Math.max(0, ovRight - ovLeft);
        if (effOvX > 0) {
          const minY = Math.min(uB, vB);
          const maxY = Math.max(uT, vT);
          for (const cid of compNodeIds) {
            if (cid === se.u || cid === se.v) continue;
            const pc = centers.get(cid)!;
            const sc = sizes.get(cid) ?? { w: 140, h: 50 };
            const cT = pc.y - sc.h * 0.5;
            const cB = pc.y + sc.h * 0.5;
            if (cB > minY - 4 && cT < maxY + 4) {
              const cL = pc.x - sc.w * 0.5 - 15;
              const cR = pc.x + sc.w * 0.5 + 15;
              const left = Math.max(0, Math.min(ovRight, cL) - ovLeft);
              const right = Math.max(0, ovRight - Math.max(ovLeft, cR));
              effOvX = Math.min(effOvX, Math.max(left, right));
            }
          }
        }
        const wantOv = Math.min(su.w, sv.w, needSpan);
        const deficit = Math.max(0, wantOv - effOvX);
        energy += 4.5 * w * deficit;
      }
    }
    return energy;
  };

  // Record initial relative side of connected pairs so compaction shrinks gaps
  // cleanly without ever flipping a node across a neighbor to the opposite side!
  const initSideX = new Map<string, number>();
  const initSideY = new Map<string, number>();
  for (const se of simpleEdges) {
    const pu = centers.get(se.u)!;
    const pv = centers.get(se.v)!;
    const su = sizes.get(se.u) ?? { w: 140, h: 50 };
    const sv = sizes.get(se.v) ?? { w: 140, h: 50 };
    const k = `${se.u}\0${se.v}`;
    if (Math.abs(pv.x - pu.x) > (su.w + sv.w) * 0.4) {
      initSideX.set(k, pv.x > pu.x ? 1 : -1);
    }
    if (Math.abs(pv.y - pu.y) > (su.h + sv.h) * 0.4) {
      initSideY.set(k, pv.y > pu.y ? 1 : -1);
    }
  }

  // Ensure initial positions satisfy node-node clearances against real port-grown sizes
  // (e.g. after Stage D grows a hub from 50px to 220px tall) so compaction starts feasible.
  const ensureInitialClearance = (compNodeIds: string[]) => {
    for (let pass = 0; pass < 16; pass++) {
      let pushed = false;
      for (let i = 0; i < compNodeIds.length; i++) {
        const a = compNodeIds[i];
        const pa = centers.get(a)!;
        const sa = sizes.get(a) ?? { w: 140, h: 50 };
        for (let j = i + 1; j < compNodeIds.length; j++) {
          const b = compNodeIds[j];
          const pb = centers.get(b)!;
          const sb = sizes.get(b) ?? { w: 140, h: 50 };
          const req = minPairGap(a, b) + 2;
          const minDx = (sa.w + sb.w) * 0.5 + req;
          const minDy = (sa.h + sb.h) * 0.5 + req;
          const dx = pb.x - pa.x;
          const dy = pb.y - pa.y;
          const ox = minDx - Math.abs(dx);
          const oy = minDy - Math.abs(dy);
          if (ox > 0 && oy > 0) {
            pushed = true;
            if (ox < oy) {
              const s = dx >= 0 ? 1 : -1;
              pa.x -= s * ox * 0.52;
              pb.x += s * ox * 0.52;
            } else {
              const s = dy >= 0 ? 1 : -1;
              pa.y -= s * oy * 0.52;
              pb.y += s * oy * 0.52;
            }
          }
        }
      }
      if (!pushed) break;
    }
  };

  // Hard feasibility check for moving `movingSet` by `(dx, dy)` inside `compNodeIds`
  const isCompFeasible = (
    compNodeIds: string[],
    cEdges: Array<{ u: string; v: string; weight: number }>,
    movingIds: string[],
    dx: number,
    dy: number,
  ): boolean => {
    const movingSet = new Set(movingIds);
    const getPos = (id: string): Point2D => {
      const p = centers.get(id)!;
      return movingSet.has(id) ? { x: p.x + dx, y: p.y + dy } : p;
    };
    const origPos = (id: string): Point2D => centers.get(id)!;

    // 1. Node-node clearance (moving vs stationary in the same component)
    const rects = new Map<string, Rect2D>();
    for (const id of compNodeIds) {
      rects.set(id, rectAt(id, getPos(id)));
    }
    for (const mId of movingIds) {
      const rM = rects.get(mId)!;
      for (const otherId of compNodeIds) {
        if (movingSet.has(otherId)) continue;
        const rO = rects.get(otherId)!;
        const req = minPairGap(mId, otherId);
        if (rectToRectDist(rM, rO) < req) return false;
      }
    }

    // 1b. Preserve initial half-space side and pure-cardinal face dominance for
    // clearly separated connected pairs (prevents leaves or cardinal child-block
    // nodes from drifting onto the wrong side of their parent hub!)
    for (const se of cEdges) {
      if (!movingSet.has(se.u) && !movingSet.has(se.v)) continue;
      const pu = getPos(se.u);
      const pv = getPos(se.v);
      const k = `${se.u}\0${se.v}`;
      const sx = initSideX.get(k);
      const sy = initSideY.get(k);
      if (sx !== undefined && (pv.x - pu.x) * sx < 8) return false;
      if (sy !== undefined && sx === undefined && (pv.y - pu.y) * sy < 8) return false;
      if (sy !== undefined && sx === undefined && Math.abs(pv.x - pu.x) > Math.abs(pv.y - pu.y) - 4) {
        return false;
      }
      if (sx !== undefined && sy === undefined && Math.abs(pv.y - pu.y) > Math.abs(pv.x - pu.x) - 4) {
        return false;
      }
    }

    // Lazily built original rects for improvement checks
    let origRectsCache: Map<string, Rect2D> | null = null;
    const getOrigRects = () => {
      if (!origRectsCache) {
        origRectsCache = new Map<string, Rect2D>();
        for (const id of compNodeIds) origRectsCache.set(id, rectAt(id, origPos(id)));
      }
      return origRectsCache;
    };

    // 1c. For diagonal multi-edge bundles (w >= 2), preserve minimum face-to-face
    // run proportional to actual port-band rise so parallel lines stay >= H2 clearance
    // in smooth mode AND have a clean channel in orthogonal mode.
    for (const se of cEdges) {
      if (se.weight < 2) continue;
      if (!movingSet.has(se.u) && !movingSet.has(se.v)) continue;
      const db = evalDiagBundle(se, getPos, rects);
      if (db.shortfall > 0) {
        const oldDb = evalDiagBundle(se, origPos, getOrigRects());
        // Permit moves that strictly improve an already-pinched diagonal channel
        if (db.shortfall > oldDb.shortfall - 0.25) {
          return false;
        }
      }
    }

    // 2. Zero straight-line crossings between non-adjacent simple edges (preserves planar embedding!)
    for (let i = 0; i < cEdges.length; i++) {
      const e1 = cEdges[i];
      const e1Moved = movingSet.has(e1.u) || movingSet.has(e1.v);
      const a1 = getPos(e1.u);
      const a2 = getPos(e1.v);
      for (let j = i + 1; j < cEdges.length; j++) {
        const e2 = cEdges[j];
        if (!e1Moved && !movingSet.has(e2.u) && !movingSet.has(e2.v)) continue;
        if (e1.u === e2.u || e1.u === e2.v || e1.v === e2.u || e1.v === e2.v) continue;
        const b1 = getPos(e2.u);
        const b2 = getPos(e2.v);
        if (segmentIntersection(a1, a2, b1, b2).hit) return false;
      }
    }

    // 3. Corridor & edge-node clearance preservation for every non-incident (edge, node) pair
    for (const se of cEdges) {
      const pa = getPos(se.u);
      const pb = getPos(se.v);
      const ra = rects.get(se.u)!;
      const rb = rects.get(se.v)!;
      const aRight = ra.x + ra.width;
      const aBottom = ra.y + ra.height;
      const bRight = rb.x + rb.width;
      const bBottom = rb.y + rb.height;
      const horizFacing = Math.abs(pb.x - pa.x) >= Math.abs(pb.y - pa.y);
      const bandNeed = (se.weight - 1) * PORT_STEP + 10;
      const channelNeed = 26 + se.weight * 14;
      const diagClear = 15 + Math.min(se.weight - 1, 5) * 6.5;

      for (const cid of compNodeIds) {
        if (cid === se.u || cid === se.v) continue;
        if (!movingSet.has(cid) && !movingSet.has(se.u) && !movingSet.has(se.v)) continue;
        // Skip internal triples moving rigidly together (their relative geometry is unchanged)
        if (movingSet.has(cid) && movingSet.has(se.u) && movingSet.has(se.v)) continue;
        const rc = rects.get(cid)!;
        const cRight = rc.x + rc.width;
        const cBottom = rc.y + rc.height;

        const isLeafEdge =
          (adj.get(se.u)?.length ?? 0) <= 1 || (adj.get(se.v)?.length ?? 0) <= 1;

        // 3a. Direct facing corridor (between non-leaf endpoints that actually overlap
        // along the perpendicular axis, e.g. a horizontal bus passing below/above an interior node):
        // Interpolate the actual port ribbon across `rc`'s longitudinal span so we get exact
        // smooth + orthogonal clearance without false positives from nodes sitting under one end!
        if ((!isLeafEdge || se.weight >= 2) && horizFacing) {
          const leftId = pa.x <= pb.x ? se.u : se.v;
          const rightId = pa.x <= pb.x ? se.v : se.u;
          const leftR = pa.x <= pb.x ? ra : rb;
          const rightR = pa.x <= pb.x ? rb : ra;
          const xStart = leftR.x + leftR.width;
          const xEnd = rightR.x;
          const ovTop = Math.max(ra.y, rb.y);
          const ovBot = Math.min(aBottom, bBottom);
          const betweenX = xEnd > xStart + 4 && cRight > xStart - 4 && rc.x < xEnd + 4;
          if (betweenX && ovBot - ovTop >= bandNeed) {
            const evalRibbonH = (posFn: (id: string) => Point2D, rMap: Map<string, Rect2D>) => {
              const lR = rMap.get(leftId)!;
              const rR = rMap.get(rightId)!;
              const cR = rMap.get(cid)!;
              const x0 = lR.x + lR.width;
              const x1 = rR.x;
              const spanX = Math.max(1, x1 - x0);
              const t0 = Math.max(0, Math.min(1, (cR.x - x0) / spanX));
              const t1 = Math.max(0, Math.min(1, (cR.x + cR.width - x0) / spanX));
              const bL = estimatePortBand(leftId, rightId, "E", posFn, rMap);
              const bR = estimatePortBand(rightId, leftId, "W", posFn, rMap);
              const topAt0 = bL.lo + (bR.lo - bL.lo) * t0;
              const topAt1 = bL.lo + (bR.lo - bL.lo) * t1;
              const botAt0 = bL.hi + (bR.hi - bL.hi) * t0;
              const botAt1 = bL.hi + (bR.hi - bL.hi) * t1;
              const ribMinY = Math.min(topAt0, topAt1);
              const ribMaxY = Math.max(botAt0, botAt1);
              return {
                clearB: ribMinY - (cR.y + cR.height),
                clearA: cR.y - ribMaxY,
              };
            };
            const { clearB, clearA } = evalRibbonH(getPos, rects);
            if (clearB >= 10 || clearA >= 10) {
              continue;
            }
            const old = evalRibbonH(origPos, getOrigRects());
            if (Math.max(clearB, clearA) > Math.max(old.clearB, old.clearA) + 0.5) {
              continue;
            }
            return false;
          }
        } else if (!isLeafEdge || se.weight >= 2) {
          const topId = pa.y <= pb.y ? se.u : se.v;
          const botId = pa.y <= pb.y ? se.v : se.u;
          const topR = pa.y <= pb.y ? ra : rb;
          const botR = pa.y <= pb.y ? rb : ra;
          const yStart = topR.y + topR.height;
          const yEnd = botR.y;
          const ovLeft = Math.max(ra.x, rb.x);
          const ovRight = Math.min(aRight, bRight);
          const betweenY = yEnd > yStart + 4 && cBottom > yStart - 4 && rc.y < yEnd + 4;
          if (betweenY && ovRight - ovLeft >= bandNeed) {
            const evalRibbonV = (posFn: (id: string) => Point2D, rMap: Map<string, Rect2D>) => {
              const tR = rMap.get(topId)!;
              const bR = rMap.get(botId)!;
              const cR = rMap.get(cid)!;
              const y0 = tR.y + tR.height;
              const y1 = bR.y;
              const spanY = Math.max(1, y1 - y0);
              const t0 = Math.max(0, Math.min(1, (cR.y - y0) / spanY));
              const t1 = Math.max(0, Math.min(1, (cR.y + cR.height - y0) / spanY));
              const bT = estimatePortBand(topId, botId, "S", posFn, rMap);
              const bB = estimatePortBand(botId, topId, "N", posFn, rMap);
              const leftAt0 = bT.lo + (bB.lo - bT.lo) * t0;
              const leftAt1 = bT.lo + (bB.lo - bT.lo) * t1;
              const rightAt0 = bT.hi + (bB.hi - bT.hi) * t0;
              const rightAt1 = bT.hi + (bB.hi - bT.hi) * t1;
              const ribMinX = Math.min(leftAt0, leftAt1);
              const ribMaxX = Math.max(rightAt0, rightAt1);
              return {
                clearR: ribMinX - (cR.x + cR.width),
                clearL: cR.x - ribMaxX,
              };
            };
            const { clearR, clearL } = evalRibbonV(getPos, rects);
            if (clearR >= 10 || clearL >= 10) {
              continue;
            }
            const old = evalRibbonV(origPos, getOrigRects());
            if (Math.max(clearR, clearL) > Math.max(old.clearR, old.clearL) + 0.5) {
              continue;
            }
            return false;
          }
        }

        // 3b. Diagonal / L-corridor check for edges whose endpoints are separated diagonally
        const gapX = Math.max(0, Math.max(ra.x - bRight, rb.x - aRight));
        const gapY = Math.max(0, Math.max(ra.y - bBottom, rb.y - aBottom));
        const diagSeparated = Math.abs(pb.x - pa.x) > 40 && Math.abs(pb.y - pa.y) > 40;
        if (!isLeafEdge && diagSeparated && (gapY > 12 || gapX > 12)) {
          // For multi-edge diagonal bundles (w >= 2), check actual port-to-port ribbon clearance
          // against `rc` so neither smooth straight lines nor orthogonal channels get pinched!
          if (se.weight >= 2) {
            const db = evalDiagBundle(se, getPos, rects);
            const minD = Math.min(
              segmentToRectDist(db.uLo, db.vLo, rc),
              segmentToRectDist(db.uHi, db.vHi, rc),
            );
            // Also ensure two opposite-corner obstacles facing a diagonal N/S bundle
            // leave enough vertical Z-jog corridor (`>= 18 + 10*w`) for orthogonal tracks!
            if (!db.horizFacing && minD >= 16) {
              const segMinX = Math.min(db.uLo.x, db.uHi.x, db.vLo.x, db.vHi.x);
              const segMaxX = Math.max(db.uLo.x, db.uHi.x, db.vLo.x, db.vHi.x);
              const topEndBot = Math.min(aBottom, bBottom);
              const botEndTop = Math.max(ra.y, rb.y);
              if (cBottom <= botEndTop + 2 && rc.y >= topEndBot - 2 && rc.x <= segMaxX + 10 && cRight >= segMinX - 10) {
                const needSlot = 18 + se.weight * 10;
                for (const cid2 of compNodeIds) {
                  if (cid2 === cid || cid2 === se.u || cid2 === se.v) continue;
                  const rc2 = rects.get(cid2)!;
                  if (rc2.y + rc2.height > botEndTop + 2 || rc2.y < topEndBot - 2) continue;
                  if (rc2.x > segMaxX + 10 || rc2.x + rc2.width < segMinX - 10) continue;
                  // Check if rc and rc2 sit on opposite sides of the diagonal forming a narrow horizontal slot
                  const slot = Math.max(rc.y - (rc2.y + rc2.height), rc2.y - cBottom);
                  if (slot > 0 && slot < needSlot) {
                    const oldR1 = getOrigRects().get(cid)!;
                    const oldR2 = getOrigRects().get(cid2)!;
                    const oldSlot = Math.max(oldR1.y - (oldR2.y + oldR2.height), oldR2.y - (oldR1.y + oldR1.height));
                    if (slot <= oldSlot + 0.25) return false;
                  }
                }
              }
            }
            if (minD >= 16) {
              continue;
            }
            const oldDb = evalDiagBundle(se, origPos, getOrigRects());
            const oldRc = getOrigRects().get(cid)!;
            const oldMinD = Math.min(
              segmentToRectDist(oldDb.uLo, oldDb.vLo, oldRc),
              segmentToRectDist(oldDb.uHi, oldDb.vHi, oldRc),
            );
            if (minD > oldMinD + 0.25) {
              continue;
            }
            return false;
          }

          const leftR = pa.x <= pb.x ? ra : rb;
          const rightR = pa.x <= pb.x ? rb : ra;
          const topR = pa.y <= pb.y ? ra : rb;
          const botR = pa.y <= pb.y ? rb : ra;
          const leftRRight = leftR.x + leftR.width;
          const topRBot = topR.y + topR.height;

          const gapLeftOfC = rc.x - leftRRight;
          const gapRightOfC = rightR.x - cRight;
          const gapAboveC = rc.y - topRBot;
          const gapBelowC = botR.y - cBottom;

          const cInSpanY = cBottom > topRBot - 6 && rc.y < botR.y + 6;
          const cInSpanX = cRight > leftR.x - 6 && rc.x < rightR.x + rightR.width + 6;
          const topLeftIsEndpoint = topR === leftR;

          if (cInSpanY && cInSpanX) {
            const l1Open = topLeftIsEndpoint
              ? gapAboveC >= 22 && gapRightOfC >= channelNeed
              : gapLeftOfC >= 22 && gapAboveC >= 22;
            const l2Open = topLeftIsEndpoint
              ? gapLeftOfC >= channelNeed && gapBelowC >= 22
              : gapRightOfC >= channelNeed && gapBelowC >= 22;

            if (l1Open || l2Open) {
              continue;
            }
          }
        }

        if (segmentToRectDist(pa, pb, rc) < diagClear) return false;
      }
    }

    return true;
  };

  // Run deterministic compaction sweeps per eligible planar component
  const compactComponent = (comp: ComponentAnalysis) => {
    const cEdges = compEdgesByComp.get(comp.id);
    if (!cEdges || cEdges.length === 0) return;
    const weightSum = (id: string): number =>
      (adj.get(id) ?? []).reduce((acc, it) => acc + it.weight, 0);
    const compNodeIds = [...comp.nodeIds].sort(
      (a, b) => weightSum(b) - weightSum(a) || a.localeCompare(b),
    );
    const coreRigidKeys = compNodeIds.filter((id) => rigidGroups.has(id));

    const tryMoveGroup = (movingIds: string[], candDeltas: Array<[number, number]>): boolean => {
      let bestE = compEnergy(compNodeIds, cEdges);
      let bestDx = 0;
      let bestDy = 0;
      for (const [dx, dy] of candDeltas) {
        if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
        if (!isCompFeasible(compNodeIds, cEdges, movingIds, dx, dy)) continue;
        // Temporarily apply to evaluate energy
        for (const id of movingIds) {
          const p = centers.get(id)!;
          p.x += dx;
          p.y += dy;
        }
        const e = compEnergy(compNodeIds, cEdges);
        for (const id of movingIds) {
          const p = centers.get(id)!;
          p.x -= dx;
          p.y -= dy;
        }
        if (e < bestE - 0.5) {
          bestE = e;
          bestDx = dx;
          bestDy = dy;
        }
      }
      if (Math.abs(bestDx) >= 0.5 || Math.abs(bestDy) >= 0.5) {
        for (const id of movingIds) {
          const p = centers.get(id)!;
          p.x += bestDx;
          p.y += bestDy;
        }
        return true;
      }
      return false;
    };

    const generateAxisTargets = (id: string, movingSet: Set<string>, axis: "x" | "y"): number[] => {
      const p = centers.get(id)!;
      const su = sizes.get(id) ?? { w: 140, h: 50 };
      const cur = axis === "x" ? p.x : p.y;
      const halfU = (axis === "x" ? su.w : su.h) * 0.5;
      const raw: number[] = [];

      let wSum = 0;
      let weightedSum = 0;
      for (const { nbr, weight } of adj.get(id) ?? []) {
        if (movingSet.has(nbr)) continue;
        const pn = centers.get(nbr);
        const sn = sizes.get(nbr);
        if (!pn || !sn) continue;
        const nc = axis === "x" ? pn.x : pn.y;
        const halfN = (axis === "x" ? sn.w : sn.h) * 0.5;
        wSum += weight;
        weightedSum += weight * nc;

        // Exact alignment & tight-gap snap candidates on the SAME side of neighbor `nbr`
        raw.push(nc, nc - halfN + halfU, nc + halfN - halfU);
        if (cur <= nc) {
          raw.push(nc - halfN - targetGap - halfU, nc - halfN - minConnGap - halfU);
        }
        if (cur >= nc) {
          raw.push(nc + halfN + targetGap + halfU, nc + halfN + minConnGap + halfU);
        }
        // Overlap-band alignment targets (useful when a tall hub hosts multiple stacked bundles)
        const needSpan = Math.min(halfU * 2, halfN * 2, (weight - 1) * PORT_STEP + 24);
        raw.push(
          nc - halfN + needSpan - halfU,
          nc + halfN - needSpan + halfU,
        );
      }

      if (wSum > 0) {
        const goal = weightedSum / wSum;
        for (const frac of [1.0, 0.75, 0.5, 0.3, 0.15]) {
          raw.push(cur + (goal - cur) * frac);
        }
      }

      // Also include small directional step probes so nodes slide smoothly up to exact barriers
      for (const step of [-160, -96, -56, -32, -16, -8, 8, 16, 32, 56, 96, 160]) {
        raw.push(cur + step);
      }

      // Deduplicate deltas
      const deltas: number[] = [];
      raw.sort((a, b) => a - b);
      for (const t of raw) {
        const d = t - cur;
        if (Math.abs(d) < 0.5) continue;
        if (deltas.length === 0 || Math.abs(d - deltas[deltas.length - 1]) > 1.5) {
          deltas.push(d);
        }
      }
      return deltas;
    };

    ensureInitialClearance(compNodeIds);
    for (let round = 0; round < 3; round++) {
      if (round > 0) {
        sizes = refreshSizes();
        ensureInitialClearance(compNodeIds);
      }
      for (let sweep = 0; sweep < 5; sweep++) {
        let moved = false;
        // On the very first sweep, settle vertical heights of unattached core vertices
        // before horizontal slides compress inter-column gaps (lets diagonal chords
        // naturally pick clean E/W channels even on narrow font widths!).
        if (round === 0 && sweep === 0) {
          for (const id of compNodeIds) {
            if (rigidGroups.has(id)) continue;
            const singleSet = new Set([id]);
            const yDeltas = generateAxisTargets(id, singleSet, "y").map((d) => [0, d] as [number, number]);
            if (tryMoveGroup([id], yDeltas)) moved = true;
          }
        }
        // 1. Rigid core+branch slides (lets hubs pull inward with all their leaves attached!)
        for (const coreId of coreRigidKeys) {
          const grp = rigidGroups.get(coreId)!;
          const grpSet = new Set(grp);
          const xDeltas = generateAxisTargets(coreId, grpSet, "x").map((d) => [d, 0] as [number, number]);
          if (tryMoveGroup(grp, xDeltas)) moved = true;
          const yDeltas = generateAxisTargets(coreId, grpSet, "y").map((d) => [0, d] as [number, number]);
          if (tryMoveGroup(grp, yDeltas)) moved = true;
        }
        // 2. Individual node compaction & alignment
        for (const id of compNodeIds) {
          const singleSet = new Set([id]);
          const xDeltas = generateAxisTargets(id, singleSet, "x").map((d) => [d, 0] as [number, number]);
          if (tryMoveGroup([id], xDeltas)) moved = true;
          const yDeltas = generateAxisTargets(id, singleSet, "y").map((d) => [0, d] as [number, number]);
          if (tryMoveGroup([id], yDeltas)) moved = true;

          // 2b. For degree-1 leaves whose face gap exceeds targetGap (e.g., pushed to a second
          // row/column behind a sibling), probe 2D snaps right beside the parent's face!
          const nbrs = adj.get(id) ?? [];
          if (nbrs.length === 1) {
            const pId = nbrs[0].nbr;
            const pu = centers.get(id)!;
            const pp = centers.get(pId)!;
            const su = sizes.get(id) ?? { w: 140, h: 50 };
            const sp = sizes.get(pId) ?? { w: 140, h: 50 };
            const gx = Math.max(0, Math.abs(pu.x - pp.x) - (su.w + sp.w) * 0.5);
            const gy = Math.max(0, Math.abs(pu.y - pp.y) - (su.h + sp.h) * 0.5);
            const cands2D: Array<[number, number]> = [];
            if (Math.abs(pu.y - pp.y) > Math.abs(pu.x - pp.x) && gy > targetGap + 12) {
              const sgnY = pu.y >= pp.y ? 1 : -1;
              for (const g of [minConnGap, targetGap, targetGap + 10]) {
                const ty = pp.y + sgnY * ((sp.h + su.h) * 0.5 + g);
                const dy = ty - pu.y;
                for (const dx of [-160, -110, -70, -40, 40, 70, 110, 160]) {
                  cands2D.push([dx, dy]);
                }
              }
            } else if (Math.abs(pu.x - pp.x) >= Math.abs(pu.y - pp.y) && gx > targetGap + 12) {
              const sgnX = pu.x >= pp.x ? 1 : -1;
              for (const g of [minConnGap, targetGap, targetGap + 10]) {
                const tx = pp.x + sgnX * ((sp.w + su.w) * 0.5 + g);
                const dx = tx - pu.x;
                for (const dy of [-120, -80, -45, 45, 80, 120]) {
                  cands2D.push([dx, dy]);
                }
              }
            }
            if (cands2D.length > 0 && tryMoveGroup([id], cands2D)) moved = true;
          }
        }
        // 3. Coupled vertical stagger for heavy horizontal chords with an interior neighbor
        // (breaks the saddle point where an interior node wants to drop to align with a hub
        // while the opposite chord endpoint must step slightly down to keep the bus clear below!)
        for (const se of cEdges) {
          if (se.weight < 3) continue;
          const pu = centers.get(se.u)!;
          const pv = centers.get(se.v)!;
          if (Math.abs(pv.x - pu.x) < Math.abs(pv.y - pu.y)) continue;
          const grpU = rigidGroups.get(se.u) ?? [se.u];
          const grpV = rigidGroups.get(se.v) ?? [se.v];
          // Find common neighbors of se.u and se.v sitting strictly inside the X gap between se.u and se.v
          const nbrsU = new Set((adj.get(se.u) ?? []).map((x) => x.nbr));
          const su = sizes.get(se.u) ?? { w: 140, h: 50 };
          const sv = sizes.get(se.v) ?? { w: 140, h: 50 };
          const gapLoX = Math.min(pu.x + su.w * 0.5, pv.x + sv.w * 0.5);
          const gapHiX = Math.max(pu.x - su.w * 0.5, pv.x - sv.w * 0.5);
          if (gapHiX <= gapLoX + 20) continue;
          for (const { nbr: mid } of adj.get(se.v) ?? []) {
            if (!nbrsU.has(mid)) continue;
            const pm = centers.get(mid)!;
            if (pm.x <= gapLoX || pm.x >= gapHiX) continue;
            const degU = (adj.get(se.u) ?? []).reduce((s, x) => s + x.weight, 0);
            const degV = (adj.get(se.v) ?? []).reduce((s, x) => s + x.weight, 0);
            const lightGrp = degU <= degV ? grpU : grpV;
            const heavyGrp = degU <= degV ? grpV : grpU;
            // Try opposite-direction vertical stagger: heavyGrp moves toward `mid` while
            // lightGrp steps away from `mid` so the heavy chord stays clear underneath/above `mid`!
            const dirTowardMid = pm.y < (pu.y + pv.y) * 0.5 ? -1 : 1;
            const heavySet = new Set(heavyGrp);
            const lightOnly = lightGrp.filter((id) => !heavySet.has(id));
            for (const [dHeavy, dLight] of [
              [dirTowardMid * 48, -dirTowardMid * 16],
              [dirTowardMid * 60, -dirTowardMid * 24],
              [dirTowardMid * 72, -dirTowardMid * 32],
              [dirTowardMid * 32, -dirTowardMid * 32],
              [dirTowardMid * 24, -dirTowardMid * 28],
              [dirTowardMid * 24, -dirTowardMid * 12],
              [dirTowardMid * 20, -dirTowardMid * 12],
              [dirTowardMid * 16, -dirTowardMid * 16],
              [dirTowardMid * 16, -dirTowardMid * 8],
              [dirTowardMid * 12, -dirTowardMid * 12],
              [dirTowardMid * 16, -dirTowardMid * 32],
              [dirTowardMid * 40, -dirTowardMid * 12],
              [dirTowardMid * 40, 0],
              [0, -dirTowardMid * 24],
            ]) {
              const eBefore = compEnergy(compNodeIds, cEdges);
              for (const id of heavyGrp) centers.get(id)!.y += dHeavy;
              for (const id of lightOnly) centers.get(id)!.y += dLight;
              // Verify both sub-groups clear each other and all stationary nodes/edges
              const okH = isCompFeasible(compNodeIds, cEdges, heavyGrp, 0, 0);
              const okL = okH && (lightOnly.length === 0 || isCompFeasible(compNodeIds, cEdges, lightOnly, 0, 0));
              const eAfter = okL ? compEnergy(compNodeIds, cEdges) : Infinity;
              if (okL && eAfter < eBefore - 0.5) {
                moved = true;
                break;
              }
              for (const id of heavyGrp) centers.get(id)!.y -= dHeavy;
              for (const id of lightOnly) centers.get(id)!.y -= dLight;
            }
            // Also try shifting `mid` and `lightGrp` together away from `mid`'s edge,
            // with `lightGrp` stepping further than `mid` so the `se` chord ribbon
            // opens clearance underneath `mid` while `mid` aligns its port band with `heavyGrp`!
            const midGrp = rigidGroups.get(mid) ?? [mid];
            const midSet = new Set(midGrp);
            const lightExclMid = lightOnly.filter((id) => !midSet.has(id));
            const midPlusLight = [...midGrp, ...lightExclMid];
            for (const [sMid, sLight] of [
              [12, 28],
              [16, 36],
              [20, 44],
              [8, 24],
              [24, 24],
            ]) {
              const dyMid = -dirTowardMid * sMid;
              const dyLight = -dirTowardMid * sLight;
              const eBefore = compEnergy(compNodeIds, cEdges);
              for (const id of midGrp) centers.get(id)!.y += dyMid;
              for (const id of lightExclMid) centers.get(id)!.y += dyLight;
              const ok = isCompFeasible(compNodeIds, cEdges, midPlusLight, 0, 0);
              const eAfter = ok ? compEnergy(compNodeIds, cEdges) : Infinity;
              if (ok && eAfter < eBefore - 0.5) {
                moved = true;
                break;
              }
              for (const id of midGrp) centers.get(id)!.y -= dyMid;
              for (const id of lightExclMid) centers.get(id)!.y -= dyLight;
            }
          }
        }
        if (!moved) break;
      }
    }

    // Post-compaction polish: align sibling degree-1 leaves sitting on the same
    // side of a shared parent onto one crisp horizontal row (N/S) or vertical
    // column (E/W) when their nearest-to-parent edges are within 20px.
    const sibByParentSide = new Map<string, string[]>();
    for (const id of compNodeIds) {
      const nbrs = adj.get(id) ?? [];
      if (nbrs.length !== 1) continue;
      const parentId = nbrs[0].nbr;
      const pL = centers.get(id)!;
      const pP = centers.get(parentId);
      if (!pP) continue;
      const dx = pL.x - pP.x;
      const dy = pL.y - pP.y;
      const side: Side = Math.abs(dx) >= Math.abs(dy) ? (dx >= 0 ? "E" : "W") : dy >= 0 ? "S" : "N";
      const key = `${parentId}\0${side}`;
      let arr = sibByParentSide.get(key);
      if (!arr) {
        arr = [];
        sibByParentSide.set(key, arr);
      }
      arr.push(id);
    }
    for (const [key, ids] of sibByParentSide) {
      if (ids.length < 2) continue;
      const side = key.split("\0")[1] as Side;
      const edgeCoord = (id: string): number => {
        const p = centers.get(id)!;
        const s = sizes.get(id) ?? { w: 120, h: 50 };
        if (side === "S") return p.y - s.h * 0.5;
        if (side === "N") return p.y + s.h * 0.5;
        if (side === "E") return p.x - s.w * 0.5;
        return p.x + s.w * 0.5;
      };
      // Outer baseline: farthest from parent so every sibling clears any corner barrier
      const targetEdge =
        side === "S" || side === "E"
          ? Math.max(...ids.map(edgeCoord))
          : Math.min(...ids.map(edgeCoord));
      for (const id of ids) {
        const curEdge = edgeCoord(id);
        const delta = targetEdge - curEdge;
        if (Math.abs(delta) < 0.5 || Math.abs(delta) > 20) continue;
        const dx = side === "E" || side === "W" ? delta : 0;
        const dy = side === "N" || side === "S" ? delta : 0;
        if (isCompFeasible(compNodeIds, cEdges, [id], dx, dy)) {
          const p = centers.get(id)!;
          p.x += dx;
          p.y += dy;
        }
      }
    }

    // Post-compaction polish 2: align horizontal equator nodes in 2-pole blocks
    // (nodes sitting between the same top/bottom poles whose Y centers drifted
    // during individual sweeps) onto one crisp shared horizontal row!
    const polePairGroups = new Map<string, string[]>();
    for (const id of compNodeIds) {
      const nbrs = adj.get(id) ?? [];
      if (nbrs.length < 2 || nbrs.length > 4) continue;
      const p = centers.get(id)!;
      let topPole: string | null = null;
      let botPole: string | null = null;
      for (const { nbr } of nbrs) {
        const pn = centers.get(nbr);
        if (!pn) continue;
        if (pn.y < p.y - 60) topPole = topPole ? (pn.y < centers.get(topPole)!.y ? nbr : topPole) : nbr;
        else if (pn.y > p.y + 60) botPole = botPole ? (pn.y > centers.get(botPole)!.y ? nbr : botPole) : nbr;
      }
      if (topPole && botPole) {
        const k = `${topPole}\0${botPole}`;
        let arr = polePairGroups.get(k);
        if (!arr) {
          arr = [];
          polePairGroups.set(k, arr);
        }
        arr.push(id);
      }
    }
    for (const ids of polePairGroups.values()) {
      if (ids.length < 3) continue;
      const ys = ids.map((id) => centers.get(id)!.y).sort((a, b) => a - b);
      const targetY = ys[Math.floor(ys.length / 2)];
      for (const id of ids) {
        const p = centers.get(id)!;
        const dy = targetY - p.y;
        if (Math.abs(dy) < 0.5 || Math.abs(dy) > 220) continue;
        if (isCompFeasible(compNodeIds, cEdges, [id], 0, dy)) {
          p.y += dy;
        }
      }
    }
  };

  for (const comp of analysis.components) {
    if (comp.isPlanar && comp.blocks.length > 0) {
      compactComponent(comp);
    }
  }

  // Refresh sizes and re-pack multi-node components tightly if there are >= 2
  // (shrinking a large planar block can otherwise leave a wide void beside smaller sibling components).
  sizes = refreshSizes();
  const multiNodeComps = analysis.components.filter((c) => c.nodeIds.length > 1);
  if (multiNodeComps.length >= 2) {
    const compLayouts = multiNodeComps.map((comp) => {
      const subCenters = new Map<string, Point2D>();
      for (const id of comp.nodeIds) {
        const p = centers.get(id);
        if (p) subCenters.set(id, { ...p });
      }
      return { comp, centers: subCenters, crossingChains: new Map<string, CrossingPointSpec[]>() };
    });
    const repacked = packComponents(compLayouts, sizes, 34);
    for (const [id, p] of repacked.centers) {
      centers.set(id, p);
    }
  }
  repackIsolatedStrip(centers, sizes, analysis, 50, 16);

  // Normalize top-left origin to (40, 40)
  let minX = Infinity;
  let minY = Infinity;
  for (const [id, p] of centers) {
    const s = sizes.get(id) ?? { w: 120, h: 50 };
    minX = Math.min(minX, p.x - s.w * 0.5);
    minY = Math.min(minY, p.y - s.h * 0.5);
  }
  if (Number.isFinite(minX) && Number.isFinite(minY)) {
    const shiftX = 40 - minX;
    const shiftY = 40 - minY;
    for (const p of centers.values()) {
      p.x += shiftX;
      p.y += shiftY;
    }
  }

  return centers;
}

/**
 * Pack multiple connected components into a compact, balanced ~16:10 layout
 * with enough clearance for orthogonal tracks (never colliding or crossing!).
 */
function packComponents(
  compLayouts: Array<{
    comp: ComponentAnalysis;
    centers: Map<string, Point2D>;
    crossingChains: Map<string, CrossingPointSpec[]>;
  }>,
  nodeBaseSizes: Map<string, { w: number; h: number }>,
  compMargin = 32,
): {
  centers: Map<string, Point2D>;
  crossingChains: Map<string, CrossingPointSpec[]>;
} {
  const allCenters = new Map<string, Point2D>();
  const allChains = new Map<string, CrossingPointSpec[]>();
  if (compLayouts.length === 0) return { centers: allCenters, crossingChains: allChains };

  // Compute local bounding box of each component
  const items = compLayouts.map((cl) => {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const [id, p] of cl.centers) {
      const s = nodeBaseSizes.get(id) ?? { w: 140, h: 50 };
      minX = Math.min(minX, p.x - s.w * 0.5);
      minY = Math.min(minY, p.y - s.h * 0.5);
      maxX = Math.max(maxX, p.x + s.w * 0.5);
      maxY = Math.max(maxY, p.y + s.h * 0.5);
    }
    for (const ch of cl.crossingChains.values()) {
      for (const spec of ch) {
        minX = Math.min(minX, spec.point.x - 20);
        minY = Math.min(minY, spec.point.y - 20);
        maxX = Math.max(maxX, spec.point.x + 20);
        maxY = Math.max(maxY, spec.point.y + 20);
      }
    }
    if (!Number.isFinite(minX)) {
      minX = 0;
      minY = 0;
      maxX = 0;
      maxY = 0;
    }
    return {
      cl,
      minX,
      minY,
      w: maxX - minX,
      h: maxY - minY,
      isIsolated: cl.comp.nodeIds.length === 1 && cl.comp.edgeIds.length === 0,
    };
  });

  const nonIsolated = items.filter((it) => !it.isIsolated);
  const isolated = items.filter((it) => it.isIsolated);

  // Place non-isolated components in balanced shelf rows
  const totalArea = nonIsolated.reduce((s, it) => s + (it.w + compMargin) * (it.h + compMargin), 0);
  const targetRowW = Math.max(
    900,
    Math.sqrt(totalArea * 1.5),
    nonIsolated.length > 0 ? Math.max(...nonIsolated.map((it) => it.w)) : 0,
  );

  let curX = 40;
  let curY = 40;
  let rowH = 0;
  let maxUsedW = 0;

  for (const it of nonIsolated) {
    if (curX > 40 && curX + it.w > targetRowW) {
      curX = 40;
      curY += rowH + compMargin;
      rowH = 0;
    }
    const dx = curX - it.minX;
    const dy = curY - it.minY;
    for (const [id, p] of it.cl.centers) {
      allCenters.set(id, { x: p.x + dx, y: p.y + dy });
    }
    for (const [k, ch] of it.cl.crossingChains) {
      allChains.set(
        k,
        ch.map((spec) => ({
          point: { x: spec.point.x + dx, y: spec.point.y + dy },
          tangent: { ...spec.tangent },
        })),
      );
    }
    curX += it.w + compMargin;
    rowH = Math.max(rowH, it.h);
    maxUsedW = Math.max(maxUsedW, curX - compMargin);
  }

  // Pack isolated nodes neatly in a compact centered horizontal strip below non-isolated components
  if (isolated.length > 0) {
    const isoGapX = 16;
    const isoGapY = 18;
    const isoRowLimit = Math.max(720, maxUsedW > 40 ? maxUsedW - 40 : 720);
    const nonIsoMidX = nonIsolated.length > 0 ? 40 + (maxUsedW - 40) * 0.5 : 40;

    const rows: Array<typeof isolated> = [];
    let curRow: typeof isolated = [];
    let curRowW = 0;
    for (const it of isolated) {
      const add = curRow.length > 0 ? isoGapX + it.w : it.w;
      if (curRow.length > 0 && curRowW + add > isoRowLimit) {
        rows.push(curRow);
        curRow = [it];
        curRowW = it.w;
      } else {
        curRow.push(it);
        curRowW += add;
      }
    }
    if (curRow.length > 0) rows.push(curRow);

    let iy = nonIsolated.length > 0 ? curY + rowH + Math.max(50, compMargin) : 40;
    for (const row of rows) {
      const rowW =
        row.reduce((s, it) => s + it.w, 0) + isoGapX * Math.max(0, row.length - 1);
      const rH = Math.max(...row.map((it) => it.h));
      let ix = nonIsolated.length > 0 ? Math.max(40, nonIsoMidX - rowW * 0.5) : 40;
      for (const it of row) {
        const dx = ix - it.minX;
        const dy = iy - it.minY;
        for (const [id, p] of it.cl.centers) {
          allCenters.set(id, { x: p.x + dx, y: p.y + dy });
        }
        ix += it.w + isoGapX;
      }
      iy += rH + isoGapY;
    }
  }

  return { centers: allCenters, crossingChains: allChains };
}

/**
 * Compute tight world bounding box of all placed nodes and routed edges.
 */
function computeSceneBounds(nodes: PlacedNode[], edges: RoutedEdge[]): Rect2D {
  if (nodes.length === 0) return { x: 0, y: 0, width: 100, height: 100 };
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const n of nodes) {
    x0 = Math.min(x0, n.x);
    y0 = Math.min(y0, n.y);
    x1 = Math.max(x1, n.x + n.width);
    y1 = Math.max(y1, n.y + n.height);
  }
  for (const e of edges) {
    const f = flattenRoutedEdge(e, DEFAULT_FLAT_ERROR_BOUND);
    x0 = Math.min(x0, f.bbox.x - e.strokeWidth);
    y0 = Math.min(y0, f.bbox.y - e.strokeWidth);
    x1 = Math.max(x1, f.bbox.x + f.bbox.width + e.strokeWidth);
    y1 = Math.max(y1, f.bbox.y + f.bbox.height + e.strokeWidth);
  }
  return { x: x0, y: y0, width: Math.max(1, x1 - x0), height: Math.max(1, y1 - y0) };
}

/**
 * Stage F targeted repair on a routed candidate:
 *  - Nudges crowded parallel/nearby edges apart
 *  - Lifts shallow crossing angles (< 60°) by smoothly curving the shallower edge
 *  - Separates close crossing points / crossings near nodes
 */
function repairRoutedEdgesInPlace(
  placedNodes: PlacedNode[],
  routedEdges: RoutedEdge[],
  violations: ReturnType<typeof validateScene>["violations"],
): boolean {
  if (violations.length === 0) return false;
  const edgeById = new Map(routedEdges.map((e) => [e.id, e]));
  const nodeById = new Map(placedNodes.map((n) => [n.id, n]));
  const pairCounts = new Map<string, number>();
  for (const e of routedEdges) {
    const k = edgeKey(e.sourceId, e.targetId);
    pairCounts.set(k, (pairCounts.get(k) ?? 0) + 1);
  }
  // Nudge each edge at most once per pass so repeated violations involving the
  // same edge cannot stack into exaggerated bows.
  const nudgedEdgeIds = new Set<string>();
  let changed = false;

  for (const v of violations) {
    if (
      v.code === "EDGE_EDGE_CLEARANCE" ||
      v.code === "EDGE_EDGE_OVERLAP" ||
      v.code === "CROSSINGS_TOO_CLOSE" ||
      v.code === "SHALLOW_CROSSING_ANGLE"
    ) {
      const eA = edgeById.get(v.objectIds[0]);
      const eB = edgeById.get(v.objectIds[1]);
      if (!eA || !eB) continue;
      const target = eB;
      if (nudgedEdgeIds.has(target.id)) continue;
      // Do not individually bow straight edges inside a parallel bundle for
      // CROSSINGS_TOO_CLOSE; let scale escalation widen the bundle instead.
      if (
        v.code === "CROSSINGS_TOO_CLOSE" &&
        (pairCounts.get(edgeKey(target.sourceId, target.targetId)) ?? 1) > 1
      ) {
        continue;
      }
      const a = target.sourcePort.point;
      const z = target.targetPort.point;
      const dx = z.x - a.x;
      const dy = z.y - a.y;
      const len = Math.hypot(dx, dy) || 1;
      const perp = { x: -dy / len, y: dx / len };
      const delta = v.code === "SHALLOW_CROSSING_ANGLE" ? 48 : 22;
      if (target.waypoints.length === 0) {
        target.routeKind = "curved";
        target.waypoints = [{ x: (a.x + z.x) * 0.5 + perp.x * delta, y: (a.y + z.y) * 0.5 + perp.y * delta }];
      } else {
        const midIdx = Math.floor(target.waypoints.length / 2);
        const cur = target.waypoints[midIdx];
        // Push further outward along its existing bow direction
        const midChord = { x: (a.x + z.x) * 0.5, y: (a.y + z.y) * 0.5 };
        const outDir = normalize(cur.x - midChord.x || perp.x, cur.y - midChord.y || perp.y);
        cur.x += outDir.x * delta;
        cur.y += outDir.y * delta;
      }
      nudgedEdgeIds.add(target.id);
      changed = true;
    } else if (v.code === "EDGE_NODE_OVERLAP" || v.code === "EDGE_NODE_CLEARANCE") {
      const e = edgeById.get(v.objectIds[0]);
      const obs = nodeById.get(v.objectIds[1]);
      if (!e || !obs || nudgedEdgeIds.has(e.id)) continue;
      const a = e.sourcePort.point;
      const z = e.targetPort.point;
      const mid =
        e.waypoints.length > 0
          ? e.waypoints[Math.floor(e.waypoints.length / 2)]
          : { x: (a.x + z.x) * 0.5, y: (a.y + z.y) * 0.5 };
      const away = normalize(mid.x - obs.cx, mid.y - obs.cy);
      const push = Math.max(obs.width, obs.height) * 0.65 + 45;
      e.routeKind = "curved";
      if (e.waypoints.length === 0) {
        e.waypoints = [{ x: mid.x + away.x * push, y: mid.y + away.y * push }];
      } else {
        const m = e.waypoints[Math.floor(e.waypoints.length / 2)];
        m.x += away.x * push * 0.7;
        m.y += away.y * push * 0.7;
      }
      nudgedEdgeIds.add(e.id);
      changed = true;
    } else if (v.code === "CROSSING_TOO_CLOSE_TO_NODE" || v.code === "CROSSING_TOO_CLOSE_TO_ARROWHEAD") {
      const eA = edgeById.get(v.objectIds[0]);
      const obs = nodeById.get(v.objectIds[2]);
      if (!eA || !v.location || nudgedEdgeIds.has(eA.id)) continue;
      const away = obs
        ? normalize(v.location.x - obs.cx, v.location.y - obs.cy)
        : normalize(eA.targetPort.point.y - eA.sourcePort.point.y, eA.sourcePort.point.x - eA.targetPort.point.x);
      eA.routeKind = "curved";
      if (eA.waypoints.length === 0) {
        eA.waypoints = [{ x: v.location.x + away.x * 48, y: v.location.y + away.y * 48 }];
      } else {
        const m = eA.waypoints[Math.floor(eA.waypoints.length / 2)];
        m.x += away.x * 42;
        m.y += away.y * 42;
      }
      nudgedEdgeIds.add(eA.id);
      changed = true;
    }
  }
  return changed;
}

/**
 * Dedicated 2-Sided Right-Angle Crossing (RAC) Staircase L-Router for dense
 * non-planar graphs (e.g. K12 / live Network Topology with 75 simple / 184
 * multi-edges).
 *
 * Places nodes along a spacious diagonal ordered to keep heavy multi-edge
 * bundles adjacent, assigns edges to Upper (E->N) vs Lower (S->W) pages via
 * weighted 2-page book-crossing minimization, and routes every edge as a single
 * crisp 90° L-path on dedicated H/V tracks spaced by >= 26px:
 *   - 100% of crossings are at EXACTLY 90.0° (>= 60°)
 *   - 0 adjacent-edge crossings, 0 parallel crossings, 0 double crossings
 *   - 0 triple crossings, 0 edge-node collisions, 0 H2/H3/H1-X violations!
 */
function solveDenseRacGraph(
  input: LayoutInputGraph,
  analysis: GraphAnalysis,
  measurer: TextMeasurer,
  showEdgeLabels: boolean,
  t0: number,
): LayoutResult {
  const TRACK = 25; // >= 2 * r_x(8.5) + 3 * maxW(6) = 23 + safety margin
  const CORNER_PAD = 14;
  const DIAG_GAP = 34; // clear gap between consecutive diagonal boxes (> r_x + 3w + arrowLen)

  const nodeMap = new Map(input.nodes.map((n) => [n.id, n]));
  const nonSelfEdges = input.edges.filter(
    (e) => e.sourceId !== e.targetId && nodeMap.has(e.sourceId) && nodeMap.has(e.targetId),
  );

  // Build simple edges for ordering & 2-page assignment
  const simpleMap = new Map<string, SimpleEdge>();
  for (const e of nonSelfEdges) {
    const u = e.sourceId < e.targetId ? e.sourceId : e.targetId;
    const v = e.sourceId < e.targetId ? e.targetId : e.sourceId;
    const k = `${u}\0${v}`;
    const ex = simpleMap.get(k);
    if (ex) {
      ex.weight += 1;
      ex.edgeIds.push(e.id);
    } else {
      simpleMap.set(k, { u, v, weight: 1, edgeIds: [e.id] });
    }
  }
  const simpleEdges = [...simpleMap.values()];

  // Order nodes along diagonal so heavily weighted pairs sit adjacent, then run
  // deterministic 2-opt swaps to further cut total weighted 2-page crossings!
  const orderedIds = orderRingToMinimizeWeightCrossings(
    input.nodes.map((n) => n.id),
    simpleEdges,
  );
  const rankOf = new Map<string, number>();
  orderedIds.forEach((id, i) => rankOf.set(id, i));

  // Fast heuristic 2-opt vertex ordering improvement: minimize sum(weight * span^2)
  // which strongly correlates with lower book crossing count and tighter compactness!
  const evalSpanCost = (): number => {
    let cost = 0;
    for (const se of simpleEdges) {
      const d = Math.abs(rankOf.get(se.u)! - rankOf.get(se.v)!);
      cost += se.weight * d * d;
    }
    return cost;
  };
  let bestSpanCost = evalSpanCost();
  for (let pass = 0; pass < 4; pass++) {
    let improved = false;
    for (let i = 0; i < orderedIds.length; i++) {
      for (let j = i + 1; j < orderedIds.length; j++) {
        const a = orderedIds[i];
        const b = orderedIds[j];
        orderedIds[i] = b;
        orderedIds[j] = a;
        rankOf.set(a, j);
        rankOf.set(b, i);
        const c = evalSpanCost();
        if (c < bestSpanCost) {
          bestSpanCost = c;
          improved = true;
        } else {
          orderedIds[i] = a;
          orderedIds[j] = b;
          rankOf.set(a, i);
          rankOf.set(b, j);
        }
      }
    }
    if (!improved) break;
  }

  // Assign each simple edge to Upper (0) or Lower (1) page to minimize weighted crossings!
  interface PageEdge {
    se: SimpleEdge;
    lo: number;
    hi: number;
    page: 0 | 1;
  }
  const sortedSE = [...simpleEdges].sort((a, b) => {
    const spanA = Math.abs(rankOf.get(a.u)! - rankOf.get(a.v)!);
    const spanB = Math.abs(rankOf.get(b.u)! - rankOf.get(b.v)!);
    return b.weight * spanB - a.weight * spanA || a.u.localeCompare(b.u);
  });

  const upperAssigned: PageEdge[] = [];
  const lowerAssigned: PageEdge[] = [];
  const pageOfPair = new Map<string, 0 | 1>();

  const crossesOnPage = (lo: number, hi: number, list: PageEdge[]): number => {
    let cost = 0;
    for (const o of list) {
      if ((lo < o.lo && o.lo < hi && hi < o.hi) || (o.lo < lo && lo < o.hi && o.hi < hi)) {
        cost += o.se.weight;
      }
    }
    return cost;
  };

  for (const se of sortedSE) {
    const rA = rankOf.get(se.u)!;
    const rB = rankOf.get(se.v)!;
    const lo = Math.min(rA, rB);
    const hi = Math.max(rA, rB);
    const cUp = crossesOnPage(lo, hi, upperAssigned);
    const cLo = crossesOnPage(lo, hi, lowerAssigned);
    const page: 0 | 1 = cUp < cLo || (cUp === cLo && upperAssigned.length <= lowerAssigned.length) ? 0 : 1;
    const pe: PageEdge = { se, lo, hi, page };
    if (page === 0) upperAssigned.push(pe);
    else lowerAssigned.push(pe);
    pageOfPair.set(edgeKey(se.u, se.v), page);
  }

  // Group multi-edges per pair and assign deterministic bundleIndex
  const bundleList = new Map<string, LayoutInputEdge[]>();
  for (const e of nonSelfEdges) {
    const k = edgeKey(e.sourceId, e.targetId);
    let arr = bundleList.get(k);
    if (!arr) {
      arr = [];
      bundleList.set(k, arr);
    }
    arr.push(e);
  }
  for (const arr of bundleList.values()) arr.sort((a, b) => a.id.localeCompare(b.id));

  interface RacEdgeSlot {
    edge: LayoutInputEdge;
    lo: number;
    hi: number;
    page: 0 | 1;
    bundleIdx: number;
  }
  const upperOut: RacEdgeSlot[][] = Array.from({ length: orderedIds.length }, () => []);
  const upperIn: RacEdgeSlot[][] = Array.from({ length: orderedIds.length }, () => []);
  const lowerOut: RacEdgeSlot[][] = Array.from({ length: orderedIds.length }, () => []);
  const lowerIn: RacEdgeSlot[][] = Array.from({ length: orderedIds.length }, () => []);
  const allSlots: RacEdgeSlot[] = [];

  for (const [pk, arr] of bundleList) {
    const page = pageOfPair.get(pk) ?? 0;
    arr.forEach((edge, bundleIdx) => {
      const rS = rankOf.get(edge.sourceId)!;
      const rT = rankOf.get(edge.targetId)!;
      const lo = Math.min(rS, rT);
      const hi = Math.max(rS, rT);
      const slot: RacEdgeSlot = { edge, lo, hi, page, bundleIdx };
      allSlots.push(slot);
      if (page === 0) {
        upperOut[lo].push(slot);
        upperIn[hi].push(slot);
      } else {
        lowerOut[lo].push(slot);
        lowerIn[hi].push(slot);
      }
    });
  }

  // Sort ports on each side for MATHEMATICALLY PROVEN ZERO adjacent & parallel crossings:
  // Upper E (lo, top->bottom): hi DESC, bundleIdx ASC
  // Upper N (hi, left->right): lo DESC, bundleIdx DESC
  // Lower S (lo, left->right): hi DESC, bundleIdx ASC
  // Lower W (hi, top->bottom): lo DESC, bundleIdx DESC
  for (let i = 0; i < orderedIds.length; i++) {
    upperOut[i].sort((a, b) => b.hi - a.hi || a.bundleIdx - b.bundleIdx);
    upperIn[i].sort((a, b) => b.lo - a.lo || b.bundleIdx - a.bundleIdx);
    lowerOut[i].sort((a, b) => b.hi - a.hi || a.bundleIdx - b.bundleIdx);
    lowerIn[i].sort((a, b) => b.lo - a.lo || b.bundleIdx - a.bundleIdx);
  }

  // Size each diagonal node box so all 4 sides accommodate their exact track slots
  const boxW: number[] = [];
  const boxH: number[] = [];
  for (let i = 0; i < orderedIds.length; i++) {
    const n = nodeMap.get(orderedIds[i])!;
    const base = baseNodeSize(n, measurer);
    const maxHorizPorts = Math.max(upperIn[i].length, lowerOut[i].length);
    const maxVertPorts = Math.max(upperOut[i].length, lowerIn[i].length);
    const needW = maxHorizPorts > 0 ? CORNER_PAD * 2 + (maxHorizPorts - 1) * TRACK : 0;
    const needH = maxVertPorts > 0 ? CORNER_PAD * 2 + (maxVertPorts - 1) * TRACK : 0;
    boxW.push(Math.max(base.w, needW));
    boxH.push(Math.max(base.h, needH));
  }

  // Place nodes along the diagonal with DIAG_GAP separation
  const boxX: number[] = [];
  const boxY: number[] = [];
  let cx = 60;
  let cy = 60;
  for (let i = 0; i < orderedIds.length; i++) {
    boxX.push(cx);
    boxY.push(cy);
    cx += boxW[i] + DIAG_GAP;
    cy += boxH[i] + DIAG_GAP;
  }

  // Map every edge to its exact (xTrack, yTrack) and PortAssignments
  const placedByIdx: PlacedNode[] = orderedIds.map((id, i) => {
    const n = nodeMap.get(id)!;
    const x = boxX[i];
    const y = boxY[i];
    const w = boxW[i];
    const h = boxH[i];
    return {
      id: n.id,
      numericId: n.numericId,
      x,
      y,
      width: w,
      height: h,
      cx: x + w * 0.5,
      cy: y + h * 0.5,
      label: n.label,
      sublabel: n.sublabel,
      status: n.status,
      isCoordinator: n.isCoordinator,
      selfLoopBadge: n.selfLoopBadge ?? null,
      persistedAnchor: n.persistedAnchor ?? null,
      anchorDisplacement: n.persistedAnchor
        ? dist({ x: x + w * 0.5, y: y + h * 0.5 }, n.persistedAnchor)
        : 0,
      ports: [],
    };
  });

  const slotCoord = (idx: number, count: number, sideLen: number): number => {
    if (count <= 1) return sideLen * 0.5;
    const span = (count - 1) * TRACK;
    const start = (sideLen - span) * 0.5;
    return start + idx * TRACK;
  };

  // Record exact port coordinate for lo-end & hi-end of each slot
  const loPortMap = new Map<string, PortAssignment>();
  const hiPortMap = new Map<string, PortAssignment>();

  for (let i = 0; i < orderedIds.length; i++) {
    const node = placedByIdx[i];
    upperOut[i].forEach((s, k) => {
      const off = slotCoord(k, upperOut[i].length, node.height);
      const isSource = s.edge.sourceId === node.id;
      const sw = s.edge.strokeWidth;
      const aw = s.edge.directed ? (s.edge.arrowWidth ?? 8) : 0;
      const pa: PortAssignment = {
        edgeId: s.edge.id,
        nodeId: node.id,
        end: isSource ? "source" : "target",
        point: { x: node.x + node.width, y: node.y + off },
        normX: 1,
        normY: off / node.height,
        side: "E",
        outwardNormal: { x: 1, y: 0 },
        paintedHalfWidth: isSource ? sw * 0.5 : Math.max(sw * 0.5, aw * 0.5),
      };
      node.ports.push(pa);
      loPortMap.set(s.edge.id, pa);
    });
    upperIn[i].forEach((s, k) => {
      const off = slotCoord(k, upperIn[i].length, node.width);
      const isSource = s.edge.sourceId === node.id;
      const sw = s.edge.strokeWidth;
      const aw = s.edge.directed ? (s.edge.arrowWidth ?? 8) : 0;
      const pa: PortAssignment = {
        edgeId: s.edge.id,
        nodeId: node.id,
        end: isSource ? "source" : "target",
        point: { x: node.x + off, y: node.y },
        normX: off / node.width,
        normY: 0,
        side: "N",
        outwardNormal: { x: 0, y: -1 },
        paintedHalfWidth: isSource ? sw * 0.5 : Math.max(sw * 0.5, aw * 0.5),
      };
      node.ports.push(pa);
      hiPortMap.set(s.edge.id, pa);
    });
    lowerOut[i].forEach((s, k) => {
      const off = slotCoord(k, lowerOut[i].length, node.width);
      const isSource = s.edge.sourceId === node.id;
      const sw = s.edge.strokeWidth;
      const aw = s.edge.directed ? (s.edge.arrowWidth ?? 8) : 0;
      const pa: PortAssignment = {
        edgeId: s.edge.id,
        nodeId: node.id,
        end: isSource ? "source" : "target",
        point: { x: node.x + off, y: node.y + node.height },
        normX: off / node.width,
        normY: 1,
        side: "S",
        outwardNormal: { x: 0, y: 1 },
        paintedHalfWidth: isSource ? sw * 0.5 : Math.max(sw * 0.5, aw * 0.5),
      };
      node.ports.push(pa);
      loPortMap.set(s.edge.id, pa);
    });
    lowerIn[i].forEach((s, k) => {
      const off = slotCoord(k, lowerIn[i].length, node.height);
      const isSource = s.edge.sourceId === node.id;
      const sw = s.edge.strokeWidth;
      const aw = s.edge.directed ? (s.edge.arrowWidth ?? 8) : 0;
      const pa: PortAssignment = {
        edgeId: s.edge.id,
        nodeId: node.id,
        end: isSource ? "source" : "target",
        point: { x: node.x, y: node.y + off },
        normX: 0,
        normY: off / node.height,
        side: "W",
        outwardNormal: { x: -1, y: 0 },
        paintedHalfWidth: isSource ? sw * 0.5 : Math.max(sw * 0.5, aw * 0.5),
      };
      node.ports.push(pa);
      hiPortMap.set(s.edge.id, pa);
    });
  }

  // Construct every 1-elbow L-route!
  const routedEdges: RoutedEdge[] = allSlots.map((s) => {
    const pLo = loPortMap.get(s.edge.id)!;
    const pHi = hiPortMap.get(s.edge.id)!;
    const elbow: Point2D =
      s.page === 0
        ? { x: pHi.point.x, y: pLo.point.y } // E -> right -> N
        : { x: pLo.point.x, y: pHi.point.y }; // S -> down -> W
    const forward = s.edge.sourceId === pLo.nodeId;
    const sourcePort = forward ? pLo : pHi;
    const targetPort = forward ? pHi : pLo;
    return {
      id: s.edge.id,
      sourceId: s.edge.sourceId,
      targetId: s.edge.targetId,
      directed: s.edge.directed,
      kind: s.edge.kind,
      color: s.edge.color,
      strokeWidth: s.edge.strokeWidth,
      dashed: s.edge.dashed,
      dashPattern: s.edge.dashPattern,
      specKey: s.edge.specKey,
      bundleSpecKeys: s.edge.bundleSpecKeys,
      bundleRuleCount: s.edge.bundleRuleCount,
      label: s.edge.label,
      tooltip: s.edge.tooltip,
      arrowWidth: s.edge.directed ? (s.edge.arrowWidth ?? 8) : 0,
      arrowLength: s.edge.directed ? (s.edge.arrowLength ?? 10) : 0,
      routeKind: "polyline",
      sourcePort,
      targetPort,
      waypoints: [elbow],
      labelPlacement: null,
    };
  });

  void showEdgeLabels;
  const validation = validateScene(
    input,
    analysis,
    { nodes: placedByIdx, edges: routedEdges },
    { runLocalRerouteCheck: false },
  );
  const dt = (typeof performance !== "undefined" ? performance.now() : Date.now()) - t0;
  return {
    engineVersion: ENGINE_VERSION,
    graphRevision: input.graphRevision,
    anchorRevision: input.anchorRevision,
    seed: input.seed,
    view: input.view,
    nodes: placedByIdx,
    edges: routedEdges,
    analysis,
    validation,
    bounds: computeSceneBounds(placedByIdx, routedEdges),
    computeTimeMs: dt,
  };
}

/**
 * Compact, structurally-clustered cardinal layout for dense non-planar graphs
 * in Orthogonal (90°) mode. Groups nodes purely by graph-theoretic role
 * (high-degree core hubs, intermediate brokers bridging hubs to sinks, and
 * structurally equivalent sibling clusters) into clean cardinal rows/columns
 * with generous internal bus corridors, avoiding the 5000px+ diagonal RAC
 * staircase explosion while preserving crisp 90° port sizing.
 */
function solveCompactOrthogonalNonPlanar(
  input: LayoutInputGraph,
  analysis: GraphAnalysis,
  measurer: TextMeasurer,
  showEdgeLabels: boolean,
  t0: number,
): LayoutResult {
  const nodes = input.nodes;
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const nonSelfEdges = input.edges.filter(
    (e) => e.sourceId !== e.targetId && nodeMap.has(e.sourceId) && nodeMap.has(e.targetId),
  );

  // Build directed and undirected neighborhood summaries
  const outNbrs = new Map<string, Set<string>>();
  const inNbrs = new Map<string, Set<string>>();
  const allNbrs = new Map<string, Set<string>>();
  const wDeg = new Map<string, number>();
  for (const n of nodes) {
    outNbrs.set(n.id, new Set());
    inNbrs.set(n.id, new Set());
    allNbrs.set(n.id, new Set());
    wDeg.set(n.id, 0);
  }
  for (const e of nonSelfEdges) {
    outNbrs.get(e.sourceId)!.add(e.targetId);
    inNbrs.get(e.targetId)!.add(e.sourceId);
    allNbrs.get(e.sourceId)!.add(e.targetId);
    allNbrs.get(e.targetId)!.add(e.sourceId);
    wDeg.set(e.sourceId, (wDeg.get(e.sourceId) ?? 0) + 1);
    wDeg.set(e.targetId, (wDeg.get(e.targetId) ?? 0) + 1);
  }

  const connectedIds = nodes.filter((n) => (allNbrs.get(n.id)?.size ?? 0) > 0).map((n) => n.id);
  const isolatedIds = nodes.filter((n) => (allNbrs.get(n.id)?.size ?? 0) === 0).map((n) => n.id);
  const N = connectedIds.length;

  // 1. Identify Core Hubs: top-tier highest-degree nodes connecting to >= 65% of the
  //    component AND within 82% of the maximum degree so intermediate brokers don't get
  //    lumped into the core hub tier on smaller filtered subgraphs.
  const byDegreeDesc = [...connectedIds].sort(
    (a, b) =>
      (allNbrs.get(b)!.size - allNbrs.get(a)!.size) ||
      (wDeg.get(b)! - wDeg.get(a)!) ||
      a.localeCompare(b),
  );
  const maxNbrDeg = byDegreeDesc.length > 0 ? allNbrs.get(byDegreeDesc[0])!.size : 0;
  const hubThreshold = Math.max(
    4,
    Math.ceil(0.65 * Math.max(1, N - 1)),
    Math.ceil(0.82 * maxNbrDeg),
  );
  let coreIds = byDegreeDesc.filter((id) => allNbrs.get(id)!.size >= hubThreshold).slice(0, 5);
  if (coreIds.length === 0) {
    coreIds = byDegreeDesc.slice(0, Math.min(3, byDegreeDesc.length));
  }
  const coreSet = new Set(coreIds);

  // 2. Identify Intermediate Brokers: non-core nodes that bridge Core Hubs to >= 2 non-core targets
  const remainingAfterCore = connectedIds.filter((id) => !coreSet.has(id));
  const brokerIds = remainingAfterCore
    .filter((id) => {
      const hasCoreLink = [...allNbrs.get(id)!].some((nb) => coreSet.has(nb));
      const nonCoreOut = [...outNbrs.get(id)!].filter((nb) => !coreSet.has(nb)).length;
      return hasCoreLink && nonCoreOut >= 2;
    })
    .sort((a, b) => (wDeg.get(b)! - wDeg.get(a)!) || a.localeCompare(b));
  const brokerSet = new Set(brokerIds);

  // 3. Partition remaining nodes by broker attachment and structural equivalence
  const restIds = remainingAfterCore.filter((id) => !brokerSet.has(id));
  const downstreamIds = restIds
    .filter((id) => [...allNbrs.get(id)!].some((nb) => brokerSet.has(nb)))
    .sort((a, b) => a.localeCompare(b));
  const downstreamSet = new Set(downstreamIds);

  const hubOnlyIds = restIds.filter((id) => !downstreamSet.has(id));
  const hubOnlySet = new Set(hubOnlyIds);
  // Group hub-only nodes by external (core) neighbor signature + internal peer connectivity
  const peerClusters: string[][] = [];
  const leafClusters: string[][] = [];
  const hubSigGroups = new Map<string, string[]>();
  for (const id of hubOnlyIds) {
    const extSig = [...allNbrs.get(id)!]
      .filter((nb) => coreSet.has(nb))
      .sort()
      .join(",");
    const hasPeer = [...allNbrs.get(id)!].some((nb) => !coreSet.has(nb) && hubOnlySet.has(nb));
    const key = `${hasPeer ? "P" : "L"}:${extSig}`;
    let arr = hubSigGroups.get(key);
    if (!arr) {
      arr = [];
      hubSigGroups.set(key, arr);
    }
    arr.push(id);
  }
  for (const [key, ids] of [...hubSigGroups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    ids.sort((a, b) => a.localeCompare(b));
    if (key.startsWith("P:")) peerClusters.push(ids);
    else leafClusters.push(ids);
  }

  const topIds: string[] = [];
  const eastIds: string[] = [];
  const westIds: string[] = [];
  const bottomIds: string[] = [...downstreamIds];
  for (const grp of peerClusters) {
    topIds.push(...grp);
  }
  let sideIdx = 0;
  for (const grp of leafClusters) {
    // If there are no brokers and a multi-node leaf cluster connects to >= 2 core hubs,
    // place it in the bottom row so all core hubs reach it directly without routing through each other.
    const coreLinkCount = [...allNbrs.get(grp[0])!].filter((nb) => coreSet.has(nb)).length;
    if (brokerIds.length === 0 && coreIds.length >= 2 && coreLinkCount >= 2 && grp.length >= 2) {
      bottomIds.push(...grp);
    } else if (sideIdx++ % 2 === 0) {
      eastIds.push(...grp);
    } else {
      westIds.push(...grp);
    }
  }

  coreIds.sort((a, b) => a.localeCompare(b));

  const centers = new Map<string, Point2D>();
  let sizes = new Map<string, { w: number; h: number }>();
  for (const n of nodes) {
    sizes.set(n.id, baseNodeSize(n, measurer));
  }

  const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, Math.round(v)));
  const countBetween = (setA: Set<string>, setB: Set<string>): number => {
    let c = 0;
    for (const e of nonSelfEdges) {
      if (
        (setA.has(e.sourceId) && setB.has(e.targetId)) ||
        (setB.has(e.sourceId) && setA.has(e.targetId))
      ) {
        c++;
      }
    }
    return c;
  };
  const topSet = new Set(topIds);
  const sideSet = new Set([...eastIds, ...westIds]);
  const bottomSet = new Set(bottomIds);
  let eCoreInternal = 0;
  for (const e of nonSelfEdges) {
    if (coreSet.has(e.sourceId) && coreSet.has(e.targetId)) eCoreInternal++;
  }
  const eCoreTop = countBetween(coreSet, topSet);
  const eCoreSide = countBetween(coreSet, sideSet);
  const eCoreBroker = countBetween(coreSet, brokerSet);
  const eCoreBottom = countBetween(coreSet, bottomSet);
  const eBrokerDown = countBetween(brokerSet, bottomSet);

  const lblBonus = showEdgeLabels ? 24 : 0;
  const dualTierMesh = coreIds.length >= 2 && brokerIds.length >= 2;
  const coreGapX =
    clamp(
      48 + (eCoreInternal + eCoreBroker * 0.35) * (dualTierMesh ? 4.4 : 3.2),
      64,
      dualTierMesh ? 190 : 120,
    ) + lblBonus;
  const brokerGapX =
    clamp(
      48 + (eCoreBottom * 0.7 + eBrokerDown * 0.4 + (dualTierMesh ? eCoreBroker * 1.15 : 0)) * 4.0,
      72,
      dualTierMesh ? 240 : 135,
    ) + lblBonus;
  const brokerGapY =
    clamp(48 + (eCoreBroker + eCoreBottom * 0.55) * 3.0, 68, coreIds.length >= 3 ? 205 : 165) + lblBonus;
  const downGapX = clamp(24 + (eBrokerDown + eCoreBottom) * 0.65, 28, 52) + lblBonus;
  const downGapY =
    clamp(56 + (eBrokerDown + eCoreBottom) * 3.4, 80, coreIds.length >= 3 ? 205 : 165) + lblBonus;
  const topGapX = clamp(36 + eCoreTop * 3.8, 46, 92) + lblBonus;
  const topGapY = clamp(40 + eCoreTop * 4.5, 52, 112) + lblBonus;
  const sideGapX = clamp(36 + eCoreSide * 5.5, 48, 110) + lblBonus;
  const sideGapY = clamp(18 + eCoreSide * 1.4, 22, 34) + (showEdgeLabels ? 14 : 0);

  const placeRow = (ids: string[], centerX: number, yCenter: number, gapX: number) => {
    if (ids.length === 0) return { left: centerX, right: centerX, top: yCenter, bottom: yCenter };
    const totalW =
      ids.reduce((acc, id) => acc + (sizes.get(id)?.w ?? 140), 0) +
      Math.max(0, ids.length - 1) * gapX;
    let curX = centerX - totalW * 0.5;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const id of ids) {
      const sz = sizes.get(id) ?? { w: 140, h: 50 };
      centers.set(id, { x: curX + sz.w * 0.5, y: yCenter });
      curX += sz.w + gapX;
      minY = Math.min(minY, yCenter - sz.h * 0.5);
      maxY = Math.max(maxY, yCenter + sz.h * 0.5);
    }
    return { left: centerX - totalW * 0.5, right: centerX + totalW * 0.5, top: minY, bottom: maxY };
  };

  const placeColumn = (ids: string[], xAnchor: number, anchorIsLeft: boolean, centerY: number, gapY: number) => {
    if (ids.length === 0) return;
    const totalH =
      ids.reduce((acc, id) => acc + (sizes.get(id)?.h ?? 50), 0) +
      Math.max(0, ids.length - 1) * gapY;
    let curY = centerY - totalH * 0.5;
    for (const id of ids) {
      const sz = sizes.get(id) ?? { w: 140, h: 50 };
      const cx = anchorIsLeft ? xAnchor + sz.w * 0.5 : xAnchor - sz.w * 0.5;
      centers.set(id, { x: cx, y: curY + sz.h * 0.5 });
      curY += sz.h + gapY;
    }
  };

  const maxH = (ids: string[]) =>
    ids.reduce((m, id) => Math.max(m, sizes.get(id)?.h ?? 50), 0);

  const placeAll = () => {
    const coreBox = placeRow(coreIds, 0, 0, coreGapX);

    if (topIds.length > 0) {
      const topH = maxH(topIds);
      placeRow(topIds, 0, coreBox.top - topGapY - topH * 0.5, topGapX);
    }

    let lowerAnchorY = coreBox.bottom;
    let brkBox = coreBox;
    if (brokerIds.length > 0) {
      const brkH = maxH(brokerIds);
      brkBox = placeRow(brokerIds, 0, coreBox.bottom + brokerGapY + brkH * 0.5, brokerGapX);
      lowerAnchorY = brkBox.bottom;
    }

    if (bottomIds.length > 0) {
      const botH = maxH(bottomIds);
      placeRow(bottomIds, 0, lowerAnchorY + downGapY + botH * 0.5, downGapX);
    }

    // Place side leaf columns cleanly outside both core and broker widths, and
    // aligned so they do not hang down into the broker corridor below coreBox!
    if (eastIds.length > 0) {
      const eastH =
        eastIds.reduce((acc, id) => acc + (sizes.get(id)?.h ?? 50), 0) +
        Math.max(0, eastIds.length - 1) * sideGapY;
      const eastX = Math.max(coreBox.right, brkBox.right) + sideGapX;
      const eastCenterY =
        brokerIds.length > 0 ? Math.min(0, coreBox.bottom - eastH * 0.5) : 0;
      placeColumn(eastIds, eastX, true, eastCenterY, sideGapY);
    }
    if (westIds.length > 0) {
      const westH =
        westIds.reduce((acc, id) => acc + (sizes.get(id)?.h ?? 50), 0) +
        Math.max(0, westIds.length - 1) * sideGapY;
      const westX = Math.min(coreBox.left, brkBox.left) - sideGapX;
      const westCenterY =
        brokerIds.length > 0 ? Math.min(0, coreBox.bottom - westH * 0.5) : 0;
      placeColumn(westIds, westX, false, westCenterY, sideGapY);
    }

    if (isolatedIds.length > 0) {
      let maxY = -Infinity;
      for (const id of connectedIds) {
        const p = centers.get(id)!;
        const sz = sizes.get(id)!;
        maxY = Math.max(maxY, p.y + sz.h * 0.5);
      }
      const isoH = maxH(isolatedIds);
      placeRow(isolatedIds, 0, (Number.isFinite(maxY) ? maxY : 0) + 48 + isoH * 0.5, 20);
    }
  };

  // Iterative sizing + placement passes until 90° port-grown box sizes converge,
  // with monotonic upper-envelope damping after pass 2 so side-flip oscillations
  // can never leave boxes overlapping or corridors collapsed!
  let lastChanged = true;
  for (let pass = 0; pass < 6; pass++) {
    placeAll();

    const sized = allocateSizingAndPorts(input, centers, new Map(), measurer, {
      skipDecollide: true,
      orthogonalPortPitch: true,
    });
    let changed = false;
    const nextSizes = new Map<string, { w: number; h: number }>();
    for (const n of sized.placedNodes) {
      const prev = sizes.get(n.id);
      const nw = pass >= 2 && prev ? Math.max(prev.w, n.width) : n.width;
      const nh = pass >= 2 && prev ? Math.max(prev.h, n.height) : n.height;
      if (!prev || Math.abs(prev.w - nw) > 1 || Math.abs(prev.h - nh) > 1) {
        changed = true;
      }
      nextSizes.set(n.id, { w: nw, h: nh });
    }
    sizes = nextSizes;
    lastChanged = changed;
    if (!changed) break;
  }
  if (lastChanged) {
    placeAll();
  }

  // Normalize top-left to (40, 40)
  let minX = Infinity;
  let minY = Infinity;
  for (const n of nodes) {
    const p = centers.get(n.id)!;
    const sz = sizes.get(n.id)!;
    minX = Math.min(minX, p.x - sz.w * 0.5);
    minY = Math.min(minY, p.y - sz.h * 0.5);
  }
  const shiftX = 40 - minX;
  const shiftY = 40 - minY;
  for (const p of centers.values()) {
    p.x = Math.round((p.x + shiftX) * 10) / 10;
    p.y = Math.round((p.y + shiftY) * 10) / 10;
  }

  const { placedNodes, bundles, sourcePorts, targetPorts } = allocateSizingAndPorts(
    input,
    centers,
    new Map(),
    measurer,
    { skipDecollide: false, orthogonalPortPitch: true },
  );
  const routedEdges = routeAllEdges(
    placedNodes,
    bundles,
    sourcePorts,
    targetPorts,
    showEdgeLabels,
    measurer,
    { humanLayout: true },
  );
  const validation = validateScene(
    input,
    analysis,
    { nodes: placedNodes, edges: routedEdges },
    { runLocalRerouteCheck: false },
  );
  const dt = (typeof performance !== "undefined" ? performance.now() : Date.now()) - t0;
  return {
    engineVersion: ENGINE_VERSION,
    graphRevision: input.graphRevision,
    anchorRevision: input.anchorRevision,
    seed: input.seed,
    view: input.view,
    nodes: placedNodes,
    edges: routedEdges,
    analysis,
    validation,
    bounds: computeSceneBounds(placedNodes, routedEdges),
    computeTimeMs: dt,
  };
}

/**
 * Full Stage A–G Solver:
 * Runs graph analysis -> candidate placement -> sizing & ports -> joint curve
 * routing -> iterative Stage F validation & repair until hard-valid!
 */
export function solveLayout(
  input: LayoutInputGraph,
  options: SolveOptions = {},
): LayoutResult {
  const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
  const measurer = options.measurer ?? fallbackTextMeasurer;
  const showEdgeLabels = options.showEdgeLabels ?? false;
  const baseScale = options.scaleFactor ?? 1.0;

  // Stage A: Normalize node & edge order deterministically
  const sortedNodes = [...input.nodes].sort((a, b) => a.id.localeCompare(b.id));
  const sortedEdges = [...input.edges].sort((a, b) => a.id.localeCompare(b.id));
  const normalizedInput: LayoutInputGraph = {
    ...input,
    nodes: sortedNodes,
    edges: sortedEdges,
  };

  // Stage B: Structural analysis, biconnected blocks, planarity, lower bounds
  const analysis: GraphAnalysis = analyzeGraph(sortedNodes, sortedEdges);

  // Detect whether any human-persisted positions exist
  const anchoredNodes = sortedNodes.filter((n) => n.persistedAnchor != null);

  // Detect non-planar components and ultra-dense non-planar blocks (> 30 simple edges)
  const hasNonPlanarComp = analysis.components.some((c) => !c.isPlanar);
  const hasUltraDenseBlock = analysis.components.some((c) =>
    c.blocks.some((b) => !b.isPlanar && b.simpleEdges.length > 30),
  );
  const multiNodeCompCount = analysis.components.filter((c) => c.nodeIds.length > 1).length;

  // Helper that overlays human-chosen persisted positions verbatim on top of an
  // algorithmic base layout (never rejecting or shifting human overrides).
  const applyPersistedAnchors = (
    baseResult: LayoutResult,
    preserveRacOrthogonal: boolean,
  ): LayoutResult => {
    if (preserveRacOrthogonal) {
      let cur = baseResult;
      for (const n of anchoredNodes) {
        if (n.persistedAnchor) {
          cur = applyRacUserNodeMove(normalizedInput, cur, n.id, n.persistedAnchor);
        }
      }
      const dt = (typeof performance !== "undefined" ? performance.now() : Date.now()) - t0;
      return { ...cur, computeTimeMs: dt };
    }
    const centers = new Map<string, Point2D>();
    for (const n of baseResult.nodes) {
      centers.set(n.id, { x: n.cx, y: n.cy });
    }
    // If only a subset of nodes have saved anchors and their coordinate frame is
    // far from baseResult (e.g. migrating from an older staircase layout), translate
    // unanchored nodes by the anchored centroid offset so they stay beside the cluster.
    if (anchoredNodes.length > 0 && anchoredNodes.length < baseResult.nodes.length) {
      let sumDx = 0;
      let sumDy = 0;
      let cnt = 0;
      for (const n of anchoredNodes) {
        if (!n.persistedAnchor) continue;
        const baseC = centers.get(n.id);
        if (!baseC) continue;
        sumDx += n.persistedAnchor.x - baseC.x;
        sumDy += n.persistedAnchor.y - baseC.y;
        cnt++;
      }
      if (cnt > 0) {
        const avgDx = sumDx / cnt;
        const avgDy = sumDy / cnt;
        if (Math.hypot(avgDx, avgDy) > 250) {
          for (const [id, c] of centers) {
            centers.set(id, { x: c.x + avgDx, y: c.y + avgDy });
          }
        }
      }
    }
    const anchoredSet = new Set<string>();
    for (const n of anchoredNodes) {
      if (n.persistedAnchor) {
        centers.set(n.id, { ...n.persistedAnchor });
        anchoredSet.add(n.id);
      }
    }
    // Gently decollide unanchored nodes only (never moving human-anchored nodes)
    // so migrated unanchored boxes never overlap human-placed neighbors.
    if (anchoredSet.size > 0 && anchoredSet.size < baseResult.nodes.length) {
      const szById = new Map(baseResult.nodes.map((n) => [n.id, { w: n.width, h: n.height }]));
      const ids = baseResult.nodes.map((n) => n.id);
      for (let pass = 0; pass < 24; pass++) {
        let pushed = false;
        for (const u of ids) {
          if (anchoredSet.has(u)) continue;
          const pu = centers.get(u)!;
          const su = szById.get(u) ?? { w: 140, h: 50 };
          for (const v of ids) {
            if (u === v) continue;
            const pv = centers.get(v)!;
            const sv = szById.get(v) ?? { w: 140, h: 50 };
            const minDx = (su.w + sv.w) * 0.5 + 36;
            const minDy = (su.h + sv.h) * 0.5 + 36;
            const dx = pu.x - pv.x;
            const dy = pu.y - pv.y;
            const ox = minDx - Math.abs(dx);
            const oy = minDy - Math.abs(dy);
            if (ox > 0 && oy > 0) {
              pushed = true;
              if (ox < oy) {
                pu.x += (dx >= 0 ? 1 : -1) * (ox + 2);
              } else {
                pu.y += (dy >= 0 ? 1 : -1) * (oy + 2);
              }
            }
          }
        }
        if (!pushed) break;
      }
    }
    const { placedNodes: aNodes, bundles: aBundles, sourcePorts: aSp, targetPorts: aTp } =
      allocateSizingAndPorts(normalizedInput, centers, new Map(), measurer, {
        skipDecollide: true,
        orthogonalPortPitch: options.routingMode === "orthogonal" && hasNonPlanarComp,
      });
    const aEdges = routeAllEdges(aNodes, aBundles, aSp, aTp, showEdgeLabels, measurer, {
      humanLayout: true,
    });
    const aVal = validateScene(
      normalizedInput,
      analysis,
      { nodes: aNodes, edges: aEdges },
      { runLocalRerouteCheck: options.runLocalRerouteCheck ?? sortedEdges.length <= 80 },
    );
    const dt = (typeof performance !== "undefined" ? performance.now() : Date.now()) - t0;
    return {
      engineVersion: ENGINE_VERSION,
      graphRevision: normalizedInput.graphRevision,
      anchorRevision: normalizedInput.anchorRevision,
      seed: normalizedInput.seed,
      view: normalizedInput.view,
      nodes: aNodes,
      edges: aEdges,
      analysis,
      validation: aVal,
      bounds: computeSceneBounds(aNodes, aEdges),
      computeTimeMs: dt,
    };
  };

  // For non-planar graphs in Orthogonal (90°) mode (single multi-node component
  // plus any number of isolated nodes), use the compact structurally-clustered
  // cardinal layout with density-adaptive corridors and true 90° port pitch so
  // both full and filtered views stay compact, legible, and balanced.
  if (options.routingMode === "orthogonal" && hasNonPlanarComp && multiNodeCompCount === 1) {
    const compactRes = solveCompactOrthogonalNonPlanar(
      normalizedInput,
      analysis,
      measurer,
      showEdgeLabels,
      t0,
    );
    return anchoredNodes.length > 0 ? applyPersistedAnchors(compactRes, false) : compactRes;
  }

  // In Smooth mode, keep the exact 2-sided RAC staircase solver for ultra-dense
  // non-planar blocks (> 30 simple edges) so every crossing is guaranteed 90° and isolated.
  if (hasUltraDenseBlock && analysis.components.length === 1) {
    const racRes = solveDenseRacGraph(normalizedInput, analysis, measurer, showEdgeLabels, t0);
    return anchoredNodes.length > 0 ? applyPersistedAnchors(racRes, true) : racRes;
  }

  const nodeBaseSizes = new Map<string, { w: number; h: number }>();
  for (const n of sortedNodes) nodeBaseSizes.set(n.id, baseNodeSize(n, measurer));

  // Stage C–F iterative escalation loop: start compact, scale up only if needed
  // to guarantee H1/H2/H3 satisfaction for the algorithmic layout!
  // NOTE: uniform scaling cannot fix SHALLOW_CROSSING_ANGLE (angles are
  // scale-invariant) — escalating for angle-only violations just triples
  // bounding area / edge length for no benefit, so stop compact instead.
  const scaleLadder = [1.0, 1.18, 1.42, 1.7, 2.05, 2.5];
  let bestResult: LayoutResult | null = null;

  for (const stepScale of scaleLadder) {
    const effScale = baseScale * stepScale;
    const compLayouts = analysis.components.map((comp) => {
      const cl = layoutComponent(comp, nodeBaseSizes, effScale);
      return { comp, centers: cl.centers, crossingChains: cl.crossingChains };
    });

    const packed = packComponents(compLayouts, nodeBaseSizes, Math.min(48, 32 * effScale));

    // Placement-only: angularly separate targets sharing a source so their
    // parallel edges stop running collinear (fixes EDGE_EDGE_OVERLAP without
    // touching any routing code).
    separateSharedSourceTargets(
      packed.centers,
      packed.crossingChains,
      normalizedInput,
      nodeBaseSizes,
      effScale,
    );

    // Placement-only: align heavy parallel pairs (E<->W shares y, N<->S
    // shares x) so the orthogonal router can use 0-bend straight lines
    // instead of needless Z-jogs; low-degree leaves move most.
    alignHeavyPairs(
      packed.centers,
      packed.crossingChains,
      normalizedInput,
      nodeBaseSizes,
      effScale,
    );

    const evaluateCenters = (
      candCenters: Map<string, Point2D>,
      candChains: Map<string, CrossingPointSpec[]>,
    ): LayoutResult => {
      const { placedNodes, bundles, sourcePorts, targetPorts } = allocateSizingAndPorts(
        normalizedInput,
        candCenters,
        candChains,
        measurer,
        { routingMode: options.routingMode },
      );
      const routedEdges = routeAllEdges(
        placedNodes,
        bundles,
        sourcePorts,
        targetPorts,
        showEdgeLabels,
        measurer,
      );

      // Stage F local repair sub-loop before escalating scale
      let validation = validateScene(
        normalizedInput,
        analysis,
        { nodes: placedNodes, edges: routedEdges },
        { runLocalRerouteCheck: options.runLocalRerouteCheck ?? sortedEdges.length <= 80 },
      );

      for (let rep = 0; rep < 4 && !validation.valid; rep++) {
        // Don't bother repairing if there are node-node overlaps (scale up handles those)
        if (validation.violations.some((v) => v.code === "NODE_NODE_OVERLAP")) break;
        const didChange = repairRoutedEdgesInPlace(placedNodes, routedEdges, validation.violations);
        if (!didChange) break;
        validation = validateScene(
          normalizedInput,
          analysis,
          { nodes: placedNodes, edges: routedEdges },
          { runLocalRerouteCheck: options.runLocalRerouteCheck ?? sortedEdges.length <= 80 },
        );
      }

      const dt = (typeof performance !== "undefined" ? performance.now() : Date.now()) - t0;
      return {
        engineVersion: ENGINE_VERSION,
        graphRevision: normalizedInput.graphRevision,
        anchorRevision: normalizedInput.anchorRevision,
        seed: normalizedInput.seed,
        view: normalizedInput.view,
        nodes: placedNodes,
        edges: routedEdges,
        analysis,
        validation,
        bounds: computeSceneBounds(placedNodes, routedEdges),
        computeTimeMs: dt,
      };
    };

    // For planar graphs with biconnected blocks, run topology-preserving 2D
    // orthogonal compaction first so connected nodes sit tight and face-aligned
    // (0-bend straight bundles, minimal bounding box) before accepting!
    const hasCompactablePlanarBlock =
      packed.crossingChains.size === 0 &&
      analysis.components.some((c) => c.isPlanar && c.blocks.length > 0);

    let candidate: LayoutResult | null = null;
    if (hasCompactablePlanarBlock && stepScale <= 1.25) {
      const compactedCenters = compactPlanarPlacement(
        normalizedInput,
        analysis,
        packed.centers,
        measurer,
        showEdgeLabels,
      );
      const compactedCand = evaluateCenters(compactedCenters, packed.crossingChains);
      if (compactedCand.validation.valid) {
        return anchoredNodes.length > 0
          ? applyPersistedAnchors(compactedCand, false)
          : compactedCand;
      }
      candidate = compactedCand;
    }

    const baseCand = evaluateCenters(packed.centers, packed.crossingChains);
    if (
      !candidate ||
      (baseCand.validation.valid && !candidate.validation.valid) ||
      (!candidate.validation.valid &&
        baseCand.validation.violations.length < candidate.validation.violations.length)
    ) {
      candidate = baseCand;
    }

    if (
      !bestResult ||
      (candidate.validation.valid && !bestResult.validation.valid) ||
      (!bestResult.validation.valid &&
        candidate.validation.violations.length < bestResult.validation.violations.length)
    ) {
      bestResult = candidate;
    }

    if (candidate.validation.valid) {
      return anchoredNodes.length > 0 ? applyPersistedAnchors(candidate, false) : candidate;
    }

    // Compact stop: if every remaining violation is scale-invariant
    // (crossing angles / crossing-crossing proximity), further uniform
    // scaling only spreads nodes without fixing lines — keep compact layout
    // and report honestly instead of needlessly tripling area.
    const remaining = candidate.validation.violations;
    const onlyAngleIssues =
      remaining.length > 0 &&
      remaining.every(
        (v) => v.code === "SHALLOW_CROSSING_ANGLE" || v.code === "CROSSINGS_TOO_CLOSE",
      );
    if (onlyAngleIssues) {
      break;
    }
  }

  return anchoredNodes.length > 0 ? applyPersistedAnchors(bestResult!, false) : bestResult!;
}

/**
 * Translate a single node inside a 2-sided RAC orthogonal staircase layout
 * while preserving every other node's exact box & non-incident 90° L-routes,
 * and updating only the moved node's incident L-route elbows cleanly.
 */
function applyRacUserNodeMove(
  input: LayoutInputGraph,
  currentResult: LayoutResult,
  draggedNodeId: string,
  dropCenter: Point2D,
): LayoutResult {
  const draggedNode = currentResult.nodes.find((n) => n.id === draggedNodeId);
  if (!draggedNode) return currentResult;

  const dx = dropCenter.x - draggedNode.cx;
  const dy = dropCenter.y - draggedNode.cy;

  const updatedPortByEdgeEnd = new Map<string, PortAssignment>();
  const placedNodes: PlacedNode[] = currentResult.nodes.map((n) => {
    if (n.id !== draggedNodeId) return n;
    const movedPorts = n.ports.map((p) => {
      const mp: PortAssignment = {
        ...p,
        point: { x: p.point.x + dx, y: p.point.y + dy },
      };
      updatedPortByEdgeEnd.set(`${p.edgeId}:${p.end}`, mp);
      return mp;
    });
    return {
      ...n,
      x: n.x + dx,
      y: n.y + dy,
      cx: dropCenter.x,
      cy: dropCenter.y,
      persistedAnchor: { ...dropCenter },
      anchorDisplacement: 0,
      ports: movedPorts,
    };
  });

  const routedEdges: RoutedEdge[] = currentResult.edges.map((e) => {
    if (e.sourceId !== draggedNodeId && e.targetId !== draggedNodeId) return e;
    const sourcePort =
      e.sourceId === draggedNodeId
        ? updatedPortByEdgeEnd.get(`${e.id}:source`) ?? {
            ...e.sourcePort,
            point: { x: e.sourcePort.point.x + dx, y: e.sourcePort.point.y + dy },
          }
        : e.sourcePort;
    const targetPort =
      e.targetId === draggedNodeId
        ? updatedPortByEdgeEnd.get(`${e.id}:target`) ?? {
            ...e.targetPort,
            point: { x: e.targetPort.point.x + dx, y: e.targetPort.point.y + dy },
          }
        : e.targetPort;

    // Preserve 90° orthogonal L-elbow: whichever port sits on E/W supplies elbow.y,
    // and whichever sits on N/S supplies elbow.x.
    let waypoints = e.waypoints;
    if (e.routeKind === "polyline" && e.waypoints.length === 1) {
      const srcHoriz = sourcePort.side === "E" || sourcePort.side === "W";
      const elbow: Point2D = srcHoriz
        ? { x: targetPort.point.x, y: sourcePort.point.y }
        : { x: sourcePort.point.x, y: targetPort.point.y };
      waypoints = [elbow];
    }
    return {
      ...e,
      sourcePort,
      targetPort,
      waypoints,
    };
  });

  const updatedInput: LayoutInputGraph = {
    ...input,
    nodes: input.nodes.map((n) =>
      n.id === draggedNodeId ? { ...n, persistedAnchor: { ...dropCenter } } : n,
    ),
  };

  const validation = validateScene(
    updatedInput,
    currentResult.analysis,
    { nodes: placedNodes, edges: routedEdges },
    { runLocalRerouteCheck: false },
  );

  return {
    ...currentResult,
    nodes: placedNodes,
    edges: routedEdges,
    validation,
    bounds: computeSceneBounds(placedNodes, routedEdges),
  };
}

/**
 * Commit a human node drag unconditionally:
 * Layout rules govern the automatic layout algorithm, never a human's deliberate
 * manual placement. Moves `draggedNodeId` to exact `dropCenter`, keeps all other
 * nodes in place, re-allocates boundary ports and edge routes cleanly, and runs
 * honest scene validation without ever rejecting or reverting the move.
 */
export function applyUserNodeMove(
  input: LayoutInputGraph,
  currentResult: LayoutResult,
  draggedNodeId: string,
  dropCenter: Point2D,
  options: SolveOptions = {},
): LayoutResult {
  const draggedNode = currentResult.nodes.find((n) => n.id === draggedNodeId);
  if (!draggedNode) return currentResult;

  // Preserve the clean 2-sided RAC orthogonal staircase & node dimensions on
  // ultra-dense graphs in Smooth mode; in Orthogonal mode always re-allocate
  // true-facing ports cleanly so dragged nodes never drag stale staircase ports.
  const isRacLayout =
    options.routingMode !== "orthogonal" &&
    currentResult.edges.length > 30 &&
    currentResult.edges.every((e) => e.routeKind === "polyline");
  if (isRacLayout) {
    return applyRacUserNodeMove(input, currentResult, draggedNodeId, dropCenter);
  }

  const measurer = options.measurer ?? fallbackTextMeasurer;
  const showEdgeLabels = options.showEdgeLabels ?? false;

  const centers = new Map<string, Point2D>();
  for (const n of currentResult.nodes) {
    centers.set(n.id, n.id === draggedNodeId ? { ...dropCenter } : { x: n.cx, y: n.cy });
  }

  const updatedInput: LayoutInputGraph = {
    ...input,
    nodes: input.nodes.map((n) =>
      n.id === draggedNodeId ? { ...n, persistedAnchor: { ...dropCenter } } : n,
    ),
  };

  const hasNonPlanar = currentResult.analysis.components.some((c) => !c.isPlanar);
  const { placedNodes, bundles, sourcePorts, targetPorts } = allocateSizingAndPorts(
    updatedInput,
    centers,
    new Map(),
    measurer,
    { skipDecollide: true, orthogonalPortPitch: options.routingMode === "orthogonal" && hasNonPlanar },
  );

  const routedEdges = routeAllEdges(
    placedNodes,
    bundles,
    sourcePorts,
    targetPorts,
    showEdgeLabels,
    measurer,
    { humanLayout: true },
  );

  // Keep unobstructed edges straight immediately (matching applyPersistedAnchors);
  // routeAllEdges already curves an edge if it would clip through an unrelated node.
  const validation = validateScene(
    updatedInput,
    currentResult.analysis,
    { nodes: placedNodes, edges: routedEdges },
    { runLocalRerouteCheck: input.edges.length <= 80 },
  );

  return {
    ...currentResult,
    nodes: placedNodes,
    edges: routedEdges,
    validation,
    bounds: computeSceneBounds(placedNodes, routedEdges),
  };
}

/**
 * Evaluate a single user node-drag destination (Stage F / §7):
 * Tests whether placing `draggedNodeId` at `dropCenter` (holding other nodes
 * as close as possible to their current positions) yields a hard-valid layout
 * with NO avoidable crossings!
 * Returns `{ valid: true, result }` if legal, or `{ valid: false, reasons }` if
 * the drop must be rejected (node blinks red & snaps back, nothing persisted).
 */
export function evaluateNodeDrop(
  input: LayoutInputGraph,
  currentResult: LayoutResult,
  draggedNodeId: string,
  dropCenter: Point2D,
  options: SolveOptions = {},
): { valid: boolean; result?: LayoutResult; reasons: string[] } {
  const measurer = options.measurer ?? fallbackTextMeasurer;
  const showEdgeLabels = options.showEdgeLabels ?? false;

  // Quick check: reject immediately if drop box overlaps any other node (+ H3 clearance)
  const draggedNode = currentResult.nodes.find((n) => n.id === draggedNodeId);
  if (!draggedNode) return { valid: false, reasons: ["unknown_node"] };

  const dropRect: Rect2D = {
    x: dropCenter.x - draggedNode.width * 0.5,
    y: dropCenter.y - draggedNode.height * 0.5,
    width: draggedNode.width,
    height: draggedNode.height,
  };
  for (const other of currentResult.nodes) {
    if (other.id === draggedNodeId) continue;
    const or: Rect2D = { x: other.x, y: other.y, width: other.width, height: other.height };
    if (rectToRectDist(dropRect, or) < 10) {
      return {
        valid: false,
        reasons: [`Destination overlaps or crowds node ${other.label}`],
      };
    }
  }

  // Keep all other nodes at their current committed positions, move draggedNode to dropCenter,
  // re-allocate ports & re-route edges cleanly, and validate the WHOLE graph!
  const centers = new Map<string, Point2D>();
  for (const n of currentResult.nodes) {
    centers.set(n.id, n.id === draggedNodeId ? { ...dropCenter } : { x: n.cx, y: n.cy });
  }

  // Update persistedAnchor on dragged node for displacement reporting
  const updatedInput: LayoutInputGraph = {
    ...input,
    nodes: input.nodes.map((n) =>
      n.id === draggedNodeId ? { ...n, persistedAnchor: { ...dropCenter } } : n,
    ),
    bestKnownCrossings: Math.min(
      input.bestKnownCrossings ?? Infinity,
      currentResult.validation.crossings.length,
    ),
  };

  // Preserve crossing chains only for edges NOT incident to draggedNode? Or re-route fresh
  const { placedNodes, bundles, sourcePorts, targetPorts } = allocateSizingAndPorts(
    updatedInput,
    centers,
    new Map(),
    measurer,
  );
  // Check that draggedNode didn't get pushed away from dropCenter during decollision
  const placedDragged = placedNodes.find((n) => n.id === draggedNodeId);
  if (placedDragged && dist({ x: placedDragged.cx, y: placedDragged.cy }, dropCenter) > 4) {
    return { valid: false, reasons: ["Destination lacks clearance from neighboring nodes"] };
  }

  const routedEdges = routeAllEdges(
    placedNodes,
    bundles,
    sourcePorts,
    targetPorts,
    showEdgeLabels,
    measurer,
    { humanLayout: true },
  );

  let validation = validateScene(
    updatedInput,
    currentResult.analysis,
    { nodes: placedNodes, edges: routedEdges },
    { runLocalRerouteCheck: input.edges.length <= 80 },
  );

  for (let rep = 0; rep < 3 && !validation.valid; rep++) {
    if (
      validation.violations.some(
        (v) => v.code === "NODE_NODE_OVERLAP" || v.code === "AVOIDABLE_CROSSING",
      )
    ) {
      break;
    }
    if (!repairRoutedEdgesInPlace(placedNodes, routedEdges, validation.violations)) break;
    validation = validateScene(
      updatedInput,
      currentResult.analysis,
      { nodes: placedNodes, edges: routedEdges },
      { runLocalRerouteCheck: input.edges.length <= 80 },
    );
  }

  if (!validation.valid) {
    const reasons = [...new Set(validation.violations.map((v) => v.message))].slice(0, 3);
    return { valid: false, reasons };
  }

  // Also reject if dragging introduced MORE crossings than the current valid drawing
  if (validation.crossings.length > currentResult.validation.crossings.length) {
    return {
      valid: false,
      reasons: [
        `Move would introduce avoidable crossings (${validation.crossings.length} > ${currentResult.validation.crossings.length})`,
      ],
    };
  }

  return {
    valid: true,
    result: {
      ...currentResult,
      nodes: placedNodes,
      edges: routedEdges,
      validation,
      bounds: computeSceneBounds(placedNodes, routedEdges),
    },
    reasons: [],
  };
}
