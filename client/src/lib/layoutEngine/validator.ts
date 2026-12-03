/**
 * Independent Vector Validator (Stages F & H).
 *
 * Enforces every hard geometric and semantic invariant:
 *  - H0: Semantic completeness (every applicable node & edge faithfully present)
 *  - H1: Zero unintended overlap between distinct logical objects (nodes, edges,
 *        arrowheads, labels) outside precise endpoint masks and H1-X discs
 *  - H1-X: Five avoidability tests (same non-planar block, non-adjacent & no
 *          self-loops, single crossing per pair, local reroute check, best-known
 *          check) + geometric crossing conditions (simple, angle >= 60 deg,
 *          bounded exemption disc r_x, isolated from nodes/ports/labels/arrows/
 *          other crossings)
 *  - H2: Clear gap >= 3 * max(wA, wB) between distinct edge strokes (plus
 *        flattening error bound & AA allowance) + port spacing formula
 *  - H3: Edge <-> unrelated node/label >= 3 * w_edge; Node <-> node >= 3 * maxW;
 *        Edge label non-overlap & readability
 *  - H5: Honest per-component & diagram status (VALID, VALID_WITH_CROSSINGS,
 *        NO_FEASIBLE_LAYOUT_FOUND, ERROR) + analytic zoom_min
 */

import {
  DEFAULT_FLAT_ERROR_BOUND,
  SpatialHashGrid,
  acuteAngleDeg,
  computeTotalTurning,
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
} from "./geometry";
import type {
  ComponentStatus,
  ComponentStatusKind,
  CrossingRecord,
  EleganceMetrics,
  GraphAnalysis,
  LayoutInputGraph,
  OrthogonalMetrics,
  PlacedNode,
  Point2D,
  Rect2D,
  RoutedEdge,
  ValidationReport,
  ValidationScene,
  ValidationViolation,
} from "./types";

export interface ValidatorOptions {
  /** Minimum acute crossing angle in degrees (default 60). */
  minCrossingAngleDeg?: number;
  /** Anti-aliasing allowance per side in world units (default 0.5 for runtime). */
  aaAllowanceWorld?: number;
  /** Curve flattening error bound in world units (default 0.08). */
  flatErrorBound?: number;
  /** Whether to run the local-reroute H1-X test 4 (default true). */
  runLocalRerouteCheck?: boolean;
  /** Minimum port separation multiplier (default 3). */
  strokeGapMultiplier?: number;
}

const DEFAULT_MIN_CROSSING_ANGLE = 60;
const DEFAULT_AA_ALLOWANCE_WORLD = 0.5;
const DEFAULT_GAP_MULT = 3;

export function crossingDiscRadius(
  wA: number,
  wB: number,
  angleDeg: number,
  aaAllowanceWorld = DEFAULT_AA_ALLOWANCE_WORLD,
): number {
  const theta = Math.max(5, Math.min(90, angleDeg)) * (Math.PI / 180);
  const sinT = Math.sin(theta);
  return (DEFAULT_GAP_MULT * Math.max(wA, wB) + (wA + wB) * 0.5) / sinT + aaAllowanceWorld;
}

function nodeRect(n: PlacedNode): Rect2D {
  return { x: n.x, y: n.y, width: n.width, height: n.height };
}

function effectiveStrokeWidth(
  e: RoutedEdge,
  overrides?: Map<string, number>,
): number {
  return overrides?.get(e.id) ?? e.strokeWidth;
}

/**
 * Check if a point lies inside an edge's own endpoint mask (port point dilated
 * by edge painted half-width + AA allowance, extended into node boundary).
 */
function inOwnEndpointMask(
  p: Point2D,
  edge: RoutedEdge,
  w: number,
  aa: number,
): boolean {
  const rSrc = Math.max(edge.sourcePort.paintedHalfWidth, w * 0.5) + aa + 0.5;
  const rTgt = Math.max(edge.targetPort.paintedHalfWidth, w * 0.5) + aa + 0.5;
  return (
    dist(p, edge.sourcePort.point) <= rSrc ||
    dist(p, edge.targetPort.point) <= rTgt
  );
}

/**
 * Test H1-X test 4 (local reroute): can one of the two crossing edges be
 * replaced by a straight chord (or simple 1-waypoint bow) that strictly reduces
 * crossings while satisfying H1/H2/H3 with all other objects fixed?
 */
function canLocallyRerouteToReduceCrossings(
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

  // Candidate routes: straight chord + gentle bows on either side
  const candidates: Array<{ routeKind: "straight" | "curved"; waypoints: Point2D[] }> = [
    { routeKind: "straight", waypoints: [] },
    { routeKind: "curved", waypoints: [{ x: mid.x + nx * len * 0.25, y: mid.y + ny * len * 0.25 }] },
    { routeKind: "curved", waypoints: [{ x: mid.x - nx * len * 0.25, y: mid.y - ny * len * 0.25 }] },
    { routeKind: "curved", waypoints: [{ x: mid.x + nx * len * 0.55, y: mid.y + ny * len * 0.55 }] },
    { routeKind: "curved", waypoints: [{ x: mid.x - nx * len * 0.55, y: mid.y - ny * len * 0.55 }] },
  ];

  const reqNodeGap = DEFAULT_GAP_MULT * w + w * 0.5 + aa;

  for (const cand of candidates) {
    const testEdge: RoutedEdge = {
      ...edge,
      routeKind: cand.routeKind,
      waypoints: cand.waypoints,
    };
    const flat = flattenRoutedEdge(testEdge, DEFAULT_FLAT_ERROR_BOUND);

    // Must clear every unrelated node by H3
    let blocked = false;
    for (const node of nodes) {
      if (node.id === edge.sourceId || node.id === edge.targetId) continue;
      const nr = nodeRect(node);
      for (const seg of flat.segments) {
        if (segmentToRectDist(seg.a, seg.b, nr) < reqNodeGap + flat.flatError) {
          blocked = true;
          break;
        }
      }
      if (blocked) break;
    }
    if (blocked) continue;

    // Count crossings against other edges & check H2 clearance outside crossings
    let crossings = 0;
    for (const other of allEdges) {
      if (other.id === edge.id) continue;
      const otherFlat = allFlats.get(other.id)!;
      const sharesEndpoint =
        edge.sourceId === other.sourceId ||
        edge.sourceId === other.targetId ||
        edge.targetId === other.sourceId ||
        edge.targetId === other.targetId;
      let pairHits = 0;
      for (const sA of flat.segments) {
        for (const sB of otherFlat.segments) {
          const inter = segmentIntersection(sA.a, sA.b, sB.a, sB.b);
          if (inter.hit) {
            // Ignore endpoint contact only if identical port (never allowed anyway)
            pairHits++;
          }
        }
      }
      if (pairHits > 0 && sharesEndpoint) {
        blocked = true;
        break;
      }
      if (pairHits > 1) {
        blocked = true;
        break;
      }
      crossings += pairHits;
    }
    if (!blocked && crossings < currentCrossingsOfEdge) {
      return true;
    }
  }
  return false;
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
  const nodeById = new Map<string, PlacedNode>();
  for (const n of scene.nodes) nodeById.set(n.id, n);
  const edgeById = new Map<string, RoutedEdge>();
  for (const e of scene.edges) edgeById.set(e.id, e);

  // --- H0: Semantic completeness ---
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
    // In-box self-access loops (when sourceId === targetId and node has selfLoopBadge)
    // are represented inside the node box; generic self-loops are edges.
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

  // Compute max stroke width across diagram for H3 node-node clearance
  let maxStrokeW = 1.5;
  for (const e of scene.edges) {
    const w = effectiveStrokeWidth(e, scene.strokeWidthOverrides);
    if (w > maxStrokeW) maxStrokeW = w;
  }

  // Flatten all edges with explicit error bound
  const flats = new Map<string, FlattenedEdge>();
  for (const e of scene.edges) {
    flats.set(e.id, flattenRoutedEdge(e, flatErr));
  }

  // --- H1 / H3: Node-node overlap & clearance ---
  const reqNodeNodeGap = gapMult * maxStrokeW + 2 * aa;
  let minNodeNodeGapWorld = Infinity;
  const nodeGrid = new SpatialHashGrid<PlacedNode>(160);
  for (const n of scene.nodes) {
    nodeGrid.insert(n, nodeRect(n), reqNodeNodeGap + 4);
  }
  const checkedNodePairs = new Set<string>();
  for (const nA of scene.nodes) {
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

  // --- H2: Port spacing on each node ---
  let minPortSepWorld = Infinity;
  for (const node of scene.nodes) {
    const ports = node.ports;
    for (let i = 0; i < ports.length; i++) {
      const pA = ports[i];
      // Verify port sits on the node boundary (within 1.5px tolerance)
      const nr = nodeRect(node);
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
      if (!onVert && !onHoriz) {
        violations.push({
          rule: "H1",
          code: "INVALID_PORT_LOCATION",
          message: `Port for edge ${pA.edgeId} on ${node.id} does not lie on node boundary`,
          objectIds: [node.id, pA.edgeId],
          location: pA.point,
        });
      }

      const eA = edgeById.get(pA.edgeId);
      const wA = eA ? effectiveStrokeWidth(eA, scene.strokeWidthOverrides) : 1.5;
      for (let j = i + 1; j < ports.length; j++) {
        const pB = ports[j];
        const eB = edgeById.get(pB.edgeId);
        const wB = eB ? effectiveStrokeWidth(eB, scene.strokeWidthOverrides) : 1.5;
        const d = dist(pA.point, pB.point);
        if (d < minPortSepWorld) minPortSepWorld = d;
        const req =
          gapMult * Math.max(wA, wB) + pA.paintedHalfWidth + pB.paintedHalfWidth;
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

  // --- H1 / H3: Edge <-> unrelated node & arrowhead <-> node clearance ---
  let minEdgeNodeGapWorld = Infinity;
  for (const edge of scene.edges) {
    const flat = flats.get(edge.id)!;
    const w = effectiveStrokeWidth(edge, scene.strokeWidthOverrides);
    const reqGap = gapMult * w;
    const reqCenterDist = reqGap + w * 0.5 + flat.flatError + aa;
    const nearbyNodes = nodeGrid.query(flat.bbox, reqCenterDist + edge.arrowWidth + 4);
    for (const node of nearbyNodes) {
      if (node.id === edge.sourceId || node.id === edge.targetId) continue;
      const nr = nodeRect(node);
      let bestCenterD = Infinity;
      let bestPt: Point2D = { x: node.cx, y: node.cy };
      for (const seg of flat.segments) {
        const d = segmentToRectDist(seg.a, seg.b, nr);
        if (d < bestCenterD) {
          bestCenterD = d;
          bestPt = { x: (seg.a.x + seg.b.x) * 0.5, y: (seg.a.y + seg.b.y) * 0.5 };
        }
        if (d === 0) break;
      }
      // Also check arrowhead polygon against unrelated node
      if (flat.arrowPoly.length === 3) {
        for (let k = 0; k < 3; k++) {
          const d = segmentToRectDist(
            flat.arrowPoly[k],
            flat.arrowPoly[(k + 1) % 3],
            nr,
          );
          const arrowGap = d - aa;
          if (arrowGap < minEdgeNodeGapWorld) minEdgeNodeGapWorld = Math.max(0, arrowGap);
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
      if (clearGap < minEdgeNodeGapWorld) minEdgeNodeGapWorld = Math.max(0, clearGap);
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
    }
  }

  // --- H1 / H1-X / H2: Pairwise Edge <-> Edge crossings and clear separation ---
  const edgeGrid = new SpatialHashGrid<RoutedEdge>(120);
  const maxBroadInflate = gapMult * maxStrokeW + maxStrokeW + 16;
  for (const e of scene.edges) {
    edgeGrid.insert(e, flats.get(e.id)!.bbox, maxBroadInflate);
  }

  const crossings: CrossingRecord[] = [];
  const crossingsByEdge = new Map<string, CrossingRecord[]>();
  const crossingsByComp = new Map<string, CrossingRecord[]>();
  for (const e of scene.edges) crossingsByEdge.set(e.id, []);
  for (const c of analysis.components) crossingsByComp.set(c.id, []);

  // First pass: detect all pairwise edge crossings
  const checkedEdgePairs = new Set<string>();
  const pairCrossingsMap = new Map<string, CrossingRecord[]>();

  for (const eA of scene.edges) {
    const fA = flats.get(eA.id)!;
    const wA = effectiveStrokeWidth(eA, scene.strokeWidthOverrides);
    const cands = edgeGrid.query(fA.bbox, maxBroadInflate);
    for (const eB of cands) {
      if (eA.id >= eB.id) continue;
      const pk = `${eA.id}\0${eB.id}`;
      if (checkedEdgePairs.has(pk)) continue;
      checkedEdgePairs.add(pk);

      const fB = flats.get(eB.id)!;
      const wB = effectiveStrokeWidth(eB, scene.strokeWidthOverrides);
      const rawHits: Array<{ point: Point2D; angleDeg: number }> = [];

      for (const sA of fA.segments) {
        const aMinX = Math.min(sA.a.x, sA.b.x);
        const aMaxX = Math.max(sA.a.x, sA.b.x);
        const aMinY = Math.min(sA.a.y, sA.b.y);
        const aMaxY = Math.max(sA.a.y, sA.b.y);
        for (const sB of fB.segments) {
          if (
            aMaxX < Math.min(sB.a.x, sB.b.x) - 1e-6 ||
            aMinX > Math.max(sB.a.x, sB.b.x) + 1e-6 ||
            aMaxY < Math.min(sB.a.y, sB.b.y) - 1e-6 ||
            aMinY > Math.max(sB.a.y, sB.b.y) + 1e-6
          ) {
            continue;
          }
          const inter = segmentIntersection(sA.a, sA.b, sB.a, sB.b);
          if (!inter.hit) continue;
          // Exact tangents at crossing (from quadratic Bézier if curved)
          let tanA = sA.tangent;
          if (sA.quad && sA.t0 !== undefined && sA.t1 !== undefined) {
            const tExact = sA.t0 + inter.t * (sA.t1 - sA.t0);
            tanA = evalQuadTangent(sA.quad, tExact);
          }
          let tanB = sB.tangent;
          if (sB.quad && sB.t0 !== undefined && sB.t1 !== undefined) {
            const uExact = sB.t0 + inter.u * (sB.t1 - sB.t0);
            tanB = evalQuadTangent(sB.quad, uExact);
          }
          // Deduplicate hits at shared polyline vertices within 1px
          if (rawHits.some((h) => dist(h.point, inter.point) < 1.5)) continue;
          rawHits.push({
            point: inter.point,
            angleDeg: acuteAngleDeg(tanA, tanB),
          });
        }
      }

      if (rawHits.length > 0) {
        const compA = analysis.edgeToComponent.get(eA.id) ?? "unknown";
        const compB = analysis.edgeToComponent.get(eB.id) ?? "unknown";
        const blkA = analysis.edgeToBlock.get(eA.id) ?? null;
        const blkB = analysis.edgeToBlock.get(eB.id) ?? null;
        const blkObj =
          blkA && blkA === blkB
            ? analysis.components
                .find((c) => c.id === compA)
                ?.blocks.find((b) => b.id === blkA)
            : undefined;
        const sameNonPlanarBlock = Boolean(
          compA === compB && blkObj && !blkObj.isPlanar,
        );
        const isSelfLoop =
          eA.sourceId === eA.targetId || eB.sourceId === eB.targetId;
        const sharesEndpoint =
          eA.sourceId === eB.sourceId ||
          eA.sourceId === eB.targetId ||
          eA.targetId === eB.sourceId ||
          eA.targetId === eB.targetId;
        const nonAdjacent = !isSelfLoop && !sharesEndpoint;
        const single = rawHits.length === 1;

        const recs: CrossingRecord[] = [];
        for (let hi = 0; hi < rawHits.length; hi++) {
          const hit = rawHits[hi];
          const discRadius = crossingDiscRadius(wA, wB, hit.angleDeg, aa);
          const reasons: string[] = [];
          if (!sameNonPlanarBlock) reasons.push("not_same_nonplanar_block");
          if (!nonAdjacent) reasons.push(isSelfLoop ? "self_loop_crossing" : "adjacent_edges_crossing");
          if (!single) reasons.push("multiple_crossings_same_pair");
          const rec: CrossingRecord = {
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
          crossings.push(rec);
          recs.push(rec);
          crossingsByEdge.get(eA.id)!.push(rec);
          crossingsByEdge.get(eB.id)!.push(rec);
          crossingsByComp.get(compA)?.push(rec);
        }
        pairCrossingsMap.set(pk, recs);
      }
    }
  }

  // Evaluate H1-X test 4 (local reroute), test 5 (best-known / known crossing number),
  // and crossing geometric conditions (angle >= 60 deg, isolation, no triple crossings)
  const totalCrossings = crossings.length;
  const knownCap =
    input.knownCrossingNumber ?? input.bestKnownCrossings ?? null;

  for (const x of crossings) {
    if (knownCap !== null && totalCrossings > knownCap) {
      x.avoidabilityTests.bestKnown = "fail";
      x.avoidable = true;
      x.avoidableReasons.push(`exceeds_known_bound(${totalCrossings}>${knownCap})`);
    }

    // Test 4: local reroute check (only when tests 1-3 passed)
    if (runReroute && !x.avoidable && scene.edges.length <= 120) {
      const eA = edgeById.get(x.edgeIds[0])!;
      const eB = edgeById.get(x.edgeIds[1])!;
      const wA = effectiveStrokeWidth(eA, scene.strokeWidthOverrides);
      const wB = effectiveStrokeWidth(eB, scene.strokeWidthOverrides);
      const reroutableA = canLocallyRerouteToReduceCrossings(
        eA,
        scene.edges,
        flats,
        scene.nodes,
        crossingsByEdge.get(eA.id)!.length,
        wA,
        aa,
      );
      const reroutableB =
        !reroutableA &&
        canLocallyRerouteToReduceCrossings(
          eB,
          scene.edges,
          flats,
          scene.nodes,
          crossingsByEdge.get(eB.id)!.length,
          wB,
          aa,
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

    // Crossing angle >= minAngleDeg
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

    // Crossing isolation: no node inside discRadius + 3 * maxStrokeW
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

    // Crossing isolation: no arrowhead inside discRadius + 3 * w (via spatial grid)
    const xBox: Rect2D = {
      x: x.point.x - x.discRadius,
      y: x.point.y - x.discRadius,
      width: x.discRadius * 2,
      height: x.discRadius * 2,
    };
    for (const e of edgeGrid.query(xBox, gapMult * maxStrokeW + 16)) {
      const f = flats.get(e.id)!;
      if (f.arrowPoly.length === 3) {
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
  }

  // Pairwise crossing disc isolation via spatial grid (no O(X^2) blowup!)
  const maxDiscR = crossings.reduce((m, c) => Math.max(m, c.discRadius), 12);
  const crossGrid = new SpatialHashGrid<CrossingRecord>(Math.max(40, maxDiscR * 2));
  for (const x of crossings) {
    crossGrid.insert(
      x,
      {
        x: x.point.x - x.discRadius,
        y: x.point.y - x.discRadius,
        width: x.discRadius * 2,
        height: x.discRadius * 2,
      },
      maxDiscR + gapMult * maxStrokeW + 4,
    );
  }
  const checkedCrossPairs = new Set<string>();
  for (const a of crossings) {
    const cands = crossGrid.query(
      {
        x: a.point.x - a.discRadius,
        y: a.point.y - a.discRadius,
        width: a.discRadius * 2,
        height: a.discRadius * 2,
      },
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

  // Second pass: H2 clear gap between all distinct edge pairs (outside permitted crossing discs)
  let minEdgeGapWorld = Infinity;
  let totalCheckedLen = 0;
  let crowdedLen = 0;
  const checkedGapPairs = new Set<string>();

  for (const eA of scene.edges) {
    const fA = flats.get(eA.id)!;
    const wA = effectiveStrokeWidth(eA, scene.strokeWidthOverrides);
    totalCheckedLen += fA.totalLength;
    const cands = edgeGrid.query(fA.bbox, maxBroadInflate);

    for (const eB of cands) {
      if (eA.id >= eB.id) continue;
      const pk = `${eA.id}\0${eB.id}`;
      if (checkedGapPairs.has(pk)) continue;
      checkedGapPairs.add(pk);

      const fB = flats.get(eB.id)!;
      const wB = effectiveStrokeWidth(eB, scene.strokeWidthOverrides);
      const pairCrossings = pairCrossingsMap.get(pk) ?? [];
      const reqClearGap = gapMult * Math.max(wA, wB);
      const reqCenterDist =
        reqClearGap + (wA + wB) * 0.5 + fA.flatError + fB.flatError;

      // Fast pair-level bbox rejection
      if (
        fA.bbox.x + fA.bbox.width + reqCenterDist * 1.6 < fB.bbox.x ||
        fB.bbox.x + fB.bbox.width + reqCenterDist * 1.6 < fA.bbox.x ||
        fA.bbox.y + fA.bbox.height + reqCenterDist * 1.6 < fB.bbox.y ||
        fB.bbox.y + fB.bbox.height + reqCenterDist * 1.6 < fA.bbox.y
      ) {
        continue;
      }

      let pairMinClearGap = Infinity;
      let pairMinPt: Point2D = eA.sourcePort.point;

      const segPad = reqCenterDist * 1.6 + 4;
      for (const sA of fA.segments) {
        const aMinX = Math.min(sA.a.x, sA.b.x) - segPad;
        const aMaxX = Math.max(sA.a.x, sA.b.x) + segPad;
        const aMinY = Math.min(sA.a.y, sA.b.y) - segPad;
        const aMaxY = Math.max(sA.a.y, sA.b.y) + segPad;
        for (const sB of fB.segments) {
          if (
            aMaxX < Math.min(sB.a.x, sB.b.x) ||
            aMinX > Math.max(sB.a.x, sB.b.x) ||
            aMaxY < Math.min(sB.a.y, sB.b.y) ||
            aMinY > Math.max(sB.a.y, sB.b.y)
          ) {
            continue;
          }
          const res = segmentToSegmentDist(sA.a, sA.b, sB.a, sB.b);
          // Skip points strictly inside an allowed crossing exemption disc for THIS pair
          const midPt: Point2D = {
            x: (res.ptA.x + res.ptB.x) * 0.5,
            y: (res.ptA.y + res.ptB.y) * 0.5,
          };
          const inCrossingDisc = pairCrossings.some(
            (x) => !x.avoidable && dist(midPt, x.point) <= x.discRadius,
          );
          if (inCrossingDisc) continue;

          // Also check if either point is inside own endpoint mask of a DIFFERENT node? No, distinct edges never exempt!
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

      // Check arrowhead <-> other edge & arrowhead <-> arrowhead clearance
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

      if (pairMinClearGap < minEdgeGapWorld) {
        minEdgeGapWorld = Math.max(0, pairMinClearGap);
      }

      if (pairMinClearGap <= 2 * aa) {
        violations.push({
          rule: "H1",
          code: "EDGE_EDGE_OVERLAP",
          message: `Edges ${eA.id} and ${eB.id} overlap or touch (gap ${pairMinClearGap.toFixed(2)})`,
          objectIds: [eA.id, eB.id],
          location: pairMinPt,
          observed: Math.max(0, pairMinClearGap),
          required: reqClearGap,
        });
      } else if (pairMinClearGap + 1e-3 < reqClearGap) {
        violations.push({
          rule: "H2",
          code: "EDGE_EDGE_CLEARANCE",
          message: `Edges ${eA.id} and ${eB.id} clear gap ${pairMinClearGap.toFixed(2)} < required ${reqClearGap.toFixed(2)} (3×max stroke)`,
          objectIds: [eA.id, eB.id],
          location: pairMinPt,
          observed: pairMinClearGap,
          required: reqClearGap,
        });
      }
      void reqCenterDist;
      void inOwnEndpointMask;
    }
  }

  // --- H1 / H3: Edge label collisions ---
  const placedLabels: Array<{ edgeId: string; rect: Rect2D }> = [];
  for (const e of scene.edges) {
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
    // Against all nodes
    for (const node of scene.nodes) {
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
    // Against other labels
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
    // Against crossing discs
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

  // --- H5: Per-component status & honest reporting ---
  const violationsByComp = new Map<string, ValidationViolation[]>();
  for (const c of analysis.components) violationsByComp.set(c.id, []);
  for (const v of violations) {
    let assigned = false;
    for (const oid of v.objectIds) {
      const cid =
        analysis.nodeToComponent.get(oid) ?? analysis.edgeToComponent.get(oid);
      if (cid && violationsByComp.has(cid)) {
        violationsByComp.get(cid)!.push(v);
        assigned = true;
        break;
      }
    }
    if (!assigned && analysis.components.length > 0) {
      violationsByComp.get(analysis.components[0].id)!.push(v);
    }
  }

  const componentStatuses: ComponentStatus[] = analysis.components.map((c) => {
    const compCrossings = crossingsByComp.get(c.id) ?? [];
    const compViolations = violationsByComp.get(c.id) ?? [];
    const witness = c.blocks.flatMap((b) => b.kuratowskiWitness);
    let status: ComponentStatusKind;
    if (compViolations.length > 0) {
      status = "NO_FEASIBLE_LAYOUT_FOUND";
    } else if (compCrossings.length === 0) {
      status = "VALID";
    } else {
      status = "VALID_WITH_CROSSINGS";
    }
    return {
      id: c.id,
      status,
      planar: c.isPlanar,
      crossings: compCrossings.length,
      lowerBound: c.crossingLowerBound,
      certifiedMinimal:
        c.isPlanar
          ? compCrossings.length === 0
          : compCrossings.length === c.crossingLowerBound,
      kuratowskiWitness: witness,
      nodeCount: c.nodeIds.length,
      edgeCount: c.edgeIds.length,
    };
  });

  // Diagram status = worst of components
  let diagramStatus: ComponentStatusKind = "VALID";
  if (violations.length > 0) {
    diagramStatus = "NO_FEASIBLE_LAYOUT_FOUND";
  } else if (componentStatuses.some((c) => c.status === "VALID_WITH_CROSSINGS")) {
    diagramStatus = "VALID_WITH_CROSSINGS";
  }

  // Analytic zoom_min: g_min_world * zoom * DPR >= 2.0 dev px + 0.5 margin
  const gMinWorld = Math.min(
    Number.isFinite(minEdgeGapWorld) ? minEdgeGapWorld : gapMult * maxStrokeW,
    Number.isFinite(minEdgeNodeGapWorld) ? minEdgeNodeGapWorld : gapMult * maxStrokeW,
    Number.isFinite(minNodeNodeGapWorld) ? minNodeNodeGapWorld : gapMult * maxStrokeW,
  );
  const safeG = Math.max(0.5, gMinWorld);
  const analyticZoomMinDpr1 = Number((2.5 / (safeG * 1)).toFixed(3));
  const analyticZoomMinDpr2 = Number((2.5 / (safeG * 2)).toFixed(3));

  // Elegance metrics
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

  // Bounding box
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

  // Angular resolution at nodes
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
    const ideal = (2 * Math.PI) / angles.length;
    minAngResRatio = Math.min(minAngResRatio, minGap / ideal);
  }

  // Anchor displacement
  const anchored = scene.nodes.filter((n) => n.persistedAnchor !== null);
  const meanAnchorDisplacement =
    anchored.length > 0
      ? anchored.reduce((s, n) => s + n.anchorDisplacement, 0) / anchored.length
      : 0;
  const maxAnchorDisplacement =
    anchored.length > 0
      ? Math.max(...anchored.map((n) => n.anchorDisplacement))
      : 0;

  const crossingAngles = crossings.map((x) => x.angleDeg);
  const elegance: EleganceMetrics = {
    crossingCount: crossings.length,
    minCrossingAngleDeg:
      crossingAngles.length > 0 ? Math.min(...crossingAngles) : null,
    meanCrossingAngleDeg:
      crossingAngles.length > 0
        ? crossingAngles.reduce((s, a) => s + a, 0) / crossingAngles.length
        : null,
    totalTurningRad,
    unnecessaryTurningCount: 0,
    maxDetourRatio: maxDetour,
    meanDetourRatio: scene.edges.length > 0 ? sumDetour / scene.edges.length : 1,
    minAngularResolutionRatio: minAngResRatio,
    crowdingFraction:
      totalCheckedLen > 0 ? Math.min(1, crowdedLen / totalCheckedLen) : 0,
    boundingArea: bw * bh,
    aspectRatio: bh > 0 ? bw / bh : 1,
    totalEdgeLength,
    meanAnchorDisplacement,
    maxAnchorDisplacement,
  };

  return {
    valid: violations.length === 0,
    diagramStatus,
    components: componentStatuses,
    crossings,
    violations,
    minEdgeGapWorld: Number.isFinite(minEdgeGapWorld) ? minEdgeGapWorld : Infinity,
    minEdgeNodeGapWorld: Number.isFinite(minEdgeNodeGapWorld)
      ? minEdgeNodeGapWorld
      : Infinity,
    minNodeNodeGapWorld: Number.isFinite(minNodeNodeGapWorld)
      ? minNodeNodeGapWorld
      : Infinity,
    minPortSepWorld: Number.isFinite(minPortSepWorld) ? minPortSepWorld : Infinity,
    analyticZoomMinDpr1,
    analyticZoomMinDpr2,
    elegance,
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
  const EPS = 0.25;
  const MIN_NODE_CLEAR = 6.0;
  const MIN_STUB_TARGET = 10.0;
  const MIN_EDGE_GAP_REQ = 5.25; // 3 * 1.75px stroke

  const violations: ValidationViolation[] = [];
  const crossings: CrossingRecord[] = [];
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));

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

  const nonSelfEdges = edges.filter((e) => e.sourceId !== e.targetId);
  const edgePts: Point2D[][] = [];
  const edgeSegs: OrthoSeg[][] = [];

  let nonOrthoSegs = 0;
  let selfIntersections = 0;
  let hairpins = 0;
  let collinearOverlaps = 0;
  let nodePenetrations = 0;
  let microSegsUnder8px = 0;
  let clippedTargetStubs = 0;
  let totalBends = 0;
  let maxBends = 0;
  let totalEdgeLength = 0;
  let sumDetour = 0;
  let detourCount = 0;
  let maxDetour = 1;

  for (let ei = 0; ei < nonSelfEdges.length; ei++) {
    const e = nonSelfEdges[ei];
    const pts: Point2D[] = [e.sourcePort.point, ...e.waypoints, e.targetPort.point];
    // Deduplicate near-identical consecutive points
    const clean: Point2D[] = [];
    for (const p of pts) {
      const prev = clean[clean.length - 1];
      if (!prev || Math.hypot(p.x - prev.x, p.y - prev.y) > 0.05) {
        clean.push(p);
      }
    }
    edgePts.push(clean);

    const segs: OrthoSeg[] = [];
    let lenSum = 0;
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
        nonOrthoSegs++;
        violations.push({
          rule: "H1",
          code: "NON_ORTHOGONAL_SEGMENT",
          message: `Edge ${e.id} segment ${i} is non-orthogonal (dx=${dx.toFixed(1)}, dy=${dy.toFixed(1)})`,
          objectIds: [e.id],
          location: { x: (a.x + b.x) * 0.5, y: (a.y + b.y) * 0.5 },
        });
      }
      if (len < 8.0) {
        microSegsUnder8px++;
      }
      lenSum += len;
      segs.push({ edgeIdx: ei, edge: e, segIdx: i, segCount: clean.length - 1, a, b, dx, dy, len, orient });
    }
    edgeSegs.push(segs);

    const bends = Math.max(0, segs.length - 1);
    totalBends += bends;
    if (bends > maxBends) maxBends = bends;
    totalEdgeLength += lenSum;

    // Target stub check (only if multi-segment so a bend could clip the arrowhead)
    if (e.directed && segs.length >= 2) {
      const lastSeg = segs[segs.length - 1];
      if (lastSeg.len < MIN_STUB_TARGET) {
        // Check if source and target nodes are physically closer than MIN_STUB_TARGET
        const sn = nodeMap.get(e.sourceId);
        const tn = nodeMap.get(e.targetId);
        const nodeGap = sn && tn ? rectToRectDist(nodeRect(sn), nodeRect(tn)) : Infinity;
        if (nodeGap >= MIN_STUB_TARGET + 4) {
          clippedTargetStubs++;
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

    // Hairpin & self-intersection checks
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
        if (s1.orient !== s2.orient && s1.orient !== "D" && s2.orient !== "D") {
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
            selfIntersections++;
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
    }

    if (clean.length >= 2) {
      const p0 = clean[0];
      const p1 = clean[clean.length - 1];
      const manhattan = Math.abs(p1.x - p0.x) + Math.abs(p1.y - p0.y);
      if (manhattan > 1) {
        const ratio = lenSum / manhattan;
        sumDetour += ratio;
        detourCount++;
        if (ratio > maxDetour) maxDetour = ratio;
      }
    }
  }

  // Pairwise crossings, collinear overlaps, and parallel spacing
  let totalCrossings = 0;
  let adjacentNodeCrossings = 0;
  let samePairCrossings = 0;
  let crossingsWithin14pxOfPort = 0;
  let minEdgeGapWorld = Infinity;
  let tightParallelPairsUnder7px = 0;
  const crossingPairCounts = new Map<string, number>();
  const compIsPlanar = new Map(analysis.components.map((c) => [c.id, c.isPlanar]));

  for (let i = 0; i < nonSelfEdges.length; i++) {
    const e1 = nonSelfEdges[i];
    const pts1 = edgePts[i];
    const segs1 = edgeSegs[i];
    for (let j = i + 1; j < nonSelfEdges.length; j++) {
      const e2 = nonSelfEdges[j];
      const pts2 = edgePts[j];
      const segs2 = edgeSegs[j];
      const sharesNode =
        e1.sourceId === e2.sourceId ||
        e1.sourceId === e2.targetId ||
        e1.targetId === e2.sourceId ||
        e1.targetId === e2.targetId;
      const samePair =
        (e1.sourceId === e2.sourceId && e1.targetId === e2.targetId) ||
        (e1.sourceId === e2.targetId && e1.targetId === e2.sourceId);

      for (const s1 of segs1) {
        for (const s2 of segs2) {
          if (s1.orient === "D" || s2.orient === "D") continue;
          if (s1.orient !== s2.orient) {
            const h = s1.orient === "H" ? s1 : s2;
            const v = s1.orient === "V" ? s1 : s2;
            const hy = (h.a.y + h.b.y) * 0.5;
            const vx = (v.a.x + v.b.x) * 0.5;
            const hMin = Math.min(h.a.x, h.b.x);
            const hMax = Math.max(h.a.x, h.b.x);
            const vMin = Math.min(v.a.y, v.b.y);
            const vMax = Math.max(v.a.y, v.b.y);
            if (vx > hMin + EPS && vx < hMax - EPS && hy > vMin + EPS && hy < vMax - EPS) {
              totalCrossings++;
              if (sharesNode) adjacentNodeCrossings++;
              if (samePair) samePairCrossings++;
              const d1 = Math.min(
                Math.hypot(vx - pts1[0].x, hy - pts1[0].y),
                Math.hypot(vx - pts1[pts1.length - 1].x, hy - pts1[pts1.length - 1].y),
              );
              const d2 = Math.min(
                Math.hypot(vx - pts2[0].x, hy - pts2[0].y),
                Math.hypot(vx - pts2[pts2.length - 1].x, hy - pts2[pts2.length - 1].y),
              );
              if (Math.min(d1, d2) < 14) crossingsWithin14pxOfPort++;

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
            }
          } else {
            const isH = s1.orient === "H";
            const c1 = isH ? (s1.a.y + s1.b.y) * 0.5 : (s1.a.x + s1.b.x) * 0.5;
            const c2 = isH ? (s2.a.y + s2.b.y) * 0.5 : (s2.a.x + s2.b.x) * 0.5;
            const a1 = isH ? Math.min(s1.a.x, s1.b.x) : Math.min(s1.a.y, s1.b.y);
            const b1 = isH ? Math.max(s1.a.x, s1.b.x) : Math.max(s1.a.y, s1.b.y);
            const a2 = isH ? Math.min(s2.a.x, s2.b.x) : Math.min(s2.a.y, s2.b.y);
            const b2 = isH ? Math.max(s2.a.x, s2.b.x) : Math.max(s2.a.y, s2.b.y);
            const overlap = Math.min(b1, b2) - Math.max(a1, a2);
            if (overlap > 1.0) {
              const gap = Math.abs(c1 - c2);
              if (gap < minEdgeGapWorld) minEdgeGapWorld = gap;
              if (gap < 1.5) {
                collinearOverlaps++;
                violations.push({
                  rule: "H1",
                  code: "COLLINEAR_EDGE_OVERLAP",
                  message: `Edges ${e1.id} and ${e2.id} overlap collinearly (gap=${gap.toFixed(2)}px, span=${overlap.toFixed(1)}px)`,
                  objectIds: [e1.id, e2.id],
                  observed: gap,
                  required: MIN_EDGE_GAP_REQ,
                });
              } else if (gap < 7.0) {
                tightParallelPairsUnder7px++;
                if (gap < MIN_EDGE_GAP_REQ) {
                  violations.push({
                    rule: "H2",
                    code: "EDGE_EDGE_CLEARANCE",
                    message: `Parallel edges ${e1.id} and ${e2.id} gap ${gap.toFixed(2)}px < ${MIN_EDGE_GAP_REQ}px`,
                    objectIds: [e1.id, e2.id],
                    observed: gap,
                    required: MIN_EDGE_GAP_REQ,
                  });
                }
              }
            }
          }
        }
      }
    }
  }

  // Backfill truthful `single` avoidability test for multi-crossing edge pairs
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

  // Edge-to-node clearance & penetration
  let minEdgeNodeGapWorld = Infinity;
  for (let ei = 0; ei < nonSelfEdges.length; ei++) {
    const e = nonSelfEdges[ei];
    const segs = edgeSegs[ei];
    for (const s of segs) {
      const isStart = s.segIdx === 0;
      const isEnd = s.segIdx === s.segCount - 1;
      for (const n of nodes) {
        const isOwn = (isStart && n.id === e.sourceId) || (isEnd && n.id === e.targetId);
        const l = n.x;
        const r = n.x + n.width;
        const t = n.y;
        const b = n.y + n.height;
        if (isOwn) {
          if (s.orient === "H") {
            const y = (s.a.y + s.b.y) * 0.5;
            const lo = Math.min(s.a.x, s.b.x);
            const hi = Math.max(s.a.x, s.b.x);
            if (y > t + 1 && y < b - 1 && hi > l + 2 && lo < r - 2) {
              nodePenetrations++;
              violations.push({
                rule: "H1",
                code: "EDGE_NODE_OVERLAP",
                message: `Edge ${e.id} penetrates own endpoint node ${n.id}`,
                objectIds: [e.id, n.id],
              });
            }
          } else if (s.orient === "V") {
            const x = (s.a.x + s.b.x) * 0.5;
            const lo = Math.min(s.a.y, s.b.y);
            const hi = Math.max(s.a.y, s.b.y);
            if (x > l + 1 && x < r - 1 && hi > t + 2 && lo < b - 2) {
              nodePenetrations++;
              violations.push({
                rule: "H1",
                code: "EDGE_NODE_OVERLAP",
                message: `Edge ${e.id} penetrates own endpoint node ${n.id}`,
                objectIds: [e.id, n.id],
              });
            }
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

  // Node-to-node clearance
  let minNodeNodeGapWorld = Infinity;
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const d = rectToRectDist(nodeRect(nodes[i]), nodeRect(nodes[j]));
      if (d < minNodeNodeGapWorld) minNodeNodeGapWorld = d;
    }
  }

  // Port-to-port minimum separation per node face
  const facePorts = new Map<string, number[]>();
  const addPort = (nodeId: string, pt: Point2D, side: string) => {
    const key = `${nodeId}:${side}`;
    let arr = facePorts.get(key);
    if (!arr) {
      arr = [];
      facePorts.set(key, arr);
    }
    arr.push(side === "N" || side === "S" ? pt.x : pt.y);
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

  // Label collision checks (when labelPlacement is present)
  let labelNodeOverlaps = 0;
  let labelLabelOverlaps = 0;
  const labelRects: Array<{ edgeId: string; rect: Rect2D }> = [];
  for (const e of nonSelfEdges) {
    if (!e.labelPlacement) continue;
    const lr: Rect2D = {
      x: e.labelPlacement.x,
      y: e.labelPlacement.y,
      width: e.labelPlacement.width,
      height: e.labelPlacement.height,
    };
    for (const n of nodes) {
      if (rectToRectDist(lr, nodeRect(n)) <= 0.5) {
        labelNodeOverlaps++;
        violations.push({
          rule: "H3",
          code: "LABEL_NODE_OVERLAP",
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
          rule: "H3",
          code: "LABEL_LABEL_OVERLAP",
          message: `Labels on edges ${e.id} and ${prev.edgeId} overlap`,
          objectIds: [e.id, prev.edgeId],
          location: { x: lr.x + lr.width * 0.5, y: lr.y + lr.height * 0.5 },
        });
      }
    }
    labelRects.push({ edgeId: e.id, rect: lr });
  }

  // Component statuses
  const componentStatuses: ComponentStatus[] = analysis.components.map((comp) => {
    const compCrossings = crossings.filter((c) => c.componentId === comp.id);
    const compEdgeSet = new Set(comp.edgeIds);
    const compNodeSet = new Set(comp.nodeIds);
    const compHardViols = violations.filter((v) =>
      v.objectIds.some((id) => compEdgeSet.has(id) || compNodeSet.has(id)),
    );
    let status: ComponentStatusKind;
    if (compHardViols.length > 0) {
      status = "NO_FEASIBLE_LAYOUT_FOUND";
    } else if (compCrossings.length > 0) {
      status = "VALID_WITH_CROSSINGS";
    } else {
      status = "VALID";
    }
    return {
      id: comp.id,
      status,
      planar: comp.isPlanar,
      crossings: compCrossings.length,
      lowerBound: comp.crossingLowerBound,
      certifiedMinimal: compCrossings.length === comp.crossingLowerBound,
      kuratowskiWitness: comp.blocks.flatMap((b) => b.kuratowskiWitness),
      nodeCount: comp.nodeIds.length,
      edgeCount: comp.edgeIds.length,
    };
  });

  let diagramStatus: ComponentStatusKind = "VALID";
  if (violations.length > 0 || componentStatuses.some((c) => c.status === "NO_FEASIBLE_LAYOUT_FOUND")) {
    diagramStatus = "NO_FEASIBLE_LAYOUT_FOUND";
  } else if (crossings.length > 0) {
    diagramStatus = "VALID_WITH_CROSSINGS";
  }

  // Bounds & elegance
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
  const bw = Number.isFinite(minX) ? Math.max(1, maxX - minX) : 1;
  const bh = Number.isFinite(minY) ? Math.max(1, maxY - minY) : 1;

  const anchored = nodes.filter((n) => n.persistedAnchor !== null);
  const meanAnchorDisplacement =
    anchored.length > 0
      ? anchored.reduce((s, n) => s + n.anchorDisplacement, 0) / anchored.length
      : 0;
  const maxAnchorDisplacement =
    anchored.length > 0
      ? Math.max(...anchored.map((n) => n.anchorDisplacement))
      : 0;

  const meanDetourRatio = detourCount > 0 ? sumDetour / detourCount : 1;
  const minClear = Math.min(minEdgeGapWorld, minEdgeNodeGapWorld, minNodeNodeGapWorld);
  const analyticZoomMinDpr1 = Number.isFinite(minClear) && minClear > 0 ? Math.min(5, 2.5 / minClear) : 1;
  const analyticZoomMinDpr2 = Number.isFinite(minClear) && minClear > 0 ? Math.min(5, 1.5 / minClear) : 1;

  const elegance: EleganceMetrics = {
    crossingCount: crossings.length,
    minCrossingAngleDeg: crossings.length > 0 ? 90 : null,
    meanCrossingAngleDeg: crossings.length > 0 ? 90 : null,
    totalTurningRad: totalBends * (Math.PI / 2),
    unnecessaryTurningCount: 0,
    maxDetourRatio: maxDetour,
    meanDetourRatio,
    minAngularResolutionRatio: 1,
    crowdingFraction:
      nonSelfEdges.length > 0 ? Math.min(1, tightParallelPairsUnder7px / Math.max(1, nonSelfEdges.length)) : 0,
    boundingArea: bw * bh,
    aspectRatio: bh > 0 ? bw / bh : 1,
    totalEdgeLength,
    meanAnchorDisplacement,
    maxAnchorDisplacement,
  };

  const validation: ValidationReport = {
    valid: violations.length === 0,
    diagramStatus,
    components: componentStatuses,
    crossings,
    violations,
    minEdgeGapWorld: Number.isFinite(minEdgeGapWorld) ? minEdgeGapWorld : Infinity,
    minEdgeNodeGapWorld: Number.isFinite(minEdgeNodeGapWorld) ? minEdgeNodeGapWorld : Infinity,
    minNodeNodeGapWorld: Number.isFinite(minNodeNodeGapWorld) ? minNodeNodeGapWorld : Infinity,
    minPortSepWorld: Number.isFinite(minPortSepWorld) ? minPortSepWorld : Infinity,
    analyticZoomMinDpr1,
    analyticZoomMinDpr2,
    elegance,
  };

  const orthogonalMetrics: OrthogonalMetrics = {
    nonOrthoSegs,
    selfIntersections,
    hairpins,
    collinearOverlaps,
    nodePenetrations,
    microSegsUnder8px,
    clippedTargetStubs,
    totalCrossings,
    adjacentNodeCrossings,
    samePairCrossings,
    crossingsWithin14pxOfPort,
    totalBends,
    maxBends,
    meanDetourRatio,
    maxDetourRatio: maxDetour,
    minParallelGapWorld: Number.isFinite(minEdgeGapWorld) ? minEdgeGapWorld : Infinity,
    tightParallelPairsUnder7px,
    minEdgeNodeGapWorld: Number.isFinite(minEdgeNodeGapWorld) ? minEdgeNodeGapWorld : Infinity,
    minPortSepWorld: Number.isFinite(minPortSepWorld) ? minPortSepWorld : Infinity,
    labelNodeOverlaps,
    labelLabelOverlaps,
  };

  return { validation, orthogonalMetrics };
}
