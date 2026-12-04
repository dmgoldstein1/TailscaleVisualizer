import {
  DEFAULT_FLAT_ERROR_BOUND,
  SpatialHashGrid,
  acuteAngleDeg,
  dist,
  evalQuadTangent,
  flattenRoutedEdge,
  pointToRectDist,
  polyToPolyDist,
  polyToSegmentDist,
  rectToRectDist,
  segmentIntersection,
  segmentToRectDist,
  segmentToSegmentDist,
  type FlattenedEdge,
  type FlattenedSegment,
} from "./geometry";
import type {
  CrossingRecord,
  GraphAnalysis,
  LayoutInputGraph,
  PlacedNode,
  Point2D,
  Rect2D,
  RoutedEdge,
  ValidationScene,
  ValidationViolation,
} from "./types";
import {
  DEFAULT_GAP_MULT,
  crossingDiscRadius,
  effectiveStrokeWidth,
  nodeRect,
} from "./validatorShared";

function flatEdgeClearsUnrelatedNodes(
  edge: RoutedEdge,
  flat: FlattenedEdge,
  nodes: PlacedNode[],
  reqNodeGap: number,
): boolean {
  for (const node of nodes) {
    if (node.id === edge.sourceId || node.id === edge.targetId) continue;
    const nr = nodeRect(node);
    for (const seg of flat.segments) {
      if (segmentToRectDist(seg.a, seg.b, nr) < reqNodeGap + flat.flatError) {
        return false;
      }
    }
  }
  return true;
}

function edgesShareEndpoint(a: RoutedEdge, b: RoutedEdge): boolean {
  return (
    a.sourceId === b.sourceId ||
    a.sourceId === b.targetId ||
    a.targetId === b.sourceId ||
    a.targetId === b.targetId
  );
}

function countCandidateCrossings(
  edge: RoutedEdge,
  flat: FlattenedEdge,
  allEdges: RoutedEdge[],
  allFlats: Map<string, FlattenedEdge>,
): number | null {
  let crossings = 0;
  for (const other of allEdges) {
    if (other.id === edge.id) continue;
    const otherFlat = allFlats.get(other.id)!;
    let pairHits = 0;
    for (const sA of flat.segments) {
      for (const sB of otherFlat.segments) {
        if (segmentIntersection(sA.a, sA.b, sB.a, sB.b).hit) {
          pairHits++;
        }
      }
    }
    if (pairHits > 0 && edgesShareEndpoint(edge, other)) return null;
    if (pairHits > 1) return null;
    crossings += pairHits;
  }
  return crossings;
}

/**
 * Test H1-X test 4 (local reroute): can one of the two crossing edges be
 * replaced by a straight chord (or simple 1-waypoint bow) that strictly reduces
 * crossings while satisfying H1/H2/H3 with all other objects fixed?
 */
export function canLocallyRerouteToReduceCrossings(
  edge: RoutedEdge,
  allEdges: RoutedEdge[],
  allFlats: Map<string, FlattenedEdge>,
  nodes: PlacedNode[],
  currentCrossingsOfEdge: number,
  w: number,
  aa: number,
): boolean {
  if (currentCrossingsOfEdge <= 0) return false;
  const a = edge.sourcePort.point;
  const b = edge.targetPort.point;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return false;
  const nx = -dy / len;
  const ny = dx / len;
  const mid = { x: (a.x + b.x) * 0.5, y: (a.y + b.y) * 0.5 };

  const candidates: Array<{ routeKind: "straight" | "curved"; waypoints: Point2D[] }> = [
    { routeKind: "straight", waypoints: [] },
    { routeKind: "curved", waypoints: [{ x: mid.x + nx * len * 0.25, y: mid.y + ny * len * 0.25 }] },
    { routeKind: "curved", waypoints: [{ x: mid.x - nx * len * 0.25, y: mid.y - ny * len * 0.25 }] },
    { routeKind: "curved", waypoints: [{ x: mid.x + nx * len * 0.55, y: mid.y + ny * len * 0.55 }] },
    { routeKind: "curved", waypoints: [{ x: mid.x - nx * len * 0.55, y: mid.y - ny * len * 0.55 }] },
  ];

  const reqNodeGap = DEFAULT_GAP_MULT * w + w * 0.5 + aa;
  for (const cand of candidates) {
    const flat = flattenRoutedEdge(
      { ...edge, routeKind: cand.routeKind, waypoints: cand.waypoints },
      DEFAULT_FLAT_ERROR_BOUND,
    );
    if (!flatEdgeClearsUnrelatedNodes(edge, flat, nodes, reqNodeGap)) continue;
    const crossings = countCandidateCrossings(edge, flat, allEdges, allFlats);
    if (crossings !== null && crossings < currentCrossingsOfEdge) {
      return true;
    }
  }
  return false;
}

function segmentTangentAt(
  seg: FlattenedSegment,
  frac: number,
): Point2D {
  if (seg.quad && seg.t0 !== undefined && seg.t1 !== undefined) {
    return evalQuadTangent(seg.quad, seg.t0 + frac * (seg.t1 - seg.t0));
  }
  return seg.tangent;
}

function segsBboxOverlap(sA: FlattenedSegment, sB: FlattenedSegment, pad: number): boolean {
  return !(
    Math.max(sA.a.x, sA.b.x) + pad < Math.min(sB.a.x, sB.b.x) ||
    Math.min(sA.a.x, sA.b.x) - pad > Math.max(sB.a.x, sB.b.x) ||
    Math.max(sA.a.y, sA.b.y) + pad < Math.min(sB.a.y, sB.b.y) ||
    Math.min(sA.a.y, sA.b.y) - pad > Math.max(sB.a.y, sB.b.y)
  );
}

function collectRawSegmentHits(
  fA: FlattenedEdge,
  fB: FlattenedEdge,
): Array<{ point: Point2D; angleDeg: number }> {
  const rawHits: Array<{ point: Point2D; angleDeg: number }> = [];
  for (const sA of fA.segments) {
    for (const sB of fB.segments) {
      if (!segsBboxOverlap(sA, sB, 1e-6)) continue;
      const inter = segmentIntersection(sA.a, sA.b, sB.a, sB.b);
      if (!inter.hit) continue;
      if (rawHits.some((h) => dist(h.point, inter.point) < 1.5)) continue;
      const tanA = segmentTangentAt(sA, inter.t);
      const tanB = segmentTangentAt(sB, inter.u);
      rawHits.push({ point: inter.point, angleDeg: acuteAngleDeg(tanA, tanB) });
    }
  }
  return rawHits;
}

function buildPairCrossings(
  eA: RoutedEdge,
  eB: RoutedEdge,
  rawHits: Array<{ point: Point2D; angleDeg: number }>,
  wA: number,
  wB: number,
  aa: number,
  analysis: GraphAnalysis,
): CrossingRecord[] {
  const compA = analysis.edgeToComponent.get(eA.id) ?? "unknown";
  const compB = analysis.edgeToComponent.get(eB.id) ?? "unknown";
  const blkA = analysis.edgeToBlock.get(eA.id) ?? null;
  const blkB = analysis.edgeToBlock.get(eB.id) ?? null;
  const blkObj =
    blkA && blkA === blkB
      ? analysis.components.find((c) => c.id === compA)?.blocks.find((b) => b.id === blkA)
      : undefined;
  const sameNonPlanarBlock = Boolean(compA === compB && blkObj && !blkObj.isPlanar);
  const isSelfLoop = eA.sourceId === eA.targetId || eB.sourceId === eB.targetId;
  const nonAdjacent = !isSelfLoop && !edgesShareEndpoint(eA, eB);
  const single = rawHits.length === 1;

  return rawHits.map((hit, hi) => {
    const discRadius = crossingDiscRadius(wA, wB, hit.angleDeg, aa);
    const reasons: string[] = [];
    if (!sameNonPlanarBlock) reasons.push("not_same_nonplanar_block");
    if (!nonAdjacent) reasons.push(isSelfLoop ? "self_loop_crossing" : "adjacent_edges_crossing");
    if (!single) reasons.push("multiple_crossings_same_pair");
    return {
      id: `x-${eA.id}-${eB.id}-${hi}`,
      edgeIds: [eA.id, eB.id],
      componentId: compA,
      blockId: blkA === blkB ? blkA : null,
      point: hit.point,
      angleDeg: hit.angleDeg,
      discRadius,
      avoidabilityTests: {
        sameNonPlanarBlock,
        nonAdjacent,
        single,
        localReroute: "skipped",
        bestKnown: "pass",
      },
      avoidable: reasons.length > 0,
      avoidableReasons: reasons,
    };
  });
}

export function detectAllEdgeCrossings(
  scene: ValidationScene,
  analysis: GraphAnalysis,
  flats: Map<string, FlattenedEdge>,
  edgeGrid: SpatialHashGrid<RoutedEdge>,
  maxBroadInflate: number,
  aa: number,
): {
  crossings: CrossingRecord[];
  crossingsByEdge: Map<string, CrossingRecord[]>;
  crossingsByComp: Map<string, CrossingRecord[]>;
  pairCrossingsMap: Map<string, CrossingRecord[]>;
} {
  const crossings: CrossingRecord[] = [];
  const crossingsByEdge = new Map<string, CrossingRecord[]>(scene.edges.map((e) => [e.id, []]));
  const crossingsByComp = new Map<string, CrossingRecord[]>(analysis.components.map((c) => [c.id, []]));
  const checkedEdgePairs = new Set<string>();
  const pairCrossingsMap = new Map<string, CrossingRecord[]>();

  for (const eA of scene.edges) {
    const fA = flats.get(eA.id)!;
    const wA = effectiveStrokeWidth(eA, scene.strokeWidthOverrides);
    for (const eB of edgeGrid.query(fA.bbox, maxBroadInflate)) {
      if (eA.id >= eB.id) continue;
      const pk = `${eA.id}\0${eB.id}`;
      if (checkedEdgePairs.has(pk)) continue;
      checkedEdgePairs.add(pk);

      const fB = flats.get(eB.id)!;
      const rawHits = collectRawSegmentHits(fA, fB);
      if (rawHits.length === 0) continue;

      const wB = effectiveStrokeWidth(eB, scene.strokeWidthOverrides);
      const recs = buildPairCrossings(eA, eB, rawHits, wA, wB, aa, analysis);
      for (const rec of recs) {
        crossings.push(rec);
        crossingsByEdge.get(eA.id)!.push(rec);
        crossingsByEdge.get(eB.id)!.push(rec);
        crossingsByComp.get(rec.componentId)?.push(rec);
      }
      pairCrossingsMap.set(pk, recs);
    }
  }
  return { crossings, crossingsByEdge, crossingsByComp, pairCrossingsMap };
}

function checkCrossingNodeAndArrowIsolation(
  x: CrossingRecord,
  scene: ValidationScene,
  flats: Map<string, FlattenedEdge>,
  edgeGrid: SpatialHashGrid<RoutedEdge>,
  gapMult: number,
  maxStrokeW: number,
  violations: ValidationViolation[],
): void {
  const isoReqNode = x.discRadius + gapMult * maxStrokeW;
  for (const node of scene.nodes) {
    const d = pointToRectDist(x.point, nodeRect(node));
    if (d < isoReqNode) {
      violations.push({
        rule: "H1-X",
        code: "CROSSING_TOO_CLOSE_TO_NODE",
        message: `Crossing ${x.id} is ${d.toFixed(2)} from node ${node.id} (< ${isoReqNode.toFixed(2)})`,
        objectIds: [...x.edgeIds, node.id],
        location: x.point,
        observed: d,
        required: isoReqNode,
      });
    }
  }
  const xBox: Rect2D = {
    x: x.point.x - x.discRadius,
    y: x.point.y - x.discRadius,
    width: x.discRadius * 2,
    height: x.discRadius * 2,
  };
  for (const e of edgeGrid.query(xBox, gapMult * maxStrokeW + 16)) {
    const f = flats.get(e.id)!;
    if (f.arrowPoly.length !== 3) continue;
    const d = Math.min(...f.arrowPoly.map((p) => dist(x.point, p)));
    const w = effectiveStrokeWidth(e, scene.strokeWidthOverrides);
    if (d < x.discRadius + gapMult * w) {
      violations.push({
        rule: "H1-X",
        code: "CROSSING_TOO_CLOSE_TO_ARROWHEAD",
        message: `Crossing ${x.id} is ${d.toFixed(2)} from arrowhead of ${e.id}`,
        objectIds: [...x.edgeIds, e.id],
        location: x.point,
        observed: d,
        required: x.discRadius + gapMult * w,
      });
    }
  }
}

export function evaluateCrossingsAndIsolation(params: {
  crossings: CrossingRecord[];
  input: LayoutInputGraph;
  scene: ValidationScene;
  flats: Map<string, FlattenedEdge>;
  edgeById: Map<string, RoutedEdge>;
  crossingsByEdge: Map<string, CrossingRecord[]>;
  edgeGrid: SpatialHashGrid<RoutedEdge>;
  aa: number;
  gapMult: number;
  minAngleDeg: number;
  maxStrokeW: number;
  runReroute: boolean;
  violations: ValidationViolation[];
}): void {
  const {
    crossings,
    input,
    scene,
    flats,
    edgeById,
    crossingsByEdge,
    edgeGrid,
    aa,
    gapMult,
    minAngleDeg,
    maxStrokeW,
    runReroute,
    violations,
  } = params;
  const totalCrossings = crossings.length;
  const knownCap = input.knownCrossingNumber ?? input.bestKnownCrossings ?? null;

  for (const x of crossings) {
    if (knownCap !== null && totalCrossings > knownCap) {
      x.avoidabilityTests.bestKnown = "fail";
      x.avoidable = true;
      x.avoidableReasons.push(`exceeds_known_bound(${totalCrossings}>${knownCap})`);
    }
    if (runReroute && !x.avoidable && scene.edges.length <= 120) {
      const eA = edgeById.get(x.edgeIds[0])!;
      const eB = edgeById.get(x.edgeIds[1])!;
      const wA = effectiveStrokeWidth(eA, scene.strokeWidthOverrides);
      const wB = effectiveStrokeWidth(eB, scene.strokeWidthOverrides);
      const reroutableA = canLocallyRerouteToReduceCrossings(
        eA, scene.edges, flats, scene.nodes, crossingsByEdge.get(eA.id)!.length, wA, aa,
      );
      const reroutableB =
        !reroutableA &&
        canLocallyRerouteToReduceCrossings(
          eB, scene.edges, flats, scene.nodes, crossingsByEdge.get(eB.id)!.length, wB, aa,
        );
      if (reroutableA || reroutableB) {
        x.avoidabilityTests.localReroute = "fail";
        x.avoidable = true;
        x.avoidableReasons.push("locally_reroutable");
      } else {
        x.avoidabilityTests.localReroute = "pass";
      }
    }
    if (x.avoidable) {
      violations.push({
        rule: "H1-X",
        code: "AVOIDABLE_CROSSING",
        message: `Avoidable crossing between ${x.edgeIds[0]} and ${x.edgeIds[1]}: ${x.avoidableReasons.join(", ")}`,
        objectIds: [...x.edgeIds],
        location: x.point,
        observed: x.angleDeg,
      });
    }
    if (x.angleDeg + 1e-3 < minAngleDeg) {
      violations.push({
        rule: "H1-X",
        code: "SHALLOW_CROSSING_ANGLE",
        message: `Crossing between ${x.edgeIds[0]} and ${x.edgeIds[1]} has acute angle ${x.angleDeg.toFixed(1)}° < ${minAngleDeg}°`,
        objectIds: [...x.edgeIds],
        location: x.point,
        observed: x.angleDeg,
        required: minAngleDeg,
      });
    }
    checkCrossingNodeAndArrowIsolation(x, scene, flats, edgeGrid, gapMult, maxStrokeW, violations);
  }
  checkPairwiseCrossingSpacing(crossings, gapMult, maxStrokeW, violations);
}

function checkPairwiseCrossingSpacing(
  crossings: CrossingRecord[],
  gapMult: number,
  maxStrokeW: number,
  violations: ValidationViolation[],
): void {
  const maxDiscR = crossings.reduce((m, c) => Math.max(m, c.discRadius), 12);
  const crossGrid = new SpatialHashGrid<CrossingRecord>(Math.max(40, maxDiscR * 2));
  for (const x of crossings) {
    crossGrid.insert(
      x,
      { x: x.point.x - x.discRadius, y: x.point.y - x.discRadius, width: x.discRadius * 2, height: x.discRadius * 2 },
      maxDiscR + gapMult * maxStrokeW + 4,
    );
  }
  const checkedCrossPairs = new Set<string>();
  for (const a of crossings) {
    const cands = crossGrid.query(
      { x: a.point.x - a.discRadius, y: a.point.y - a.discRadius, width: a.discRadius * 2, height: a.discRadius * 2 },
      a.discRadius + gapMult * maxStrokeW + 4,
    );
    for (const b of cands) {
      if (a.id >= b.id) continue;
      const ck = `${a.id}\0${b.id}`;
      if (checkedCrossPairs.has(ck)) continue;
      checkedCrossPairs.add(ck);
      const d = dist(a.point, b.point);
      const req = a.discRadius + b.discRadius + gapMult * maxStrokeW;
      if (d < req) {
        violations.push({
          rule: "H1-X",
          code: "CROSSINGS_TOO_CLOSE",
          message: `Crossings ${a.id} and ${b.id} are ${d.toFixed(2)} apart (< ${req.toFixed(2)})`,
          objectIds: [...new Set([...a.edgeIds, ...b.edgeIds])],
          location: a.point,
          observed: d,
          required: req,
        });
      }
    }
  }
}

function pairBboxesDistant(fA: FlattenedEdge, fB: FlattenedEdge, pad: number): boolean {
  return (
    fA.bbox.x + fA.bbox.width + pad < fB.bbox.x ||
    fB.bbox.x + fB.bbox.width + pad < fA.bbox.x ||
    fA.bbox.y + fA.bbox.height + pad < fB.bbox.y ||
    fB.bbox.y + fB.bbox.height + pad < fA.bbox.y
  );
}

function arrowEdgePairClearance(
  fA: FlattenedEdge,
  fB: FlattenedEdge,
  wA: number,
  wB: number,
): { gap: number; pt: Point2D } {
  let pairMinClearGap = Infinity;
  let pairMinPt: Point2D = { x: 0, y: 0 };
  if (fA.arrowPoly.length === 3) {
    for (const sB of fB.segments) {
      const d = polyToSegmentDist(fA.arrowPoly, sB.a, sB.b) - wB * 0.5 - fB.flatError;
      if (d < pairMinClearGap) {
        pairMinClearGap = d;
        pairMinPt = fA.arrowPoly[0];
      }
    }
  }
  if (fB.arrowPoly.length === 3) {
    for (const sA of fA.segments) {
      const d = polyToSegmentDist(fB.arrowPoly, sA.a, sA.b) - wA * 0.5 - fA.flatError;
      if (d < pairMinClearGap) {
        pairMinClearGap = d;
        pairMinPt = fB.arrowPoly[0];
      }
    }
  }
  if (fA.arrowPoly.length === 3 && fB.arrowPoly.length === 3) {
    const d = polyToPolyDist(fA.arrowPoly, fB.arrowPoly);
    if (d < pairMinClearGap) {
      pairMinClearGap = d;
      pairMinPt = fA.arrowPoly[0];
    }
  }
  return { gap: pairMinClearGap, pt: pairMinPt };
}

function measurePairMinClearGap(
  eA: RoutedEdge,
  fA: FlattenedEdge,
  fB: FlattenedEdge,
  wA: number,
  wB: number,
  pairCrossings: CrossingRecord[],
  reqClearGap: number,
  reqCenterDist: number,
): { pairMinClearGap: number; pairMinPt: Point2D; crowdedLen: number } {
  let pairMinClearGap = Infinity;
  let pairMinPt: Point2D = eA.sourcePort.point;
  let crowdedLen = 0;
  const segPad = reqCenterDist * 1.6 + 4;

  for (const sA of fA.segments) {
    for (const sB of fB.segments) {
      if (!segsBboxOverlap(sA, sB, segPad)) continue;
      const res = segmentToSegmentDist(sA.a, sA.b, sB.a, sB.b);
      const midPt: Point2D = { x: (res.ptA.x + res.ptB.x) * 0.5, y: (res.ptA.y + res.ptB.y) * 0.5 };
      if (pairCrossings.some((x) => !x.avoidable && dist(midPt, x.point) <= x.discRadius)) {
        continue;
      }
      const clearGap = res.dist - (wA + wB) * 0.5 - fA.flatError - fB.flatError;
      if (clearGap < pairMinClearGap) {
        pairMinClearGap = clearGap;
        pairMinPt = midPt;
      }
      if (clearGap < reqClearGap * 1.5) {
        crowdedLen += Math.min(sA.s1 - sA.s0, sB.s1 - sB.s0);
      }
    }
  }

  const arrow = arrowEdgePairClearance(fA, fB, wA, wB);
  if (arrow.gap < pairMinClearGap) {
    pairMinClearGap = arrow.gap;
    pairMinPt = arrow.pt;
  }
  return { pairMinClearGap, pairMinPt, crowdedLen };
}

export function checkAllEdgePairClearances(
  scene: ValidationScene,
  flats: Map<string, FlattenedEdge>,
  edgeGrid: SpatialHashGrid<RoutedEdge>,
  pairCrossingsMap: Map<string, CrossingRecord[]>,
  gapMult: number,
  maxStrokeW: number,
  aa: number,
  violations: ValidationViolation[],
): { minEdgeGapWorld: number; totalCheckedLen: number; crowdedLen: number } {
  let minEdgeGapWorld = Infinity;
  let totalCheckedLen = 0;
  let crowdedLen = 0;
  const maxBroadInflate = gapMult * maxStrokeW + maxStrokeW + 16;
  const checkedGapPairs = new Set<string>();

  for (const eA of scene.edges) {
    const fA = flats.get(eA.id)!;
    const wA = effectiveStrokeWidth(eA, scene.strokeWidthOverrides);
    totalCheckedLen += fA.totalLength;
    for (const eB of edgeGrid.query(fA.bbox, maxBroadInflate)) {
      if (eA.id >= eB.id) continue;
      const pk = `${eA.id}\0${eB.id}`;
      if (checkedGapPairs.has(pk)) continue;
      checkedGapPairs.add(pk);

      const fB = flats.get(eB.id)!;
      const wB = effectiveStrokeWidth(eB, scene.strokeWidthOverrides);
      const reqClearGap = gapMult * Math.max(wA, wB);
      const reqCenterDist = reqClearGap + (wA + wB) * 0.5 + fA.flatError + fB.flatError;
      if (pairBboxesDistant(fA, fB, reqCenterDist * 1.6)) continue;

      const res = measurePairMinClearGap(
        eA, fA, fB, wA, wB, pairCrossingsMap.get(pk) ?? [], reqClearGap, reqCenterDist,
      );
      crowdedLen += res.crowdedLen;
      if (res.pairMinClearGap < minEdgeGapWorld) {
        minEdgeGapWorld = Math.max(0, res.pairMinClearGap);
      }
      if (res.pairMinClearGap <= 2 * aa) {
        violations.push({
          rule: "H1",
          code: "EDGE_EDGE_OVERLAP",
          message: `Edges ${eA.id} and ${eB.id} overlap or touch (gap ${res.pairMinClearGap.toFixed(2)})`,
          objectIds: [eA.id, eB.id],
          location: res.pairMinPt,
          observed: Math.max(0, res.pairMinClearGap),
          required: reqClearGap,
        });
      } else if (res.pairMinClearGap + 1e-3 < reqClearGap) {
        violations.push({
          rule: "H2",
          code: "EDGE_EDGE_CLEARANCE",
          message: `Edges ${eA.id} and ${eB.id} clear gap ${res.pairMinClearGap.toFixed(2)} < required ${reqClearGap.toFixed(2)} (3×max stroke)`,
          objectIds: [eA.id, eB.id],
          location: res.pairMinPt,
          observed: res.pairMinClearGap,
          required: reqClearGap,
        });
      }
    }
  }
  return { minEdgeGapWorld, totalCheckedLen, crowdedLen };
}

export function checkEdgeLabelCollisions(
  edges: RoutedEdge[],
  nodes: PlacedNode[],
  crossings: CrossingRecord[],
  violations: ValidationViolation[],
): void {
  const placedLabels: Array<{ edgeId: string; rect: Rect2D }> = [];
  for (const e of edges) {
    if (!e.labelPlacement) continue;
    placedLabels.push({
      edgeId: e.id,
      rect: {
        x: e.labelPlacement.x,
        y: e.labelPlacement.y,
        width: e.labelPlacement.width,
        height: e.labelPlacement.height,
      },
    });
  }
  for (let i = 0; i < placedLabels.length; i++) {
    const la = placedLabels[i];
    for (const node of nodes) {
      if (rectToRectDist(la.rect, nodeRect(node)) < 2) {
        violations.push({
          rule: "H1",
          code: "LABEL_NODE_OVERLAP",
          message: `Label of edge ${la.edgeId} overlaps node ${node.id}`,
          objectIds: [la.edgeId, node.id],
          location: { x: la.rect.x, y: la.rect.y },
        });
      }
    }
    for (let j = i + 1; j < placedLabels.length; j++) {
      const lb = placedLabels[j];
      if (rectToRectDist(la.rect, lb.rect) < 2) {
        violations.push({
          rule: "H1",
          code: "LABEL_LABEL_OVERLAP",
          message: `Labels of edges ${la.edgeId} and ${lb.edgeId} overlap`,
          objectIds: [la.edgeId, lb.edgeId],
          location: { x: la.rect.x, y: la.rect.y },
        });
      }
    }
    for (const x of crossings) {
      if (pointToRectDist(x.point, la.rect) < x.discRadius + 2) {
        violations.push({
          rule: "H3",
          code: "LABEL_IN_CROSSING_DISC",
          message: `Label of edge ${la.edgeId} intrudes on crossing ${x.id}`,
          objectIds: [la.edgeId, ...x.edgeIds],
          location: x.point,
        });
      }
    }
  }
}
