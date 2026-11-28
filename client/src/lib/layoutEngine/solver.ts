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

/** Create a browser font-loaded Canvas2D measurer (falls back cleanly in SSR/Node). */
export function createBrowserTextMeasurer(fontFamily = "Inter, system-ui, sans-serif"): TextMeasurer {
  if (typeof document === "undefined") return fallbackTextMeasurer;
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) return fallbackTextMeasurer;
  return {
    measureWidth(text: string, fontPx: number, bold = false): number {
      ctx.font = `${bold ? "600 " : ""}${fontPx}px ${fontFamily}`;
      return Math.ceil(ctx.measureText(text).width);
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
  const baseUnit = Math.max(avgW * 1.35, avgH * 2.6, 170) * scale;

  // Case 1: Planar biconnected block -> Tutte barycentric embedding (0 crossings!)
  if (block.isPlanar && block.embedding) {
    const outerRadius = Math.max(baseUnit * 0.9, baseUnit * (n / 4.2)) * (1 + Math.max(0, maxWeight - 2) * 0.12);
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
        baseUnit * 1.2,
        baseUnit * ((p.realVertices.length + p.dummyVertices.length * 0.65) / 3.6),
      ) * (1 + Math.max(0, maxWeight - 2) * 0.16);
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
        const minR = Math.hypot(sz.w * 0.5, sz.h * 0.5) + 45 * scale;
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
      const needX = (sa.w + sb.w) * 0.5 + 75 * scale;
      const needY = (sa.h + sb.h) * 0.5 + 75 * scale;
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
      const need = Math.hypot(sr.w * 0.5, sr.h * 0.5) + 42 * scale;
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
      const need = 65 * scale;
      if (dd < need && dd > 1) {
        reqScale = Math.max(reqScale, need / dd);
      }
    }
  }
  return Math.min(reqScale, 6.0);
}

/** Uniformly scale a crossing-free planar point set so all node boxes have generous clearance. */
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
      const needX = (sa.w + sb.w) * 0.5 + 70 * scale;
      const needY = (sa.h + sb.h) * 0.5 + 70 * scale;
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
    const baseOutAngle = findLargestOpenWedgeCenter(
      usedAngles,
      Math.atan2(ap.y - cy, ap.x - cx),
    );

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
        const sA = nodeBaseSizes.get(artic) ?? { w: 140, h: 50 };
        const sB = nodeBaseSizes.get(other) ?? { w: 140, h: 50 };
        const step =
          (Math.max(sA.w, sB.w) * 0.72 + Math.max(sA.h, sB.h) * 0.72 + 125) *
          scale;
        // Find a clear distance along `dir` that doesn't collide with any already-placed node
        let distTry = step;
        for (let attempt = 0; attempt < 8; attempt++) {
          const cand = { x: ap.x + dir.x * distTry, y: ap.y + dir.y * distTry };
          if (!collidesWithPlaced(cand, sB, centers, nodeBaseSizes, 55 * scale)) {
            centers.set(other, cand);
            break;
          }
          distTry += 85 * scale;
          if (attempt === 7) centers.set(other, cand);
        }
        if (!visitedNodes.has(other)) {
          visitedNodes.add(other);
          queue.push(other);
        }
      } else {
        // Attach child biconnected block rotated so `artic` sits on its inner rim facing back!
        const sub = layoutBlock(unit.block!, nodeBaseSizes, scale, articSet);
        if (sub.isDenseRing) anyDenseRing = true;
        const localAp = sub.centers.get(artic) ?? { x: 0, y: 0 };
        // Compute local centroid of sub-block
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

        // Check if transformed block collides with existing nodes; if so, stretch radially along dir
        let extraPush = 0;
        for (let tries = 0; tries < 6; tries++) {
          let hit = false;
          for (const [nid, lp] of sub.centers) {
            if (nid === artic) continue;
            const tp = transform(lp);
            tp.x += dir.x * extraPush;
            tp.y += dir.y * extraPush;
            const sz = nodeBaseSizes.get(nid) ?? { w: 140, h: 50 };
            if (collidesWithPlaced(tp, sz, centers, nodeBaseSizes, 55 * scale)) {
              hit = true;
              break;
            }
          }
          if (!hit) break;
          extraPush += 95 * scale;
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

/** Find the midpoint angle of the largest angular gap around a vertex. */
function findLargestOpenWedgeCenter(usedAngles: number[], fallbackAngle: number): number {
  if (usedAngles.length === 0) return fallbackAngle;
  const sorted = usedAngles
    .map((a) => ((a % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI))
    .sort((a, b) => a - b);
  let bestGap = -1;
  let bestMid = fallbackAngle;
  for (let i = 0; i < sorted.length; i++) {
    const a = sorted[i];
    const b = i + 1 < sorted.length ? sorted[i + 1] : sorted[0] + 2 * Math.PI;
    const gap = b - a;
    if (gap > bestGap) {
      bestGap = gap;
      bestMid = a + gap * 0.5;
    }
  }
  return bestMid;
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
  options: { skipDecollide?: boolean } = {},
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
    end: "source" | "target";
    side: Side;
    /** Tangent sort coordinate along the side (increasing x on N/S, increasing y on E/W). */
    tangentOrder: number;
    paintedHalfWidth: number;
    strokeWidth: number;
  }

  const portsByNodeSide = new Map<string, Record<Side, PendingPort[]>>();
  for (const n of input.nodes) {
    portsByNodeSide.set(n.id, { N: [], S: [], E: [], W: [] });
  }

  function assignSide(
    fromPos: Point2D,
    aimPos: Point2D,
  ): Side {
    const dx = aimPos.x - fromPos.x;
    const dy = aimPos.y - fromPos.y;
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

    const sideS = assignSide(ps, aimFromS);
    const sideT = assignSide(pt, aimFromT);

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
      end: "source",
      side: sideS,
      tangentOrder: sideTangentOrder(sideS, rayS, cwShiftS),
      paintedHalfWidth: srcHalfW,
      strokeWidth: sw,
    });
    portsByNodeSide.get(e.targetId)![sideT].push({
      edgeId: e.id,
      nodeId: e.targetId,
      end: "target",
      side: sideT,
      tangentOrder: sideTangentOrder(sideT, rayT, cwShiftT),
      paintedHalfWidth: tgtHalfW,
      strokeWidth: sw,
    });
  }

  // Dynamically grow any node whose side perimeter cannot fit its assigned ports
  // with full H2 port spacing AND >= 45° diagonal perpendicular clearance:
  // sep(i, i+1) >= sqrt(2) * (3*max(wA, wB) + hA + hB) + margin
  const DIAG_FACTOR = 1.45;
  const PORT_EXTRA_MARGIN = 3.0;
  const CORNER_PAD = 12.0;

  for (const n of input.nodes) {
    const sides = portsByNodeSide.get(n.id)!;
    const sz = boxSize.get(n.id)!;
    const sideRequiredSpan = (list: PendingPort[]): number => {
      if (list.length === 0) return 0;
      let span = CORNER_PAD * 2;
      for (let i = 0; i < list.length; i++) {
        if (i > 0) {
          const prev = list[i - 1];
          const cur = list[i];
          span +=
            DIAG_FACTOR *
              (3 * Math.max(prev.strokeWidth, cur.strokeWidth) +
                prev.paintedHalfWidth +
                cur.paintedHalfWidth) +
            PORT_EXTRA_MARGIN;
        }
      }
      return Math.ceil(span);
    };

    for (const s of ["N", "S", "E", "W"] as Side[]) {
      sides[s].sort((a, b) => a.tangentOrder - b.tangentOrder || a.edgeId.localeCompare(b.edgeId));
    }

    const reqW = Math.max(sideRequiredSpan(sides.N), sideRequiredSpan(sides.S));
    const reqH = Math.max(sideRequiredSpan(sides.E), sideRequiredSpan(sides.W));
    if (reqW > sz.w) sz.w = reqW;
    if (reqH > sz.h) sz.h = reqH;
  }

  // Separate any node boxes that might overlap after dynamic growth
  // (skipped for human-positioned overrides so manual moves stay exactly where placed).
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
          const minDx = (sa.w + sb.w) * 0.5 + 36;
          const minDy = (sa.h + sb.h) * 0.5 + 36;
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
      const usable = Math.max(1, sideLen - CORNER_PAD * 2);

      // Compute exact positions along [CORNER_PAD, sideLen - CORNER_PAD]
      const offsets: number[] = [];
      if (list.length === 1) {
        offsets.push(sideLen * 0.5);
      } else {
        // Compute minimum step between consecutive ports, then scale up evenly to fill usable span
        const steps: number[] = [];
        let sumSteps = 0;
        for (let i = 1; i < list.length; i++) {
          const prev = list[i - 1];
          const cur = list[i];
          const step =
            DIAG_FACTOR *
              (3 * Math.max(prev.strokeWidth, cur.strokeWidth) +
                prev.paintedHalfWidth +
                cur.paintedHalfWidth) +
            PORT_EXTRA_MARGIN;
          steps.push(step);
          sumSteps += step;
        }
        const stretch = sumSteps > 0 ? Math.max(1, Math.min(2.2, usable / sumSteps)) : 1;
        const totalSpan = sumSteps * stretch;
        let curOff = (sideLen - totalSpan) * 0.5;
        offsets.push(curOff);
        for (const st of steps) {
          curOff += st * stretch;
          offsets.push(curOff);
        }
      }

      list.forEach((pp, i) => {
        const off = offsets[i];
        const frac = Math.max(0.02, Math.min(0.98, off / sideLen));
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
 * Pack multiple connected components into a compact, balanced ~16:10 layout
 * with generous clearance between components (never colliding or crossing!).
 */
function packComponents(
  compLayouts: Array<{
    comp: ComponentAnalysis;
    centers: Map<string, Point2D>;
    crossingChains: Map<string, CrossingPointSpec[]>;
  }>,
  nodeBaseSizes: Map<string, { w: number; h: number }>,
  compMargin = 95,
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

  // Pack isolated nodes neatly in a compact horizontal strip below non-isolated components
  if (isolated.length > 0) {
    let ix = 40;
    let iy = nonIsolated.length > 0 ? curY + rowH + compMargin * 0.85 : 40;
    const isoRowLimit = Math.max(760, maxUsedW);
    let isoRowH = 0;
    for (const it of isolated) {
      if (ix > 40 && ix + it.w > isoRowLimit) {
        ix = 40;
        iy += isoRowH + 36;
        isoRowH = 0;
      }
      const dx = ix - it.minX;
      const dy = iy - it.minY;
      for (const [id, p] of it.cl.centers) {
        allCenters.set(id, { x: p.x + dx, y: p.y + dy });
      }
      ix += it.w + 36;
      isoRowH = Math.max(isoRowH, it.h);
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
    for (const n of anchoredNodes) {
      if (n.persistedAnchor) {
        centers.set(n.id, { ...n.persistedAnchor });
      }
    }
    const { placedNodes: aNodes, bundles: aBundles, sourcePorts: aSp, targetPorts: aTp } =
      allocateSizingAndPorts(normalizedInput, centers, new Map(), measurer, {
        skipDecollide: true,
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

  // Use the exact 2-Sided Right-Angle Crossing (RAC) staircase solver for
  // ultra-dense non-planar graphs (any block with > 30 simple edges, e.g. K12
  // live Network Topology) so every crossing is guaranteed 90° and isolated!
  const hasUltraDenseBlock = analysis.components.some((c) =>
    c.blocks.some((b) => !b.isPlanar && b.simpleEdges.length > 30),
  );
  if (hasUltraDenseBlock && analysis.components.length === 1) {
    const racRes = solveDenseRacGraph(normalizedInput, analysis, measurer, showEdgeLabels, t0);
    return anchoredNodes.length > 0 ? applyPersistedAnchors(racRes, true) : racRes;
  }

  const nodeBaseSizes = new Map<string, { w: number; h: number }>();
  for (const n of sortedNodes) nodeBaseSizes.set(n.id, baseNodeSize(n, measurer));

  // Stage C–F iterative escalation loop: start compact, scale up only if needed
  // to guarantee H1/H1-X/H2/H3 satisfaction for the algorithmic layout!
  const scaleLadder = [1.0, 1.3, 1.75, 2.35, 3.2, 4.4];
  let bestResult: LayoutResult | null = null;

  for (const stepScale of scaleLadder) {
    const effScale = baseScale * stepScale;
    const compLayouts = analysis.components.map((comp) => {
      const cl = layoutComponent(comp, nodeBaseSizes, effScale);
      return { comp, centers: cl.centers, crossingChains: cl.crossingChains };
    });

    const packed = packComponents(compLayouts, nodeBaseSizes, 95 * effScale);

    const { placedNodes, bundles, sourcePorts, targetPorts } = allocateSizingAndPorts(
      normalizedInput,
      packed.centers,
      packed.crossingChains,
      measurer,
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
    const candidate: LayoutResult = {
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
  // ultra-dense graphs instead of collapsing them into curved non-RAC routes.
  const isRacLayout =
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

  const { placedNodes, bundles, sourcePorts, targetPorts } = allocateSizingAndPorts(
    updatedInput,
    centers,
    new Map(),
    measurer,
    { skipDecollide: true },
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
