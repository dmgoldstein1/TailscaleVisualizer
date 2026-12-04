/**
 * Independent Vector Validator (Stages F & H).
 *
 * Enforces every hard geometric and semantic invariant:
 *  - H0: Semantic completeness (every applicable node & edge faithfully present)
 *  - H1: Zero unintended overlap between distinct logical objects (nodes, edges,
 *        arrowheads, labels) outside precise endpoint masks and H1-X discs
 *  - H1-X: Five avoidability tests + geometric crossing conditions
 *  - H2: Clear gap >= 3 * max(wA, wB) between distinct edge strokes + port spacing
 *  - H3: Edge <-> unrelated node/label >= 3 * w_edge; Node <-> node >= 3 * maxW;
 *        Edge label non-overlap & readability
 *  - H5: Honest per-component & diagram status (VALID, VALID_WITH_CROSSINGS,
 *        NO_FEASIBLE_LAYOUT_FOUND, ERROR) + analytic zoom_min
 */

import {
  DEFAULT_FLAT_ERROR_BOUND,
  SpatialHashGrid,
  computeTotalTurning,
  dist,
  flattenRoutedEdge,
  rectToRectDist,
  segmentToRectDist,
  type FlattenedEdge,
} from "./geometry";
import type {
  CrossingRecord,
  EleganceMetrics,
  GraphAnalysis,
  LayoutInputGraph,
  PlacedNode,
  Point2D,
  Rect2D,
  RoutedEdge,
  ValidationReport,
  ValidationScene,
  ValidationViolation,
} from "./types";
import {
  DEFAULT_AA_ALLOWANCE_WORLD,
  DEFAULT_GAP_MULT,
  DEFAULT_MIN_CROSSING_ANGLE,
  type ValidatorOptions,
  buildComponentStatusSummary,
  computeAnchorDisplacementStats,
  deriveDiagramStatus,
  effectiveStrokeWidth,
  nodeRect,
} from "./validatorShared";
import {
  checkAllEdgePairClearances,
  checkEdgeLabelCollisions,
  detectAllEdgeCrossings,
  evaluateCrossingsAndIsolation,
} from "./sceneEdgeChecks";

export { crossingDiscRadius, type ValidatorOptions } from "./validatorShared";
export { validateOrthogonalScene } from "./orthogonalValidator";

function checkSemanticCompleteness(
  input: LayoutInputGraph,
  nodeById: Map<string, PlacedNode>,
  edgeById: Map<string, RoutedEdge>,
  violations: ValidationViolation[],
): void {
  for (const inNode of input.nodes) {
    if (!nodeById.has(inNode.id)) {
      violations.push({
        rule: "H0",
        code: "MISSING_NODE",
        message: `Input node ${inNode.id} is missing from rendered scene`,
        objectIds: [inNode.id],
      });
    }
  }
  for (const inEdge of input.edges) {
    if (inEdge.sourceId === inEdge.targetId) {
      const n = nodeById.get(inEdge.sourceId);
      if (!edgeById.has(inEdge.id) && !n?.selfLoopBadge) {
        violations.push({
          rule: "H0",
          code: "MISSING_SELF_LOOP",
          message: `Self-loop edge ${inEdge.id} on ${inEdge.sourceId} is missing`,
          objectIds: [inEdge.id, inEdge.sourceId],
        });
      }
      continue;
    }
    const re = edgeById.get(inEdge.id);
    if (!re) {
      violations.push({
        rule: "H0",
        code: "MISSING_EDGE",
        message: `Input edge ${inEdge.id} (${inEdge.sourceId} -> ${inEdge.targetId}) is missing`,
        objectIds: [inEdge.id],
      });
    } else if (
      re.sourceId !== inEdge.sourceId ||
      re.targetId !== inEdge.targetId ||
      re.directed !== inEdge.directed
    ) {
      violations.push({
        rule: "H0",
        code: "ALTERED_EDGE_SEMANTICS",
        message: `Edge ${inEdge.id} endpoints or direction altered`,
        objectIds: [inEdge.id],
      });
    }
  }
}

function checkNodePairClearances(
  nodes: PlacedNode[],
  nodeGrid: SpatialHashGrid<PlacedNode>,
  reqNodeNodeGap: number,
  violations: ValidationViolation[],
): number {
  let minNodeNodeGapWorld = Infinity;
  const checkedNodePairs = new Set<string>();
  for (const nA of nodes) {
    const rA = nodeRect(nA);
    for (const nB of nodeGrid.query(rA, reqNodeNodeGap + 4)) {
      if (nA.id >= nB.id) continue;
      const pk = `${nA.id}\0${nB.id}`;
      if (checkedNodePairs.has(pk)) continue;
      checkedNodePairs.add(pk);
      const d = rectToRectDist(rA, nodeRect(nB));
      if (d < minNodeNodeGapWorld) minNodeNodeGapWorld = d;
      if (d === 0) {
        violations.push({
          rule: "H1",
          code: "NODE_NODE_OVERLAP",
          message: `Nodes ${nA.id} and ${nB.id} overlap`,
          objectIds: [nA.id, nB.id],
          location: { x: (nA.cx + nB.cx) * 0.5, y: (nA.cy + nB.cy) * 0.5 },
          observed: 0,
          required: reqNodeNodeGap,
        });
      } else if (d < reqNodeNodeGap) {
        violations.push({
          rule: "H3",
          code: "NODE_NODE_CLEARANCE",
          message: `Nodes ${nA.id} and ${nB.id} gap ${d.toFixed(2)} < required ${reqNodeNodeGap.toFixed(2)}`,
          objectIds: [nA.id, nB.id],
          location: { x: (nA.cx + nB.cx) * 0.5, y: (nA.cy + nB.cy) * 0.5 },
          observed: d,
          required: reqNodeNodeGap,
        });
      }
    }
  }
  return minNodeNodeGapWorld;
}

function portOnNodeBoundary(pA: PlacedNode["ports"][number], nr: Rect2D): boolean {
  const onVert =
    (Math.abs(pA.point.x - nr.x) <= 1.5 ||
      Math.abs(pA.point.x - (nr.x + nr.width)) <= 1.5) &&
    pA.point.y >= nr.y - 1.5 &&
    pA.point.y <= nr.y + nr.height + 1.5;
  const onHoriz =
    (Math.abs(pA.point.y - nr.y) <= 1.5 ||
      Math.abs(pA.point.y - (nr.y + nr.height)) <= 1.5) &&
    pA.point.x >= nr.x - 1.5 &&
    pA.point.x <= nr.x + nr.width + 1.5;
  return onVert || onHoriz;
}

function checkPortSpacingOnNodes(
  nodes: PlacedNode[],
  edgeById: Map<string, RoutedEdge>,
  overrides: Map<string, number> | undefined,
  gapMult: number,
  violations: ValidationViolation[],
): number {
  let minPortSepWorld = Infinity;
  for (const node of nodes) {
    const ports = node.ports;
    const nr = nodeRect(node);
    for (let i = 0; i < ports.length; i++) {
      const pA = ports[i];
      if (!portOnNodeBoundary(pA, nr)) {
        violations.push({
          rule: "H1",
          code: "INVALID_PORT_LOCATION",
          message: `Port for edge ${pA.edgeId} on ${node.id} does not lie on node boundary`,
          objectIds: [node.id, pA.edgeId],
          location: pA.point,
        });
      }
      const eA = edgeById.get(pA.edgeId);
      const wA = eA ? effectiveStrokeWidth(eA, overrides) : 1.5;
      for (let j = i + 1; j < ports.length; j++) {
        const pB = ports[j];
        const eB = edgeById.get(pB.edgeId);
        const wB = eB ? effectiveStrokeWidth(eB, overrides) : 1.5;
        const d = dist(pA.point, pB.point);
        if (d < minPortSepWorld) minPortSepWorld = d;
        const req = gapMult * Math.max(wA, wB) + pA.paintedHalfWidth + pB.paintedHalfWidth;
        if (d + 1e-3 < req) {
          violations.push({
            rule: "H2",
            code: "PORT_SPACING",
            message: `Ports on ${node.id} for ${pA.edgeId} & ${pB.edgeId} separated by ${d.toFixed(2)} < ${req.toFixed(2)}`,
            objectIds: [node.id, pA.edgeId, pB.edgeId],
            location: pA.point,
            observed: d,
            required: req,
          });
        }
      }
    }
  }
  return minPortSepWorld;
}

function checkEdgeAgainstNode(
  edge: RoutedEdge,
  flat: FlattenedEdge,
  node: PlacedNode,
  w: number,
  reqGap: number,
  reqCenterDist: number,
  aa: number,
  violations: ValidationViolation[],
): number {
  const nr = nodeRect(node);
  let bestCenterD = Infinity;
  let bestPt: Point2D = { x: node.cx, y: node.cy };
  let localMinGap = Infinity;

  for (const seg of flat.segments) {
    const d = segmentToRectDist(seg.a, seg.b, nr);
    if (d < bestCenterD) {
      bestCenterD = d;
      bestPt = { x: (seg.a.x + seg.b.x) * 0.5, y: (seg.a.y + seg.b.y) * 0.5 };
    }
    if (d === 0) break;
  }
  if (flat.arrowPoly.length === 3) {
    for (let k = 0; k < 3; k++) {
      const d = segmentToRectDist(flat.arrowPoly[k], flat.arrowPoly[(k + 1) % 3], nr);
      localMinGap = Math.min(localMinGap, Math.max(0, d - aa));
      if (d <= aa) {
        violations.push({
          rule: "H1",
          code: "ARROWHEAD_NODE_COLLISION",
          message: `Arrowhead of ${edge.id} collides with unrelated node ${node.id}`,
          objectIds: [edge.id, node.id],
          location: flat.arrowPoly[0],
          observed: d,
          required: reqGap,
        });
      }
    }
  }
  const clearGap = bestCenterD - w * 0.5 - flat.flatError;
  localMinGap = Math.min(localMinGap, Math.max(0, clearGap));
  if (bestCenterD <= w * 0.5 + aa) {
    violations.push({
      rule: "H1",
      code: "EDGE_NODE_OVERLAP",
      message: `Edge ${edge.id} traverses unrelated node ${node.id}`,
      objectIds: [edge.id, node.id],
      location: bestPt,
      observed: Math.max(0, clearGap),
      required: reqGap,
    });
  } else if (bestCenterD < reqCenterDist) {
    violations.push({
      rule: "H3",
      code: "EDGE_NODE_CLEARANCE",
      message: `Edge ${edge.id} clears node ${node.id} by ${clearGap.toFixed(2)} < ${reqGap.toFixed(2)}`,
      objectIds: [edge.id, node.id],
      location: bestPt,
      observed: clearGap,
      required: reqGap,
    });
  }
  return localMinGap;
}

function checkEdgeToNodeClearances(
  scene: ValidationScene,
  flats: Map<string, FlattenedEdge>,
  nodeGrid: SpatialHashGrid<PlacedNode>,
  gapMult: number,
  aa: number,
  violations: ValidationViolation[],
): number {
  let minEdgeNodeGapWorld = Infinity;
  for (const edge of scene.edges) {
    const flat = flats.get(edge.id)!;
    const w = effectiveStrokeWidth(edge, scene.strokeWidthOverrides);
    const reqGap = gapMult * w;
    const reqCenterDist = reqGap + w * 0.5 + flat.flatError + aa;
    for (const node of nodeGrid.query(flat.bbox, reqCenterDist + edge.arrowWidth + 4)) {
      if (node.id === edge.sourceId || node.id === edge.targetId) continue;
      const g = checkEdgeAgainstNode(edge, flat, node, w, reqGap, reqCenterDist, aa, violations);
      if (g < minEdgeNodeGapWorld) minEdgeNodeGapWorld = g;
    }
  }
  return minEdgeNodeGapWorld;
}

function buildSceneElegance(
  scene: ValidationScene,
  flats: Map<string, FlattenedEdge>,
  crossings: CrossingRecord[],
  totalCheckedLen: number,
  crowdedLen: number,
): EleganceMetrics {
  let totalTurningRad = 0;
  let totalEdgeLength = 0;
  let sumDetour = 0;
  let maxDetour = 1;
  for (const e of scene.edges) {
    const f = flats.get(e.id)!;
    totalTurningRad += computeTotalTurning(f);
    totalEdgeLength += f.totalLength;
    const straight = Math.max(1, dist(e.sourcePort.point, e.targetPort.point));
    const ratio = f.totalLength / straight;
    sumDetour += ratio;
    if (ratio > maxDetour) maxDetour = ratio;
  }

  let bx0 = Infinity;
  let by0 = Infinity;
  let bx1 = -Infinity;
  let by1 = -Infinity;
  for (const n of scene.nodes) {
    bx0 = Math.min(bx0, n.x);
    by0 = Math.min(by0, n.y);
    bx1 = Math.max(bx1, n.x + n.width);
    by1 = Math.max(by1, n.y + n.height);
  }
  for (const f of flats.values()) {
    bx0 = Math.min(bx0, f.bbox.x);
    by0 = Math.min(by0, f.bbox.y);
    bx1 = Math.max(bx1, f.bbox.x + f.bbox.width);
    by1 = Math.max(by1, f.bbox.y + f.bbox.height);
  }
  const bw = Number.isFinite(bx0) ? Math.max(1, bx1 - bx0) : 0;
  const bh = Number.isFinite(by0) ? Math.max(1, by1 - by0) : 0;

  let minAngResRatio = 1;
  for (const node of scene.nodes) {
    if (node.ports.length < 2) continue;
    const angles = node.ports
      .map((p) => Math.atan2(p.point.y - node.cy, p.point.x - node.cx))
      .sort((a, b) => a - b);
    let minGap = 2 * Math.PI;
    for (let i = 0; i < angles.length; i++) {
      const next = i + 1 < angles.length ? angles[i + 1] : angles[0] + 2 * Math.PI;
      minGap = Math.min(minGap, next - angles[i]);
    }
    minAngResRatio = Math.min(minAngResRatio, minGap / ((2 * Math.PI) / angles.length));
  }

  const { meanAnchorDisplacement, maxAnchorDisplacement } = computeAnchorDisplacementStats(scene.nodes);
  const crossingAngles = crossings.map((x) => x.angleDeg);
  return {
    crossingCount: crossings.length,
    minCrossingAngleDeg: crossingAngles.length > 0 ? Math.min(...crossingAngles) : null,
    meanCrossingAngleDeg:
      crossingAngles.length > 0
        ? crossingAngles.reduce((s, a) => s + a, 0) / crossingAngles.length
        : null,
    totalTurningRad,
    unnecessaryTurningCount: 0,
    maxDetourRatio: maxDetour,
    meanDetourRatio: scene.edges.length > 0 ? sumDetour / scene.edges.length : 1,
    minAngularResolutionRatio: minAngResRatio,
    crowdingFraction: totalCheckedLen > 0 ? Math.min(1, crowdedLen / totalCheckedLen) : 0,
    boundingArea: bw * bh,
    aspectRatio: bh > 0 ? bw / bh : 1,
    totalEdgeLength,
    meanAnchorDisplacement,
    maxAnchorDisplacement,
  };
}

/**
 * Validate a rendered or candidate scene against H0–H5 and compute elegance metrics.
 */
export function validateScene(
  input: LayoutInputGraph,
  analysis: GraphAnalysis,
  scene: ValidationScene,
  options: ValidatorOptions = {},
): ValidationReport {
  const minAngleDeg = options.minCrossingAngleDeg ?? DEFAULT_MIN_CROSSING_ANGLE;
  const aa = options.aaAllowanceWorld ?? DEFAULT_AA_ALLOWANCE_WORLD;
  const flatErr = options.flatErrorBound ?? DEFAULT_FLAT_ERROR_BOUND;
  const gapMult = options.strokeGapMultiplier ?? DEFAULT_GAP_MULT;
  const runReroute = options.runLocalRerouteCheck ?? true;

  const violations: ValidationViolation[] = [];
  const nodeById = new Map(scene.nodes.map((n) => [n.id, n]));
  const edgeById = new Map(scene.edges.map((e) => [e.id, e]));
  checkSemanticCompleteness(input, nodeById, edgeById, violations);

  let maxStrokeW = 1.5;
  for (const e of scene.edges) {
    maxStrokeW = Math.max(maxStrokeW, effectiveStrokeWidth(e, scene.strokeWidthOverrides));
  }
  const flats = new Map(scene.edges.map((e) => [e.id, flattenRoutedEdge(e, flatErr)]));

  const reqNodeNodeGap = gapMult * maxStrokeW + 2 * aa;
  const nodeGrid = new SpatialHashGrid<PlacedNode>(160);
  for (const n of scene.nodes) nodeGrid.insert(n, nodeRect(n), reqNodeNodeGap + 4);

  const minNodeNodeGapWorld = checkNodePairClearances(scene.nodes, nodeGrid, reqNodeNodeGap, violations);
  const minPortSepWorld = checkPortSpacingOnNodes(scene.nodes, edgeById, scene.strokeWidthOverrides, gapMult, violations);
  const minEdgeNodeGapWorld = checkEdgeToNodeClearances(scene, flats, nodeGrid, gapMult, aa, violations);

  const maxBroadInflate = gapMult * maxStrokeW + maxStrokeW + 16;
  const edgeGrid = new SpatialHashGrid<RoutedEdge>(120);
  for (const e of scene.edges) edgeGrid.insert(e, flats.get(e.id)!.bbox, maxBroadInflate);

  const detected = detectAllEdgeCrossings(scene, analysis, flats, edgeGrid, maxBroadInflate, aa);
  evaluateCrossingsAndIsolation({
    crossings: detected.crossings,
    input, scene, flats, edgeById, crossingsByEdge: detected.crossingsByEdge, edgeGrid,
    aa, gapMult, minAngleDeg, maxStrokeW, runReroute, violations,
  });
  const gaps = checkAllEdgePairClearances(
    scene, flats, edgeGrid, detected.pairCrossingsMap, gapMult, maxStrokeW, aa, violations,
  );
  checkEdgeLabelCollisions(scene.edges, scene.nodes, detected.crossings, violations);

  const violationsByComp = new Map<string, ValidationViolation[]>(analysis.components.map((c) => [c.id, []]));
  for (const v of violations) {
    const hitId = v.objectIds.find((oid) => {
      const cid = analysis.nodeToComponent.get(oid) ?? analysis.edgeToComponent.get(oid);
      return Boolean(cid && violationsByComp.has(cid));
    });
    const cid = hitId
      ? (analysis.nodeToComponent.get(hitId) ?? analysis.edgeToComponent.get(hitId))
      : analysis.components[0]?.id;
    if (cid) violationsByComp.get(cid)?.push(v);
  }

  const componentStatuses = analysis.components.map((c) =>
    buildComponentStatusSummary(
      c,
      detected.crossingsByComp.get(c.id) ?? [],
      violationsByComp.get(c.id)?.length ?? 0,
      false,
    ),
  );
  const diagramStatus = deriveDiagramStatus(violations, componentStatuses);
  const gMinWorld = Math.min(
    Number.isFinite(gaps.minEdgeGapWorld) ? gaps.minEdgeGapWorld : gapMult * maxStrokeW,
    Number.isFinite(minEdgeNodeGapWorld) ? minEdgeNodeGapWorld : gapMult * maxStrokeW,
    Number.isFinite(minNodeNodeGapWorld) ? minNodeNodeGapWorld : gapMult * maxStrokeW,
  );
  const safeG = Math.max(0.5, gMinWorld);
  const elegance = buildSceneElegance(scene, flats, detected.crossings, gaps.totalCheckedLen, gaps.crowdedLen);

  return {
    valid: violations.length === 0,
    diagramStatus,
    components: componentStatuses,
    crossings: detected.crossings,
    violations,
    minEdgeGapWorld: Number.isFinite(gaps.minEdgeGapWorld) ? gaps.minEdgeGapWorld : Infinity,
    minEdgeNodeGapWorld: Number.isFinite(minEdgeNodeGapWorld) ? minEdgeNodeGapWorld : Infinity,
    minNodeNodeGapWorld: Number.isFinite(minNodeNodeGapWorld) ? minNodeNodeGapWorld : Infinity,
    minPortSepWorld: Number.isFinite(minPortSepWorld) ? minPortSepWorld : Infinity,
    analyticZoomMinDpr1: Number((2.5 / (safeG * 1)).toFixed(3)),
    analyticZoomMinDpr2: Number((2.5 / (safeG * 2)).toFixed(3)),
    elegance,
  };
}
