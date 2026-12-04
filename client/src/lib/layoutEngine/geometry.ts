/**
 * Precision 2D curve, stroke-envelope, arrowhead, and spatial-index geometry.
 *
 * Implements:
 *  - Exact maxGraph midpoint-quadratic Bézier curve evaluation & adaptive
 *    flattening with an explicit error bound (default <= 0.1 px)
 *  - True tangent computation and exact curve-curve crossing angle
 *  - Segment-segment, segment-rect, arrowhead polygon, and endpoint-mask tests
 *  - Broad-phase spatial grid inflated by maximum required clearance
 */

import type { Point2D, Rect2D, RoutedEdge } from "./types";

export const DEFAULT_FLAT_ERROR_BOUND = 0.08;

export interface QuadBezier {
  p0: Point2D;
  p1: Point2D;
  p2: Point2D;
}

export interface FlattenedSegment {
  a: Point2D;
  b: Point2D;
  /** Midpoint tangent unit vector (exact for quadratic Bézier). */
  tangent: Point2D;
  /** Arc length along the parent edge up to `a` and `b`. */
  s0: number;
  s1: number;
  /** Source quadratic piece (if curved) for exact tangent at crossing. */
  quad?: QuadBezier;
  t0?: number;
  t1?: number;
}

export interface FlattenedEdge {
  edgeId: string;
  segments: FlattenedSegment[];
  totalLength: number;
  /** Flattening error bound actually guaranteed (0 for straight/polyline). */
  flatError: number;
  /** Bounding box of centerline (before stroke inflation). */
  bbox: Rect2D;
  /** Arrowhead triangle polygon at target (empty if undirected). */
  arrowPoly: Point2D[];
}

export function dist2(a: Point2D, b: Point2D): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return dx * dx + dy * dy;
}

export function dist(a: Point2D, b: Point2D): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export function normalize(vx: number, vy: number): Point2D {
  const len = Math.hypot(vx, vy);
  if (len < 1e-12) return { x: 1, y: 0 };
  return { x: vx / len, y: vy / len };
}

/**
 * Convert a routed edge's control points `[sourcePort, ...waypoints, targetPort]`
 * into exact quadratic Bézier segments matching maxGraph's `curved: true`
 * `ConnectorShape.paintCurvedLine` formula:
 *   - 2 points: straight segment
 *   - 3 points [p0, p1, p2]: single quad (p0, p1, p2)
 *   - k >= 4 points [p0, p1, ..., p_{k-1}]:
 *       start at p0; for i = 1..k-3: quad(cur, p_i, mid(p_i, p_{i+1}));
 *       final quad(cur, p_{k-2}, p_{k-1}).
 */
export function maxGraphCurveQuads(pts: Point2D[]): QuadBezier[] {
  if (pts.length < 3) return [];
  if (pts.length === 3) {
    return [{ p0: pts[0], p1: pts[1], p2: pts[2] }];
  }
  const quads: QuadBezier[] = [];
  let cur = pts[0];
  for (let i = 1; i < pts.length - 2; i++) {
    const mid: Point2D = {
      x: (pts[i].x + pts[i + 1].x) * 0.5,
      y: (pts[i].y + pts[i + 1].y) * 0.5,
    };
    quads.push({ p0: cur, p1: pts[i], p2: mid });
    cur = mid;
  }
  quads.push({
    p0: cur,
    p1: pts[pts.length - 2],
    p2: pts[pts.length - 1],
  });
  return quads;
}

export function evalQuad(q: QuadBezier, t: number): Point2D {
  const mt = 1 - t;
  return {
    x: mt * mt * q.p0.x + 2 * mt * t * q.p1.x + t * t * q.p2.x,
    y: mt * mt * q.p0.y + 2 * mt * t * q.p1.y + t * t * q.p2.y,
  };
}

export function evalQuadTangent(q: QuadBezier, t: number): Point2D {
  const dx = 2 * (1 - t) * (q.p1.x - q.p0.x) + 2 * t * (q.p2.x - q.p1.x);
  const dy = 2 * (1 - t) * (q.p1.y - q.p0.y) + 2 * t * (q.p2.y - q.p1.y);
  return normalize(dx, dy);
}

/**
 * Maximum deviation of quadratic Bézier q(t) from chord (p0, p2) is
 *   d_max <= 0.25 * ||p0 - 2*p1 + p2||.
 * Subdivide into N uniform parameter pieces where N >= sqrt(d_max / errBound),
 * guaranteeing chord error <= errBound everywhere!
 */
export function flattenQuad(
  q: QuadBezier,
  errBound = DEFAULT_FLAT_ERROR_BOUND,
): Array<{ a: Point2D; b: Point2D; t0: number; t1: number }> {
  const ddx = q.p0.x - 2 * q.p1.x + q.p2.x;
  const ddy = q.p0.y - 2 * q.p1.y + q.p2.y;
  const maxDev = 0.25 * Math.hypot(ddx, ddy);
  const steps = Math.max(
    1,
    Math.min(128, Math.ceil(Math.sqrt(maxDev / Math.max(1e-4, errBound)))),
  );
  const out: Array<{ a: Point2D; b: Point2D; t0: number; t1: number }> = [];
  let prev = q.p0;
  for (let i = 1; i <= steps; i++) {
    const t0 = (i - 1) / steps;
    const t1 = i / steps;
    const cur = i === steps ? q.p2 : evalQuad(q, t1);
    out.push({ a: prev, b: cur, t0, t1 });
    prev = cur;
  }
  return out;
}

function flattenCurvedPoints(
  allPts: Point2D[],
  flatErrorBound: number,
): { segments: FlattenedSegment[]; totalLength: number } {
  const segments: FlattenedSegment[] = [];
  let s = 0;
  for (const q of maxGraphCurveQuads(allPts)) {
    for (const piece of flattenQuad(q, flatErrorBound)) {
      const len = dist(piece.a, piece.b);
      if (len < 1e-9) continue;
      const tm = 0.5 * (piece.t0 + piece.t1);
      segments.push({
        a: piece.a,
        b: piece.b,
        tangent: evalQuadTangent(q, tm),
        s0: s,
        s1: s + len,
        quad: q,
        t0: piece.t0,
        t1: piece.t1,
      });
      s += len;
    }
  }
  return { segments, totalLength: s };
}

function flattenLinearPoints(allPts: Point2D[]): {
  segments: FlattenedSegment[];
  totalLength: number;
} {
  const segments: FlattenedSegment[] = [];
  let s = 0;
  for (let i = 0; i < allPts.length - 1; i++) {
    const a = allPts[i];
    const b = allPts[i + 1];
    const len = dist(a, b);
    if (len < 1e-9) continue;
    segments.push({
      a,
      b,
      tangent: normalize(b.x - a.x, b.y - a.y),
      s0: s,
      s1: s + len,
    });
    s += len;
  }
  return { segments, totalLength: s };
}

function buildArrowPolygon(
  edge: RoutedEdge,
  segments: FlattenedSegment[],
): Point2D[] {
  if (!edge.directed || edge.arrowLength <= 0 || edge.arrowWidth <= 0 || segments.length === 0) {
    return [];
  }
  const lastSeg = segments[segments.length - 1];
  const dir = lastSeg.quad ? evalQuadTangent(lastSeg.quad, 1.0) : lastSeg.tangent;
  const tip = edge.targetPort.point;
  const perp = { x: -dir.y, y: dir.x };
  const hw = edge.arrowWidth * 0.5;
  const base: Point2D = {
    x: tip.x - dir.x * edge.arrowLength,
    y: tip.y - dir.y * edge.arrowLength,
  };
  return [
    tip,
    { x: base.x + perp.x * hw, y: base.y + perp.y * hw },
    { x: base.x - perp.x * hw, y: base.y - perp.y * hw },
  ];
}

function computePointsBBox(
  segments: FlattenedSegment[],
  arrowPoly: Point2D[],
  fallback: Point2D,
): Rect2D {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const expand = (p: Point2D) => {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  };
  for (const seg of segments) {
    expand(seg.a);
    expand(seg.b);
  }
  for (const p of arrowPoly) {
    expand(p);
  }
  if (!Number.isFinite(minX)) {
    return { x: fallback.x, y: fallback.y, width: 0, height: 0 };
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/**
 * Flatten a RoutedEdge into verified segments + arrowhead triangle polygon.
 */
export function flattenRoutedEdge(
  edge: RoutedEdge,
  flatErrorBound = DEFAULT_FLAT_ERROR_BOUND,
): FlattenedEdge {
  const allPts: Point2D[] = [
    edge.sourcePort.point,
    ...edge.waypoints,
    edge.targetPort.point,
  ];
  const isCurved = edge.routeKind === "curved" && allPts.length >= 3;
  const flatError = isCurved ? flatErrorBound : 0;
  const { segments, totalLength } = isCurved
    ? flattenCurvedPoints(allPts, flatErrorBound)
    : flattenLinearPoints(allPts);
  const arrowPoly = buildArrowPolygon(edge, segments);
  const bbox = computePointsBBox(segments, arrowPoly, edge.sourcePort.point);

  return {
    edgeId: edge.id,
    segments,
    totalLength,
    flatError,
    bbox,
    arrowPoly,
  };
}

/** Distance from point p to line segment [a, b], plus closest parameter t in [0,1]. */
export function pointToSegmentDist(
  p: Point2D,
  a: Point2D,
  b: Point2D,
): { dist: number; t: number; closest: Point2D } {
  const vx = b.x - a.x;
  const vy = b.y - a.y;
  const len2 = vx * vx + vy * vy;
  if (len2 < 1e-12) {
    return { dist: dist(p, a), t: 0, closest: a };
  }
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * vx + (p.y - a.y) * vy) / len2));
  const cx = a.x + t * vx;
  const cy = a.y + t * vy;
  return { dist: Math.hypot(p.x - cx, p.y - cy), t, closest: { x: cx, y: cy } };
}

/** Proper or touching intersection between segments [a1,a2] and [b1,b2]. */
export function segmentIntersection(
  a1: Point2D,
  a2: Point2D,
  b1: Point2D,
  b2: Point2D,
): { hit: boolean; point: Point2D; t: number; u: number; parallel: boolean } {
  const d1x = a2.x - a1.x;
  const d1y = a2.y - a1.y;
  const d2x = b2.x - b1.x;
  const d2y = b2.y - b1.y;
  const denom = d1x * d2y - d1y * d2x;
  if (Math.abs(denom) < 1e-9) {
    return { hit: false, point: a1, t: 0, u: 0, parallel: true };
  }
  const rx = b1.x - a1.x;
  const ry = b1.y - a1.y;
  const t = (rx * d2y - ry * d2x) / denom;
  const u = (rx * d1y - ry * d1x) / denom;
  if (t >= 0 && t <= 1 && u >= 0 && u <= 1) {
    return {
      hit: true,
      point: { x: a1.x + t * d1x, y: a1.y + t * d1y },
      t,
      u,
      parallel: false,
    };
  }
  return { hit: false, point: a1, t, u, parallel: false };
}

/** Minimum Euclidean distance between two line segments [a1,a2] and [b1,b2]. */
export function segmentToSegmentDist(
  a1: Point2D,
  a2: Point2D,
  b1: Point2D,
  b2: Point2D,
): { dist: number; ptA: Point2D; ptB: Point2D; intersects: boolean } {
  const inter = segmentIntersection(a1, a2, b1, b2);
  if (inter.hit) {
    return { dist: 0, ptA: inter.point, ptB: inter.point, intersects: true };
  }
  const c1 = pointToSegmentDist(a1, b1, b2);
  let bestDist = c1.dist;
  let ptA: Point2D = a1;
  let ptB: Point2D = c1.closest;

  const c2 = pointToSegmentDist(a2, b1, b2);
  if (c2.dist < bestDist) {
    bestDist = c2.dist;
    ptA = a2;
    ptB = c2.closest;
  }
  const c3 = pointToSegmentDist(b1, a1, a2);
  if (c3.dist < bestDist) {
    bestDist = c3.dist;
    ptA = c3.closest;
    ptB = b1;
  }
  const c4 = pointToSegmentDist(b2, a1, a2);
  if (c4.dist < bestDist) {
    bestDist = c4.dist;
    ptA = c4.closest;
    ptB = b2;
  }
  return { dist: bestDist, ptA, ptB, intersects: false };
}

/** Distance from point p to axis-aligned rectangle r (0 if inside). */
export function pointToRectDist(p: Point2D, r: Rect2D): number {
  const dx = Math.max(r.x - p.x, 0, p.x - (r.x + r.width));
  const dy = Math.max(r.y - p.y, 0, p.y - (r.y + r.height));
  return Math.hypot(dx, dy);
}

function pointInsideRect(p: Point2D, r: Rect2D): boolean {
  return (
    p.x >= r.x &&
    p.x <= r.x + r.width &&
    p.y >= r.y &&
    p.y <= r.y + r.height
  );
}

/** Distance from segment [a,b] to axis-aligned rectangle r (0 if intersecting/inside). */
export function segmentToRectDist(a: Point2D, b: Point2D, r: Rect2D): number {
  if (pointInsideRect(a, r) || pointInsideRect(b, r)) {
    return 0;
  }
  const r2 = r.x + r.width;
  const b2 = r.y + r.height;
  const corners: Point2D[] = [
    { x: r.x, y: r.y },
    { x: r2, y: r.y },
    { x: r2, y: b2 },
    { x: r.x, y: b2 },
  ];
  let best = Infinity;
  for (let i = 0; i < 4; i++) {
    const d = segmentToSegmentDist(a, b, corners[i], corners[(i + 1) % 4]).dist;
    if (d === 0) return 0;
    if (d < best) best = d;
  }
  return best;
}

/** Distance between two axis-aligned rectangles (0 if overlapping). */
export function rectToRectDist(a: Rect2D, b: Rect2D): number {
  const dx = Math.max(a.x - (b.x + b.width), b.x - (a.x + a.width), 0);
  const dy = Math.max(a.y - (b.y + b.height), b.y - (a.y + a.height), 0);
  return Math.hypot(dx, dy);
}

/** Distance between a triangle/polygon and a segment (for arrowhead clearance). */
export function polyToSegmentDist(poly: Point2D[], a: Point2D, b: Point2D): number {
  if (poly.length < 3) return Infinity;
  // Point-in-triangle check for endpoints
  if (pointInPoly(a, poly) || pointInPoly(b, poly)) return 0;
  let best = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const d = segmentToSegmentDist(a, b, poly[i], poly[(i + 1) % poly.length]).dist;
    if (d === 0) return 0;
    if (d < best) best = d;
  }
  return best;
}

function hasVertexInside(vertices: Point2D[], container: Point2D[]): boolean {
  return vertices.some((p) => pointInPoly(p, container));
}

function minEdgeToPolyDist(a1: Point2D, a2: Point2D, p2: Point2D[]): number {
  let best = Infinity;
  for (let j = 0; j < p2.length; j++) {
    const d = segmentToSegmentDist(a1, a2, p2[j], p2[(j + 1) % p2.length]).dist;
    if (d === 0) return 0;
    if (d < best) best = d;
  }
  return best;
}

/** Distance between two convex polygons (e.g., two arrowheads). */
export function polyToPolyDist(p1: Point2D[], p2: Point2D[]): number {
  if (p1.length < 3 || p2.length < 3) return Infinity;
  if (hasVertexInside(p1, p2) || hasVertexInside(p2, p1)) return 0;
  let best = Infinity;
  for (let i = 0; i < p1.length; i++) {
    const d = minEdgeToPolyDist(p1[i], p1[(i + 1) % p1.length], p2);
    if (d === 0) return 0;
    if (d < best) best = d;
  }
  return best;
}

export function pointInPoly(p: Point2D, poly: Point2D[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x;
    const yi = poly[i].y;
    const xj = poly[j].x;
    const yj = poly[j].y;
    const intersect =
      yi > p.y !== yj > p.y &&
      p.x < ((xj - xi) * (p.y - yi)) / (yj - yi + 1e-18) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/** Acute angle in degrees [0, 90] between two unit tangent vectors. */
export function acuteAngleDeg(t1: Point2D, t2: Point2D): number {
  const dot = Math.max(-1, Math.min(1, Math.abs(t1.x * t2.x + t1.y * t2.y)));
  return (Math.acos(dot) * 180) / Math.PI;
}

/** Total turning of a flattened edge: sum of |angle change| between consecutive segments. */
export function computeTotalTurning(flat: FlattenedEdge): number {
  let total = 0;
  const segs = flat.segments;
  for (let i = 0; i < segs.length - 1; i++) {
    const t1 = segs[i].tangent;
    const t2 = segs[i + 1].tangent;
    const dot = Math.max(-1, Math.min(1, t1.x * t2.x + t1.y * t2.y));
    total += Math.acos(dot);
  }
  return total;
}

/**
 * Broad-phase spatial grid index. Every inserted item's bbox is inflated by
 * `inflateMargin` before cell insertion so no candidate pair within required
 * clearance can ever be skipped.
 */
export class SpatialHashGrid<T> {
  private readonly cellSize: number;
  private readonly cells = new Map<string, T[]>();

  constructor(cellSize = 80) {
    this.cellSize = Math.max(16, cellSize);
  }

  insert(item: T, bbox: Rect2D, inflateMargin: number): void {
    const x0 = Math.floor((bbox.x - inflateMargin) / this.cellSize);
    const y0 = Math.floor((bbox.y - inflateMargin) / this.cellSize);
    const x1 = Math.floor((bbox.x + bbox.width + inflateMargin) / this.cellSize);
    const y1 = Math.floor((bbox.y + bbox.height + inflateMargin) / this.cellSize);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cy = y0; cy <= y1; cy++) {
        const key = `${cx},${cy}`;
        let bucket = this.cells.get(key);
        if (!bucket) {
          bucket = [];
          this.cells.set(key, bucket);
        }
        bucket.push(item);
      }
    }
  }

  query(bbox: Rect2D, inflateMargin: number): Set<T> {
    const out = new Set<T>();
    const x0 = Math.floor((bbox.x - inflateMargin) / this.cellSize);
    const y0 = Math.floor((bbox.y - inflateMargin) / this.cellSize);
    const x1 = Math.floor((bbox.x + bbox.width + inflateMargin) / this.cellSize);
    const y1 = Math.floor((bbox.y + bbox.height + inflateMargin) / this.cellSize);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cy = y0; cy <= y1; cy++) {
        const bucket = this.cells.get(`${cx},${cy}`);
        if (!bucket) continue;
        for (const item of bucket) out.add(item);
      }
    }
    return out;
  }
}
