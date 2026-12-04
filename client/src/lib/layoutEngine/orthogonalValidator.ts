import { rectToRectDist, segmentToRectDist } from "./geometry";
import type {
  CrossingRecord,
  EleganceMetrics,
  GraphAnalysis,
  OrthogonalMetrics,
  PlacedNode,
  Point2D,
  Rect2D,
  RoutedEdge,
  ValidationReport,
  ValidationViolation,
} from "./types";
import {
  buildComponentStatusSummary,
  computeAnchorDisplacementStats,
  crossingDiscRadius,
  deriveDiagramStatus,
  nodeRect,
} from "./validatorShared";

const EPS = 0.25;
const MIN_NODE_CLEAR = 6.0;
const MIN_STUB_TARGET = 10.0;
const MIN_EDGE_GAP_REQ = 5.25; // 3 * 1.75px stroke

interface OrthoSeg {
  edgeIdx: number;
  edge: RoutedEdge;
  segIdx: number;
  segCount: number;
  a: Point2D;
  b: Point2D;
  dx: number;
  dy: number;
  len: number;
  orient: "H" | "V" | "D";
}

interface AnalyzedOrthoEdges {
  edgePts: Point2D[][];
  edgeSegs: OrthoSeg[][];
  nonOrthoSegs: number;
  selfIntersections: number;
  hairpins: number;
  microSegsUnder8px: number;
  clippedTargetStubs: number;
  totalBends: number;
  maxBends: number;
  totalEdgeLength: number;
  sumDetour: number;
  detourCount: number;
  maxDetour: number;
}

function dedupePolylinePoints(pts: Point2D[]): Point2D[] {
  const clean: Point2D[] = [];
  for (const p of pts) {
    const prev = clean[clean.length - 1];
    if (!prev || Math.hypot(p.x - prev.x, p.y - prev.y) > 0.05) {
      clean.push(p);
    }
  }
  return clean;
}

function buildSegmentsForEdge(
  ei: number,
  edge: RoutedEdge,
  clean: Point2D[],
  violations: ValidationViolation[],
): { segs: OrthoSeg[]; lenSum: number; nonOrtho: number; micro: number } {
  const segs: OrthoSeg[] = [];
  let lenSum = 0;
  let nonOrtho = 0;
  let micro = 0;
  for (let i = 0; i < clean.length - 1; i++) {
    const a = clean[i];
    const b = clean[i + 1];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    const isH = Math.abs(dy) <= 0.5 && Math.abs(dx) > 0.5;
    const isV = Math.abs(dx) <= 0.5 && Math.abs(dy) > 0.5;
    const orient: "H" | "V" | "D" = isH ? "H" : isV ? "V" : "D";
    if (orient === "D" && len > 0.5) {
      nonOrtho++;
      violations.push({
        rule: "H1",
        code: "NON_ORTHOGONAL_SEGMENT",
        message: `Edge ${edge.id} segment ${i} is non-orthogonal (dx=${dx.toFixed(1)}, dy=${dy.toFixed(1)})`,
        objectIds: [edge.id],
        location: { x: (a.x + b.x) * 0.5, y: (a.y + b.y) * 0.5 },
      });
    }
    if (len < 8.0) micro++;
    lenSum += len;
    segs.push({ edgeIdx: ei, edge, segIdx: i, segCount: clean.length - 1, a, b, dx, dy, len, orient });
  }
  return { segs, lenSum, nonOrtho, micro };
}

function checkEdgeStubAndSelfCrossings(
  e: RoutedEdge,
  segs: OrthoSeg[],
  nodeMap: Map<string, PlacedNode>,
  violations: ValidationViolation[],
): { clipped: number; hairpins: number; selfX: number } {
  let clipped = 0;
  let hairpins = 0;
  let selfX = 0;

  if (e.directed && segs.length >= 2) {
    const lastSeg = segs[segs.length - 1];
    if (lastSeg.len < MIN_STUB_TARGET) {
      const sn = nodeMap.get(e.sourceId);
      const tn = nodeMap.get(e.targetId);
      const nodeGap = sn && tn ? rectToRectDist(nodeRect(sn), nodeRect(tn)) : Infinity;
      if (nodeGap >= MIN_STUB_TARGET + 4) {
        clipped++;
        violations.push({
          rule: "H2",
          code: "CLIPPED_TARGET_STUB",
          message: `Edge ${e.id} final target stub ${lastSeg.len.toFixed(1)}px < ${MIN_STUB_TARGET}px`,
          objectIds: [e.id],
          location: lastSeg.b,
          observed: lastSeg.len,
          required: MIN_STUB_TARGET,
        });
      }
    }
  }

  for (let i = 0; i + 1 < segs.length; i++) {
    if (
      segs[i].orient === segs[i + 1].orient &&
      segs[i].dx * segs[i + 1].dx + segs[i].dy * segs[i + 1].dy < -0.5
    ) {
      hairpins++;
      violations.push({
        rule: "H1",
        code: "SELF_INTERSECTION",
        message: `Edge ${e.id} folds back 180° at bend ${i + 1}`,
        objectIds: [e.id],
        location: segs[i].b,
      });
    }
  }

  for (let i = 0; i < segs.length; i++) {
    for (let j = i + 2; j < segs.length; j++) {
      const s1 = segs[i];
      const s2 = segs[j];
      if (s1.orient === s2.orient || s1.orient === "D" || s2.orient === "D") continue;
      const h = s1.orient === "H" ? s1 : s2;
      const v = s1.orient === "V" ? s1 : s2;
      const hy = (h.a.y + h.b.y) * 0.5;
      const vx = (v.a.x + v.b.x) * 0.5;
      if (
        vx >= Math.min(h.a.x, h.b.x) - EPS &&
        vx <= Math.max(h.a.x, h.b.x) + EPS &&
        hy >= Math.min(v.a.y, v.b.y) - EPS &&
        hy <= Math.max(v.a.y, v.b.y) + EPS
      ) {
        selfX++;
        violations.push({
          rule: "H1",
          code: "SELF_INTERSECTION",
          message: `Edge ${e.id} self-intersects`,
          objectIds: [e.id],
          location: { x: vx, y: hy },
        });
      }
    }
  }

  return { clipped, hairpins, selfX };
}

function analyzeAllOrthoEdges(
  nonSelfEdges: RoutedEdge[],
  nodeMap: Map<string, PlacedNode>,
  violations: ValidationViolation[],
): AnalyzedOrthoEdges {
  const res: AnalyzedOrthoEdges = {
    edgePts: [],
    edgeSegs: [],
    nonOrthoSegs: 0,
    selfIntersections: 0,
    hairpins: 0,
    microSegsUnder8px: 0,
    clippedTargetStubs: 0,
    totalBends: 0,
    maxBends: 0,
    totalEdgeLength: 0,
    sumDetour: 0,
    detourCount: 0,
    maxDetour: 1,
  };

  for (let ei = 0; ei < nonSelfEdges.length; ei++) {
    const e = nonSelfEdges[ei];
    const clean = dedupePolylinePoints([e.sourcePort.point, ...e.waypoints, e.targetPort.point]);
    res.edgePts.push(clean);
    const built = buildSegmentsForEdge(ei, e, clean, violations);
    res.edgeSegs.push(built.segs);
    res.nonOrthoSegs += built.nonOrtho;
    res.microSegsUnder8px += built.micro;
    const bends = Math.max(0, built.segs.length - 1);
    res.totalBends += bends;
    if (bends > res.maxBends) res.maxBends = bends;
    res.totalEdgeLength += built.lenSum;

    const checks = checkEdgeStubAndSelfCrossings(e, built.segs, nodeMap, violations);
    res.clippedTargetStubs += checks.clipped;
    res.hairpins += checks.hairpins;
    res.selfIntersections += checks.selfX;

    if (clean.length >= 2) {
      const p0 = clean[0];
      const p1 = clean[clean.length - 1];
      const manhattan = Math.abs(p1.x - p0.x) + Math.abs(p1.y - p0.y);
      if (manhattan > 1) {
        const ratio = built.lenSum / manhattan;
        res.sumDetour += ratio;
        res.detourCount++;
        if (ratio > res.maxDetour) res.maxDetour = ratio;
      }
    }
  }
  return res;
}

function recordPerpendicularCrossing(params: {
  s1: OrthoSeg;
  s2: OrthoSeg;
  pts1: Point2D[];
  pts2: Point2D[];
  sharesNode: boolean;
  samePair: boolean;
  analysis: GraphAnalysis;
  compIsPlanar: Map<string, boolean>;
  crossingPairCounts: Map<string, number>;
  crossings: CrossingRecord[];
  violations: ValidationViolation[];
}): { nearPort: boolean } | null {
  const { s1, s2, pts1, pts2, sharesNode, samePair, analysis, compIsPlanar, crossingPairCounts, crossings, violations } = params;
  const h = s1.orient === "H" ? s1 : s2;
  const v = s1.orient === "V" ? s1 : s2;
  const hy = (h.a.y + h.b.y) * 0.5;
  const vx = (v.a.x + v.b.x) * 0.5;
  const hMin = Math.min(h.a.x, h.b.x);
  const hMax = Math.max(h.a.x, h.b.x);
  const vMin = Math.min(v.a.y, v.b.y);
  const vMax = Math.max(v.a.y, v.b.y);
  if (!(vx > hMin + EPS && vx < hMax - EPS && hy > vMin + EPS && hy < vMax - EPS)) {
    return null;
  }
  const e1 = s1.edge;
  const e2 = s2.edge;
  const d1 = Math.min(Math.hypot(vx - pts1[0].x, hy - pts1[0].y), Math.hypot(vx - pts1[pts1.length - 1].x, hy - pts1[pts1.length - 1].y));
  const d2 = Math.min(Math.hypot(vx - pts2[0].x, hy - pts2[0].y), Math.hypot(vx - pts2[pts2.length - 1].x, hy - pts2[pts2.length - 1].y));
  const nearPort = Math.min(d1, d2) < 14;

  const compId = analysis.edgeToComponent.get(e1.id) ?? "comp-0";
  const blockId = analysis.edgeToBlock.get(e1.id) ?? null;
  const cpKey = e1.id < e2.id ? `${e1.id}\0${e2.id}` : `${e2.id}\0${e1.id}`;
  crossingPairCounts.set(cpKey, (crossingPairCounts.get(cpKey) ?? 0) + 1);
  const inPlanarComp = compIsPlanar.get(compId) ?? false;
  const avoidableReasons: string[] = [];
  if (samePair) avoidableReasons.push("Same-pair parallel edges cross");
  if (inPlanarComp) avoidableReasons.push("Crossing in planar component");
  crossings.push({
    id: `ox-${crossings.length}`,
    edgeIds: [e1.id, e2.id],
    componentId: compId,
    blockId,
    point: { x: vx, y: hy },
    angleDeg: 90,
    discRadius: crossingDiscRadius(e1.strokeWidth, e2.strokeWidth, 90),
    avoidabilityTests: {
      sameNonPlanarBlock: !inPlanarComp && blockId !== null && blockId === analysis.edgeToBlock.get(e2.id),
      nonAdjacent: !sharesNode,
      single: true,
      localReroute: "skipped",
      bestKnown: "pass",
    },
    avoidable: samePair || inPlanarComp,
    avoidableReasons,
  });
  if (samePair) {
    violations.push({
      rule: "H1-X",
      code: "SAME_PAIR_CROSSING",
      message: `Parallel edges ${e1.id} and ${e2.id} between the same nodes cross`,
      objectIds: [e1.id, e2.id],
      location: { x: vx, y: hy },
    });
  } else if (inPlanarComp) {
    violations.push({
      rule: "H1-X",
      code: "PLANAR_COMPONENT_CROSSING",
      message: `Avoidable crossing between ${e1.id} and ${e2.id} inside planar component ${compId}`,
      objectIds: [e1.id, e2.id],
      location: { x: vx, y: hy },
    });
  }
  return { nearPort };
}

function checkCollinearParallelSegments(
  s1: OrthoSeg,
  s2: OrthoSeg,
  violations: ValidationViolation[],
): { gap: number | null; collinear: boolean; tightUnder7: boolean } {
  const isH = s1.orient === "H";
  const c1 = isH ? (s1.a.y + s1.b.y) * 0.5 : (s1.a.x + s1.b.x) * 0.5;
  const c2 = isH ? (s2.a.y + s2.b.y) * 0.5 : (s2.a.x + s2.b.x) * 0.5;
  const a1 = isH ? Math.min(s1.a.x, s1.b.x) : Math.min(s1.a.y, s1.b.y);
  const b1 = isH ? Math.max(s1.a.x, s1.b.x) : Math.max(s1.a.y, s1.b.y);
  const a2 = isH ? Math.min(s2.a.x, s2.b.x) : Math.min(s2.a.y, s2.b.y);
  const b2 = isH ? Math.max(s2.a.x, s2.b.x) : Math.max(s2.a.y, s2.b.y);
  const overlap = Math.min(b1, b2) - Math.max(a1, a2);
  if (overlap <= 1.0) return { gap: null, collinear: false, tightUnder7: false };
  const gap = Math.abs(c1 - c2);
  if (gap < 1.5) {
    violations.push({
      rule: "H1",
      code: "COLLINEAR_EDGE_OVERLAP",
      message: `Edges ${s1.edge.id} and ${s2.edge.id} overlap collinearly (gap=${gap.toFixed(2)}px, span=${overlap.toFixed(1)}px)`,
      objectIds: [s1.edge.id, s2.edge.id],
      observed: gap,
      required: MIN_EDGE_GAP_REQ,
    });
    return { gap, collinear: true, tightUnder7: false };
  }
  if (gap < 7.0) {
    if (gap < MIN_EDGE_GAP_REQ) {
      violations.push({
        rule: "H2",
        code: "EDGE_EDGE_CLEARANCE",
        message: `Parallel edges ${s1.edge.id} and ${s2.edge.id} gap ${gap.toFixed(2)}px < ${MIN_EDGE_GAP_REQ}px`,
        objectIds: [s1.edge.id, s2.edge.id],
        observed: gap,
        required: MIN_EDGE_GAP_REQ,
      });
    }
    return { gap, collinear: false, tightUnder7: true };
  }
  return { gap, collinear: false, tightUnder7: false };
}

function checkAllOrthogonalPairs(
  nonSelfEdges: RoutedEdge[],
  edgePts: Point2D[][],
  edgeSegs: OrthoSeg[][],
  analysis: GraphAnalysis,
  crossings: CrossingRecord[],
  violations: ValidationViolation[],
) {
  let totalCrossings = 0;
  let adjacentNodeCrossings = 0;
  let samePairCrossings = 0;
  let crossingsWithin14pxOfPort = 0;
  let collinearOverlaps = 0;
  let minEdgeGapWorld = Infinity;
  let tightParallelPairsUnder7px = 0;
  const crossingPairCounts = new Map<string, number>();
  const compIsPlanar = new Map(analysis.components.map((c) => [c.id, c.isPlanar]));

  for (let i = 0; i < nonSelfEdges.length; i++) {
    const e1 = nonSelfEdges[i];
    for (let j = i + 1; j < nonSelfEdges.length; j++) {
      const e2 = nonSelfEdges[j];
      const sharesNode =
        e1.sourceId === e2.sourceId || e1.sourceId === e2.targetId ||
        e1.targetId === e2.sourceId || e1.targetId === e2.targetId;
      const samePair =
        (e1.sourceId === e2.sourceId && e1.targetId === e2.targetId) ||
        (e1.sourceId === e2.targetId && e1.targetId === e2.sourceId);

      for (const s1 of edgeSegs[i]) {
        for (const s2 of edgeSegs[j]) {
          if (s1.orient === "D" || s2.orient === "D") continue;
          if (s1.orient !== s2.orient) {
            const x = recordPerpendicularCrossing({
              s1, s2, pts1: edgePts[i], pts2: edgePts[j],
              sharesNode, samePair, analysis, compIsPlanar, crossingPairCounts, crossings, violations,
            });
            if (x) {
              totalCrossings++;
              if (sharesNode) adjacentNodeCrossings++;
              if (samePair) samePairCrossings++;
              if (x.nearPort) crossingsWithin14pxOfPort++;
            }
          } else {
            const par = checkCollinearParallelSegments(s1, s2, violations);
            if (par.gap !== null && par.gap < minEdgeGapWorld) minEdgeGapWorld = par.gap;
            if (par.collinear) collinearOverlaps++;
            if (par.tightUnder7) tightParallelPairsUnder7px++;
          }
        }
      }
    }
  }

  for (const c of crossings) {
    const [id1, id2] = c.edgeIds;
    const cpKey = id1 < id2 ? `${id1}\0${id2}` : `${id2}\0${id1}`;
    if ((crossingPairCounts.get(cpKey) ?? 1) > 1) {
      c.avoidabilityTests.single = false;
      c.avoidable = true;
      if (!c.avoidableReasons.includes("Edge pair crosses multiple times")) {
        c.avoidableReasons.push("Edge pair crosses multiple times");
      }
    }
  }

  return {
    totalCrossings,
    adjacentNodeCrossings,
    samePairCrossings,
    crossingsWithin14pxOfPort,
    collinearOverlaps,
    minEdgeGapWorld,
    tightParallelPairsUnder7px,
  };
}

function segPenetratesOwnNode(s: OrthoSeg, n: PlacedNode): boolean {
  const l = n.x;
  const r = n.x + n.width;
  const t = n.y;
  const b = n.y + n.height;
  if (s.orient === "H") {
    const y = (s.a.y + s.b.y) * 0.5;
    return y > t + 1 && y < b - 1 && Math.max(s.a.x, s.b.x) > l + 2 && Math.min(s.a.x, s.b.x) < r - 2;
  }
  if (s.orient === "V") {
    const x = (s.a.x + s.b.x) * 0.5;
    return x > l + 1 && x < r - 1 && Math.max(s.a.y, s.b.y) > t + 2 && Math.min(s.a.y, s.b.y) < b - 2;
  }
  return false;
}

function checkOrthogonalNodeClearances(
  nonSelfEdges: RoutedEdge[],
  edgeSegs: OrthoSeg[][],
  nodes: PlacedNode[],
  violations: ValidationViolation[],
): { minEdgeNodeGapWorld: number; nodePenetrations: number } {
  let minEdgeNodeGapWorld = Infinity;
  let nodePenetrations = 0;

  for (let ei = 0; ei < nonSelfEdges.length; ei++) {
    const e = nonSelfEdges[ei];
    for (const s of edgeSegs[ei]) {
      const isStart = s.segIdx === 0;
      const isEnd = s.segIdx === s.segCount - 1;
      for (const n of nodes) {
        const isOwn = (isStart && n.id === e.sourceId) || (isEnd && n.id === e.targetId);
        if (isOwn) {
          if (segPenetratesOwnNode(s, n)) {
            nodePenetrations++;
            violations.push({
              rule: "H1",
              code: "EDGE_NODE_OVERLAP",
              message: `Edge ${e.id} penetrates own endpoint node ${n.id}`,
              objectIds: [e.id, n.id],
            });
          }
          continue;
        }
        const d = segmentToRectDist(s.a, s.b, nodeRect(n));
        if (d < minEdgeNodeGapWorld) minEdgeNodeGapWorld = d;
        if (d <= 0.5) {
          nodePenetrations++;
          violations.push({
            rule: "H1",
            code: "EDGE_NODE_OVERLAP",
            message: `Edge ${e.id} traverses unrelated node ${n.id}`,
            objectIds: [e.id, n.id],
            location: { x: (s.a.x + s.b.x) * 0.5, y: (s.a.y + s.b.y) * 0.5 },
            observed: d,
            required: MIN_NODE_CLEAR,
          });
        } else if (d < MIN_NODE_CLEAR) {
          violations.push({
            rule: "H3",
            code: "EDGE_NODE_CLEARANCE",
            message: `Edge ${e.id} clears node ${n.id} by ${d.toFixed(2)}px < ${MIN_NODE_CLEAR}px`,
            objectIds: [e.id, n.id],
            location: { x: (s.a.x + s.b.x) * 0.5, y: (s.a.y + s.b.y) * 0.5 },
            observed: d,
            required: MIN_NODE_CLEAR,
          });
        }
      }
    }
  }
  return { minEdgeNodeGapWorld, nodePenetrations };
}

function checkOrthogonalLabelsAndPorts(
  nonSelfEdges: RoutedEdge[],
  nodes: PlacedNode[],
  violations: ValidationViolation[],
): { minNodeNodeGapWorld: number; minPortSepWorld: number; labelNodeOverlaps: number; labelLabelOverlaps: number } {
  let minNodeNodeGapWorld = Infinity;
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const d = rectToRectDist(nodeRect(nodes[i]), nodeRect(nodes[j]));
      if (d < minNodeNodeGapWorld) minNodeNodeGapWorld = d;
    }
  }

  const facePorts = new Map<string, number[]>();
  const addPort = (nodeId: string, pt: Point2D, side: string) => {
    const key = `${nodeId}:${side}`;
    const arr = facePorts.get(key) ?? [];
    arr.push(side === "N" || side === "S" ? pt.x : pt.y);
    facePorts.set(key, arr);
  };
  for (const e of nonSelfEdges) {
    addPort(e.sourceId, e.sourcePort.point, e.sourcePort.side);
    addPort(e.targetId, e.targetPort.point, e.targetPort.side);
  }
  let minPortSepWorld = Infinity;
  for (const coords of facePorts.values()) {
    coords.sort((a, b) => a - b);
    for (let i = 1; i < coords.length; i++) {
      const gap = coords[i] - coords[i - 1];
      if (gap < minPortSepWorld) minPortSepWorld = gap;
    }
  }

  let labelNodeOverlaps = 0;
  let labelLabelOverlaps = 0;
  const labelRects: Array<{ edgeId: string; rect: Rect2D }> = [];
  for (const e of nonSelfEdges) {
    if (!e.labelPlacement) continue;
    const lr: Rect2D = {
      x: e.labelPlacement.x, y: e.labelPlacement.y,
      width: e.labelPlacement.width, height: e.labelPlacement.height,
    };
    for (const n of nodes) {
      if (rectToRectDist(lr, nodeRect(n)) <= 0.5) {
        labelNodeOverlaps++;
        violations.push({
          rule: "H3", code: "LABEL_NODE_OVERLAP",
          message: `Label on edge ${e.id} overlaps node ${n.id}`,
          objectIds: [e.id, n.id],
          location: { x: lr.x + lr.width * 0.5, y: lr.y + lr.height * 0.5 },
        });
      }
    }
    for (const prev of labelRects) {
      if (rectToRectDist(lr, prev.rect) <= 0.5) {
        labelLabelOverlaps++;
        violations.push({
          rule: "H3", code: "LABEL_LABEL_OVERLAP",
          message: `Labels on edges ${e.id} and ${prev.edgeId} overlap`,
          objectIds: [e.id, prev.edgeId],
          location: { x: lr.x + lr.width * 0.5, y: lr.y + lr.height * 0.5 },
        });
      }
    }
    labelRects.push({ edgeId: e.id, rect: lr });
  }
  return { minNodeNodeGapWorld, minPortSepWorld, labelNodeOverlaps, labelLabelOverlaps };
}

function computeNodesBBox(nodes: PlacedNode[]): { bw: number; bh: number } {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const n of nodes) {
    minX = Math.min(minX, n.x);
    minY = Math.min(minY, n.y);
    maxX = Math.max(maxX, n.x + n.width);
    maxY = Math.max(maxY, n.y + n.height);
  }
  return {
    bw: Number.isFinite(minX) ? Math.max(1, maxX - minX) : 1,
    bh: Number.isFinite(minY) ? Math.max(1, maxY - minY) : 1,
  };
}

/**
 * Orthogonal-aware scene validator.
 *
 * Computes accurate crossings, clearances, bend/detour metrics, stub checks,
 * parallel spacing, label collisions, and honest H1-H5 status directly on the
 * post-orthogonal polylines (instead of inheriting stale smooth-mode metrics).
 */
export function validateOrthogonalScene(
  analysis: GraphAnalysis,
  nodes: PlacedNode[],
  edges: RoutedEdge[],
): { validation: ValidationReport; orthogonalMetrics: OrthogonalMetrics } {
  const violations: ValidationViolation[] = [];
  const crossings: CrossingRecord[] = [];
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const nonSelfEdges = edges.filter((e) => e.sourceId !== e.targetId);

  const segSummary = analyzeAllOrthoEdges(nonSelfEdges, nodeMap, violations);
  const pairSummary = checkAllOrthogonalPairs(
    nonSelfEdges, segSummary.edgePts, segSummary.edgeSegs, analysis, crossings, violations,
  );
  const nodeClear = checkOrthogonalNodeClearances(nonSelfEdges, segSummary.edgeSegs, nodes, violations);
  const labelPorts = checkOrthogonalLabelsAndPorts(nonSelfEdges, nodes, violations);

  const componentStatuses = analysis.components.map((comp) => {
    const compCrossings = crossings.filter((c) => c.componentId === comp.id);
    const compEdgeSet = new Set(comp.edgeIds);
    const compNodeSet = new Set(comp.nodeIds);
    const compHardViols = violations.filter((v) =>
      v.objectIds.some((id) => compEdgeSet.has(id) || compNodeSet.has(id)),
    );
    return buildComponentStatusSummary(comp, compCrossings, compHardViols.length, true);
  });

  const diagramStatus = deriveDiagramStatus(violations, componentStatuses, crossings.length);
  const { bw, bh } = computeNodesBBox(nodes);
  const { meanAnchorDisplacement, maxAnchorDisplacement } = computeAnchorDisplacementStats(nodes);
  const meanDetourRatio = segSummary.detourCount > 0 ? segSummary.sumDetour / segSummary.detourCount : 1;
  const minClear = Math.min(pairSummary.minEdgeGapWorld, nodeClear.minEdgeNodeGapWorld, labelPorts.minNodeNodeGapWorld);
  const analyticZoomMinDpr1 = Number.isFinite(minClear) && minClear > 0 ? Math.min(5, 2.5 / minClear) : 1;
  const analyticZoomMinDpr2 = Number.isFinite(minClear) && minClear > 0 ? Math.min(5, 1.5 / minClear) : 1;

  const elegance: EleganceMetrics = {
    crossingCount: crossings.length,
    minCrossingAngleDeg: crossings.length > 0 ? 90 : null,
    meanCrossingAngleDeg: crossings.length > 0 ? 90 : null,
    totalTurningRad: segSummary.totalBends * (Math.PI / 2),
    unnecessaryTurningCount: 0,
    maxDetourRatio: segSummary.maxDetour,
    meanDetourRatio,
    minAngularResolutionRatio: 1,
    crowdingFraction: nonSelfEdges.length > 0
      ? Math.min(1, pairSummary.tightParallelPairsUnder7px / Math.max(1, nonSelfEdges.length))
      : 0,
    boundingArea: bw * bh,
    aspectRatio: bh > 0 ? bw / bh : 1,
    totalEdgeLength: segSummary.totalEdgeLength,
    meanAnchorDisplacement,
    maxAnchorDisplacement,
  };

  return {
    validation: {
      valid: violations.length === 0,
      diagramStatus,
      components: componentStatuses,
      crossings,
      violations,
      minEdgeGapWorld: Number.isFinite(pairSummary.minEdgeGapWorld) ? pairSummary.minEdgeGapWorld : Infinity,
      minEdgeNodeGapWorld: Number.isFinite(nodeClear.minEdgeNodeGapWorld) ? nodeClear.minEdgeNodeGapWorld : Infinity,
      minNodeNodeGapWorld: Number.isFinite(labelPorts.minNodeNodeGapWorld) ? labelPorts.minNodeNodeGapWorld : Infinity,
      minPortSepWorld: Number.isFinite(labelPorts.minPortSepWorld) ? labelPorts.minPortSepWorld : Infinity,
      analyticZoomMinDpr1,
      analyticZoomMinDpr2,
      elegance,
    },
    orthogonalMetrics: {
      nonOrthoSegs: segSummary.nonOrthoSegs,
      selfIntersections: segSummary.selfIntersections,
      hairpins: segSummary.hairpins,
      collinearOverlaps: pairSummary.collinearOverlaps,
      nodePenetrations: nodeClear.nodePenetrations,
      microSegsUnder8px: segSummary.microSegsUnder8px,
      clippedTargetStubs: segSummary.clippedTargetStubs,
      totalCrossings: pairSummary.totalCrossings,
      adjacentNodeCrossings: pairSummary.adjacentNodeCrossings,
      samePairCrossings: pairSummary.samePairCrossings,
      crossingsWithin14pxOfPort: pairSummary.crossingsWithin14pxOfPort,
      totalBends: segSummary.totalBends,
      maxBends: segSummary.maxBends,
      meanDetourRatio,
      maxDetourRatio: segSummary.maxDetour,
      minParallelGapWorld: Number.isFinite(pairSummary.minEdgeGapWorld) ? pairSummary.minEdgeGapWorld : Infinity,
      tightParallelPairsUnder7px: pairSummary.tightParallelPairsUnder7px,
      minEdgeNodeGapWorld: Number.isFinite(nodeClear.minEdgeNodeGapWorld) ? nodeClear.minEdgeNodeGapWorld : Infinity,
      minPortSepWorld: Number.isFinite(labelPorts.minPortSepWorld) ? labelPorts.minPortSepWorld : Infinity,
      labelNodeOverlaps: labelPorts.labelNodeOverlaps,
      labelLabelOverlaps: labelPorts.labelLabelOverlaps,
    },
  };
}
