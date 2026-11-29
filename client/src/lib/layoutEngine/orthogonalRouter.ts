/**
 * Optional orthogonal edge-routing mode.
 *
 * This module is deliberately separate from the automatic solver. It takes the
 * nodes and ports produced by the existing layout algorithm and replaces only
 * the edge geometry: every segment is horizontal or vertical, and every bend
 * is a right angle. The automatic (smooth) paths are left untouched.
 */

import type { LayoutResult, PlacedNode, Point2D, RoutedEdge } from "./types";

const EPS = 0.5;
const CHANNEL_GAP = 18;

interface Rect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

type AxisPath = Point2D[];

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function rectOf(node: PlacedNode): Rect {
  return {
    left: node.x,
    right: node.x + node.width,
    top: node.y,
    bottom: node.y + node.height,
  };
}

function uniqueNumbers(values: number[]): number[] {
  const out: number[] = [];
  for (const value of values) {
    if (!Number.isFinite(value)) continue;
    const rounded = round(value);
    if (!out.some((existing) => Math.abs(existing - rounded) < EPS)) {
      out.push(rounded);
    }
  }
  return out;
}

function compact(points: Point2D[]): Point2D[] {
  const out: Point2D[] = [];
  for (const point of points) {
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) continue;
    const rounded = { x: round(point.x), y: round(point.y) };
    const prev = out[out.length - 1];
    if (!prev || Math.hypot(rounded.x - prev.x, rounded.y - prev.y) > EPS) {
      out.push(rounded);
    }
  }
  return out;
}

function isAxisAligned(path: AxisPath): boolean {
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1];
    const b = path[i];
    if (Math.abs(a.x - b.x) > EPS && Math.abs(a.y - b.y) > EPS) return false;
  }
  return true;
}

function segmentHitsRect(a: Point2D, b: Point2D, rect: Rect, margin: number): boolean {
  if (Math.abs(a.x - b.x) < EPS) {
    const x = a.x;
    const loY = Math.min(a.y, b.y);
    const hiY = Math.max(a.y, b.y);
    return (
      x > rect.left + margin &&
      x < rect.right - margin &&
      hiY > rect.top + margin &&
      loY < rect.bottom - margin
    );
  }
  if (Math.abs(a.y - b.y) < EPS) {
    const y = a.y;
    const loX = Math.min(a.x, b.x);
    const hiX = Math.max(a.x, b.x);
    return (
      y > rect.top + margin &&
      y < rect.bottom - margin &&
      hiX > rect.left + margin &&
      loX < rect.right - margin
    );
  }
  return false;
}

function nodeHitCount(path: AxisPath, edge: RoutedEdge, nodes: PlacedNode[]): number {
  let hits = 0;
  for (const node of nodes) {
    if (node.id === edge.sourceId || node.id === edge.targetId) continue;
    const rect = rectOf(node);
    for (let i = 1; i < path.length; i++) {
      if (segmentHitsRect(path[i - 1], path[i], rect, 1)) {
        hits++;
        break;
      }
    }
  }
  return hits;
}

function dot(a: Point2D, b: Point2D): number {
  return a.x * b.x + a.y * b.y;
}

function directionViolations(path: AxisPath, edge: RoutedEdge): number {
  let firstSegment: [Point2D, Point2D] | null = null;
  let lastSegment: [Point2D, Point2D] | null = null;
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1];
    const b = path[i];
    if (Math.hypot(b.x - a.x, b.y - a.y) <= EPS) continue;
    if (!firstSegment) firstSegment = [a, b];
    lastSegment = [a, b];
  }
  let violations = 0;
  if (firstSegment) {
    const [a, b] = firstSegment;
    const heading = { x: b.x - a.x, y: b.y - a.y };
    if (dot(heading, edge.sourcePort.outwardNormal) <= 0) violations++;
  }
  if (lastSegment) {
    const [a, b] = lastSegment;
    const heading = { x: b.x - a.x, y: b.y - a.y };
    const target = edge.targetPort.outwardNormal;
    if (dot(heading, { x: -target.x, y: -target.y }) <= 0) violations++;
  }
  return violations;
}

function pathLength(path: AxisPath): number {
  let total = 0;
  for (let i = 1; i < path.length; i++) {
    total += Math.hypot(path[i].x - path[i - 1].x, path[i].y - path[i - 1].y);
  }
  return total;
}

/** Lexicographic cost: valid port approach, then node clearance, then bends, then length. */
function score(path: AxisPath, edge: RoutedEdge, nodes: PlacedNode[]): number[] {
  return [
    directionViolations(path, edge),
    nodeHitCount(path, edge, nodes),
    Math.max(0, path.length - 2),
    pathLength(path),
  ];
}

function isBetter(a: number[], b: number[]): boolean {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av !== bv) return av < bv;
  }
  return false;
}

function outsideChannels(rects: Rect[], axis: "x" | "y"): number[] {
  const values: number[] = [];
  for (const rect of rects) {
    if (axis === "x") {
      values.push(rect.left - CHANNEL_GAP, rect.right + CHANNEL_GAP);
    } else {
      values.push(rect.top - CHANNEL_GAP, rect.bottom + CHANNEL_GAP);
    }
  }
  return values;
}

function horizontalPort(edge: RoutedEdge, end: "source" | "target"): boolean {
  const normal = end === "source" ? edge.sourcePort.outwardNormal : edge.targetPort.outwardNormal;
  return Math.abs(normal.x) > Math.abs(normal.y);
}

/**
 * Compute interior waypoints for one edge so the rendered polyline uses only
 * horizontal and vertical segments. Obstacles and port approach direction are
 * used only to choose between candidates; they never relax the 90-degree rule.
 */
export function orthogonalWaypoints(edge: RoutedEdge, nodes: PlacedNode[]): Point2D[] {
  if (edge.sourceId === edge.targetId) return edge.waypoints;

  const start = edge.sourcePort.point;
  const end = edge.targetPort.point;
  const sourceNode = nodes.find((n) => n.id === edge.sourceId);
  const targetNode = nodes.find((n) => n.id === edge.targetId);
  const rects = [sourceNode, targetNode]
    .filter((n): n is PlacedNode => !!n)
    .map(rectOf);
  const srcHorizontal = horizontalPort(edge, "source");
  const tgtHorizontal = horizontalPort(edge, "target");

  const candidates: AxisPath[] = [];

  if (srcHorizontal && tgtHorizontal) {
    const xChannels = uniqueNumbers([
      (start.x + end.x) / 2,
      ...outsideChannels(rects, "x"),
    ]);
    for (const x of xChannels) {
      candidates.push(compact([start, { x, y: start.y }, { x, y: end.y }, end]));
    }
  } else if (!srcHorizontal && !tgtHorizontal) {
    const yChannels = uniqueNumbers([
      (start.y + end.y) / 2,
      ...outsideChannels(rects, "y"),
    ]);
    for (const y of yChannels) {
      candidates.push(compact([start, { x: start.x, y }, { x: end.x, y }, end]));
    }
  } else if (srcHorizontal && !tgtHorizontal) {
    const xChannels = uniqueNumbers([end.x, ...outsideChannels(rects, "x")]);
    const yChannels = uniqueNumbers([start.y, end.y, ...outsideChannels(rects, "y")]);
    for (const x of xChannels) {
      for (const y of yChannels) {
        candidates.push(
          compact([start, { x, y: start.y }, { x, y }, { x: end.x, y }, end]),
        );
      }
    }
  } else {
    const xChannels = uniqueNumbers([start.x, end.x, ...outsideChannels(rects, "x")]);
    const yChannels = uniqueNumbers([end.y, ...outsideChannels(rects, "y")]);
    for (const x of xChannels) {
      for (const y of yChannels) {
        candidates.push(
          compact([start, { x: start.x, y }, { x, y }, { x, y: end.y }, end]),
        );
      }
    }
  }

  let best: AxisPath | null = null;
  let bestScore: number[] | null = null;
  for (const candidate of candidates) {
    if (!isAxisAligned(candidate)) continue;
    const candidateScore = score(candidate, edge, nodes);
    if (!bestScore || isBetter(candidateScore, bestScore)) {
      best = candidate;
      bestScore = candidateScore;
    }
  }

  if (!best) {
    // Defensive fallback: a simple L-shaped right-angle route.
    best = compact(
      srcHorizontal && tgtHorizontal
        ? [start, { x: end.x, y: start.y }, end]
        : [start, { x: start.x, y: end.y }, end],
    );
  }

  return best.slice(1, -1);
}

/** Produce a copy of the layout with every non-self edge routed orthogonally. */
export function applyOrthogonalRouting(result: LayoutResult): LayoutResult {
  return {
    ...result,
    edges: result.edges.map((edge) =>
      edge.sourceId === edge.targetId
        ? edge
        : {
            ...edge,
            routeKind: "polyline" as const,
            waypoints: orthogonalWaypoints(edge, result.nodes),
          },
    ),
  };
}
