/**
 * Optional orthogonal edge-routing mode.
 *
 * This module is deliberately separate from the automatic solver. It takes the
 * nodes and ports produced by the existing layout algorithm and replaces only
 * the edge geometry: every segment is strictly horizontal or vertical, every
 * bend is a right angle, no edge slices through a node, and no two distinct
 * edges ever occupy the same collinear pixels or touch at ambiguous corners.
 *
 * Two-stage architecture:
 *  1. Obstacle-aware orthogonal routing on a compact corridor-centered Hanan
 *     grid (fast paths for clean 0/1/2-bend routes + coherent parallel bundles
 *     + directional A* with bend, congestion, and crossing penalties).
 *  2. Global channel track assignment & segment nudging:
 *     - Promotes colliding port-attached (fixed) segments with clean doglegs.
 *     - Groups conflicting movable segments per orientation (H and V).
 *     - Builds a Vertical Constraint Graph (VCG) to order parallel bundles in
 *       crossing-free staircases and nested rainbows.
 *     - Packs non-overlapping intervals cleanly and assigns well-spaced world
 *       coordinates strictly inside obstacle-cleared corridors while respecting
 *       fixed port-segment exclusion zones and corner clearance padding.
 */

import type {
  EdgeLabelPlacement,
  LayoutResult,
  PlacedNode,
  Point2D,
  PortAssignment,
  Rect2D,
  RoutedEdge,
  Side,
} from "./types";
import { segmentIntersection } from "./geometry";
import { validateOrthogonalScene } from "./validator";

const EPS = 0.25;

/** Preferred clearance around node rectangles (clears 10px arrowheads cleanly). */
const NODE_CLEARANCE = 14;
/** Fallback minimum node clearance inside tight corridors. */
const MIN_NODE_CLEARANCE = 6;
/** Minimum straight exit length from a source port before turning (aligns with NODE_CLEARANCE). */
const MIN_STUB_SRC = NODE_CLEARANCE;
/** Minimum straight approach length into a target port (covers arrowhead + aligns with NODE_CLEARANCE). */
const MIN_STUB_TGT = NODE_CLEARANCE;
/** Minimum length for any interior segment after nudging. */
const MIN_SEG_LEN = 8;
/** Reference length scale for opposite-turn jitter decay (~1 port/stub pitch). */
const OPPOSITE_TURN_REF_LEN = NODE_CLEARANCE;
/** Distance at which an opposite-direction turn step smoothly tapers to zero penalty. */
const OPPOSITE_TURN_TAPER_HORIZON = NODE_CLEARANCE * 6;
/** Peak penalty as the intermediate run between two opposite-direction turns approaches 0px. */
const OPPOSITE_TURN_MAX_PENALTY = 12_000;
/** Smooth power-law decay exponent for opposite-turn jitter penalty. */
const OPPOSITE_TURN_DECAY_EXP = 2.5;
const OPPOSITE_TURN_HORIZON_RAW =
  1 / Math.pow(1 + OPPOSITE_TURN_TAPER_HORIZON / OPPOSITE_TURN_REF_LEN, OPPOSITE_TURN_DECAY_EXP);

/** Smoothstep easing from 0 at `edge0` to 1 at `edge1` (C¹ continuous, no cliff). */
function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge1 <= edge0) return x >= edge1 ? 1 : 0;
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/**
 * Continuous, monotonically decreasing penalty for a turn followed by an
 * opposite-direction turn after `runLen` world units. Avoids any binary cliff:
 *   0.5px -> ~10,980 | 5px -> ~5,540 | 13px -> ~2,240 | 14px -> ~2,045 |
 *   15px -> ~1,865  | 20px -> ~1,225 | 28px -> ~680   | 42px -> ~285   | >=84px -> 0
 */
function oppositeTurnJitterCost(runLen: number): number {
  if (runLen >= OPPOSITE_TURN_TAPER_HORIZON) return 0;
  const t = Math.max(0, runLen) / OPPOSITE_TURN_REF_LEN;
  const raw = 1 / Math.pow(1 + t, OPPOSITE_TURN_DECAY_EXP);
  const norm = Math.max(0, (raw - OPPOSITE_TURN_HORIZON_RAW) / (1 - OPPOSITE_TURN_HORIZON_RAW));
  return OPPOSITE_TURN_MAX_PENALTY * norm;
}

/** Smoothly tapered proximity cost for running parallel to a fixed wire at distance `d`. */
function fixedWireProximityCost(d: number, peakPenalty: number): number {
  const horizon = MAX_SPACIOUS_TRACK_GAP;
  if (d >= horizon) return 0;
  const u = 1 - Math.max(0, d) / horizon;
  return peakPenalty * u * u;
}

/** Preferred center-to-center spacing between parallel tracks. */
const PREFERRED_TRACK_GAP = 12;
/** Upper bound for adaptive spacing inside wide open corridors. */
const MAX_SPACIOUS_TRACK_GAP = 18;
/** Minimum acceptable center-to-center spacing between parallel tracks (H2 >= 7px + margin). */
const MIN_TRACK_GAP = 9;
/** Longitudinal padding on segment intervals to prevent corner-on-edge / knock-knee collisions. */
const ENDPOINT_PAD = 8;
/** Outer frame margin around the global node bounding box. */
const OUTER_MARGIN = 28;

/** A* cost weights. */
const BEND_PENALTY = 420;
const CONGESTION_DENSITY = 0.12; // per px of shared corridor (so Stage 2 fans out spacious corridors instead of A* adding extra bends)
const OVERFLOW_PENALTY = 420;
const FIXED_OVERLAP_PENALTY = 900;
// High crossing cost so orthogonal fan-out prefers an extra bend/detour
// over drawing two lines through each other (observed: my-hardware->
// limit-test crossing my-hardware->swarm1). Placement-only fixes cannot
// resolve corridor competition between different pairs; routing must.
const CROSSING_PENALTY = 400;

interface Rect {
  id: string;
  left: number;
  right: number;
  top: number;
  bottom: number;
}

type AxisPath = Point2D[];
type Orient = "H" | "V";
type Dir = 0 | 1 | 2 | 3; // 0: +x (E), 1: -x (W), 2: +y (S), 3: -y (N)

const DIR_DX = [1, -1, 0, 0] as const;
const DIR_DY = [0, 0, 1, -1] as const;

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function rectOf(node: PlacedNode): Rect {
  return {
    id: node.id,
    left: node.x,
    right: node.x + node.width,
    top: node.y,
    bottom: node.y + node.height,
  };
}

function normalToDir(n: Point2D): Dir {
  if (Math.abs(n.x) >= Math.abs(n.y)) {
    return n.x >= 0 ? 0 : 1;
  }
  return n.y >= 0 ? 2 : 3;
}

function oppositeDir(d: Dir): Dir {
  return (d ^ 1) as Dir;
}

function isHorizDir(d: Dir): boolean {
  return d === 0 || d === 1;
}

/** Remove duplicate points and redundant collinear interior vertices. */
function simplifyPath(points: Point2D[]): Point2D[] {
  const dedup: Point2D[] = [];
  for (const pt of points) {
    if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
    const p = { x: round(pt.x), y: round(pt.y) };
    const prev = dedup[dedup.length - 1];
    if (!prev || Math.abs(p.x - prev.x) > EPS || Math.abs(p.y - prev.y) > EPS) {
      dedup.push(p);
    }
  }
  if (dedup.length <= 2) return dedup;

  // Iteratively collapse consecutive collinear segments (including 180° backtracks
  // on interior points, while preserving exact endpoints).
  let changed = true;
  let pts = dedup;
  while (changed && pts.length > 2) {
    changed = false;
    const out: Point2D[] = [pts[0]];
    for (let i = 1; i < pts.length - 1; i++) {
      const a = out[out.length - 1];
      const b = pts[i];
      const c = pts[i + 1];
      const sameX = Math.abs(a.x - b.x) <= EPS && Math.abs(b.x - c.x) <= EPS;
      const sameY = Math.abs(a.y - b.y) <= EPS && Math.abs(b.y - c.y) <= EPS;
      if (sameX || sameY) {
        changed = true;
        continue;
      }
      out.push(b);
    }
    out.push(pts[pts.length - 1]);
    // Also remove zero-length pairs introduced by backtrack cancellation
    const cleaned: Point2D[] = [out[0]];
    for (let i = 1; i < out.length; i++) {
      const prev = cleaned[cleaned.length - 1];
      if (Math.abs(out[i].x - prev.x) > EPS || Math.abs(out[i].y - prev.y) > EPS) {
        cleaned.push(out[i]);
      } else {
        changed = true;
      }
    }
    pts = cleaned;
  }
  return pts;
}

function isAxisAligned(path: AxisPath): boolean {
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1];
    const b = path[i];
    if (Math.abs(a.x - b.x) > EPS && Math.abs(a.y - b.y) > EPS) return false;
  }
  return true;
}

/** True if axis-aligned segment [a, b] intersects rect inflated by `margin`. */
function segmentHitsRectInflated(a: Point2D, b: Point2D, rect: Rect, margin: number): boolean {
  const l = rect.left - margin;
  const r = rect.right + margin;
  const t = rect.top - margin;
  const bt = rect.bottom + margin;
  if (Math.abs(a.x - b.x) <= EPS) {
    const x = (a.x + b.x) * 0.5;
    const loY = Math.min(a.y, b.y);
    const hiY = Math.max(a.y, b.y);
    return x > l + EPS && x < r - EPS && hiY > t + EPS && loY < bt - EPS;
  }
  if (Math.abs(a.y - b.y) <= EPS) {
    const y = (a.y + b.y) * 0.5;
    const loX = Math.min(a.x, b.x);
    const hiX = Math.max(a.x, b.x);
    return y > t + EPS && y < bt - EPS && hiX > l + EPS && loX < r - EPS;
  }
  return false;
}

/** True if segment [a, b] clears every node rect (with special handling for allowed endpoint touches). */
function segmentClearOfNodes(
  a: Point2D,
  b: Point2D,
  rects: Rect[],
  margin: number,
  skipSourceId?: string,
  skipTargetId?: string,
): boolean {
  for (const rect of rects) {
    if (rect.id === skipSourceId || rect.id === skipTargetId) {
      // Even for the endpoint's own node, never pass through its interior!
      if (segmentHitsRectInflated(a, b, rect, -0.5)) return false;
      continue;
    }
    if (segmentHitsRectInflated(a, b, rect, margin)) return false;
  }
  return true;
}

function pathClearOfNodes(
  path: AxisPath,
  edge: RoutedEdge,
  rects: Rect[],
  margin: number,
): boolean {
  for (let i = 0; i < path.length - 1; i++) {
    const skipSrc = i === 0 ? edge.sourceId : undefined;
    const skipTgt = i === path.length - 2 ? edge.targetId : undefined;
    if (!segmentClearOfNodes(path[i], path[i + 1], rects, margin, skipSrc, skipTgt)) {
      return false;
    }
  }
  return true;
}

/**
 * Hard invariant check: return true if an orthogonal polyline crosses, touches,
 * overlaps, or folds back 180° onto itself. A line may NEVER cross itself.
 */
function pathHasSelfIntersection(path: AxisPath): boolean {
  const m = path.length - 1;
  if (m < 2) return false;
  // Adjacent 180° hairpin fold-back check
  for (let i = 0; i + 1 < m; i++) {
    const dx1 = path[i + 1].x - path[i].x;
    const dy1 = path[i + 1].y - path[i].y;
    const dx2 = path[i + 2].x - path[i + 1].x;
    const dy2 = path[i + 2].y - path[i + 1].y;
    if (dx1 * dx2 + dy1 * dy2 < -EPS) return true;
  }
  if (m < 3) return false;
  for (let i = 0; i < m; i++) {
    const a1 = path[i];
    const b1 = path[i + 1];
    const h1 = Math.abs(a1.y - b1.y) <= Math.abs(a1.x - b1.x);
    for (let j = i + 2; j < m; j++) {
      const a2 = path[j];
      const b2 = path[j + 1];
      const h2 = Math.abs(a2.y - b2.y) <= Math.abs(a2.x - b2.x);
      if (h1 !== h2) {
        const hA = h1 ? a1 : a2;
        const hB = h1 ? b1 : b2;
        const vA = h1 ? a2 : a1;
        const vB = h1 ? b2 : b1;
        const vx = (vA.x + vB.x) * 0.5;
        const hy = (hA.y + hB.y) * 0.5;
        if (
          vx >= Math.min(hA.x, hB.x) - EPS &&
          vx <= Math.max(hA.x, hB.x) + EPS &&
          hy >= Math.min(vA.y, vB.y) - EPS &&
          hy <= Math.max(vA.y, vB.y) + EPS
        ) {
          return true;
        }
      } else if (h1) {
        if (Math.abs((a1.y + b1.y) * 0.5 - (a2.y + b2.y) * 0.5) <= EPS) {
          const lo1 = Math.min(a1.x, b1.x);
          const hi1 = Math.max(a1.x, b1.x);
          const lo2 = Math.min(a2.x, b2.x);
          const hi2 = Math.max(a2.x, b2.x);
          if (Math.min(hi1, hi2) >= Math.max(lo1, lo2) - EPS) return true;
        }
      } else {
        if (Math.abs((a1.x + b1.x) * 0.5 - (a2.x + b2.x) * 0.5) <= EPS) {
          const lo1 = Math.min(a1.y, b1.y);
          const hi1 = Math.max(a1.y, b1.y);
          const lo2 = Math.min(a2.y, b2.y);
          const hi2 = Math.max(a2.y, b2.y);
          if (Math.min(hi1, hi2) >= Math.max(lo1, lo2) - EPS) return true;
        }
      }
    }
  }
  return false;
}

/**
 * Excise any closed self-intersecting loop from an orthogonal polyline by
 * splicing directly across the intersection point (`seg i × seg j`).
 */
function removeSelfIntersections(path: AxisPath): AxisPath {
  let cur = simplifyPath(path);
  for (let guard = 0; guard < 16; guard++) {
    const m = cur.length - 1;
    let spliced = false;
    for (let i = 0; i < m && !spliced; i++) {
      const a1 = cur[i];
      const b1 = cur[i + 1];
      const h1 = Math.abs(a1.y - b1.y) <= Math.abs(a1.x - b1.x);
      for (let j = m - 1; j >= i + 2; j--) {
        const a2 = cur[j];
        const b2 = cur[j + 1];
        const h2 = Math.abs(a2.y - b2.y) <= Math.abs(a2.x - b2.x);
        if (h1 !== h2) {
          const hA = h1 ? a1 : a2;
          const hB = h1 ? b1 : b2;
          const vA = h1 ? a2 : a1;
          const vB = h1 ? b2 : b1;
          const vx = round((vA.x + vB.x) * 0.5);
          const hy = round((hA.y + hB.y) * 0.5);
          if (
            vx >= Math.min(hA.x, hB.x) - EPS &&
            vx <= Math.max(hA.x, hB.x) + EPS &&
            hy >= Math.min(vA.y, vB.y) - EPS &&
            hy <= Math.max(vA.y, vB.y) + EPS
          ) {
            cur = simplifyPath([...cur.slice(0, i + 1), { x: vx, y: hy }, ...cur.slice(j + 1)]);
            spliced = true;
            break;
          }
        } else if (h1) {
          const y1 = (a1.y + b1.y) * 0.5;
          const y2 = (a2.y + b2.y) * 0.5;
          if (Math.abs(y1 - y2) <= EPS) {
            const ovLo = Math.max(Math.min(a1.x, b1.x), Math.min(a2.x, b2.x));
            const ovHi = Math.min(Math.max(a1.x, b1.x), Math.max(a2.x, b2.x));
            if (ovHi >= ovLo - EPS) {
              const mx = round((ovLo + ovHi) * 0.5);
              cur = simplifyPath([...cur.slice(0, i + 1), { x: mx, y: round(y1) }, ...cur.slice(j + 1)]);
              spliced = true;
              break;
            }
          }
        } else {
          const x1 = (a1.x + b1.x) * 0.5;
          const x2 = (a2.x + b2.x) * 0.5;
          if (Math.abs(x1 - x2) <= EPS) {
            const ovLo = Math.max(Math.min(a1.y, b1.y), Math.min(a2.y, b2.y));
            const ovHi = Math.min(Math.max(a1.y, b1.y), Math.max(a2.y, b2.y));
            if (ovHi >= ovLo - EPS) {
              const my = round((ovLo + ovHi) * 0.5);
              cur = simplifyPath([...cur.slice(0, i + 1), { x: round(x1), y: my }, ...cur.slice(j + 1)]);
              spliced = true;
              break;
            }
          }
        }
      }
    }
    if (!spliced) break;
  }
  return cur;
}

function dedupSorted(values: number[], tol = 2.0): number[] {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  const out: number[] = [];
  for (const v of sorted) {
    const rv = round(v);
    if (out.length === 0 || rv - out[out.length - 1] > tol) {
      out.push(rv);
    }
  }
  return out;
}

function insertSortedUnique(base: number[], extras: number[], tol = 0.5): number[] {
  const merged = [...base];
  for (const e of extras) {
    if (!Number.isFinite(e)) continue;
    merged.push(round(e));
  }
  merged.sort((a, b) => a - b);
  const out: number[] = [];
  for (const v of merged) {
    if (out.length === 0 || v - out[out.length - 1] > tol) {
      out.push(v);
    }
  }
  return out;
}

/**
 * Merge exact port/stub coordinates into a structural grid so A*'s start and
 * goal indices always land on the true port axis (<= EPS) instead of snapping
 * onto a nearby structural grid line and creating a synthetic stub micro-jog.
 */
function insertExactPortCoords(base: number[], exactCoords: number[]): number[] {
  const merged = [...base];
  for (const e of exactCoords) {
    if (!Number.isFinite(e)) continue;
    merged.push(round(e));
  }
  merged.sort((a, b) => a - b);
  const out: number[] = [];
  for (const v of merged) {
    if (out.length === 0 || v - out[out.length - 1] > EPS) {
      out.push(v);
    }
  }
  return out;
}

function findClosestIndex(sorted: number[], target: number): number {
  let lo = 0;
  let hi = sorted.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(sorted[lo - 1] - target) < Math.abs(sorted[lo] - target)) {
    return lo - 1;
  }
  return lo;
}

/** Build shared structural corridor coordinates from node rectangles. */
function buildStructuralGrid(rects: Rect[]): { baseXs: number[]; baseYs: number[] } {
  if (rects.length === 0) return { baseXs: [0], baseYs: [0] };

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  const rawXs: number[] = [];
  const rawYs: number[] = [];
  const edgeXs: number[] = [];
  const edgeYs: number[] = [];

  for (const r of rects) {
    minX = Math.min(minX, r.left);
    maxX = Math.max(maxX, r.right);
    minY = Math.min(minY, r.top);
    maxY = Math.max(maxY, r.bottom);

    edgeXs.push(r.left, r.right);
    edgeYs.push(r.top, r.bottom);

    rawXs.push(r.left - NODE_CLEARANCE, r.right + NODE_CLEARANCE);
    rawYs.push(r.top - NODE_CLEARANCE, r.bottom + NODE_CLEARANCE);
  }

  rawXs.push(minX - OUTER_MARGIN, maxX + OUTER_MARGIN);
  rawYs.push(minY - OUTER_MARGIN, maxY + OUTER_MARGIN);

  // Add midpoints of every open gap between consecutive node borders
  const sortedEdgeX = dedupSorted(edgeXs, 1.0);
  for (let i = 1; i < sortedEdgeX.length; i++) {
    const gap = sortedEdgeX[i] - sortedEdgeX[i - 1];
    if (gap > 4) {
      rawXs.push((sortedEdgeX[i - 1] + sortedEdgeX[i]) * 0.5);
    }
  }
  const sortedEdgeY = dedupSorted(edgeYs, 1.0);
  for (let i = 1; i < sortedEdgeY.length; i++) {
    const gap = sortedEdgeY[i] - sortedEdgeY[i - 1];
    if (gap > 4) {
      rawYs.push((sortedEdgeY[i - 1] + sortedEdgeY[i]) * 0.5);
    }
  }

  return {
    baseXs: dedupSorted(rawXs, 3.0),
    baseYs: dedupSorted(rawYs, 3.0),
  };
}

/** Track soft corridor usage and previously routed segments for congestion/crossing-aware Stage 1. */
interface Stage1State {
  hSegs: Array<{ y: number; lo: number; hi: number; edgeId: string; fixed: boolean }>;
  vSegs: Array<{ x: number; lo: number; hi: number; edgeId: string; fixed: boolean }>;
}

/** Count corridor congestion + perpendicular crossings for an axis-aligned candidate step. */
function stepInteractionPenalty(
  a: Point2D,
  b: Point2D,
  state: Stage1State,
  rects: Rect[],
  crossingPenalty = CROSSING_PENALTY,
): number {
  let penalty = 0;
  const proxHorizon = PREFERRED_TRACK_GAP * 2;
  if (Math.abs(a.y - b.y) <= EPS) {
    const y = (a.y + b.y) * 0.5;
    const lo = Math.min(a.x, b.x);
    const hi = Math.max(a.x, b.x);
    const segLen = hi - lo;
    let parallelWeight = 0;
    for (const hs of state.hSegs) {
      if (Math.min(hs.hi, hi) + ENDPOINT_PAD <= Math.max(hs.lo, lo) - ENDPOINT_PAD) continue;
      const d = Math.abs(hs.y - y);
      if (hs.fixed) {
        penalty += fixedWireProximityCost(d, FIXED_OVERLAP_PENALTY);
      }
      if (d < proxHorizon) {
        parallelWeight += 1 - d / proxHorizon;
      }
    }
    let topBound = -Infinity;
    let botBound = Infinity;
    for (const r of rects) {
      if (r.right + MIN_NODE_CLEARANCE > lo && r.left - MIN_NODE_CLEARANCE < hi) {
        if (r.bottom <= y + EPS && r.bottom > topBound) topBound = r.bottom;
        if (r.top >= y - EPS && r.top < botBound) botBound = r.top;
      }
    }
    const isOuter = !Number.isFinite(topBound) || !Number.isFinite(botBound);
    if (isOuter && segLen > EPS) {
      penalty += smoothstep(0, 80, segLen) * (segLen * 0.55 + 140);
    }
    if (parallelWeight > 0) {
      const avail = isOuter ? 260 : Math.max(0, botBound - topBound - 2 * MIN_NODE_CLEARANCE);
      const needed = (parallelWeight + 1) * MIN_TRACK_GAP;
      penalty += parallelWeight * segLen * CONGESTION_DENSITY;
      const util = avail > 1 ? needed / avail : needed > 0 ? 2 : 0;
      if (util > 0.65) {
        const excess = (util - 0.65) / 0.5;
        penalty += OVERFLOW_PENALTY * excess * excess;
        if (util > 1.0) {
          const over = util - 1.0;
          penalty += BEND_PENALTY * 5 * (1 + over * 3);
        }
      }
    }
    for (const vs of state.vSegs) {
      if (vs.x > lo + EPS && vs.x < hi - EPS && y > vs.lo + EPS && y < vs.hi - EPS) {
        penalty += crossingPenalty;
        if (vs.fixed && Math.min(y - vs.lo, vs.hi - y) < 14) {
          penalty += crossingPenalty * 1.5;
        }
      }
    }
  } else {
    const x = (a.x + b.x) * 0.5;
    const lo = Math.min(a.y, b.y);
    const hi = Math.max(a.y, b.y);
    const segLen = hi - lo;
    let parallelWeight = 0;
    for (const vs of state.vSegs) {
      if (Math.min(vs.hi, hi) + ENDPOINT_PAD <= Math.max(vs.lo, lo) - ENDPOINT_PAD) continue;
      const d = Math.abs(vs.x - x);
      if (vs.fixed) {
        penalty += fixedWireProximityCost(d, FIXED_OVERLAP_PENALTY);
      }
      if (d < proxHorizon) {
        parallelWeight += 1 - d / proxHorizon;
      }
    }
    let leftBound = -Infinity;
    let rightBound = Infinity;
    for (const r of rects) {
      if (r.bottom + MIN_NODE_CLEARANCE > lo && r.top - MIN_NODE_CLEARANCE < hi) {
        if (r.right <= x + EPS && r.right > leftBound) leftBound = r.right;
        if (r.left >= x - EPS && r.left < rightBound) rightBound = r.left;
      }
    }
    const isOuter = !Number.isFinite(leftBound) || !Number.isFinite(rightBound);
    if (isOuter && segLen > EPS) {
      penalty += smoothstep(0, 80, segLen) * (segLen * 0.55 + 140);
    }
    if (parallelWeight > 0) {
      const avail = isOuter ? 260 : Math.max(0, rightBound - leftBound - 2 * MIN_NODE_CLEARANCE);
      const needed = (parallelWeight + 1) * MIN_TRACK_GAP;
      penalty += parallelWeight * segLen * CONGESTION_DENSITY;
      const util = avail > 1 ? needed / avail : needed > 0 ? 2 : 0;
      if (util > 0.65) {
        const excess = (util - 0.65) / 0.5;
        penalty += OVERFLOW_PENALTY * excess * excess;
        if (util > 1.0) {
          const over = util - 1.0;
          penalty += BEND_PENALTY * 5 * (1 + over * 3);
        }
      }
    }
    for (const hs of state.hSegs) {
      if (hs.y > lo + EPS && hs.y < hi - EPS && x > hs.lo + EPS && x < hs.hi - EPS) {
        penalty += crossingPenalty;
        if (hs.fixed && Math.min(x - hs.lo, hs.hi - x) < 14) {
          penalty += crossingPenalty * 1.5;
        }
      }
    }
  }
  return penalty;
}

/** Min-heap for fast directional A*. */
class MinHeap {
  private keys: number[] = [];
  private vals: number[] = [];

  get size(): number {
    return this.keys.length;
  }

  push(key: number, val: number): void {
    let i = this.keys.length;
    this.keys.push(key);
    this.vals.push(val);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.keys[p] <= this.keys[i]) break;
      const tk = this.keys[p];
      this.keys[p] = this.keys[i];
      this.keys[i] = tk;
      const tv = this.vals[p];
      this.vals[p] = this.vals[i];
      this.vals[i] = tv;
      i = p;
    }
  }

  pop(): number {
    const top = this.vals[0];
    const lastK = this.keys.pop()!;
    const lastV = this.vals.pop()!;
    if (this.keys.length > 0) {
      this.keys[0] = lastK;
      this.vals[0] = lastV;
      let i = 0;
      const n = this.keys.length;
      while (true) {
        let best = i;
        const l = i * 2 + 1;
        const r = l + 1;
        if (l < n && this.keys[l] < this.keys[best]) best = l;
        if (r < n && this.keys[r] < this.keys[best]) best = r;
        if (best === i) break;
        const tk = this.keys[i];
        this.keys[i] = this.keys[best];
        this.keys[best] = tk;
        const tv = this.vals[i];
        this.vals[i] = this.vals[best];
        this.vals[best] = tv;
        i = best;
      }
    }
    return top;
  }
}

/**
 * Compute an unobstructed stub distance along `outwardDir` from `port`
 * so the stub exits cleanly without stabbing into a tightly adjacent node.
 */
function safeStubLength(
  port: Point2D,
  dir: Dir,
  desired: number,
  ownNodeId: string,
  rects: Rect[],
): number {
  const dx = DIR_DX[dir];
  const dy = DIR_DY[dir];
  let limit = desired;
  for (const r of rects) {
    if (r.id === ownNodeId) continue;
    if (dx !== 0) {
      if (port.y > r.top - MIN_NODE_CLEARANCE && port.y < r.bottom + MIN_NODE_CLEARANCE) {
        const distToFace = dx > 0 ? r.left - port.x : port.x - r.right;
        if (distToFace > 0 && distToFace < limit + MIN_NODE_CLEARANCE + 2) {
          limit = Math.min(limit, Math.max(4, distToFace - MIN_NODE_CLEARANCE));
        }
      }
    } else {
      if (port.x > r.left - MIN_NODE_CLEARANCE && port.x < r.right + MIN_NODE_CLEARANCE) {
        const distToFace = dy > 0 ? r.top - port.y : port.y - r.bottom;
        if (distToFace > 0 && distToFace < limit + MIN_NODE_CLEARANCE + 2) {
          limit = Math.min(limit, Math.max(4, distToFace - MIN_NODE_CLEARANCE));
        }
      }
    }
  }
  return round(limit);
}

interface BlockedWires {
  hSegs: Array<{ y: number; lo: number; hi: number }>;
  vSegs: Array<{ x: number; lo: number; hi: number }>;
  pad: number;
}

/** Directional A* on the augmented structural corridor grid for one edge. */
function routeWithAStar(
  edge: RoutedEdge,
  rects: Rect[],
  baseXs: number[],
  baseYs: number[],
  stage1State: Stage1State,
  margin: number,
  crossingPenalty = CROSSING_PENALTY,
  blockedWires?: BlockedWires,
): AxisPath | null {
  const start = edge.sourcePort.point;
  const end = edge.targetPort.point;
  const srcDir = normalToDir(edge.sourcePort.outwardNormal);
  const tgtOutDir = normalToDir(edge.targetPort.outwardNormal);
  const goalInDir = oppositeDir(tgtOutDir);

  const stubSLen = safeStubLength(start, srcDir, MIN_STUB_SRC, edge.sourceId, rects);
  const stubTLen = safeStubLength(end, tgtOutDir, MIN_STUB_TGT, edge.targetId, rects);

  const stubStart: Point2D = {
    x: round(start.x + DIR_DX[srcDir] * stubSLen),
    y: round(start.y + DIR_DY[srcDir] * stubSLen),
  };
  const stubEnd: Point2D = {
    x: round(end.x + DIR_DX[tgtOutDir] * stubTLen),
    y: round(end.y + DIR_DY[tgtOutDir] * stubTLen),
  };

  // Make sure the stub start/end aren't inside an unrelated node interior
  if (
    !segmentClearOfNodes(start, stubStart, rects, Math.min(margin, 1), edge.sourceId, edge.targetId) ||
    !segmentClearOfNodes(stubEnd, end, rects, Math.min(margin, 1), edge.sourceId, edge.targetId)
  ) {
    // Still allow at margin=0 fallback below
    if (margin > 1) return null;
  }

  const xs = insertExactPortCoords(baseXs, [start.x, stubStart.x, stubEnd.x, end.x]);
  const ys = insertExactPortCoords(baseYs, [start.y, stubStart.y, stubEnd.y, end.y]);
  const W = xs.length;
  const H = ys.length;

  const sIx = findClosestIndex(xs, stubStart.x);
  const sIy = findClosestIndex(ys, stubStart.y);
  const eIx = findClosestIndex(xs, stubEnd.x);
  const eIy = findClosestIndex(ys, stubEnd.y);

  // Precompute blocked grid edges for horizontal (ix -> ix+1 at iy) and vertical (iy -> iy+1 at ix).
  // Bit 1 = blocked by node obstacle; Bit 2 = blocked by collinear existing wire (never unblocked at stubs).
  const hBlocked = new Uint8Array(H * Math.max(1, W - 1));
  const vBlocked = new Uint8Array(Math.max(1, H - 1) * W);

  // For each rect, mark all intersecting grid segments blocked (bit 1)
  for (const r of rects) {
    const l = r.left - margin;
    const ri = r.right + margin;
    const t = r.top - margin;
    const b = r.bottom + margin;

    // Horizontal segments: y strictly in (t, b), [x0, x1] overlaps (l, ri)
    for (let iy = 0; iy < H; iy++) {
      const y = ys[iy];
      if (y <= t + EPS || y >= b - EPS) continue;
      const rowOff = iy * (W - 1);
      for (let ix = 0; ix < W - 1; ix++) {
        if (xs[ix + 1] > l + EPS && xs[ix] < ri - EPS) {
          hBlocked[rowOff + ix] |= 1;
        }
      }
    }
    // Vertical segments: x strictly in (l, ri), [y0, y1] overlaps (t, b)
    for (let ix = 0; ix < W; ix++) {
      const x = xs[ix];
      if (x <= l + EPS || x >= ri - EPS) continue;
      for (let iy = 0; iy < H - 1; iy++) {
        if (ys[iy + 1] > t + EPS && ys[iy] < b - EPS) {
          vBlocked[iy * W + ix] |= 1;
        }
      }
    }
  }

  // Optionally mark grid edges that run collinearly within `blockedWires.pad` of existing wires (bit 2)
  if (blockedWires && blockedWires.pad > 0) {
    const pad = blockedWires.pad;
    for (const hs of blockedWires.hSegs) {
      for (let iy = 0; iy < H; iy++) {
        if (Math.abs(ys[iy] - hs.y) >= pad) continue;
        const rowOff = iy * (W - 1);
        for (let ix = 0; ix < W - 1; ix++) {
          if (xs[ix + 1] > hs.lo + 0.5 && xs[ix] < hs.hi - 0.5) {
            hBlocked[rowOff + ix] |= 2;
          }
        }
      }
    }
    for (const vs of blockedWires.vSegs) {
      for (let ix = 0; ix < W; ix++) {
        if (Math.abs(xs[ix] - vs.x) >= pad) continue;
        for (let iy = 0; iy < H - 1; iy++) {
          if (ys[iy + 1] > vs.lo + 0.5 && ys[iy] < vs.hi - 0.5) {
            vBlocked[iy * W + ix] |= 2;
          }
        }
      }
    }
  }

  // Unblock the direct step leaving source stub or entering target stub if margin clipped its own node
  // (The actual [start -> stubStart] and [stubEnd -> end] segments are prepended/appended outside A*,
  // and stubStart / stubEnd sit at distance >= stubLen outside own node; if margin > stubLen, allow
  // stepping outward from stubStart / inward to stubEnd as long as it doesn't enter own node interior.)
  const numStates = W * H * 4;
  const gScore = new Float64Array(numStates);
  gScore.fill(Infinity);
  const parentState = new Int32Array(numStates);
  parentState.fill(-1);
  const closed = new Uint8Array(numStates);

  const encode = (ix: number, iy: number, d: Dir) => ((iy * W + ix) << 2) | d;

  const heuristic = (ix: number, iy: number, d: Dir): number => {
    const dx = xs[eIx] - xs[ix];
    const dy = ys[eIy] - ys[iy];
    const manhattan = Math.abs(dx) + Math.abs(dy);
    let minBends = 0;
    if (d === 0) {
      if (dx < -EPS) minBends = 2;
      else if (Math.abs(dy) > EPS) minBends = 1;
    } else if (d === 1) {
      if (dx > EPS) minBends = 2;
      else if (Math.abs(dy) > EPS) minBends = 1;
    } else if (d === 2) {
      if (dy < -EPS) minBends = 2;
      else if (Math.abs(dx) > EPS) minBends = 1;
    } else {
      if (dy > EPS) minBends = 2;
      else if (Math.abs(dx) > EPS) minBends = 1;
    }
    return manhattan + minBends * BEND_PENALTY;
  };

  const heap = new MinHeap();
  const startState = encode(sIx, sIy, srcDir);
  gScore[startState] = 0;
  heap.push(heuristic(sIx, sIy, srcDir), startState);

  // Rule: a turn followed by a turn of the opposite direction (e.g. Right -> Up -> Right)
  // incurs a smoothly tapered penalty that peaks for tiny jitters and decays gradually to 0.
  const oppositeTurnJitterPenalty = (curState: number, curDir: Dir, nextDir: Dir): number => {
    if (nextDir === curDir) return 0;
    let runLen = 0;
    let s = curState;
    let prevDir: Dir = curDir;
    while (true) {
      const ps = parentState[s];
      if (ps < 0) {
        return 0;
      }
      const cCell = s >> 2;
      const pCell = ps >> 2;
      runLen +=
        Math.abs(xs[cCell % W] - xs[pCell % W]) +
        Math.abs(ys[(cCell / W) | 0] - ys[(pCell / W) | 0]);
      prevDir = (ps & 3) as Dir;
      if (prevDir !== curDir) break;
      if (runLen >= OPPOSITE_TURN_TAPER_HORIZON) return 0;
      s = ps;
    }
    return prevDir === nextDir ? oppositeTurnJitterCost(runLen) : 0;
  };

  let bestGoalState = -1;
  let bestGoalCost = Infinity;

  while (heap.size > 0) {
    const state = heap.pop();
    if (closed[state]) continue;
    closed[state] = 1;

    const g = gScore[state];
    if (g >= bestGoalCost) break;

    const d = (state & 3) as Dir;
    const cell = state >> 2;
    const ix = cell % W;
    const iy = (cell / W) | 0;

    if (ix === eIx && iy === eIy) {
      // Pay final turn penalty if not already aligned with goalInDir (and forbid 180° reversal into target)
      if (d !== tgtOutDir) {
        const finishJitter = oppositeTurnJitterPenalty(state, d, goalInDir);
        const finishCost = g + (d === goalInDir ? 0 : BEND_PENALTY) + finishJitter;
        if (finishCost < bestGoalCost) {
          bestGoalCost = finishCost;
          bestGoalState = state;
        }
      }
      continue;
    }

    for (let nd = 0; nd < 4; nd++) {
      // Never allow 180° reversal
      if (nd === oppositeDir(d)) continue;
      const nix = ix + DIR_DX[nd];
      const niy = iy + DIR_DY[nd];
      if (nix < 0 || nix >= W || niy < 0 || niy >= H) continue;

      // Hard invariant: a line may NEVER cross or revisit itself!
      const targetCell = niy * W + nix;
      let revisitsSelf = false;
      for (let anc = state; anc >= 0; anc = parentState[anc]) {
        if ((anc >> 2) === targetCell) {
          revisitsSelf = true;
          break;
        }
      }
      if (revisitsSelf) continue;

      let blockMask = 0;
      if (nd === 0) blockMask = hBlocked[iy * (W - 1) + ix];
      else if (nd === 1) blockMask = hBlocked[iy * (W - 1) + nix];
      else if (nd === 2) blockMask = vBlocked[iy * W + ix];
      else blockMask = vBlocked[niy * W + ix];

      let blocked = blockMask !== 0;
      if (blocked && (blockMask & 2) === 0) {
        // Allow stepping away from stubStart (or into stubEnd) if the only blocker was
        // the edge's own source/target node inflated beyond stubLen
        const touchingStart = ix === sIx && iy === sIy;
        const touchingEnd = nix === eIx && niy === eIy;
        if (
          (touchingStart || touchingEnd) &&
          segmentClearOfNodes(
            { x: xs[ix], y: ys[iy] },
            { x: xs[nix], y: ys[niy] },
            rects,
            margin,
            touchingStart ? edge.sourceId : undefined,
            touchingEnd ? edge.targetId : undefined,
          )
        ) {
          blocked = false;
        }
      }
      if (blocked) continue;

      const stepDist = Math.abs(xs[nix] - xs[ix]) + Math.abs(ys[niy] - ys[iy]);
      const turnCost = nd === d ? 0 : BEND_PENALTY + oppositeTurnJitterPenalty(state, d, nd as Dir);
      const interCost = stepInteractionPenalty(
        { x: xs[ix], y: ys[iy] },
        { x: xs[nix], y: ys[niy] },
        stage1State,
        rects,
        crossingPenalty,
      );
      const ng = g + stepDist + turnCost + interCost;
      const nState = encode(nix, niy, nd as Dir);
      if (ng < gScore[nState]) {
        gScore[nState] = ng;
        parentState[nState] = state;
        heap.push(ng + heuristic(nix, niy, nd as Dir), nState);
      }
    }
  }

  if (bestGoalState < 0) return null;

  // Reconstruct path
  const rev: Point2D[] = [];
  let cur = bestGoalState;
  while (cur >= 0) {
    const cell = cur >> 2;
    const ix = cell % W;
    const iy = (cell / W) | 0;
    rev.push({ x: xs[ix], y: ys[iy] });
    cur = parentState[cur];
  }
  rev.reverse();

  // Stitch exact port endpoints onto the stub endpoints and guarantee zero self-intersections
  const full: Point2D[] = [start, stubStart, ...rev, stubEnd, end];
  const simp = simplifyPath(full);
  return pathHasSelfIntersection(simp) ? removeSelfIntersections(simp) : simp;
}

/** Try fast, ultra-clean 0-bend straight or 1-bend L-shape route. */
function tryDirect01Bend(
  edge: RoutedEdge,
  rects: Rect[],
  margin: number,
): AxisPath | null {
  const start = edge.sourcePort.point;
  const end = edge.targetPort.point;
  const srcDir = normalToDir(edge.sourcePort.outwardNormal);
  const tgtOutDir = normalToDir(edge.targetPort.outwardNormal);
  const goalInDir = oppositeDir(tgtOutDir);

  // 0-bend straight line
  if (srcDir === goalInDir) {
    if (isHorizDir(srcDir) && Math.abs(start.y - end.y) <= EPS) {
      if ((end.x - start.x) * DIR_DX[srcDir] > EPS) {
        const cand = simplifyPath([start, end]);
        if (pathClearOfNodes(cand, edge, rects, margin)) return cand;
      }
    } else if (!isHorizDir(srcDir) && Math.abs(start.x - end.x) <= EPS) {
      if ((end.y - start.y) * DIR_DY[srcDir] > EPS) {
        const cand = simplifyPath([start, end]);
        if (pathClearOfNodes(cand, edge, rects, margin)) return cand;
      }
    }
  }

  // 1-bend L-shape (perpendicular ports facing their intersection corner)
  if (isHorizDir(srcDir) !== isHorizDir(tgtOutDir)) {
    const corner: Point2D = isHorizDir(srcDir)
      ? { x: end.x, y: start.y }
      : { x: start.x, y: end.y };

    const d1x = corner.x - start.x;
    const d1y = corner.y - start.y;
    const d2x = end.x - corner.x;
    const d2y = end.y - corner.y;

    const len1 = d1x * DIR_DX[srcDir] + d1y * DIR_DY[srcDir];
    const len2 = d2x * DIR_DX[goalInDir] + d2y * DIR_DY[goalInDir];

    if (len1 >= MIN_STUB_SRC && len2 >= MIN_STUB_TGT) {
      const cand = simplifyPath([start, corner, end]);
      if (pathClearOfNodes(cand, edge, rects, margin)) {
        return cand;
      }
    }
  }

  return null;
}

/** Try a 2-bend U-shape for same-facing ports (N<->N, S<->S, E<->E, W<->W) at coordinate `coord`. */
function buildUCandidate(edge: RoutedEdge, coord: number): AxisPath | null {
  const start = edge.sourcePort.point;
  const end = edge.targetPort.point;
  const srcDir = normalToDir(edge.sourcePort.outwardNormal);
  const tgtOutDir = normalToDir(edge.targetPort.outwardNormal);
  if (srcDir !== tgtOutDir) return null;

  if (isHorizDir(srcDir)) {
    const s1 = (coord - start.x) * DIR_DX[srcDir];
    const s2 = (coord - end.x) * DIR_DX[srcDir];
    if (s1 < MIN_STUB_SRC || s2 < MIN_STUB_TGT) return null;
    return simplifyPath([start, { x: coord, y: start.y }, { x: coord, y: end.y }, end]);
  } else {
    const s1 = (coord - start.y) * DIR_DY[srcDir];
    const s2 = (coord - end.y) * DIR_DY[srcDir];
    if (s1 < MIN_STUB_SRC || s2 < MIN_STUB_TGT) return null;
    return simplifyPath([start, { x: start.x, y: coord }, { x: end.x, y: coord }, end]);
  }
}

/** Try a 2-bend Z-shape at a specific corridor coordinate `coord`. */
function buildZCandidate(edge: RoutedEdge, coord: number): AxisPath | null {
  const start = edge.sourcePort.point;
  const end = edge.targetPort.point;
  const srcDir = normalToDir(edge.sourcePort.outwardNormal);
  const tgtOutDir = normalToDir(edge.targetPort.outwardNormal);
  if (srcDir !== oppositeDir(tgtOutDir)) return null;

  if (isHorizDir(srcDir)) {
    const s1 = (coord - start.x) * DIR_DX[srcDir];
    const s2 = (end.x - coord) * DIR_DX[srcDir];
    if (s1 < MIN_STUB_SRC || s2 < MIN_STUB_TGT) return null;
    return simplifyPath([start, { x: coord, y: start.y }, { x: coord, y: end.y }, end]);
  } else {
    const s1 = (coord - start.y) * DIR_DY[srcDir];
    const s2 = (end.y - coord) * DIR_DY[srcDir];
    if (s1 < MIN_STUB_SRC || s2 < MIN_STUB_TGT) return null;
    return simplifyPath([start, { x: start.x, y: coord }, { x: end.x, y: coord }, end]);
  }
}

/** Record an edge's routed segments into Stage1State for downstream congestion/crossing awareness. */
function recordStage1Path(edgeId: string, path: AxisPath, state: Stage1State): void {
  const m = path.length - 1;
  for (let i = 0; i < m; i++) {
    const a = path[i];
    const b = path[i + 1];
    const fixed = i === 0 || i === m - 1;
    if (Math.abs(a.y - b.y) <= EPS) {
      state.hSegs.push({
        y: (a.y + b.y) * 0.5,
        lo: Math.min(a.x, b.x),
        hi: Math.max(a.x, b.x),
        edgeId,
        fixed,
      });
    } else if (Math.abs(a.x - b.x) <= EPS) {
      state.vSegs.push({
        x: (a.x + b.x) * 0.5,
        lo: Math.min(a.y, b.y),
        hi: Math.max(a.y, b.y),
        edgeId,
        fixed,
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Stage 2: Global Channel Track Assignment, VCG Ordering & Segment Nudging
// ---------------------------------------------------------------------------

interface PolySeg {
  edgeIdx: number;
  edgeId: string;
  bundleKey: string;
  segIdx: number; // index of segment [pts[segIdx], pts[segIdx+1]]
  orient: Orient;
  fixed: boolean; // port-attached (first or last segment)
  coord: number; // y if H, x if V
  idealCoord: number;
  lo: number; // min x if H, min y if V
  hi: number; // max x if H, max y if V
  /** Direction (-1 or +1) of attached perpendicular segment at `lo` end (movable only). */
  dirLo: -1 | 1;
  /** Direction (-1 or +1) of attached perpendicular segment at `hi` end (movable only). */
  dirHi: -1 | 1;
  /** Whether the attached perpendicular segment at `lo` / `hi` is a fixed port-attached segment. */
  fixedLo: boolean;
  fixedHi: boolean;
  minCoord: number;
  maxCoord: number;
  strokeWidth: number;
}

function pairBundleKey(e: RoutedEdge): string {
  return e.sourceId < e.targetId
    ? `${e.sourceId}\0${e.targetId}`
    : `${e.targetId}\0${e.sourceId}`;
}

function paddedIntervalsOverlap(
  aLo: number,
  aHi: number,
  bLo: number,
  bHi: number,
  pad = ENDPOINT_PAD,
): boolean {
  return Math.min(aHi, bHi) + pad > Math.max(aLo, bLo) - pad;
}

function requiredGap(wA: number, wB: number, preferred = false): number {
  const h2 = 3 * Math.max(wA, wB) + (wA + wB) * 0.5 + 1.5;
  return preferred ? Math.max(PREFERRED_TRACK_GAP, h2) : Math.max(MIN_TRACK_GAP, h2);
}

/** Strict H2 threshold below which two fixed port-attached segments genuinely collide. */
function fixedCollisionThreshold(wA: number, wB: number): number {
  return 3 * Math.max(wA, wB) + (wA + wB) * 0.5;
}

// ---------------------------------------------------------------------------
// Stage 0: Orthogonal Port Alignment (eliminates tiny unnecessary Z-bends)
// ---------------------------------------------------------------------------

/**
 * Exact O(k) bounded monotone weighted least-squares (Pool Adjacent Violators
 * with consecutive spacing offsets and per-port box bounds):
 *   minimize  sum_i weights[i] * (pos[i] - targets[i])^2
 *   s.t.      loCaps[i] <= pos[i] <= hiCaps[i],
 *             pos[i] - pos[i-1] >= seps[i].
 */
function solveBoundedMonotonePAV(
  targets: number[],
  weights: number[],
  seps: number[],
  loCaps: number[],
  hiCaps: number[],
): number[] | null {
  const k = targets.length;
  if (k === 0) return [];

  const off = new Float64Array(k);
  off[0] = 0;
  for (let i = 1; i < k; i++) {
    off[i] = off[i - 1] + seps[i];
  }

  // Convert per-port bounds to monotone bounds on z[i] = pos[i] - off[i]
  const zMin = new Float64Array(k);
  const zMax = new Float64Array(k);
  for (let i = 0; i < k; i++) {
    zMin[i] = loCaps[i] - off[i];
    zMax[i] = hiCaps[i] - off[i];
  }
  for (let i = 1; i < k; i++) {
    if (zMin[i - 1] > zMin[i]) zMin[i] = zMin[i - 1];
  }
  for (let i = k - 2; i >= 0; i--) {
    if (zMax[i + 1] < zMax[i]) zMax[i] = zMax[i + 1];
  }
  for (let i = 0; i < k; i++) {
    if (zMin[i] > zMax[i] + EPS) return null;
  }

  interface Block {
    start: number;
    end: number;
    sumW: number;
    sumWU: number;
    val: number;
  }

  const clampBlock = (v: number, start: number, end: number) =>
    Math.max(zMin[end], Math.min(zMax[start], v));
  const stack: Block[] = [];

  for (let i = 0; i < k; i++) {
    const w = Math.max(1e-6, weights[i]);
    const u = targets[i] - off[i];
    stack.push({
      start: i,
      end: i,
      sumW: w,
      sumWU: w * u,
      val: clampBlock(u, i, i),
    });
    while (stack.length >= 2 && stack[stack.length - 2].val > stack[stack.length - 1].val) {
      const top = stack.pop()!;
      const prev = stack[stack.length - 1];
      prev.end = top.end;
      prev.sumW += top.sumW;
      prev.sumWU += top.sumWU;
      prev.val = clampBlock(prev.sumWU / prev.sumW, prev.start, prev.end);
    }
  }

  const out = new Array<number>(k);
  for (const blk of stack) {
    for (let i = blk.start; i <= blk.end; i++) {
      out[i] = round(blk.val + off[i]);
    }
  }
  return out;
}

/**
 * Exact corner pad for sharp 90° rectangle nodes: keeps arrowheads cleanly inside
 * sharp corners (>= 6px) and guarantees H2 diagonal port separation whenever an
 * adjacent side meeting that corner also carries ports.
 */
function sharpCornerPad(
  port: PortAssignment,
  strokeW: number,
  adjPort: PortAssignment | undefined,
  adjStrokeW: number,
  sideLen: number,
): number {
  const visual = Math.max(6.0, port.paintedHalfWidth + 2.0);
  let need = visual;
  if (adjPort) {
    const h2Req =
      3 * Math.max(strokeW, adjStrokeW) +
      port.paintedHalfWidth +
      adjPort.paintedHalfWidth +
      1.0;
    need = Math.max(need, Math.ceil((h2Req / Math.SQRT2) * 10) / 10);
  }
  return round(Math.min(need, sideLen * 0.25));
}

/**
 * Align and de-interleave facing opposite-side ports (N<->S and E<->W):
 *  1. Groups ports on each side into contiguous non-interleaved bundles and
 *     orders opposite-facing bundles monotonically by their target coordinate
 *     (eliminating avoidable cross-bundle crossings like interleaved rays).
 *  2. Adds obstacle-shadow bounds so ports whose target lies past an
 *     intermediate obstacle shift cleanly out of the obstacle's shadow instead
 *     of forcing 4-bend detours.
 *  3. Snaps directly facing unobstructed ports to exact 0-bend straight lines
 *     using bounded monotone PAV, preserving H2 port spacing and cyclic order.
 * Returns cloned nodes & edges without mutating the input LayoutResult.
 */
function alignOrthogonalPorts(
  nodes: PlacedNode[],
  edges: RoutedEdge[],
  rects: Rect[],
  options: { preserveBundleOrder?: boolean } = {},
): { nodes: PlacedNode[]; edges: RoutedEdge[] } {
  // Deep-clone only port objects so the smooth LayoutResult is never mutated
  const clonedNodes: PlacedNode[] = nodes.map((n) => ({
    ...n,
    ports: n.ports.map((p) => ({ ...p, point: { ...p.point } })),
  }));
  const nodeById = new Map<string, PlacedNode>();
  for (const n of clonedNodes) nodeById.set(n.id, n);

  // Map port lookup by (edgeId, end)
  const portByKey = new Map<string, PortAssignment>();
  for (const n of clonedNodes) {
    for (const p of n.ports) {
      portByKey.set(`${p.edgeId}\0${p.end}`, p);
    }
  }

  const clonedEdges: RoutedEdge[] = edges.map((e) => {
    const sp = portByKey.get(`${e.id}\0source`) ?? { ...e.sourcePort, point: { ...e.sourcePort.point } };
    const tp = portByKey.get(`${e.id}\0target`) ?? { ...e.targetPort, point: { ...e.targetPort.point } };
    return { ...e, sourcePort: sp, targetPort: tp };
  });

  const edgeById = new Map<string, RoutedEdge>();
  for (const e of clonedEdges) edgeById.set(e.id, e);

  // Stage -1: Rescue misplaced multi-edge (or backwards) bundles whose ports sit on
  // non-facing or backwards sides (e.g. inherited from a diagonal RAC staircase or
  // smooth crossing dummies after nodes are moved) so directly facing boxes connect
  // straight across their shared gap instead of looping around the outer perimeter.
  const skipSideReassign = Boolean(options.preserveBundleOrder);
  const pairEdgesMap = new Map<string, RoutedEdge[]>();
  for (const e of clonedEdges) {
    if (skipSideReassign) break;
    if (e.sourceId === e.targetId) continue;
    const pk = e.sourceId < e.targetId ? `${e.sourceId}\0${e.targetId}` : `${e.targetId}\0${e.sourceId}`;
    let arr = pairEdgesMap.get(pk);
    if (!arr) {
      arr = [];
      pairEdgesMap.set(pk, arr);
    }
    arr.push(e);
  }
  const sideNormalsInit: Record<Side, Point2D> = {
    N: { x: 0, y: -1 },
    S: { x: 0, y: 1 },
    E: { x: 1, y: 0 },
    W: { x: -1, y: 0 },
  };
  const modifiedNodeSides = new Set<string>();
  for (const [, bundle] of pairEdgesMap) {
    if (bundle.length < 2) continue;
    const rep = bundle[0];
    const srcNode = nodeById.get(rep.sourceId);
    const tgtNode = nodeById.get(rep.targetId);
    if (!srcNode || !tgtNode) continue;

    const dS = normalToDir(rep.sourcePort.outwardNormal);
    const dT = normalToDir(rep.targetPort.outwardNormal);
    const isOpp = dS === oppositeDir(dT);
    const fDist =
      (rep.targetPort.point.x - rep.sourcePort.point.x) * DIR_DX[dS] +
      (rep.targetPort.point.y - rep.sourcePort.point.y) * DIR_DY[dS];

    const gapX = Math.max(srcNode.x - (tgtNode.x + tgtNode.width), tgtNode.x - (srcNode.x + srcNode.width));
    const gapY = Math.max(srcNode.y - (tgtNode.y + tgtNode.height), tgtNode.y - (srcNode.y + srcNode.height));
    const ovX = Math.min(srcNode.x + srcNode.width, tgtNode.x + tgtNode.width) - Math.max(srcNode.x, tgtNode.x);
    const ovY = Math.min(srcNode.y + srcNode.height, tgtNode.y + tgtNode.height) - Math.max(srcNode.y, tgtNode.y);

    const directHoriz = gapX > 4 && ovY >= 16;
    const directVert = gapY > 4 && ovX >= 16;
    const isBackwards = isOpp && fDist <= 0;
    const isWrongNonOpp = !isOpp && (directHoriz || directVert);
    if (!isBackwards && !isWrongNonOpp) continue;

    let newSrcSide: Side;
    let newTgtSide: Side;
    if (directHoriz && (!directVert || gapX <= gapY)) {
      newSrcSide = tgtNode.cx >= srcNode.cx ? "E" : "W";
      newTgtSide = tgtNode.cx >= srcNode.cx ? "W" : "E";
    } else if (directVert) {
      newSrcSide = tgtNode.cy >= srcNode.cy ? "S" : "N";
      newTgtSide = tgtNode.cy >= srcNode.cy ? "N" : "S";
    } else if (Math.abs(tgtNode.cx - srcNode.cx) >= Math.abs(tgtNode.cy - srcNode.cy)) {
      newSrcSide = tgtNode.cx >= srcNode.cx ? "E" : "W";
      newTgtSide = tgtNode.cx >= srcNode.cx ? "W" : "E";
    } else {
      newSrcSide = tgtNode.cy >= srcNode.cy ? "S" : "N";
      newTgtSide = tgtNode.cy >= srcNode.cy ? "N" : "S";
    }

    for (const e of bundle) {
      const sameDir = e.sourceId === rep.sourceId;
      const sSide = sameDir ? newSrcSide : newTgtSide;
      const tSide = sameDir ? newTgtSide : newSrcSide;
      const eSrcNode = nodeById.get(e.sourceId)!;
      const eTgtNode = nodeById.get(e.targetId)!;
      if (e.sourcePort.side !== sSide) {
        modifiedNodeSides.add(`${e.sourceId}\0${e.sourcePort.side}`);
        modifiedNodeSides.add(`${e.sourceId}\0${sSide}`);
        e.sourcePort.side = sSide;
        e.sourcePort.outwardNormal = { ...sideNormalsInit[sSide] };
        e.sourcePort.point =
          sSide === "N"
            ? { x: eSrcNode.cx, y: eSrcNode.y }
            : sSide === "S"
              ? { x: eSrcNode.cx, y: eSrcNode.y + eSrcNode.height }
              : sSide === "W"
                ? { x: eSrcNode.x, y: eSrcNode.cy }
                : { x: eSrcNode.x + eSrcNode.width, y: eSrcNode.cy };
      }
      if (e.targetPort.side !== tSide) {
        modifiedNodeSides.add(`${e.targetId}\0${e.targetPort.side}`);
        modifiedNodeSides.add(`${e.targetId}\0${tSide}`);
        e.targetPort.side = tSide;
        e.targetPort.outwardNormal = { ...sideNormalsInit[tSide] };
        e.targetPort.point =
          tSide === "N"
            ? { x: eTgtNode.cx, y: eTgtNode.y }
            : tSide === "S"
              ? { x: eTgtNode.cx, y: eTgtNode.y + eTgtNode.height }
              : tSide === "W"
                ? { x: eTgtNode.x, y: eTgtNode.cy }
                : { x: eTgtNode.x + eTgtNode.width, y: eTgtNode.cy };
      }
    }
  }

  // Re-spread ports cleanly along any side whose port membership changed in Stage -1
  for (const key of modifiedNodeSides) {
    const [nodeId, sideStr] = key.split("\0");
    const side = sideStr as Side;
    const node = nodeById.get(nodeId);
    if (!node) continue;
    const isNS = side === "N" || side === "S";
    const sidePorts = node.ports.filter((p) => p.side === side);
    if (sidePorts.length === 0) continue;
    sidePorts.sort((a, b) => {
      const eA = edgeById.get(a.edgeId);
      const eB = edgeById.get(b.edgeId);
      const oppA = eA ? nodeById.get(a.end === "source" ? eA.targetId : eA.sourceId) : undefined;
      const oppB = eB ? nodeById.get(b.end === "source" ? eB.targetId : eB.sourceId) : undefined;
      const cA = oppA ? (isNS ? oppA.cx : oppA.cy) : 0;
      const cB = oppB ? (isNS ? oppB.cx : oppB.cy) : 0;
      return cA - cB || a.edgeId.localeCompare(b.edgeId);
    });
    const sideStart = isNS ? node.x : node.y;
    const sideLen = isNS ? node.width : node.height;
    const pad = Math.min(8, sideLen * 0.2);
    const usable = Math.max(1, sideLen - pad * 2);
    for (let i = 0; i < sidePorts.length; i++) {
      const coord =
        sidePorts.length === 1
          ? sideStart + sideLen * 0.5
          : sideStart + pad + (usable * i) / (sidePorts.length - 1);
      if (isNS) {
        sidePorts[i].point = { x: round(coord), y: side === "N" ? node.y : node.y + node.height };
        sidePorts[i].normX = Math.max(0.005, Math.min(0.995, (coord - node.x) / Math.max(1, node.width)));
        sidePorts[i].normY = side === "N" ? 0 : 1;
      } else {
        sidePorts[i].point = { x: side === "W" ? node.x : node.x + node.width, y: round(coord) };
        sidePorts[i].normX = side === "W" ? 0 : 1;
        sidePorts[i].normY = Math.max(0.005, Math.min(0.995, (coord - node.y) / Math.max(1, node.height)));
      }
    }
  }

  // Stage 0.0: Optimize single-edge orthogonal port sides so pinched, backwards
  // (facingDist <= 0), broken-perpendicular, or clean-diagonal pairs attach onto
  // faces that yield crisp 0-bend straight lines or 1-bend L-corners instead of
  // multi-bend U-loops around boxes or 4-bend S-detours.
  const pairCounts = new Map<string, number>();
  for (const e of clonedEdges) {
    if (e.sourceId === e.targetId) continue;
    const pk = e.sourceId < e.targetId ? `${e.sourceId}\0${e.targetId}` : `${e.targetId}\0${e.sourceId}`;
    pairCounts.set(pk, (pairCounts.get(pk) ?? 0) + 1);
  }
  const sideNormals: Record<Side, Point2D> = {
    N: { x: 0, y: -1 },
    S: { x: 0, y: 1 },
    E: { x: 1, y: 0 },
    W: { x: -1, y: 0 },
  };
  const ALL_SIDES: Side[] = ["N", "S", "E", "W"];
  const sideCount = (node: PlacedNode, s: Side): number =>
    node.ports.reduce((acc, p) => acc + (p.side === s ? 1 : 0), 0);

  const countChordCrossings = (
    edgeId: string,
    a: Point2D,
    b: Point2D,
    c?: Point2D,
  ): number => {
    let hits = 0;
    for (const other of clonedEdges) {
      if (other.id === edgeId || other.sourceId === other.targetId) continue;
      const oa = other.sourcePort.point;
      const ob = other.targetPort.point;
      if (segmentIntersection(a, b, oa, ob).hit) {
        hits++;
      } else if (c && segmentIntersection(b, c, oa, ob).hit) {
        hits++;
      }
    }
    return hits;
  };

  const applyPortPlacement = (
    node: PlacedNode,
    port: PortAssignment,
    side: Side,
    pt: Point2D,
  ) => {
    port.side = side;
    port.outwardNormal = { ...sideNormals[side] };
    port.point.x = round(pt.x);
    port.point.y = round(pt.y);
    port.normX =
      side === "W"
        ? 0
        : side === "E"
          ? 1
          : Math.max(0.005, Math.min(0.995, (pt.x - node.x) / Math.max(1, node.width)));
    port.normY =
      side === "N"
        ? 0
        : side === "S"
          ? 1
          : Math.max(0.005, Math.min(0.995, (pt.y - node.y) / Math.max(1, node.height)));
  };

  for (const e of clonedEdges) {
    if (skipSideReassign) break;
    if (e.sourceId === e.targetId) continue;
    const pk = e.sourceId < e.targetId ? `${e.sourceId}\0${e.targetId}` : `${e.targetId}\0${e.sourceId}`;
    if ((pairCounts.get(pk) ?? 0) !== 1) continue;

    const sp = e.sourcePort;
    const tp = e.targetPort;
    const srcNode = nodeById.get(e.sourceId);
    const tgtNode = nodeById.get(e.targetId);
    if (!srcNode || !tgtNode) continue;

    const dirS = normalToDir(sp.outwardNormal);
    const dirT = normalToDir(tp.outwardNormal);
    const isOpposite = dirS === oppositeDir(dirT);
    const isSameDir = dirS === dirT;
    const isPerp = !isOpposite && !isSameDir;

    // Check if the current ports ALREADY yield a clean 0-bend straight or 1-bend L-corner
    if (isOpposite) {
      const fDist =
        (tp.point.x - sp.point.x) * DIR_DX[dirS] +
        (tp.point.y - sp.point.y) * DIR_DY[dirS];
      const isEW = sp.side === "E" || sp.side === "W";
      const perpOff = isEW
        ? Math.abs(sp.point.y - tp.point.y)
        : Math.abs(sp.point.x - tp.point.x);
      if (
        fDist > MIN_STUB_SRC &&
        perpOff <= 0.5 &&
        segmentClearOfNodes(sp.point, tp.point, rects, MIN_NODE_CLEARANCE, e.sourceId, e.targetId) &&
        countChordCrossings(e.id, sp.point, tp.point) === 0
      ) {
        continue;
      }
    } else if (isPerp) {
      const curCorner: Point2D =
        sp.side === "N" || sp.side === "S"
          ? { x: sp.point.x, y: tp.point.y }
          : { x: tp.point.x, y: sp.point.y };
      const l1 =
        (curCorner.x - sp.point.x) * DIR_DX[dirS] +
        (curCorner.y - sp.point.y) * DIR_DY[dirS];
      const l2 =
        (curCorner.x - tp.point.x) * DIR_DX[dirT] +
        (curCorner.y - tp.point.y) * DIR_DY[dirT];
      if (
        l1 >= MIN_STUB_SRC &&
        l2 >= MIN_STUB_TGT &&
        segmentClearOfNodes(sp.point, curCorner, rects, MIN_NODE_CLEARANCE, e.sourceId, e.targetId) &&
        segmentClearOfNodes(curCorner, tp.point, rects, MIN_NODE_CLEARANCE, e.sourceId, e.targetId) &&
        countChordCrossings(e.id, sp.point, curCorner, tp.point) === 0
      ) {
        continue;
      }
    }

    const facingDist =
      (tp.point.x - sp.point.x) * DIR_DX[dirS] +
      (tp.point.y - sp.point.y) * DIR_DY[dirS];
    const isEW = sp.side === "E" || sp.side === "W";
    const gapPerp = isEW
      ? Math.max(srcNode.y - (tgtNode.y + tgtNode.height), tgtNode.y - (srcNode.y + srcNode.height))
      : Math.max(srcNode.x - (tgtNode.x + tgtNode.width), tgtNode.x - (srcNode.x + srcNode.width));

    const isBackwards = isOpposite && facingDist <= 0;
    const isPinched = isOpposite && facingDist < 2 * NODE_CLEARANCE;
    const isCleanDiagonal = isOpposite && facingDist >= 24 && gapPerp >= 24;
    if (!isPinched && !isCleanDiagonal && !isSameDir && !isPerp) continue;

    // Evaluate all candidate (sideS, sideT) pairs where each side is either its
    // current side or an empty side (never disturbing other bundles).
    const candSrcSides = ALL_SIDES.filter((s) => s === sp.side || sideCount(srcNode, s) === 0);
    const candTgtSides = ALL_SIDES.filter((s) => s === tp.side || sideCount(tgtNode, s) === 0);

    interface PortCandidate {
      sideS: Side;
      sideT: Side;
      ptS: Point2D;
      ptT: Point2D;
      score: number;
    }
    let best: PortCandidate | null = null;
    const minStub = isBackwards ? 8 : MIN_STUB_SRC;
    const pad = 6;

    const freeRange = (node: PlacedNode, port: PortAssignment, side: Side): [number, number] => {
      const isNS = side === "N" || side === "S";
      // If keeping a side that already hosts other ports, keep this port's current coordinate
      if (side === port.side && sideCount(node, side) > 1) {
        const cur = isNS ? port.point.x : port.point.y;
        return [cur, cur];
      }
      const start = isNS ? node.x : node.y;
      const len = isNS ? node.width : node.height;
      const p = Math.min(pad, len * 0.25);
      return [start + p, start + len - p];
    };

    const faceCoord = (node: PlacedNode, side: Side): number =>
      side === "N"
        ? node.y
        : side === "S"
          ? node.y + node.height
          : side === "W"
            ? node.x
            : node.x + node.width;

    for (const sS of candSrcSides) {
      const dS = normalToDir(sideNormals[sS]);
      for (const sT of candTgtSides) {
        if (sS === sp.side && sT === tp.side) continue;
        const dT = normalToDir(sideNormals[sT]);
        if (dS === dT) continue;

        const movedS = sS !== sp.side;
        const movedT = sT !== tp.side;
        const freedLoad =
          (movedS ? sideCount(srcNode, sp.side) : 0) +
          (movedT ? sideCount(tgtNode, tp.side) : 0);
        const movedCount = (movedS ? 1 : 0) + (movedT ? 1 : 0);

        if (dS === oppositeDir(dT)) {
          // 0-bend straight candidate
          const sIsNS = sS === "N" || sS === "S";
          const fS = faceCoord(srcNode, sS);
          const fT = faceCoord(tgtNode, sT);
          const distBetween = sIsNS
            ? (fT - fS) * DIR_DY[dS]
            : (fT - fS) * DIR_DX[dS];
          if (distBetween < minStub) continue;
          const [loS, hiS] = freeRange(srcNode, sp, sS);
          const [loT, hiT] = freeRange(tgtNode, tp, sT);
          const lo = Math.max(loS, loT);
          const hi = Math.min(hiS, hiT);
          if (lo > hi) continue;
          const midTarget = sIsNS ? 0.5 * (srcNode.cx + tgtNode.cx) : 0.5 * (srcNode.cy + tgtNode.cy);
          const c = Math.max(lo, Math.min(hi, midTarget));
          const ptS: Point2D = sIsNS ? { x: c, y: fS } : { x: fS, y: c };
          const ptT: Point2D = sIsNS ? { x: c, y: fT } : { x: fT, y: c };
          if (!segmentClearOfNodes(ptS, ptT, rects, MIN_NODE_CLEARANCE, e.sourceId, e.targetId)) {
            continue;
          }
          if (countChordCrossings(e.id, ptS, ptT) > 0) continue;
          const score = distBetween - freedLoad * 40 + movedCount * 10;
          if (!best || score < best.score) {
            best = { sideS: sS, sideT: sT, ptS, ptT, score };
          }
        } else {
          // 1-bend L-corner candidate (one side N/S, the other E/W)
          const srcIsNS = sS === "N" || sS === "S";
          const nsNode = srcIsNS ? srcNode : tgtNode;
          const ewNode = srcIsNS ? tgtNode : srcNode;
          const nsPort = srcIsNS ? sp : tp;
          const ewPort = srcIsNS ? tp : sp;
          const nsSide = srcIsNS ? sS : sT;
          const ewSide = srcIsNS ? sT : sS;

          const nsY = faceCoord(nsNode, nsSide);
          const ewX = faceCoord(ewNode, ewSide);

          // Valid X on nsSide must sit strictly outward of ewSide by >= minStub
          const [xLo0, xHi0] = freeRange(nsNode, nsPort, nsSide);
          const xLo = ewSide === "E" ? Math.max(xLo0, ewX + minStub) : xLo0;
          const xHi = ewSide === "W" ? Math.min(xHi0, ewX - minStub) : xHi0;
          if (xLo > xHi) continue;

          // Valid Y on ewSide must sit strictly outward of nsSide by >= minStub
          const [yLo0, yHi0] = freeRange(ewNode, ewPort, ewSide);
          const yLo = nsSide === "S" ? Math.max(yLo0, nsY + minStub) : yLo0;
          const yHi = nsSide === "N" ? Math.min(yHi0, nsY - minStub) : yHi0;
          if (yLo > yHi) continue;

          // Prefer centered attachment while keeping a comfortable >= NODE_CLEARANCE+4 stub when possible
          const prefXLo = ewSide === "E" ? Math.max(xLo, Math.min(xHi, ewX + NODE_CLEARANCE + 4)) : xLo;
          const prefXHi = ewSide === "W" ? Math.min(xHi, Math.max(xLo, ewX - NODE_CLEARANCE - 4)) : xHi;
          const x = Math.max(prefXLo, Math.min(prefXHi, nsNode.cx));

          const prefYLo = nsSide === "S" ? Math.max(yLo, Math.min(yHi, nsY + NODE_CLEARANCE + 4)) : yLo;
          const prefYHi = nsSide === "N" ? Math.min(yHi, Math.max(yLo, nsY - NODE_CLEARANCE - 4)) : yHi;
          const y = Math.max(prefYLo, Math.min(prefYHi, ewNode.cy));

          const nsPt: Point2D = { x, y: nsY };
          const ewPt: Point2D = { x: ewX, y };
          const corner: Point2D = { x, y };
          const ptS = srcIsNS ? nsPt : ewPt;
          const ptT = srcIsNS ? ewPt : nsPt;

          if (
            !segmentClearOfNodes(ptS, corner, rects, MIN_NODE_CLEARANCE, e.sourceId, e.targetId) ||
            !segmentClearOfNodes(corner, ptT, rects, MIN_NODE_CLEARANCE, e.sourceId, e.targetId)
          ) {
            continue;
          }
          if (countChordCrossings(e.id, ptS, corner, ptT) > 0) continue;

          const wireLen = Math.abs(y - nsY) + Math.abs(x - ewX);
          const score = 1000 + wireLen - freedLoad * 40 + movedCount * 10;
          if (!best || score < best.score) {
            best = { sideS: sS, sideT: sT, ptS, ptT, score };
          }
        }
      }
    }

    if (best) {
      applyPortPlacement(srcNode, sp, best.sideS, best.ptS);
      applyPortPlacement(tgtNode, tp, best.sideT, best.ptT);
    }
  }

  const updatePortCoord = (node: PlacedNode, p: PortAssignment, isNS: boolean, coord: number) => {
    if (isNS) {
      p.point.x = coord;
      p.normX = Math.max(0.005, Math.min(0.995, (coord - node.x) / Math.max(1, node.width)));
    } else {
      p.point.y = coord;
      p.normY = Math.max(0.005, Math.min(0.995, (coord - node.y) / Math.max(1, node.height)));
    }
  };

  // Group ports per (nodeId, side), de-interleave bundles, and order facing bundles cleanly
  interface SideGroup {
    node: PlacedNode;
    side: Side;
    isNS: boolean; // N or S -> ports vary along X; E or W -> vary along Y
    loBound: number;
    hiBound: number;
    ports: PortAssignment[];
    origPos: number[];
    seps: number[];
    hardSeps: number[];
    off: Float64Array;
    totalOff: number;
    slack: number;
    hardSlack: number;
  }

  // First pass: Stage 0A bundle de-interleaving & crossing-free facing order per side
  // so adjacent-corner pad calculations see the final corner-nearest ports.
  const orderedSidesByNode = new Map<string, Record<Side, PortAssignment[]>>();
  for (const node of clonedNodes) {
    const rec: Record<Side, PortAssignment[]> = { N: [], S: [], E: [], W: [] };
    for (const side of ["N", "S", "E", "W"] as Side[]) {
      const isNS = side === "N" || side === "S";
      const sortedList = node.ports
        .filter((p) => p.side === side)
        .sort((a, b) =>
          isNS ? a.point.x - b.point.x : a.point.y - b.point.y,
        );
      if (sortedList.length === 0) continue;

      const origSlots = sortedList.map((p) => (isNS ? p.point.x : p.point.y));

      if (skipSideReassign) {
        rec[side] = sortedList;
        continue;
      }

      // Stage 0A: Contiguous bundle de-interleaving & facing bundle order
      interface SideBundle {
        key: string;
        ports: PortAssignment[];
        meanOrig: number;
        isOppositeFacing: boolean;
        meanOppCoord: number;
      }
      const bundleMap = new Map<string, { ports: PortAssignment[]; origSum: number; oppSum: number; oppFacing: boolean }>();
      for (let i = 0; i < sortedList.length; i++) {
        const p = sortedList[i];
        const edge = edgeById.get(p.edgeId);
        const opp = edge ? (p.end === "source" ? edge.targetPort : edge.sourcePort) : null;
        const bKey = opp ? `${opp.nodeId}\0${opp.side}` : `self:${p.edgeId}`;
        const dirP = normalToDir(p.outwardNormal);
        const dirOpp = opp ? normalToDir(opp.outwardNormal) : dirP;
        const facingDist = opp
          ? (opp.point.x - p.point.x) * DIR_DX[dirP] + (opp.point.y - p.point.y) * DIR_DY[dirP]
          : 0;
        const isOpp = Boolean(opp && dirP === oppositeDir(dirOpp) && facingDist > MIN_STUB_SRC);
        const oppCoord = opp ? (isNS ? opp.point.x : opp.point.y) : origSlots[i];

        let bRec = bundleMap.get(bKey);
        if (!bRec) {
          bRec = { ports: [], origSum: 0, oppSum: 0, oppFacing: isOpp };
          bundleMap.set(bKey, bRec);
        }
        bRec.ports.push(p);
        bRec.origSum += origSlots[i];
        bRec.oppSum += oppCoord;
        bRec.oppFacing = bRec.oppFacing && isOpp;
      }

      const sideBundles: SideBundle[] = [...bundleMap.entries()].map(([key, r]) => ({
        key,
        ports: r.ports,
        meanOrig: r.origSum / r.ports.length,
        isOppositeFacing: r.oppFacing,
        meanOppCoord: r.oppSum / r.ports.length,
      }));
      // Start from smooth planar order (de-interleaving any interleaved rays!)
      sideBundles.sort((a, b) => a.meanOrig - b.meanOrig || a.key.localeCompare(b.key));
      // Order bundles along a side by their target coordinates so fan-out
      // tracks stay nested instead of crossing.
      let swapped = true;
      while (swapped) {
        swapped = false;
        for (let i = 0; i < sideBundles.length - 1; i++) {
          const a = sideBundles[i];
          const b = sideBundles[i + 1];
          if (a.meanOppCoord > b.meanOppCoord + EPS) {
            sideBundles[i] = b;
            sideBundles[i + 1] = a;
            swapped = true;
          }
        }
      }

      const list = sideBundles.flatMap((b) => b.ports);
      const orderChanged = list.some((p, i) => p !== sortedList[i]);
      if (orderChanged) {
        for (let i = 0; i < list.length; i++) {
          updatePortCoord(node, list[i], isNS, origSlots[i]);
        }
      }
      rec[side] = list;
    }
    orderedSidesByNode.set(node.id, rec);
  }

  // Stage 0.1b: Concentric multi-edge bundle chirality alignment.
  // For every multi-edge bundle (k >= 2 edges sharing the exact same node-face pair),
  // align port order on the second face to match the first face's order (or its
  // reverse) according to orthogonal turn chirality so sibling ribbons nest
  // concentrically with 0 same-pair crossings instead of braiding in an X.
  {
    const pairFaceGroups = new Map<string, RoutedEdge[]>();
    for (const e of clonedEdges) {
      if (e.sourceId === e.targetId) continue;
      const aFirst = e.sourceId < e.targetId;
      const nA = aFirst ? e.sourceId : e.targetId;
      const nB = aFirst ? e.targetId : e.sourceId;
      const sA = aFirst ? e.sourcePort.side : e.targetPort.side;
      const sB = aFirst ? e.targetPort.side : e.sourcePort.side;
      const key = `${nA}\0${sA}\0${nB}\0${sB}`;
      let arr = pairFaceGroups.get(key);
      if (!arr) {
        arr = [];
        pairFaceGroups.set(key, arr);
      }
      arr.push(e);
    }

    for (const [key, bundle] of pairFaceGroups) {
      if (bundle.length < 2) continue;
      const [nA, sAStr, nB, sBStr] = key.split("\0");
      const sA = sAStr as Side;
      const sB = sBStr as Side;
      const listA = orderedSidesByNode.get(nA)?.[sA];
      const listB = orderedSidesByNode.get(nB)?.[sB];
      const nodeB = nodeById.get(nB);
      if (!listA || !listB || !nodeB) continue;

      const bundleEdgeIds = new Set(bundle.map((e) => e.id));
      // Order of bundle edgeIds along face A (increasing coord)
      const orderOnA: string[] = [];
      for (const p of listA) {
        if (bundleEdgeIds.has(p.edgeId)) orderOnA.push(p.edgeId);
      }
      if (orderOnA.length < 2) continue;

      // Determine whether concentric nesting requires SAME or REVERSED order on face B:
      //  - Opposite sides (E<->W, N<->S): SAME order (parallel tracks)
      //  - Same side (N<->N, S<->S, E<->E, W<->W): REVERSED order (nested rainbow)
      //  - Perpendicular sides: REVERSED iff nX * nY < 0 (E<->N, W<->S, S<->W, N<->E)
      const isOpp =
        (sA === "E" && sB === "W") ||
        (sA === "W" && sB === "E") ||
        (sA === "N" && sB === "S") ||
        (sA === "S" && sB === "N");
      let reverseNeeded: boolean;
      if (isOpp) {
        reverseNeeded = false;
      } else if (sA === sB) {
        reverseNeeded = true;
      } else {
        const horizSide = sA === "E" || sA === "W" ? sA : sB;
        const vertSide = sA === "N" || sA === "S" ? sA : sB;
        const nX = horizSide === "E" ? 1 : -1;
        const nY = vertSide === "N" ? -1 : 1;
        reverseNeeded = nX * nY < 0;
      }

      const desiredOrderOnB = reverseNeeded ? [...orderOnA].reverse() : orderOnA;
      // Locate the slots occupied by this bundle inside listB
      const bSlotIndices: number[] = [];
      const portByEdgeOnB = new Map<string, PortAssignment>();
      for (let i = 0; i < listB.length; i++) {
        if (bundleEdgeIds.has(listB[i].edgeId)) {
          bSlotIndices.push(i);
          portByEdgeOnB.set(listB[i].edgeId, listB[i]);
        }
      }
      if (bSlotIndices.length !== desiredOrderOnB.length) continue;

      const isNSB = sB === "N" || sB === "S";
      const origSlotCoordsB = bSlotIndices.map((idx) =>
        isNSB ? listB[idx].point.x : listB[idx].point.y,
      );
      let changed = false;
      for (let k = 0; k < bSlotIndices.length; k++) {
        const targetPort = portByEdgeOnB.get(desiredOrderOnB[k]);
        if (!targetPort) continue;
        if (listB[bSlotIndices[k]] !== targetPort) changed = true;
        listB[bSlotIndices[k]] = targetPort;
      }
      if (changed) {
        for (let k = 0; k < bSlotIndices.length; k++) {
          updatePortCoord(nodeB, listB[bSlotIndices[k]], isNSB, origSlotCoordsB[k]);
        }
      }
    }
  }

  // Second pass: build SideGroups with sharp-corner bounds and cumulative offsets
  const groups: SideGroup[] = [];
  const groupByKey = new Map<string, SideGroup>();
  const portIndexInGroup = new Map<string, number>();

  for (const node of clonedNodes) {
    const sides = orderedSidesByNode.get(node.id)!;
    const cornerAdj = (side: Side): { lo?: PortAssignment; hi?: PortAssignment } => {
      if (side === "N") return { lo: sides.W[0], hi: sides.E[0] };
      if (side === "S") {
        return {
          lo: sides.W[sides.W.length - 1],
          hi: sides.E[sides.E.length - 1],
        };
      }
      if (side === "E") {
        return {
          lo: sides.N[sides.N.length - 1],
          hi: sides.S[sides.S.length - 1],
        };
      }
      return { lo: sides.N[0], hi: sides.S[0] };
    };

    for (const side of ["N", "S", "E", "W"] as Side[]) {
      const list = sides[side];
      if (list.length === 0) continue;
      const isNS = side === "N" || side === "S";
      const sideStart = isNS ? node.x : node.y;
      const sideLen = isNS ? node.width : node.height;
      const origPos = list.map((p) => (isNS ? p.point.x : p.point.y));

      const adj = cornerAdj(side);
      const firstP = list[0];
      const lastP = list[list.length - 1];
      const swFirst = edgeById.get(firstP.edgeId)?.strokeWidth ?? 1.75;
      const swLast = edgeById.get(lastP.edgeId)?.strokeWidth ?? 1.75;
      const swAdjLo = adj.lo ? (edgeById.get(adj.lo.edgeId)?.strokeWidth ?? 1.75) : 1.75;
      const swAdjHi = adj.hi ? (edgeById.get(adj.hi.edgeId)?.strokeWidth ?? 1.75) : 1.75;

      const padLo = sharpCornerPad(firstP, swFirst, adj.lo, swAdjLo, sideLen);
      const padHi = sharpCornerPad(lastP, swLast, adj.hi, swAdjHi, sideLen);

      // Never tighten bounds inside existing port positions
      const loBound = Math.min(sideStart + padLo, origPos[0]);
      const hiBound = Math.max(sideStart + sideLen - padHi, origPos[origPos.length - 1]);

      const seps = new Array<number>(list.length).fill(0);
      const hardSeps = new Array<number>(list.length).fill(0);
      const off = new Float64Array(list.length);
      let sumSeps = 0;
      let sumHardSeps = 0;
      for (let i = 1; i < list.length; i++) {
        const pA = list[i - 1];
        const pB = list[i];
        const eA = edgeById.get(pA.edgeId);
        const eB = edgeById.get(pB.edgeId);
        const wA = eA?.strokeWidth ?? 1.75;
        const wB = eB?.strokeWidth ?? 1.75;
        // Source-only pairs carry stroke width (no 8px arrowhead), so allowing 10.5px
        // flex (still well above ~7.6px H2) lets facing multi-edge bundles snap to
        // exact 0-bend straight lines instead of stopping 0.6-5px short with a micro-jog!
        const isSourceOnlyPair = pA.end === "source" && pB.end === "source";
        const minComfortSep = isSourceOnlyPair ? 10.5 : 12.0 + smoothstep(3, 8, list.length);
        const exactH2 = 3 * Math.max(wA, wB) + pA.paintedHalfWidth + pB.paintedHalfWidth + 0.6;
        const h2Min = Math.max(minComfortSep, exactH2);
        const existingGap = origPos[i] - origPos[i - 1];
        seps[i] = Math.min(existingGap, h2Min);
        hardSeps[i] = Math.min(existingGap, exactH2);
        sumSeps += seps[i];
        sumHardSeps += hardSeps[i];
        off[i] = sumSeps;
      }

      const slack = Math.max(0, hiBound - loBound - sumSeps);
      const hardSlack = Math.max(0, hiBound - loBound - sumHardSeps);
      const grp: SideGroup = {
        node,
        side,
        isNS,
        loBound,
        hiBound,
        ports: list,
        origPos,
        seps,
        hardSeps,
        off,
        totalOff: sumSeps,
        slack,
        hardSlack,
      };
      groups.push(grp);
      groupByKey.set(`${node.id}\0${side}`, grp);
      for (let i = 0; i < list.length; i++) {
        portIndexInGroup.set(`${list[i].edgeId}\0${list[i].end}`, i);
      }
    }
  }

  // Process freer sides after tighter sides, over 8 sweeps so coupled chains
  // converge onto exact 0-bend straight-line alignments without micro-jogs.
  groups.sort((a, b) => a.slack - b.slack || a.node.id.localeCompare(b.node.id));

  for (let sweep = 0; sweep < 8; sweep++) {
    const alignWeight = 80 + 360 * smoothstep(0, 7, sweep);
    for (const grp of groups) {
      if (grp.slack < 0.5) continue;
      const k = grp.ports.length;
      const targets = new Array<number>(k);
      const weights = new Array<number>(k);
      const loCaps = new Array<number>(k).fill(grp.loBound);
      const hiCaps = new Array<number>(k).fill(grp.hiBound);
      const shadowLoCaps = new Array<number>(k).fill(grp.loBound);
      const shadowHiCaps = new Array<number>(k).fill(grp.hiBound);
      let anyAdjustment = false;

      const { off, totalOff } = grp;
      const anchorWeight = 1 + 5 / (1 + grp.slack / 12);

      // Precompute contiguous bundle index spans [bFirst[i], bLast[i]] so Stage 0B
      // never rips a multi-edge parallel bundle in half across an intermediate obstacle!
      const bKeys = new Array<string>(k);
      for (let i = 0; i < k; i++) {
        const p = grp.ports[i];
        const edge = edgeById.get(p.edgeId);
        const opp = edge ? (p.end === "source" ? edge.targetPort : edge.sourcePort) : null;
        bKeys[i] = opp ? `${opp.nodeId}\0${opp.side}` : `self:${p.edgeId}`;
      }
      const bFirst = new Int32Array(k);
      const bLast = new Int32Array(k);
      for (let i = 0; i < k; ) {
        let j = i + 1;
        while (j < k && bKeys[j] === bKeys[i]) j++;
        for (let t = i; t < j; t++) {
          bFirst[t] = i;
          bLast[t] = j - 1;
        }
        i = j;
      }

      for (let i = 0; i < k; i++) {
        const p = grp.ports[i];
        targets[i] = grp.origPos[i];
        weights[i] = anchorWeight;

        const edge = edgeById.get(p.edgeId);
        if (!edge || edge.sourceId === edge.targetId) continue;
        const opp = p.end === "source" ? edge.targetPort : edge.sourcePort;

        const dirP = normalToDir(p.outwardNormal);
        const dirOpp = normalToDir(opp.outwardNormal);
        if (dirP !== oppositeDir(dirOpp)) continue;

        const facingDist =
          (opp.point.x - p.point.x) * DIR_DX[dirP] +
          (opp.point.y - p.point.y) * DIR_DY[dirP];
        if (facingDist <= MIN_STUB_SRC) continue;

        const oppCoord = grp.isNS ? opp.point.x : opp.point.y;
        const pNormal = grp.isNS ? p.point.y : p.point.x;
        const oppNormal = grp.isNS ? opp.point.y : opp.point.x;
        const normLo = Math.min(pNormal, oppNormal);
        const normHi = Math.max(pNormal, oppNormal);

        // Stage 0B: Obstacle-shadow avoidance bounds!
        // If an intermediate obstacle sits between this side and `opp` and shadows
        // one end of this side, constrain the port strictly outside that shadow so
        // the edge stays a clean 2-bend Z-shape instead of a 4-bend obstacle detour!
        for (const r of rects) {
          if (r.id === edge.sourceId || r.id === edge.targetId) continue;
          const rNormLo = grp.isNS ? r.top : r.left;
          const rNormHi = grp.isNS ? r.bottom : r.right;
          if (rNormHi <= normLo + EPS || rNormLo >= normHi - EPS) continue;

          const rSideLo = grp.isNS ? r.left : r.top;
          const rSideHi = grp.isNS ? r.right : r.bottom;
          // Does this obstacle shadow part (not all) of this side?
          if (rSideHi + NODE_CLEARANCE <= grp.loBound || rSideLo - NODE_CLEARANCE >= grp.hiBound) {
            continue;
          }

          const bf = bFirst[i];
          const bl = bLast[i];
          let leftClear = rSideLo - NODE_CLEARANCE;
          let rightClear = rSideHi + NODE_CLEARANCE;
          let canFitLeft = leftClear >= grp.loBound + off[bl];
          let canFitRight = rightClear <= grp.hiBound - (totalOff - off[bf]);
          if (!canFitLeft && !canFitRight) {
            // Fall back to tighter clearance when a tall multi-edge bundle needs
            // just a few extra pixels to clear an intermediate obstacle cleanly.
            leftClear = rSideLo - (MIN_NODE_CLEARANCE + 2);
            rightClear = rSideHi + (MIN_NODE_CLEARANCE + 2);
            canFitLeft = leftClear >= grp.loBound + off[bl];
            canFitRight = rightClear <= grp.hiBound - (totalOff - off[bf]);
          }
          const oppCenter = grp.isNS
            ? (nodeById.get(opp.nodeId)?.cx ?? oppCoord)
            : (nodeById.get(opp.nodeId)?.cy ?? oppCoord);
          const obsCenter = (rSideLo + rSideHi) * 0.5;
          const bundleMidOrig = 0.5 * (grp.origPos[bf] + grp.origPos[bl]);

          if (canFitLeft && (!canFitRight || oppCenter <= obsCenter || bundleMidOrig <= obsCenter)) {
            if (leftClear < hiCaps[i]) {
              hiCaps[i] = leftClear;
              shadowHiCaps[i] = leftClear;
              anyAdjustment = true;
            }
          } else if (canFitRight) {
            if (rightClear > loCaps[i]) {
              loCaps[i] = rightClear;
              shadowLoCaps[i] = rightClear;
              anyAdjustment = true;
            }
          }
        }

        // Stage 0C: Joint opposite-side feasible range + direct 0-bend straight-line alignment.
        // Keep each port inside the opposite side's reachable [oppMin, oppMax] band whenever
        // the two bands overlap, so a wider-pitch side (e.g. target arrowheads) never drifts
        // outside a tighter-pitch side's corner bounds and creates tiny 1-3px micro-jogs!
        const oppGrp = groupByKey.get(`${opp.nodeId}\0${opp.side}`);
        const oppIdx = portIndexInGroup.get(`${opp.edgeId}\0${opp.end}`);
        let desiredCoord = oppCoord;
        let jointlyReachable = false;

        if (oppGrp && oppIdx !== undefined) {
          const myMin = Math.max(loCaps[i], grp.loBound + off[i]);
          const myMax = Math.min(hiCaps[i], grp.hiBound - (totalOff - off[i]));
          const oppMin = oppGrp.loBound + oppGrp.off[oppIdx];
          const oppMax = oppGrp.hiBound - (oppGrp.totalOff - oppGrp.off[oppIdx]);
          const jointLo = Math.max(myMin, oppMin);
          const jointHi = Math.min(myMax, oppMax);

          if (jointLo <= jointHi + 1e-3) {
            const clampedJoint = Math.max(jointLo, Math.min(jointHi, oppCoord));
            const testA: Point2D = grp.isNS
              ? { x: clampedJoint, y: p.point.y }
              : { x: p.point.x, y: clampedJoint };
            const testB: Point2D = grp.isNS
              ? { x: clampedJoint, y: opp.point.y }
              : { x: opp.point.x, y: clampedJoint };
            if (segmentClearOfNodes(testA, testB, rects, MIN_NODE_CLEARANCE, edge.sourceId, edge.targetId)) {
              if (oppMin > loCaps[i]) loCaps[i] = oppMin;
              if (oppMax < hiCaps[i]) hiCaps[i] = oppMax;
              desiredCoord = clampedJoint;
              jointlyReachable = true;
            }
          }
        }

        if (!jointlyReachable) {
          const clamped = Math.max(loCaps[i], Math.min(hiCaps[i], oppCoord));
          if (Math.abs(clamped - oppCoord) > 0.5) continue;
          const testA: Point2D = grp.isNS
            ? { x: oppCoord, y: p.point.y }
            : { x: p.point.x, y: oppCoord };
          const testB: Point2D = grp.isNS
            ? { x: oppCoord, y: opp.point.y }
            : { x: opp.point.x, y: oppCoord };
          if (!segmentClearOfNodes(testA, testB, rects, MIN_NODE_CLEARANCE, edge.sourceId, edge.targetId)) {
            continue;
          }
          desiredCoord = oppCoord;
        }

        targets[i] = desiredCoord;
        weights[i] = alignWeight;
        anyAdjustment = true;
      }

      if (!anyAdjustment) continue;
      let solved = solveBoundedMonotonePAV(targets, weights, grp.seps, loCaps, hiCaps);
      if (!solved) {
        // Fallback to shadow-only caps if joint opposite caps over-constrained the side
        solved = solveBoundedMonotonePAV(targets, weights, grp.seps, shadowLoCaps, shadowHiCaps);
      }
      if (!solved) {
        // Fallback without shadow caps if competing shadows over-constrained the side
        solved = solveBoundedMonotonePAV(
          targets,
          weights,
          grp.seps,
          new Array<number>(k).fill(grp.loBound),
          new Array<number>(k).fill(grp.hiBound),
        );
      }
      if (!solved) continue;

      for (let i = 0; i < k; i++) {
        updatePortCoord(grp.node, grp.ports[i], grp.isNS, solved[i]);
      }
    }
  }

  // Stage 0C.5: Tapered facing snap — prioritize eliminating tight opposite-turn
  // misalignments first and taper smoothly across wider offsets up to the horizon,
  // converting unnecessary facing Z-bends into dead-straight 0-bend lines.
  const coordOfGrpPort = (g: SideGroup, idx: number): number =>
    g.isNS ? g.ports[idx].point.x : g.ports[idx].point.y;

  const isFacingDirect = (edge: RoutedEdge): boolean => {
    if (edge.sourceId === edge.targetId) return false;
    const dS = normalToDir(edge.sourcePort.outwardNormal);
    const dT = normalToDir(edge.targetPort.outwardNormal);
    if (dS !== oppositeDir(dT)) return false;
    const fDist =
      (edge.targetPort.point.x - edge.sourcePort.point.x) * DIR_DX[dS] +
      (edge.targetPort.point.y - edge.sourcePort.point.y) * DIR_DY[dS];
    return fDist > MIN_STUB_SRC;
  };

  for (let snapPass = 0; snapPass < 4; snapPass++) {
    let snappedAny = false;

    // Step 1: Direct pairwise snap inside immediate H2-safe neighbor slack,
    // ordered by highest oppositeTurnJitterCost(diff) first (tightest jitters first).
    const pairCands: Array<{
      edge: RoutedEdge;
      gA: SideGroup;
      gB: SideGroup;
      iA: number;
      iB: number;
      cost: number;
    }> = [];
    for (const edge of clonedEdges) {
      if (!isFacingDirect(edge)) continue;
      const gA = groupByKey.get(`${edge.sourceId}\0${edge.sourcePort.side}`);
      const gB = groupByKey.get(`${edge.targetId}\0${edge.targetPort.side}`);
      if (!gA || !gB || gA.isNS !== gB.isNS) continue;
      const iA = portIndexInGroup.get(`${edge.id}\0source`);
      const iB = portIndexInGroup.get(`${edge.id}\0target`);
      if (iA === undefined || iB === undefined) continue;
      const diff = Math.abs(coordOfGrpPort(gA, iA) - coordOfGrpPort(gB, iB));
      if (diff <= EPS || diff >= OPPOSITE_TURN_TAPER_HORIZON) continue;
      pairCands.push({ edge, gA, gB, iA, iB, cost: oppositeTurnJitterCost(diff) });
    }
    pairCands.sort((a, b) => b.cost - a.cost || a.edge.id.localeCompare(b.edge.id));

    for (const { edge, gA, gB, iA, iB } of pairCands) {
      const cA = coordOfGrpPort(gA, iA);
      const cB = coordOfGrpPort(gB, iB);
      const diff = Math.abs(cA - cB);
      if (diff <= EPS || diff >= OPPOSITE_TURN_TAPER_HORIZON) continue;

      const freeLoA =
        iA === 0 ? gA.loBound : coordOfGrpPort(gA, iA - 1) + gA.hardSeps[iA];
      const freeHiA =
        iA === gA.ports.length - 1 ? gA.hiBound : coordOfGrpPort(gA, iA + 1) - gA.hardSeps[iA + 1];
      const freeLoB =
        iB === 0 ? gB.loBound : coordOfGrpPort(gB, iB - 1) + gB.hardSeps[iB];
      const freeHiB =
        iB === gB.ports.length - 1 ? gB.hiBound : coordOfGrpPort(gB, iB + 1) - gB.hardSeps[iB + 1];

      const lo = Math.max(freeLoA, freeLoB);
      const hi = Math.min(freeHiA, freeHiB);
      if (lo > hi + 1e-3) continue;

      const mid = round(Math.max(lo, Math.min(hi, 0.5 * (cA + cB))));
      const candCoords = [mid, round(Math.max(lo, Math.min(hi, cB))), round(Math.max(lo, Math.min(hi, cA)))];
      for (const c of candCoords) {
        const ptA: Point2D = gA.isNS ? { x: c, y: edge.sourcePort.point.y } : { x: edge.sourcePort.point.x, y: c };
        const ptB: Point2D = gB.isNS ? { x: c, y: edge.targetPort.point.y } : { x: edge.targetPort.point.x, y: c };
        if (segmentClearOfNodes(ptA, ptB, rects, MIN_NODE_CLEARANCE, edge.sourceId, edge.targetId)) {
          updatePortCoord(gA.node, gA.ports[iA], gA.isNS, c);
          updatePortCoord(gB.node, gB.ports[iB], gB.isNS, c);
          snappedAny = true;
          break;
        }
      }
    }

    // Step 2: Side-level H2-bounded PAV snap with smoothly tapered weights derived
    // directly from `oppositeTurnJitterCost(diff)` (tighter jitters pull harder than
    // wide offsets, with no arbitrary distance cliff).
    for (const grp of groups) {
      if (grp.hardSlack < 0.25) continue;
      const k = grp.ports.length;
      let costBefore = 0;
      const targets = new Array<number>(k);
      const weights = new Array<number>(k);
      const alignedIndices: number[] = [];

      for (let i = 0; i < k; i++) {
        const p = grp.ports[i];
        const curC = coordOfGrpPort(grp, i);
        targets[i] = curC;
        weights[i] = 1;

        const edge = edgeById.get(p.edgeId);
        if (!edge || !isFacingDirect(edge)) continue;
        const opp = p.end === "source" ? edge.targetPort : edge.sourcePort;
        const oppC = grp.isNS ? opp.point.x : opp.point.y;
        const diff = Math.abs(curC - oppC);
        if (diff >= OPPOSITE_TURN_TAPER_HORIZON) continue;

        const ptA: Point2D = grp.isNS ? { x: oppC, y: p.point.y } : { x: p.point.x, y: oppC };
        const ptB: Point2D = grp.isNS ? { x: oppC, y: opp.point.y } : { x: opp.point.x, y: oppC };
        if (!segmentClearOfNodes(ptA, ptB, rects, MIN_NODE_CLEARANCE, edge.sourceId, edge.targetId)) {
          continue;
        }
        targets[i] = oppC;
        const jCost = diff <= EPS ? 0 : oppositeTurnJitterCost(diff);
        // Tapered PAV weight: keep already-straight lines anchored strongly (800),
        // pull tiny jitters hard (~500-650), taper smoothly down to ~15 near horizon.
        weights[i] = diff <= EPS ? 800 : Math.max(12, Math.min(650, jCost * 0.08));
        alignedIndices.push(i);
        costBefore += jCost;
      }

      if (costBefore < 1) continue;
      const solved = solveBoundedMonotonePAV(
        targets,
        weights,
        grp.hardSeps,
        new Array<number>(k).fill(grp.loBound),
        new Array<number>(k).fill(grp.hiBound),
      );
      if (!solved) continue;

      let costAfter = 0;
      let brokeExistingStraight = false;
      let clearOk = true;
      for (const i of alignedIndices) {
        const p = grp.ports[i];
        const edge = edgeById.get(p.edgeId)!;
        const opp = p.end === "source" ? edge.targetPort : edge.sourcePort;
        const oppC = grp.isNS ? opp.point.x : opp.point.y;
        const oldDiff = Math.abs(coordOfGrpPort(grp, i) - oppC);
        const newDiff = Math.abs(solved[i] - oppC);
        if (oldDiff <= EPS && newDiff > EPS) {
          brokeExistingStraight = true;
          break;
        }
        if (newDiff > EPS) {
          costAfter += oppositeTurnJitterCost(newDiff);
        } else {
          const ptA: Point2D = grp.isNS ? { x: solved[i], y: p.point.y } : { x: p.point.x, y: solved[i] };
          const ptB: Point2D = grp.isNS ? { x: solved[i], y: opp.point.y } : { x: opp.point.x, y: solved[i] };
          if (!segmentClearOfNodes(ptA, ptB, rects, MIN_NODE_CLEARANCE, edge.sourceId, edge.targetId)) {
            clearOk = false;
            break;
          }
        }
      }
      if (!brokeExistingStraight && clearOk && costAfter < costBefore - 25) {
        for (let i = 0; i < k; i++) {
          updatePortCoord(grp.node, grp.ports[i], grp.isNS, solved[i]);
        }
        snappedAny = true;
      }
    }

    if (!snappedAny) break;
  }

  // Stage 0D: Evenly redistribute interior ports of any contiguous 3+ edge 0-bend
  // straight bundle so clamping against a tighter partner face never leaves outer
  // pairs bunched with a wide gap in the middle.
  const evenedBundles = new Set<string>();
  for (const grp of groups) {
    const k = grp.ports.length;
    if (k < 3) continue;
    let i = 0;
    while (i < k) {
      const p0 = grp.ports[i];
      const e0 = edgeById.get(p0.edgeId);
      if (!e0 || e0.sourceId === e0.targetId) {
        i++;
        continue;
      }
      const opp0 = p0.end === "source" ? e0.targetPort : e0.sourcePort;
      const bKey = `${opp0.nodeId}\0${opp0.side}`;
      let j = i + 1;
      while (j < k) {
        const pj = grp.ports[j];
        const ej = edgeById.get(pj.edgeId);
        if (!ej || ej.sourceId === ej.targetId) break;
        const oppJ = pj.end === "source" ? ej.targetPort : ej.sourcePort;
        if (`${oppJ.nodeId}\0${oppJ.side}` !== bKey) break;
        j++;
      }
      const m = j - i;
      if (m >= 3) {
        const oppGrp = groupByKey.get(bKey);
        const pairCanon =
          `${grp.node.id}\0${grp.side}` < bKey
            ? `${grp.node.id}\0${grp.side}|${bKey}`
            : `${bKey}|${grp.node.id}\0${grp.side}`;
        if (oppGrp && !evenedBundles.has(pairCanon)) {
          evenedBundles.add(pairCanon);
          // Verify all `m` edges are aligned 0-bend straight and contiguous in oppGrp
          let allAligned = true;
          const oppIndices: number[] = [];
          const coords: number[] = [];
          for (let t = 0; t < m; t++) {
            const p = grp.ports[i + t];
            const e = edgeById.get(p.edgeId)!;
            const opp = p.end === "source" ? e.targetPort : e.sourcePort;
            const cA = grp.isNS ? p.point.x : p.point.y;
            const cB = grp.isNS ? opp.point.x : opp.point.y;
            const oIdx = portIndexInGroup.get(`${opp.edgeId}\0${opp.end}`);
            if (oIdx === undefined || Math.abs(cA - cB) > 0.35) {
              allAligned = false;
              break;
            }
            if (t > 0 && oIdx !== oppIndices[t - 1] + 1) {
              allAligned = false;
              break;
            }
            oppIndices.push(oIdx);
            coords.push(cA);
          }

          if (allAligned) {
            let minGap = Infinity;
            let maxGap = -Infinity;
            for (let t = 1; t < m; t++) {
              const g = coords[t] - coords[t - 1];
              if (g < minGap) minGap = g;
              if (g > maxGap) maxGap = g;
            }
            if (maxGap - minGap > 1.5) {
              const spanLo = coords[0];
              const spanHi = coords[m - 1];
              const step = (spanHi - spanLo) / (m - 1);
              let valid = true;
              for (let t = 1; t < m; t++) {
                const reqSep = Math.max(grp.seps[i + t], oppGrp.seps[oppIndices[t]]);
                if (step + 1e-3 < reqSep) {
                  valid = false;
                  break;
                }
              }
              if (valid) {
                for (let t = 1; t < m - 1; t++) {
                  const newC = round(spanLo + t * step);
                  const p = grp.ports[i + t];
                  const e = edgeById.get(p.edgeId)!;
                  const opp = p.end === "source" ? e.targetPort : e.sourcePort;
                  const testA: Point2D = grp.isNS
                    ? { x: newC, y: p.point.y }
                    : { x: p.point.x, y: newC };
                  const testB: Point2D = grp.isNS
                    ? { x: newC, y: opp.point.y }
                    : { x: opp.point.x, y: newC };
                  if (!segmentClearOfNodes(testA, testB, rects, MIN_NODE_CLEARANCE, e.sourceId, e.targetId)) {
                    valid = false;
                    break;
                  }
                }
              }
              if (valid) {
                for (let t = 1; t < m - 1; t++) {
                  const newC = round(spanLo + t * step);
                  const p = grp.ports[i + t];
                  const e = edgeById.get(p.edgeId)!;
                  const opp = p.end === "source" ? e.targetPort : e.sourcePort;
                  updatePortCoord(grp.node, p, grp.isNS, newC);
                  updatePortCoord(oppGrp.node, opp, oppGrp.isNS, newC);
                }
              }
            }
          }
        }
      }
      i = j;
    }
  }

  // Stage 0E: Half-pitch anti-collision stagger for facing non-shared port stacks.
  // When two directly facing opposite sides (e.g. E facing W across a shared gap)
  // carry unrelated bundles whose port coordinates coincide within 4.5px, shift
  // one side's non-shared ports by half a pitch (~7.1px) inside its free bounds
  // so their horizontal/vertical port stubs can NEVER run collinearly on top of
  // each other across the shared corridor!
  const staggeredSides = new Set<string>();
  const oppSideOf: Record<Side, Side> = { N: "S", S: "N", E: "W", W: "E" };
  for (let gi = 0; gi < groups.length; gi++) {
    const gA = groups[gi];
    if (gA.ports.length === 0) continue;
    const keyA = `${gA.node.id}\0${gA.side}`;
    if (staggeredSides.has(keyA)) continue;

    for (let gj = gi + 1; gj < groups.length; gj++) {
      const gB = groups[gj];
      if (gB.side !== oppSideOf[gA.side] || gB.node.id === gA.node.id) continue;
      const keyB = `${gB.node.id}\0${gB.side}`;
      if (staggeredSides.has(keyB)) continue;

      // Verify gA and gB actually face each other across a corridor with overlapping span
      const dirA = normalToDir(sideNormals[gA.side]);
      const faceA = gA.side === "N" ? gA.node.y : gA.side === "S" ? gA.node.y + gA.node.height : gA.side === "W" ? gA.node.x : gA.node.x + gA.node.width;
      const faceB = gB.side === "N" ? gB.node.y : gB.side === "S" ? gB.node.y + gB.node.height : gB.side === "W" ? gB.node.x : gB.node.x + gB.node.width;
      const gapNorm = (faceB - faceA) * (gA.isNS ? DIR_DY[dirA] : DIR_DX[dirA]);
      if (gapNorm < 20 || gapNorm > 1200) continue;

      const spanOv =
        Math.min(gA.hiBound, gB.hiBound) - Math.max(gA.loBound, gB.loBound);
      if (spanOv < 16) continue;

      // Find non-shared, non-0-bend-straight ports on gA and gB (never disturb
      // edges directly connecting gA.node <-> gB.node OR edges already snapped
      // onto exact 0-bend straight opposite-facing alignments!)
      const nonSharedIdx = (grp: SideGroup, otherNodeId: string): number[] => {
        const idxs: number[] = [];
        for (let i = 0; i < grp.ports.length; i++) {
          const p = grp.ports[i];
          const e = edgeById.get(p.edgeId);
          if (!e) continue;
          const opp = p.end === "source" ? e.targetPort : e.sourcePort;
          if (opp.nodeId === otherNodeId) continue;
          const dirP = normalToDir(p.outwardNormal);
          const dirOpp = normalToDir(opp.outwardNormal);
          const cP = grp.isNS ? p.point.x : p.point.y;
          const cO = grp.isNS ? opp.point.x : opp.point.y;
          if (dirP === oppositeDir(dirOpp) && Math.abs(cP - cO) <= 0.5) continue;
          idxs.push(i);
        }
        return idxs;
      };
      const nsA = nonSharedIdx(gA, gB.node.id);
      const nsB = nonSharedIdx(gB, gA.node.id);
      if (nsA.length === 0 || nsB.length === 0) continue;

      const coordOf = (grp: SideGroup, i: number) =>
        grp.isNS ? grp.ports[i].point.x : grp.ports[i].point.y;

      const minFacingSep = (shiftB: number): number => {
        let mSep = Infinity;
        for (const ia of nsA) {
          const cA = coordOf(gA, ia);
          for (const ib of nsB) {
            const sep = Math.abs(cA - (coordOf(gB, ib) + shiftB));
            if (sep < mSep) mSep = sep;
          }
        }
        return mSep;
      };

      const repulsionEnergy = (shiftB: number): number => {
        let energy = 0;
        for (const ia of nsA) {
          const cA = coordOf(gA, ia);
          for (const ib of nsB) {
            const sep = Math.abs(cA - (coordOf(gB, ib) + shiftB));
            if (sep < 16) {
              energy += 1 / Math.pow(sep + 1.5, 2);
            }
          }
        }
        return energy;
      };

      const baseMinSep = minFacingSep(0);
      if (baseMinSep >= 6.5) continue;
      const baseEnergy = repulsionEnergy(0);

      // Try shifting gB's non-shared ports (or gA's if gB lacks slack) to minimize
      // continuous facing-port repulsion energy (naturally centering at mid-pitch).
      const tryShiftGroup = (grp: SideGroup, ns: number[], signMult: number): boolean => {
        let pitch = 14.0;
        if (ns.length >= 2) {
          let sumG = 0;
          let cntG = 0;
          for (let t = 1; t < ns.length; t++) {
            const g = coordOf(grp, ns[t]) - coordOf(grp, ns[t - 1]);
            if (g > 4 && g < 30) {
              sumG += g;
              cntG++;
            }
          }
          if (cntG > 0) pitch = sumG / cntG;
        }
        const maxRange = Math.max(6.5, Math.min(9.0, pitch * 0.55));
        const nsSet = new Set(ns);

        // Compute max safe shift in + and - directions without colliding with fixed/shared ports or bounds
        let maxPlus = Infinity;
        let maxMinus = Infinity;
        for (const idx of ns) {
          const c = coordOf(grp, idx);
          const loLim = idx === 0 ? grp.loBound : nsSet.has(idx - 1) ? -Infinity : coordOf(grp, idx - 1) + grp.seps[idx];
          const hiLim = idx === grp.ports.length - 1 ? grp.hiBound : nsSet.has(idx + 1) ? Infinity : coordOf(grp, idx + 1) - grp.seps[idx + 1];
          maxMinus = Math.min(maxMinus, c - loLim);
          maxPlus = Math.min(maxPlus, hiLim - c);
        }

        const loShift = -Math.min(maxMinus, maxRange);
        const hiShift = Math.min(maxPlus, maxRange);
        if (hiShift - loShift < 3.0) return false;

        let bestShift = 0;
        let bestScore = baseEnergy;
        const steps = 16;
        for (let s = 0; s <= steps; s++) {
          const cand = round(loShift + ((hiShift - loShift) * s) / steps);
          if (Math.abs(cand) < 1.5) continue;
          const e = repulsionEnergy(cand * signMult) + 0.0004 * cand * cand;
          if (e < bestScore) {
            bestScore = e;
            bestShift = cand;
          }
        }
        if (Math.abs(bestShift) >= 1.5 && bestScore < baseEnergy * 0.65) {
          for (const idx of ns) {
            updatePortCoord(grp.node, grp.ports[idx], grp.isNS, round(coordOf(grp, idx) + bestShift));
          }
          return true;
        }
        return false;
      };

      if (tryShiftGroup(gB, nsB, 1)) {
        staggeredSides.add(keyB);
      } else if (tryShiftGroup(gA, nsA, -1)) {
        staggeredSides.add(keyA);
      }
    }
  }

  return { nodes: clonedNodes, edges: clonedEdges };
}

/**
 * Promote colliding port-attached (fixed) segments of different edges.
 * First attempts zero-extra-bend shortening (nudging an adjacent movable bend
 * out of the overlap zone); only inserts a clean dogleg (with >= MIN_SEG_LEN
 * offset, never a microscopic kink) when shortening is not possible.
 */
function promoteCollidingFixedSegments(
  edges: RoutedEdge[],
  paths: AxisPath[],
  rects: Rect[],
): boolean {
  const promoted = new Set<string>();
  let anyChanged = false;

  for (const orient of ["H", "V"] as Orient[]) {
    interface FixedRec {
      edgeIdx: number;
      segIdx: number;
      isStart: boolean;
      isBoth: boolean; // 0-bend straight edge
      coord: number;
      lo: number;
      hi: number;
      len: number;
      w: number;
    }

    const fixed: FixedRec[] = [];
    for (let ei = 0; ei < edges.length; ei++) {
      const pts = paths[ei];
      if (!pts || pts.length < 2) continue;
      const m = pts.length - 1;
      const checkIndices = m === 1 ? [0] : [0, m - 1];
      for (const si of checkIndices) {
        const a = pts[si];
        const b = pts[si + 1];
        const isH = Math.abs(a.y - b.y) <= EPS;
        const isV = Math.abs(a.x - b.x) <= EPS;
        if ((orient === "H" && !isH) || (orient === "V" && !isV)) continue;
        const coord = orient === "H" ? (a.y + b.y) * 0.5 : (a.x + b.x) * 0.5;
        const lo = orient === "H" ? Math.min(a.x, b.x) : Math.min(a.y, b.y);
        const hi = orient === "H" ? Math.max(a.x, b.x) : Math.max(a.y, b.y);
        fixed.push({
          edgeIdx: ei,
          segIdx: si,
          isStart: si === 0,
          isBoth: m === 1,
          coord,
          lo,
          hi,
          len: hi - lo,
          w: edges[ei].strokeWidth,
        });
      }
    }

    // Find genuinely colliding pairs of fixed segments on different edges.
    // Track edges modified in this pass so inserting/shortening vertices on an edge
    // never causes a later fixed-segment record for the same edge to index a stale segIdx!
    const modifiedEdges = new Set<number>();
    for (let i = 0; i < fixed.length; i++) {
      const a = fixed[i];
      if (modifiedEdges.has(a.edgeIdx)) continue;
      for (let j = i + 1; j < fixed.length; j++) {
        const b = fixed[j];
        if (a.edgeIdx === b.edgeIdx) continue;
        if (modifiedEdges.has(a.edgeIdx) || modifiedEdges.has(b.edgeIdx)) continue;
        const req = fixedCollisionThreshold(a.w, b.w);
        if (Math.abs(a.coord - b.coord) >= req - EPS) continue;
        if (!paddedIntervalsOverlap(a.lo, a.hi, b.lo, b.hi, ENDPOINT_PAD)) continue;

        // Try A (zero-extra-bend fix): if one fixed segment ends at an interior movable
        // bend, see if shortening it pulls it completely clear of the other's interval!
        const tryShorten = (rec: FixedRec, other: FixedRec): boolean => {
          if (rec.isBoth) return false;
          const pts = paths[rec.edgeIdx];
          const m = pts.length - 1;
          if (m < 3) return false; // L-shape has no movable interior segment to shift
          const isH = orient === "H";
          // The port is at portPt, the movable bend is at bendIdx
          const portPt = rec.isStart ? pts[0] : pts[m];
          const bendIdx = rec.isStart ? 1 : m - 1;
          const movSegIdx = rec.isStart ? 1 : m - 2;
          const portLong = isH ? portPt.x : portPt.y;
          const bendLong = isH ? pts[bendIdx].x : pts[bendIdx].y;
          const edge = edges[rec.edgeIdx];
          const stubMin = rec.isStart
            ? safeStubLength(portPt, normalToDir(edge.sourcePort.outwardNormal), MIN_STUB_SRC, edge.sourceId, rects)
            : safeStubLength(portPt, normalToDir(edge.targetPort.outwardNormal), MIN_STUB_TGT, edge.targetId, rects);

          // Target bend position to stay strictly on portPt's side of `other` with ENDPOINT_PAD clearance
          const newLong =
            portLong < bendLong
              ? Math.min(bendLong, other.lo - ENDPOINT_PAD - 2)
              : Math.max(bendLong, other.hi + ENDPOINT_PAD + 2);
          if (Math.abs(newLong - portLong) < stubMin) return false;

          // Verify shifted perpendicular segment clears all nodes and preserves 90° orthogonality
          const pA = isH ? { x: newLong, y: pts[movSegIdx].y } : { x: pts[movSegIdx].x, y: newLong };
          const pB = isH ? { x: newLong, y: pts[movSegIdx + 1].y } : { x: pts[movSegIdx + 1].x, y: newLong };
          if (!segmentClearOfNodes(pA, pB, rects, MIN_NODE_CLEARANCE)) return false;

          const cand = pts.slice();
          cand[movSegIdx] = pA;
          cand[movSegIdx + 1] = pB;
          const simp = simplifyPath(cand);
          if (
            !isAxisAligned(simp) ||
            pathHasSelfIntersection(simp) ||
            !pathClearOfNodes(simp, edge, rects, 0.5)
          ) {
            return false;
          }

          paths[rec.edgeIdx] = simp;
          modifiedEdges.add(rec.edgeIdx);
          rec.lo = Math.min(portLong, newLong);
          rec.hi = Math.max(portLong, newLong);
          rec.len = rec.hi - rec.lo;
          return true;
        };

        if (tryShorten(a, b) || tryShorten(b, a)) {
          anyChanged = true;
          continue;
        }

        // Try B (clean dogleg): try longer segment first, then shorter if blocked,
        // testing both perpendicular shift directions and adaptive half-pitch gaps
        // so colliding fixed segments are NEVER left on top of each other!
        const candidates = a.len >= b.len ? [a, b] : [b, a];
        for (const target of candidates) {
          const key = `${target.edgeIdx}:${target.segIdx}`;
          if (promoted.has(key) || modifiedEdges.has(target.edgeIdx)) continue;

          const pts = paths[target.edgeIdx];
          const edge = edges[target.edgeIdx];
          const minNeed = target.isBoth
            ? MIN_STUB_SRC + MIN_STUB_TGT + 6
            : (target.isStart ? MIN_STUB_SRC : MIN_STUB_TGT) + 6;
          if (target.len < minNeed) continue;

          const si = target.segIdx;
          if (si < 0 || si + 1 >= pts.length) continue;
          const p0 = pts[si];
          const p1 = pts[si + 1];

          const findShiftCandidates = (baseCoord: number, prefSign: number): number[] => {
            const shifts: number[] = [];
            const seen = new Set<number>();
            const add = (sh: number) => {
              const r = round(sh);
              if (Math.abs(r) < 5.0 || seen.has(r)) return;
              seen.add(r);
              shifts.push(r);
            };
            for (const [gapFactor, minShift] of [
              [1.0, MIN_SEG_LEN],
              [0.72, 6.2],
              [0.55, 5.2],
            ] as const) {
              const forbidden: Array<[number, number]> = [
                [baseCoord - minShift, baseCoord + minShift],
              ];
              for (const f of fixed) {
                if (f.edgeIdx === target.edgeIdx) continue;
                if (!paddedIntervalsOverlap(target.lo, target.hi, f.lo, f.hi, ENDPOINT_PAD)) continue;
                const g = requiredGap(target.w, f.w, false) * gapFactor;
                forbidden.push([f.coord - g, f.coord + g]);
              }
              const free = subtractForbidden(baseCoord - 240, baseCoord + 240, forbidden);
              for (const sgn of [prefSign, -prefSign]) {
                const prefTarget = baseCoord + sgn * Math.max(minShift + 0.5, PREFERRED_TRACK_GAP * gapFactor);
                const best = closestAllowed(free, prefTarget);
                if (best !== null && Math.abs(best - baseCoord) <= 42) {
                  add(best - baseCoord);
                }
              }
            }
            add(prefSign * 7.0);
            add(-prefSign * 7.0);
            return shifts;
          };

          const buildDogleg = (shift: number): AxisPath | null => {
            if (target.isBoth) {
              const dir = normalToDir(edge.sourcePort.outwardNormal);
              const sLen = safeStubLength(p0, dir, MIN_STUB_SRC, edge.sourceId, rects);
              const tLen = safeStubLength(p1, oppositeDir(dir), MIN_STUB_TGT, edge.targetId, rects);
              if (sLen + tLen + 4 >= target.len) return null;
              const m0 = { x: round(p0.x + DIR_DX[dir] * sLen), y: round(p0.y + DIR_DY[dir] * sLen) };
              const m1 = { x: round(p1.x - DIR_DX[dir] * tLen), y: round(p1.y - DIR_DY[dir] * tLen) };
              return orient === "H"
                ? [p0, m0, { x: m0.x, y: round(m0.y + shift) }, { x: m1.x, y: round(m1.y + shift) }, m1, p1]
                : [p0, m0, { x: round(m0.x + shift), y: m0.y }, { x: round(m1.x + shift), y: m1.y }, m1, p1];
            } else if (target.isStart) {
              const dir = normalToDir(edge.sourcePort.outwardNormal);
              const sLen = safeStubLength(p0, dir, MIN_STUB_SRC, edge.sourceId, rects);
              if (sLen + 4 >= target.len) return null;
              const stub = { x: round(p0.x + DIR_DX[dir] * sLen), y: round(p0.y + DIR_DY[dir] * sLen) };
              const shiftedStub = orient === "H" ? { x: stub.x, y: round(stub.y + shift) } : { x: round(stub.x + shift), y: stub.y };
              const shiftedCorner = orient === "H" ? { x: p1.x, y: round(p1.y + shift) } : { x: round(p1.x + shift), y: p1.y };
              return [p0, stub, shiftedStub, shiftedCorner, ...pts.slice(2)];
            } else {
              const dirOut = normalToDir(edge.targetPort.outwardNormal);
              const tLen = safeStubLength(p1, dirOut, MIN_STUB_TGT, edge.targetId, rects);
              if (tLen + 4 >= target.len) return null;
              const stub = { x: round(p1.x + DIR_DX[dirOut] * tLen), y: round(p1.y + DIR_DY[dirOut] * tLen) };
              const shiftedCorner = orient === "H" ? { x: p0.x, y: round(p0.y + shift) } : { x: round(p0.x + shift), y: p0.y };
              const shiftedStub = orient === "H" ? { x: stub.x, y: round(stub.y + shift) } : { x: round(stub.x + shift), y: stub.y };
              return [...pts.slice(0, si), shiftedCorner, shiftedStub, stub, p1];
            }
          };

          let prefSign = 1;
          if (target.isStart && pts[2]) {
            prefSign = orient === "H" ? (pts[2].y >= p1.y ? 1 : -1) : (pts[2].x >= p1.x ? 1 : -1);
          } else if (!target.isBoth && pts[si - 1]) {
            prefSign = orient === "H" ? (pts[si - 1].y >= p0.y ? 1 : -1) : (pts[si - 1].x >= p0.x ? 1 : -1);
          }

          let accepted = false;
          for (const sh of findShiftCandidates(target.coord, prefSign)) {
            const candPath = buildDogleg(sh);
            if (!candPath) continue;
            const simp = simplifyPath(candPath);
            if (
              isAxisAligned(simp) &&
              !pathHasSelfIntersection(simp) &&
              pathClearOfNodes(simp, edge, rects, 0.5)
            ) {
              paths[target.edgeIdx] = simp;
              promoted.add(key);
              modifiedEdges.add(target.edgeIdx);
              anyChanged = true;
              accepted = true;
              break;
            }
          }
          if (accepted) break;
        }
      }
    }
  }
  return anyChanged;
}

/** Compute the obstacle- and stub-respecting feasible interval [minCoord, maxCoord] for a movable segment. */
function computeFeasibleBand(
  seg: PolySeg,
  edge: RoutedEdge,
  pts: AxisPath,
  rects: Rect[],
): { minCoord: number; maxCoord: number } {
  const m = pts.length - 1;
  const k = seg.segIdx;
  const isH = seg.orient === "H";

  // 1. Find raw obstacle boundaries (strictly outside node rectangles)
  let rawMin = -Infinity;
  let rawMax = Infinity;
  const longPad = MIN_NODE_CLEARANCE;

  for (const r of rects) {
    // Allow own endpoint node only on the port-adjacent side (handled by stub bounds below)
    const rLo = isH ? r.left : r.top;
    const rHi = isH ? r.right : r.bottom;
    if (rHi + longPad <= seg.lo || rLo - longPad >= seg.hi) continue;

    const rPerpLo = isH ? r.top : r.left;
    const rPerpHi = isH ? r.bottom : r.right;
    if (rPerpHi <= seg.coord + EPS) {
      if (rPerpHi > rawMin) rawMin = rPerpHi;
    } else if (rPerpLo >= seg.coord - EPS) {
      if (rPerpLo < rawMax) rawMax = rPerpLo;
    }
  }

  // Adaptive node clearance: smoothly taper from full NODE_CLEARANCE in spacious
  // corridors down to 2px in ultra-tight gaps with zero discontinuity.
  const rawGap = Number.isFinite(rawMin) && Number.isFinite(rawMax) ? rawMax - rawMin : Infinity;
  const idealCorridorSpan = 2 * NODE_CLEARANCE + MIN_TRACK_GAP;
  const margin =
    2 + (NODE_CLEARANCE - 2) * smoothstep(MIN_TRACK_GAP, idealCorridorSpan, rawGap);

  let minC = Number.isFinite(rawMin) ? rawMin + margin : -Infinity;
  let maxC = Number.isFinite(rawMax) ? rawMax - margin : Infinity;

  // 2. Neighbor segment monotonicity & port stub bounds
  const prevP = pts[k - 1];
  const nextP = pts[k + 2];
  const prevPerp = isH ? prevP.y : prevP.x;
  const nextPerp = isH ? nextP.y : nextP.x;

  const prevMinStep = k === 1 ? safeStubLength(pts[0], normalToDir(edge.sourcePort.outwardNormal), MIN_STUB_SRC, edge.sourceId, rects) : MIN_SEG_LEN;
  const nextMinStep = k === m - 2 ? safeStubLength(pts[m], normalToDir(edge.targetPort.outwardNormal), MIN_STUB_TGT, edge.targetId, rects) : MIN_SEG_LEN;

  if (prevPerp < seg.coord) {
    minC = Math.max(minC, prevPerp + prevMinStep);
  } else {
    maxC = Math.min(maxC, prevPerp - prevMinStep);
  }

  if (nextPerp < seg.coord) {
    minC = Math.max(minC, nextPerp + nextMinStep);
  } else {
    maxC = Math.min(maxC, nextPerp - nextMinStep);
  }

  // 2b. Prevent nudging `seg` from dragging either adjacent perpendicular leg
  // (`pts[k-1]->pts[k]` or `pts[k+1]->pts[k+2]`) into an obstacle box!
  const legEnds: Array<{ longCoord: number; skipId?: string }> = [
    { longCoord: isH ? pts[k].x : pts[k].y, skipId: k === 1 ? edge.sourceId : undefined },
    { longCoord: isH ? pts[k + 1].x : pts[k + 1].y, skipId: k === m - 2 ? edge.targetId : undefined },
  ];
  for (const leg of legEnds) {
    for (const r of rects) {
      if (r.id === leg.skipId) continue;
      const rLo = isH ? r.left : r.top;
      const rHi = isH ? r.right : r.bottom;
      if (leg.longCoord <= rLo - MIN_NODE_CLEARANCE || leg.longCoord >= rHi + MIN_NODE_CLEARANCE) continue;
      const rPerpLo = isH ? r.top : r.left;
      const rPerpHi = isH ? r.bottom : r.right;
      if (rPerpHi <= seg.coord + EPS) {
        minC = Math.max(minC, rPerpHi + MIN_NODE_CLEARANCE);
      } else if (rPerpLo >= seg.coord - EPS) {
        maxC = Math.min(maxC, rPerpLo - MIN_NODE_CLEARANCE);
      }
    }
  }

  // 3. Bound open exterior sides so perimeter channels stay compact
  const maxOpenDrift = 96;
  if (!Number.isFinite(minC)) minC = seg.coord - maxOpenDrift;
  if (!Number.isFinite(maxC)) maxC = seg.coord + maxOpenDrift;

  if (minC > maxC) {
    const mid = Number.isFinite(rawMin) && Number.isFinite(rawMax)
      ? (rawMin + rawMax) * 0.5
      : seg.coord;
    return { minCoord: mid, maxCoord: mid };
  }
  return { minCoord: round(minC), maxCoord: round(maxC) };
}

/** Subtract forbidden [lo, hi] intervals from [minC, maxC] and return sorted free intervals. */
function subtractForbidden(
  minC: number,
  maxC: number,
  forbidden: Array<[number, number]>,
): Array<[number, number]> {
  if (minC > maxC) return [];
  if (forbidden.length === 0) return [[minC, maxC]];
  const sorted = [...forbidden].sort((a, b) => a[0] - b[0]);
  const free: Array<[number, number]> = [];
  let cur = minC;
  for (const [fLo, fHi] of sorted) {
    if (fHi <= cur) continue;
    if (fLo >= maxC) break;
    if (fLo > cur) {
      free.push([cur, Math.min(fLo, maxC)]);
    }
    cur = Math.max(cur, fHi);
    if (cur >= maxC) break;
  }
  if (cur <= maxC) free.push([cur, maxC]);
  return free;
}

/** Find the smallest coordinate >= lowerBound inside `free` intervals (or null if none). */
function firstAllowedAtOrAbove(free: Array<[number, number]>, lowerBound: number): number | null {
  for (const [a, b] of free) {
    if (b + EPS < lowerBound) continue;
    return Math.max(a, lowerBound);
  }
  return null;
}

/** Find the allowed coordinate inside `free` closest to `target`. */
function closestAllowed(free: Array<[number, number]>, target: number): number | null {
  let best: number | null = null;
  let bestDist = Infinity;
  for (const [a, b] of free) {
    const clamped = Math.max(a, Math.min(b, target));
    const d = Math.abs(clamped - target);
    if (d < bestDist) {
      bestDist = d;
      best = clamped;
    }
  }
  return best;
}

/**
 * Build the Vertical Constraint Graph (VCG) for a cluster of movable segments
 * and produce a cycle-broken topological order minimizing crossings (especially
 * guaranteeing zero crossings within parallel multi-edge bundles!).
 */
function orderClusterWithVCG(cluster: PolySeg[]): {
  ordered: PolySeg[];
  hasVcgEdge: (aIdx: number, bIdx: number) => boolean;
} {
  const n = cluster.length;
  if (n <= 1) {
    return { ordered: [...cluster], hasVcgEdge: () => false };
  }

  // Pairwise directed preference weights: pref[i * n + j] > 0 means i wants smaller coord than j
  const pref = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    const a = cluster[i];
    for (let j = i + 1; j < n; j++) {
      const b = cluster[j];
      const w = a.bundleKey === b.bundleKey ? 10 : 1;
      let aBeforeB = 0;
      let bBeforeA = 0;

      // Hard anti-overlap constraint: if a and b both terminate at fixed port-attached
      // segments pointing in OPPOSITE directions at colliding perpendicular coordinates
      // (e.g. facing E and W port stacks sharing the same Y), the -1-pointing segment
      // MUST sit strictly before the +1-pointing segment so their fixed stubs stay
      // disjoint and NEVER overlap collinearly!
      const fixGap = fixedCollisionThreshold(a.strokeWidth, b.strokeWidth);
      const aEnds: Array<[number, -1 | 1, boolean]> = [
        [a.lo, a.dirLo, a.fixedLo],
        [a.hi, a.dirHi, a.fixedHi],
      ];
      const bEnds: Array<[number, -1 | 1, boolean]> = [
        [b.lo, b.dirLo, b.fixedLo],
        [b.hi, b.dirHi, b.fixedHi],
      ];
      for (const [cA, dA, fA] of aEnds) {
        if (!fA) continue;
        for (const [cB, dB, fB] of bEnds) {
          if (!fB || dA === dB) continue;
          if (Math.abs(cA - cB) < fixGap) {
            if (dA < 0) aBeforeB += 200;
            else bBeforeA += 200;
          }
        }
      }

      // Does a's endpoint fall inside b's padded span?
      if (a.lo > b.lo - ENDPOINT_PAD && a.lo < b.hi + ENDPOINT_PAD) {
        if (a.dirLo < 0) aBeforeB += w;
        else bBeforeA += w;
      }
      if (a.hi > b.lo - ENDPOINT_PAD && a.hi < b.hi + ENDPOINT_PAD) {
        if (a.dirHi < 0) aBeforeB += w;
        else bBeforeA += w;
      }
      // Does b's endpoint fall inside a's padded span?
      if (b.lo > a.lo - ENDPOINT_PAD && b.lo < a.hi + ENDPOINT_PAD) {
        if (b.dirLo < 0) bBeforeA += w;
        else aBeforeB += w;
      }
      if (b.hi > a.lo - ENDPOINT_PAD && b.hi < a.hi + ENDPOINT_PAD) {
        if (b.dirHi < 0) bBeforeA += w;
        else aBeforeB += w;
      }

      if (aBeforeB > bBeforeA) {
        pref[i * n + j] = aBeforeB - bBeforeA;
      } else if (bBeforeA > aBeforeB) {
        pref[j * n + i] = bBeforeA - aBeforeB;
      }
    }
  }

  // Greedy feedback-arc-minimizing topological sort (Kahn with tie-breaking)
  const inWeight = new Float64Array(n);
  const outWeight = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      const w = pref[i * n + j];
      if (w > 0) {
        outWeight[i] += w;
        inWeight[j] += w;
      }
    }
  }

  const remaining = new Uint8Array(n);
  remaining.fill(1);
  const orderIdx: number[] = [];

  for (let step = 0; step < n; step++) {
    // Prefer any node with inWeight === 0; if cycle exists, pick smallest (inWeight - outWeight)
    let best = -1;
    let bestZero = false;
    for (let i = 0; i < n; i++) {
      if (!remaining[i]) continue;
      const isZero = inWeight[i] <= 1e-6;
      if (best < 0) {
        best = i;
        bestZero = isZero;
        continue;
      }
      if (isZero && !bestZero) {
        best = i;
        bestZero = true;
        continue;
      }
      if (!isZero && bestZero) continue;

      if (!isZero) {
        const scoreI = inWeight[i] - outWeight[i];
        const scoreB = inWeight[best] - outWeight[best];
        if (Math.abs(scoreI - scoreB) > 1e-6) {
          if (scoreI < scoreB) best = i;
          continue;
        }
      }
      // Deterministic tie-breaker: smaller idealCoord, then smaller minCoord, then edgeId
      const si = cluster[i];
      const sb = cluster[best];
      if (Math.abs(si.idealCoord - sb.idealCoord) > 0.5) {
        if (si.idealCoord < sb.idealCoord) best = i;
      } else if (Math.abs(si.minCoord - sb.minCoord) > 0.5) {
        if (si.minCoord < sb.minCoord) best = i;
      } else if (si.edgeId < sb.edgeId) {
        best = i;
      }
    }

    orderIdx.push(best);
    remaining[best] = 0;
    for (let j = 0; j < n; j++) {
      if (!remaining[j]) continue;
      const w = pref[best * n + j];
      if (w > 0) inWeight[j] -= w;
      const wr = pref[j * n + best];
      if (wr > 0) outWeight[j] -= wr;
    }
  }

  const ordered = orderIdx.map((i) => cluster[i]);
  return {
    ordered,
    hasVcgEdge: (aOrdIdx: number, bOrdIdx: number) =>
      pref[orderIdx[aOrdIdx] * n + orderIdx[bOrdIdx]] > 0,
  };
}

/**
 * Assign exact world coordinates to a VCG-ordered cluster of movable segments
 * so every segment clears nodes, conflicting movable siblings, and overlapping
 * fixed port segments.
 */
function placeOrderedCluster(
  ordered: PolySeg[],
  hasVcgEdge: (a: number, b: number) => boolean,
  fixedSegs: PolySeg[],
): number[] {
  const k = ordered.length;
  if (k === 0) return [];

  // Precompute per-segment forbidden zones from overlapping fixed segments
  const fixedFor = (seg: PolySeg, gap: number): Array<[number, number]> => {
    const out: Array<[number, number]> = [];
    for (const f of fixedSegs) {
      if (f.edgeIdx === seg.edgeIdx) continue;
      if (!paddedIntervalsOverlap(seg.lo, seg.hi, f.lo, f.hi, ENDPOINT_PAD)) continue;
      const g = Math.min(gap, requiredGap(seg.strokeWidth, f.strokeWidth, false));
      out.push([f.coord - g, f.coord + g]);
    }
    return out;
  };

  // Single movable segment: simply move to closest legal coordinate to idealCoord
  if (k === 1) {
    const s = ordered[0];
    for (const g of [MIN_TRACK_GAP, 7, 5, 3]) {
      const free = subtractForbidden(s.minCoord, s.maxCoord, fixedFor(s, g));
      const c = closestAllowed(free, s.idealCoord);
      if (c !== null) return [round(c)];
    }
    return [round(Math.max(s.minCoord, Math.min(s.maxCoord, s.idealCoord)))];
  }

  // Compute DAG longest-path track indices (interval packing respecting VCG!)
  const tracks = new Int32Array(k);
  let numTracks = 1;
  for (let i = 0; i < k; i++) {
    let t = 0;
    for (let j = 0; j < i; j++) {
      if (paddedIntervalsOverlap(ordered[j].lo, ordered[j].hi, ordered[i].lo, ordered[i].hi, ENDPOINT_PAD)) {
        t = Math.max(t, tracks[j] + 1);
      } else if (hasVcgEdge(j, i)) {
        t = Math.max(t, tracks[j]);
      }
    }
    tracks[i] = t;
    if (t + 1 > numTracks) numTracks = t + 1;
  }

  // Compute common corridor & desired center
  let commonMin = -Infinity;
  let commonMax = Infinity;
  let idealSum = 0;
  for (const s of ordered) {
    if (s.minCoord > commonMin) commonMin = s.minCoord;
    if (s.maxCoord < commonMax) commonMax = s.maxCoord;
    idealSum += s.idealCoord;
  }
  const avgIdeal = idealSum / k;

  // Fast clean path: all segments share a spacious common band AND centered uniform tracks avoid fixed segs
  const maxW = Math.max(...ordered.map((s) => s.strokeWidth));
  const basePrefStep = requiredGap(maxW, maxW, true);
  const commonSpan = commonMax - commonMin;
  // Gently expand track spacing up to MAX_SPACIOUS_TRACK_GAP when a corridor has generous room,
  // improving legibility at overview zoom without drifting too close to bounding nodes.
  const prefStep =
    numTracks > 1 && commonSpan > (numTracks + 3) * basePrefStep
      ? round(Math.min(MAX_SPACIOUS_TRACK_GAP, Math.max(basePrefStep, commonSpan / (numTracks + 5))))
      : basePrefStep;
  const totalSpan = (numTracks - 1) * prefStep;
  if (commonSpan >= totalSpan) {
    const half = totalSpan * 0.5;
    const center = Math.max(commonMin + half, Math.min(commonMax - half, avgIdeal));
    const coords = new Array<number>(k);
    let fixedOk = true;
    for (let i = 0; i < k; i++) {
      const y = round(center - half + tracks[i] * prefStep);
      coords[i] = y;
      for (const f of fixedSegs) {
        if (f.edgeIdx === ordered[i].edgeIdx) continue;
        if (!paddedIntervalsOverlap(ordered[i].lo, ordered[i].hi, f.lo, f.hi, ENDPOINT_PAD)) continue;
        if (Math.abs(y - f.coord) < requiredGap(ordered[i].strokeWidth, f.strokeWidth, false) - EPS) {
          fixedOk = false;
          break;
        }
      }
      if (!fixedOk) break;
    }
    if (fixedOk) return coords;
  }

  // General exact 1D placer with fixed-segment avoidance and adaptive step compression
  const tryStep = (step: number, fixedGap: number): number[] | null => {
    const placed = new Array<number>(k);
    const frees: Array<Array<[number, number]>> = new Array(k);

    for (let i = 0; i < k; i++) {
      const s = ordered[i];
      const free = subtractForbidden(s.minCoord, s.maxCoord, fixedFor(s, fixedGap));
      frees[i] = free;
      if (free.length === 0) return null;

      let lb = s.minCoord;
      for (let j = 0; j < i; j++) {
        if (paddedIntervalsOverlap(ordered[j].lo, ordered[j].hi, s.lo, s.hi, ENDPOINT_PAD)) {
          lb = Math.max(lb, placed[j] + step);
        } else if (hasVcgEdge(j, i)) {
          lb = Math.max(lb, placed[j]);
        }
      }
      const c = firstAllowedAtOrAbove(free, lb);
      if (c === null) return null;
      placed[i] = c;
    }

    // Per-segment backward compaction pass: pull each segment from its greedy
    // `minCoord` floor toward its `idealCoord` without violating downstream
    // track spacing (`placed[j] - step`), VCG order, or fixed-segment exclusion
    // zones. Unlike a rigid-block shift, pinned bottom tracks cannot strand
    // upper exterior tracks far away in empty space.
    for (let i = k - 1; i >= 0; i--) {
      const s = ordered[i];
      let ub = s.maxCoord;
      for (let j = i + 1; j < k; j++) {
        if (paddedIntervalsOverlap(s.lo, s.hi, ordered[j].lo, ordered[j].hi, ENDPOINT_PAD)) {
          ub = Math.min(ub, placed[j] - step);
        } else if (hasVcgEdge(i, j)) {
          ub = Math.min(ub, placed[j]);
        }
      }
      const target = Math.min(ub, s.idealCoord);
      if (target <= placed[i] + 0.5) continue;
      // Pick the largest legal coordinate in frees[i] inside [placed[i], target]
      let bestCoord = placed[i];
      for (const [a, b] of frees[i]) {
        const lo = Math.max(a, placed[i]);
        const hi = Math.min(b, target);
        if (hi >= lo - EPS && hi > bestCoord) {
          bestCoord = hi;
        }
      }
      placed[i] = bestCoord;
    }

    return placed.map(round);
  };

  // Continuous binary search for the widest feasible uniform track spacing
  // (avoids discrete bucket jumps like 9.0px -> 8.2px when 8.9px fits cleanly).
  const fullPref = tryStep(prefStep, MIN_TRACK_GAP);
  if (fullPref) return fullPref;

  const minStepWithFullFixed = 3.0;
  let bestFullFixed = tryStep(minStepWithFullFixed, MIN_TRACK_GAP);
  if (bestFullFixed) {
    let lo = minStepWithFullFixed;
    let hi = prefStep;
    for (let iter = 0; iter < 8; iter++) {
      const mid = (lo + hi) * 0.5;
      const cand = tryStep(mid, MIN_TRACK_GAP);
      if (cand) {
        bestFullFixed = cand;
        lo = mid;
      } else {
        hi = mid;
      }
    }
    return bestFullFixed;
  }

  // Ultra-tight corridor: jointly taper track spacing and fixed-wire gap continuously
  const tryJointAlpha = (alpha: number): number[] | null =>
    tryStep(
      Math.max(1.5, MIN_TRACK_GAP * alpha),
      Math.max(2.5, MIN_TRACK_GAP * alpha),
    );
  let bestTight = tryJointAlpha(0.2);
  if (bestTight) {
    let lo = 0.2;
    let hi = 1.0;
    for (let iter = 0; iter < 8; iter++) {
      const mid = (lo + hi) * 0.5;
      const cand = tryJointAlpha(mid);
      if (cand) {
        bestTight = cand;
        lo = mid;
      } else {
        hi = mid;
      }
    }
    return bestTight;
  }

  // Last-resort even spread across each segment's own band (never identical coords)
  const out = new Array<number>(k);
  for (let i = 0; i < k; i++) {
    const s = ordered[i];
    const frac = numTracks > 1 ? tracks[i] / (numTracks - 1) : 0.5;
    out[i] = round(s.minCoord + (s.maxCoord - s.minCoord) * frac);
  }
  return out;
}

/** Run one orientation pass ("H" or "V") of channel track assignment & nudging. */
function runOrientationNudgePass(
  edges: RoutedEdge[],
  paths: AxisPath[],
  rects: Rect[],
  orient: Orient,
  idealMap: Map<string, number>,
): boolean {
  const isH = orient === "H";
  let anyMoved = false;

  for (let roundIdx = 0; roundIdx < 12; roundIdx++) {
    const fixedSegs: PolySeg[] = [];
    const movableSegs: PolySeg[] = [];

    for (let ei = 0; ei < edges.length; ei++) {
      const pts = paths[ei];
      if (!pts || pts.length < 2) continue;
      const m = pts.length - 1;
      const e = edges[ei];
      const bKey = pairBundleKey(e);

      for (let si = 0; si < m; si++) {
        const a = pts[si];
        const b = pts[si + 1];
        const segIsH = Math.abs(a.y - b.y) <= EPS;
        const segIsV = Math.abs(a.x - b.x) <= EPS;
        if ((isH && !segIsH) || (!isH && !segIsV)) continue;

        const coord = isH ? (a.y + b.y) * 0.5 : (a.x + b.x) * 0.5;
        const aLong = isH ? a.x : a.y;
        const bLong = isH ? b.x : b.y;
        const lo = Math.min(aLong, bLong);
        const hi = Math.max(aLong, bLong);
        const fixed = si === 0 || si === m - 1;

        const segKey = `${e.id}:${orient}:${si}`;
        if (!idealMap.has(segKey)) idealMap.set(segKey, coord);

        let dirLo: -1 | 1 = -1;
        let dirHi: -1 | 1 = 1;
        let fixedLo = false;
        let fixedHi = false;
        if (!fixed) {
          const prevPerp = isH ? pts[si - 1].y : pts[si - 1].x;
          const nextPerp = isH ? pts[si + 2].y : pts[si + 2].x;
          const dirAtA: -1 | 1 = prevPerp < coord ? -1 : 1;
          const dirAtB: -1 | 1 = nextPerp < coord ? -1 : 1;
          const fixAtA = si === 1;
          const fixAtB = si === m - 2;
          if (aLong <= bLong) {
            dirLo = dirAtA;
            dirHi = dirAtB;
            fixedLo = fixAtA;
            fixedHi = fixAtB;
          } else {
            dirLo = dirAtB;
            dirHi = dirAtA;
            fixedLo = fixAtB;
            fixedHi = fixAtA;
          }
        }

        const seg: PolySeg = {
          edgeIdx: ei,
          edgeId: e.id,
          bundleKey: bKey,
          segIdx: si,
          orient,
          fixed,
          coord,
          idealCoord: idealMap.get(segKey)!,
          lo,
          hi,
          dirLo,
          dirHi,
          fixedLo,
          fixedHi,
          minCoord: coord,
          maxCoord: coord,
          strokeWidth: e.strokeWidth,
        };

        if (fixed) {
          fixedSegs.push(seg);
        } else {
          const band = computeFeasibleBand(seg, e, pts, rects);
          seg.minCoord = band.minCoord;
          seg.maxCoord = band.maxCoord;
          movableSegs.push(seg);
        }
      }
    }

    if (movableSegs.length === 0) break;

    // Build neighborhood graph wide enough to bridge across a fixed-segment exclusion
    // zone (~21px) so segments on opposite sides of a fixed wire solve together instead
    // of jumping onto each other across rounds!
    const n = movableSegs.length;
    const adj: number[][] = Array.from({ length: n }, () => []);
    const hasViolation = new Uint8Array(n);
    const mergeRadius = Math.max(MAX_SPACIOUS_TRACK_GAP + 2, 2 * MIN_TRACK_GAP + 10);

    for (let i = 0; i < n; i++) {
      const a = movableSegs[i];
      for (const f of fixedSegs) {
        if (f.edgeIdx === a.edgeIdx) continue;
        if (!paddedIntervalsOverlap(a.lo, a.hi, f.lo, f.hi, ENDPOINT_PAD)) continue;
        if (Math.abs(a.coord - f.coord) < requiredGap(a.strokeWidth, f.strokeWidth, false) - EPS) {
          hasViolation[i] = 1;
          break;
        }
      }
      for (let j = i + 1; j < n; j++) {
        const b = movableSegs[j];
        if (a.edgeIdx === b.edgeIdx) continue;
        if (!paddedIntervalsOverlap(a.lo, a.hi, b.lo, b.hi, ENDPOINT_PAD)) continue;

        const sep = Math.abs(a.coord - b.coord);
        const minReq = requiredGap(a.strokeWidth, b.strokeWidth, false) - EPS;
        const prefReq = requiredGap(a.strokeWidth, b.strokeWidth, true) - EPS;
        const bandsOverlap = Math.min(a.maxCoord, b.maxCoord) > Math.max(a.minCoord, b.minCoord);

        const sameCorridorBundle =
          roundIdx === 0 &&
          a.bundleKey === b.bundleKey &&
          sep < 48 &&
          bandsOverlap;

        // If opposite-pointing fixed stubs attached to `a` and `b` collide collinearly,
        // merge `a` and `b` into the same VCG cluster so `orderClusterWithVCG` can order
        // the -1 stub strictly before the +1 stub (eliminating fixed-stub overlaps!).
        let fixedStubCollision = false;
        if (bandsOverlap && (a.fixedLo || a.fixedHi) && (b.fixedLo || b.fixedHi)) {
          const fixGap = fixedCollisionThreshold(a.strokeWidth, b.strokeWidth);
          const checkPair = (cA: number, dA: -1 | 1, fA: boolean, cB: number, dB: -1 | 1, fB: boolean) => {
            if (!fA || !fB || dA === dB) return false;
            if (Math.abs(cA - cB) >= fixGap) return false;
            // Currently overlapping iff the +1-pointing segment sits strictly before the -1-pointing segment
            return dA > 0 ? a.coord <= b.coord + ENDPOINT_PAD : b.coord <= a.coord + ENDPOINT_PAD;
          };
          fixedStubCollision =
            checkPair(a.lo, a.dirLo, a.fixedLo, b.lo, b.dirLo, b.fixedLo) ||
            checkPair(a.lo, a.dirLo, a.fixedLo, b.hi, b.dirHi, b.fixedHi) ||
            checkPair(a.hi, a.dirHi, a.fixedHi, b.lo, b.dirLo, b.fixedLo) ||
            checkPair(a.hi, a.dirHi, a.fixedHi, b.hi, b.dirHi, b.fixedHi);
        }

        if (sep < mergeRadius || sameCorridorBundle || fixedStubCollision) {
          adj[i].push(j);
          adj[j].push(i);
          if (
            sep < minReq ||
            fixedStubCollision ||
            (roundIdx === 0 && (sep < prefReq || sameCorridorBundle))
          ) {
            hasViolation[i] = 1;
            hasViolation[j] = 1;
          }
        }
      }
    }

    // Connected components — solve only components with an actual conflict
    const visited = new Uint8Array(n);
    const roundSimplified = new Set<number>();
    let movedThisRound = false;

    for (let i = 0; i < n; i++) {
      if (visited[i]) continue;
      const compIndices: number[] = [];
      const stack = [i];
      visited[i] = 1;
      let compNeedsSolve = false;
      while (stack.length > 0) {
        const u = stack.pop()!;
        compIndices.push(u);
        if (hasViolation[u]) compNeedsSolve = true;
        for (const v of adj[u]) {
          if (!visited[v]) {
            visited[v] = 1;
            stack.push(v);
          }
        }
      }
      if (!compNeedsSolve) continue;

      const compSet = new Set(compIndices);
      const cluster = compIndices.map((idx) => movableSegs[idx]);
      // Include non-cluster movable segments as avoidance barriers so a cluster that
      // overflows past a fixed wire can never land on top of a neighboring cluster!
      const barriers: PolySeg[] = [...fixedSegs];
      for (let oi = 0; oi < n; oi++) {
        if (!compSet.has(oi)) barriers.push(movableSegs[oi]);
      }
      const { ordered, hasVcgEdge } = orderClusterWithVCG(cluster);
      const newCoords = placeOrderedCluster(ordered, hasVcgEdge, barriers);

      const snapshots = new Map<number, AxisPath>();
      for (let ci = 0; ci < ordered.length; ci++) {
        const seg = ordered[ci];
        if (roundSimplified.has(seg.edgeIdx)) continue;
        const pts = paths[seg.edgeIdx];
        if (!pts || seg.segIdx < 0 || seg.segIdx + 1 >= pts.length) continue;
        if (!snapshots.has(seg.edgeIdx)) {
          snapshots.set(seg.edgeIdx, pts.map((pt) => ({ ...pt })));
        }
        const nc = newCoords[ci];
        if (isH) {
          pts[seg.segIdx] = { x: pts[seg.segIdx].x, y: nc };
          pts[seg.segIdx + 1] = { x: pts[seg.segIdx + 1].x, y: nc };
        } else {
          pts[seg.segIdx] = { x: nc, y: pts[seg.segIdx].y };
          pts[seg.segIdx + 1] = { x: nc, y: pts[seg.segIdx + 1].y };
        }
      }
      // Guarantee every nudged edge remains strictly 90° axis-aligned, self-intersection-free, and node-clear
      const revertedEdges = new Set<number>();
      for (const [edgeIdx, snap] of snapshots) {
        const simp = simplifyPath(paths[edgeIdx]);
        const reqMargin = pathClearOfNodes(snap, edges[edgeIdx], rects, MIN_NODE_CLEARANCE)
          ? MIN_NODE_CLEARANCE
          : 0.5;
        if (
          isAxisAligned(simp) &&
          !pathHasSelfIntersection(simp) &&
          pathClearOfNodes(simp, edges[edgeIdx], rects, reqMargin)
        ) {
          paths[edgeIdx] = simp;
          if (simp.length !== snap.length) roundSimplified.add(edgeIdx);
          // Check if actually moved
          if (
            simp.length !== snap.length ||
            simp.some((p, k) => Math.abs(p.x - snap[k].x) > 0.05 || Math.abs(p.y - snap[k].y) > 0.05)
          ) {
            movedThisRound = true;
            anyMoved = true;
          }
        } else {
          paths[edgeIdx] = snap;
          revertedEdges.add(edgeIdx);
        }
      }
      for (let ci = 0; ci < ordered.length; ci++) {
        const seg = ordered[ci];
        if (!revertedEdges.has(seg.edgeIdx) && !roundSimplified.has(seg.edgeIdx)) {
          seg.coord = newCoords[ci];
        }
      }
    }

    if (!movedThisRound) break;
  }

  return anyMoved;
}

/**
 * Collapse redundant 3-segment U-turns / backwards dogleg hooks (where a polyline
 * reverses direction across 5 consecutive vertices `A -> B -> C -> D -> E`) into
 * a single clean 90° corner whenever doing so is strictly node-clear, preserves
 * port exit/entry directions and stub clearance, and introduces zero collinear
 * overlaps with any other edge.
 */
function pruneRedundantHooks(
  edges: RoutedEdge[],
  paths: AxisPath[],
  rects: Rect[],
): boolean {
  let anyChanged = false;

  const hasOverlapWithOthers = (edgeIdx: number, cand: AxisPath): boolean => {
    for (let si = 0; si < cand.length - 1; si++) {
      const a = cand[si];
      const b = cand[si + 1];
      const isH = Math.abs(a.y - b.y) <= EPS;
      const coord = isH ? (a.y + b.y) * 0.5 : (a.x + b.x) * 0.5;
      const lo = isH ? Math.min(a.x, b.x) : Math.min(a.y, b.y);
      const hi = isH ? Math.max(a.x, b.x) : Math.max(a.y, b.y);
      if (hi - lo <= EPS) continue;

      for (let oi = 0; oi < paths.length; oi++) {
        if (oi === edgeIdx) continue;
        const opts = paths[oi];
        if (!opts || opts.length < 2) continue;
        for (let osi = 0; osi < opts.length - 1; osi++) {
          const oa = opts[osi];
          const ob = opts[osi + 1];
          const oIsH = Math.abs(oa.y - ob.y) <= EPS;
          if (oIsH !== isH) continue;
          const oCoord = isH ? (oa.y + ob.y) * 0.5 : (oa.x + ob.x) * 0.5;
          if (Math.abs(coord - oCoord) >= 4.5) continue;
          const oLo = isH ? Math.min(oa.x, ob.x) : Math.min(oa.y, ob.y);
          const oHi = isH ? Math.max(oa.x, ob.x) : Math.max(oa.y, ob.y);
          if (Math.min(hi, oHi) - Math.max(lo, oLo) > 1.0) {
            return true;
          }
        }
      }
    }
    return false;
  };

  const portDirOk = (edge: RoutedEdge, cand: AxisPath): boolean => {
    if (cand.length < 2) return false;
    const sDir = normalToDir(edge.sourcePort.outwardNormal);
    const tOutDir = normalToDir(edge.targetPort.outwardNormal);
    const dx0 = cand[1].x - cand[0].x;
    const dy0 = cand[1].y - cand[0].y;
    const sDot = dx0 * DIR_DX[sDir] + dy0 * DIR_DY[sDir];
    const minS = cand.length > 2 ? Math.min(MIN_STUB_SRC, 10) : 2;
    if (sDot < minS - EPS) return false;
    const n = cand.length;
    const dx1 = cand[n - 2].x - cand[n - 1].x;
    const dy1 = cand[n - 2].y - cand[n - 1].y;
    const tDot = dx1 * DIR_DX[tOutDir] + dy1 * DIR_DY[tOutDir];
    const minT = cand.length > 2 ? Math.min(MIN_STUB_TGT, 14) : 2;
    if (tDot < minT - EPS) return false;
    return true;
  };

  for (let ei = 0; ei < edges.length; ei++) {
    let improved = true;
    while (improved) {
      improved = false;
      const pts = paths[ei];
      if (!pts || pts.length < 5) break;
      const edge = edges[ei];

      for (let k = 0; k <= pts.length - 5; k++) {
        const A = pts[k];
        const B = pts[k + 1];
        const C = pts[k + 2];
        const D = pts[k + 3];
        const E = pts[k + 4];
        const abH = Math.abs(A.y - B.y) <= EPS;
        const reversal = abH
          ? (B.x - A.x) * (D.x - C.x) < -EPS || (C.y - B.y) * (E.y - D.y) < -EPS
          : (B.y - A.y) * (D.y - C.y) < -EPS || (C.x - B.x) * (E.x - D.x) < -EPS;
        if (!reversal) continue;

        const corner = abH ? { x: D.x, y: A.y } : { x: A.x, y: D.y };
        const cand = simplifyPath([...pts.slice(0, k + 1), corner, ...pts.slice(k + 4)]);
        if (cand.length >= pts.length) continue;
        if (!isAxisAligned(cand) || pathHasSelfIntersection(cand)) continue;
        if (!portDirOk(edge, cand)) continue;
        const reqClear = pathClearOfNodes(pts, edge, rects, MIN_NODE_CLEARANCE)
          ? MIN_NODE_CLEARANCE
          : 0.5;
        if (!pathClearOfNodes(cand, edge, rects, reqClear)) continue;
        if (hasOverlapWithOthers(ei, cand)) continue;

        paths[ei] = cand;
        anyChanged = true;
        improved = true;
        break;
      }
    }
  }

  return anyChanged;
}

/**
 * Enforce the tapered anti-jitter rule: any turn followed by a turn of the
 * opposite direction carries a smooth, monotonically decaying cost
 * (`oppositeTurnJitterCost(jogLen)`). Tightest jitters are addressed first by
 * collapsing the jog straight (shifting a movable leg or snapping port(s) within
 * legal H2 bounds), or—when an obstacle genuinely blocks a straight line—widening
 * the jog along the smooth marginal-gain vs. added-length trade-off.
 */
function eliminateOppositeTurnJitters(
  nodes: PlacedNode[],
  allEdges: RoutedEdge[],
  edges: RoutedEdge[],
  paths: AxisPath[],
  rects: Rect[],
): boolean {
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const edgeById = new Map(allEdges.map((e) => [e.id, e]));
  let anyChanged = false;

  // Weight on added wire length when widening a forced jog; balances the marginal
  // derivative of `oppositeTurnJitterCost` naturally near ~2 track pitches (~26px).
  const WIDEN_LEN_WEIGHT = 55;

  const isOppositeTurn = (A: Point2D, B: Point2D, C: Point2D, D: Point2D): boolean => {
    const ux1 = B.x - A.x;
    const uy1 = B.y - A.y;
    const ux2 = C.x - B.x;
    const uy2 = C.y - B.y;
    const ux3 = D.x - C.x;
    const uy3 = D.y - C.y;
    const l1 = Math.hypot(ux1, uy1);
    const l2 = Math.hypot(ux2, uy2);
    const l3 = Math.hypot(ux3, uy3);
    if (l1 <= EPS || l2 <= EPS || l3 <= EPS) return false;
    const s1 = (ux1 * uy2 - uy1 * ux2) / (l1 * l2);
    const s2 = (ux2 * uy3 - uy2 * ux3) / (l2 * l3);
    return s1 * s2 < -0.5;
  };

  const pathJitterCost = (pts: AxisPath): number => {
    let cost = 0;
    for (let k = 0; k + 3 < pts.length; k++) {
      const A = pts[k];
      const B = pts[k + 1];
      const C = pts[k + 2];
      const D = pts[k + 3];
      if (isOppositeTurn(A, B, C, D)) {
        cost += oppositeTurnJitterCost(Math.hypot(C.x - B.x, C.y - B.y));
      }
    }
    return cost;
  };

  const pathWireLength = (pts: AxisPath): number => {
    let len = 0;
    for (let i = 0; i + 1 < pts.length; i++) {
      len += Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].y - pts[i].y);
    }
    return len;
  };

  const pathScore = (pts: AxisPath, lenWeight: number): number =>
    pathJitterCost(pts) + Math.max(0, pts.length - 2) * BEND_PENALTY + lenWeight * pathWireLength(pts);

  const hasOverlapWithOthers = (edgeIdx: number, cand: AxisPath): boolean => {
    for (let si = 0; si < cand.length - 1; si++) {
      const a = cand[si];
      const b = cand[si + 1];
      const isH = Math.abs(a.y - b.y) <= EPS;
      const coord = isH ? (a.y + b.y) * 0.5 : (a.x + b.x) * 0.5;
      const lo = isH ? Math.min(a.x, b.x) : Math.min(a.y, b.y);
      const hi = isH ? Math.max(a.x, b.x) : Math.max(a.y, b.y);
      if (hi - lo <= EPS) continue;

      for (let oi = 0; oi < paths.length; oi++) {
        if (oi === edgeIdx) continue;
        const opts = paths[oi];
        if (!opts || opts.length < 2) continue;
        for (let osi = 0; osi < opts.length - 1; osi++) {
          const oa = opts[osi];
          const ob = opts[osi + 1];
          const oIsH = Math.abs(oa.y - ob.y) <= EPS;
          if (oIsH !== isH) continue;
          const oCoord = isH ? (oa.y + ob.y) * 0.5 : (oa.x + ob.x) * 0.5;
          if (Math.abs(coord - oCoord) >= 4.5) continue;
          const oLo = isH ? Math.min(oa.x, ob.x) : Math.min(oa.y, ob.y);
          const oHi = isH ? Math.max(oa.x, ob.x) : Math.max(oa.y, ob.y);
          if (Math.min(hi, oHi) - Math.max(lo, oLo) > 1.0) {
            return true;
          }
        }
      }
    }
    return false;
  };

  const portDirOk = (edge: RoutedEdge, cand: AxisPath): boolean => {
    if (cand.length < 2) return false;
    const sDir = normalToDir(edge.sourcePort.outwardNormal);
    const tOutDir = normalToDir(edge.targetPort.outwardNormal);
    const dx0 = cand[1].x - cand[0].x;
    const dy0 = cand[1].y - cand[0].y;
    const sDot = dx0 * DIR_DX[sDir] + dy0 * DIR_DY[sDir];
    const minS = cand.length > 2 ? Math.min(MIN_STUB_SRC, 10) : 2;
    if (sDot < minS - EPS) return false;
    const n = cand.length;
    const dx1 = cand[n - 2].x - cand[n - 1].x;
    const dy1 = cand[n - 2].y - cand[n - 1].y;
    const tDot = dx1 * DIR_DX[tOutDir] + dy1 * DIR_DY[tOutDir];
    const minT = cand.length > 2 ? Math.min(MIN_STUB_TGT, 14) : 2;
    if (tDot < minT - EPS) return false;
    return true;
  };

  const portFreeBand = (node: PlacedNode, port: PortAssignment): [number, number] => {
    const isNS = port.side === "N" || port.side === "S";
    const sideStart = isNS ? node.x : node.y;
    const sideLen = isNS ? node.width : node.height;
    const sidePorts = node.ports
      .filter((p) => p.side === port.side)
      .sort((a, b) => (isNS ? a.point.x - b.point.x : a.point.y - b.point.y));
    const idx = sidePorts.findIndex((p) => p.edgeId === port.edgeId && p.end === port.end);
    const curC = isNS ? port.point.x : port.point.y;
    if (idx < 0) return [curC, curC];

    const swCur = edgeById.get(port.edgeId)?.strokeWidth ?? 1.75;
    const pad = Math.min(8, Math.max(4.5, port.paintedHalfWidth + 2.5));
    let lo = Math.min(sideStart + pad, curC);
    let hi = Math.max(sideStart + sideLen - pad, curC);

    if (idx > 0) {
      const prev = sidePorts[idx - 1];
      const swPrev = edgeById.get(prev.edgeId)?.strokeWidth ?? 1.75;
      const req = 3 * Math.max(swPrev, swCur) + prev.paintedHalfWidth + port.paintedHalfWidth + 0.6;
      const prevC = isNS ? prev.point.x : prev.point.y;
      lo = Math.max(lo, prevC + Math.min(curC - prevC, req));
    }
    if (idx + 1 < sidePorts.length) {
      const next = sidePorts[idx + 1];
      const swNext = edgeById.get(next.edgeId)?.strokeWidth ?? 1.75;
      const req = 3 * Math.max(swCur, swNext) + port.paintedHalfWidth + next.paintedHalfWidth + 0.6;
      const nextC = isNS ? next.point.x : next.point.y;
      hi = Math.min(hi, nextC - Math.min(nextC - curC, req));
    }
    if (lo > hi) return [curC, curC];
    return [lo, hi];
  };

  const applyPortCoord = (node: PlacedNode, port: PortAssignment, coord: number): void => {
    const isNS = port.side === "N" || port.side === "S";
    const c = round(coord);
    const apply = (p: PortAssignment) => {
      if (isNS) {
        p.point = { x: c, y: p.point.y };
        p.normX = Math.max(0.005, Math.min(0.995, (c - node.x) / Math.max(1, node.width)));
      } else {
        p.point = { x: p.point.x, y: c };
        p.normY = Math.max(0.005, Math.min(0.995, (c - node.y) / Math.max(1, node.height)));
      }
    };
    apply(port);
    const matching = node.ports.find((p) => p.edgeId === port.edgeId && p.end === port.end);
    if (matching && matching !== port) apply(matching);
  };

  for (let pass = 0; pass < 3; pass++) {
    let passChanged = false;
    // Process edges with highest tapered jitter cost first so tightest jitters claim slack first
    const edgeOrder = edges
      .map((_, ei) => ({ ei, cost: paths[ei] ? pathJitterCost(paths[ei]) : 0 }))
      .filter((r) => r.cost > 1)
      .sort((a, b) => b.cost - a.cost || a.ei - b.ei);

    for (const { ei } of edgeOrder) {
      let improved = true;
      while (improved) {
        improved = false;
        const pts = paths[ei];
        if (!pts || pts.length < 4) break;
        const edge = edges[ei];
        const curJitterCost = pathJitterCost(pts);
        if (curJitterCost <= 1) break;

        // Collect all opposite-turn jogs on this path, highest jitter cost first
        const jogs: Array<{ k: number; jogLen: number; cost: number }> = [];
        for (let k = 0; k + 3 < pts.length; k++) {
          const A = pts[k];
          const B = pts[k + 1];
          const C = pts[k + 2];
          const D = pts[k + 3];
          if (!isOppositeTurn(A, B, C, D)) continue;
          const jogLen = Math.hypot(C.x - B.x, C.y - B.y);
          const cost = oppositeTurnJitterCost(jogLen);
          if (cost > 1) jogs.push({ k, jogLen, cost });
        }
        jogs.sort((a, b) => b.cost - a.cost || a.k - b.k);

        for (const { k, jogLen } of jogs) {
          const A = pts[k];
          const B = pts[k + 1];
          const C = pts[k + 2];

          const s0H = Math.abs(A.y - B.y) <= EPS;
          const coord0 = s0H ? A.y : A.x;
          const coord2 = s0H ? C.y : C.x;

          const tryCommit = (
            rawCand: AxisPath,
            lenWeight: number,
            srcShift?: number,
            tgtShift?: number,
          ): boolean => {
            const cand = simplifyPath(rawCand);
            if (!isAxisAligned(cand) || pathHasSelfIntersection(cand)) return false;
            if (pathScore(cand, lenWeight) >= pathScore(pts, lenWeight) - 25) return false;
            if (!portDirOk(edge, cand)) return false;
        const reqClear = pathClearOfNodes(pts, edge, rects, MIN_NODE_CLEARANCE)
          ? MIN_NODE_CLEARANCE
          : 0.5;
        if (!pathClearOfNodes(cand, edge, rects, reqClear)) return false;
            if (hasOverlapWithOthers(ei, cand)) return false;

            if (srcShift !== undefined) {
              const sNode = nodeById.get(edge.sourceId);
              if (sNode) applyPortCoord(sNode, edge.sourcePort, srcShift);
            }
            if (tgtShift !== undefined) {
              const tNode = nodeById.get(edge.targetId);
              if (tNode) applyPortCoord(tNode, edge.targetPort, tgtShift);
            }
            paths[ei] = cand;
            anyChanged = true;
            passChanged = true;
            improved = true;
            return true;
          };

          // 1. Interior segment collapse: align movable s2 onto s0, or movable s0 onto s2
          if (k + 3 < pts.length - 1) {
            const cand = pts.map((pt) => ({ ...pt }));
            if (s0H) {
              cand[k + 2].y = coord0;
              cand[k + 3].y = coord0;
            } else {
              cand[k + 2].x = coord0;
              cand[k + 3].x = coord0;
            }
            if (tryCommit(cand, 1)) break;
          }
          if (k > 0) {
            const cand = pts.map((pt) => ({ ...pt }));
            if (s0H) {
              cand[k].y = coord2;
              cand[k + 1].y = coord2;
            } else {
              cand[k].x = coord2;
              cand[k + 1].x = coord2;
            }
            if (tryCommit(cand, 1)) break;
          }

          // 2. Port-attached collapse within legal H2 port bounds
          const sNode = nodeById.get(edge.sourceId);
          const tNode = nodeById.get(edge.targetId);

          if (k === 0 && pts.length === 4 && sNode && tNode) {
            const [loS, hiS] = portFreeBand(sNode, edge.sourcePort);
            const [loT, hiT] = portFreeBand(tNode, edge.targetPort);
            const lo = Math.max(loS, loT);
            const hi = Math.min(hiS, hiT);
            if (lo <= hi + 1e-3) {
              const mid = round(Math.max(lo, Math.min(hi, 0.5 * (coord0 + coord2))));
              const tries = [mid, round(Math.max(lo, Math.min(hi, coord2))), round(Math.max(lo, Math.min(hi, coord0)))];
              let committed = false;
              for (const c of tries) {
                const p0 = s0H ? { x: pts[0].x, y: c } : { x: c, y: pts[0].y };
                const p3 = s0H ? { x: pts[3].x, y: c } : { x: c, y: pts[3].y };
                if (tryCommit([p0, p3], 1, c, c)) {
                  committed = true;
                  break;
                }
              }
              if (committed) break;
            }
          }

          if (k === 0 && pts.length >= 5 && sNode) {
            const [loS, hiS] = portFreeBand(sNode, edge.sourcePort);
            if (coord2 >= loS - 1e-3 && coord2 <= hiS + 1e-3) {
              const c = round(Math.max(loS, Math.min(hiS, coord2)));
              const cand = pts.map((pt) => ({ ...pt }));
              if (s0H) {
                cand[0].y = c;
                cand[1].y = c;
              } else {
                cand[0].x = c;
                cand[1].x = c;
              }
              if (tryCommit(cand, 1, c, undefined)) break;
            }
          }

          if (k + 3 === pts.length - 1 && pts.length >= 5 && tNode) {
            const [loT, hiT] = portFreeBand(tNode, edge.targetPort);
            if (coord0 >= loT - 1e-3 && coord0 <= hiT + 1e-3) {
              const c = round(Math.max(loT, Math.min(hiT, coord0)));
              const cand = pts.map((pt) => ({ ...pt }));
              if (s0H) {
                cand[k + 2].y = c;
                cand[k + 3].y = c;
              } else {
                cand[k + 2].x = c;
                cand[k + 3].x = c;
              }
              if (tryCommit(cand, 1, undefined, c)) break;
            }
          }

          // 3. If collapsing straight is blocked by an obstacle or parallel track,
          // smoothly test candidate wider steps (evaluated against the tapered
          // marginal jitter reduction vs. WIDEN_LEN_WEIGHT * added wire length).
          const sign = coord2 >= coord0 ? 1 : -1;
          const widenTargets = [
            OPPOSITE_TURN_REF_LEN * 1.9,
            OPPOSITE_TURN_REF_LEN * 1.45,
            OPPOSITE_TURN_REF_LEN * 1.15,
          ].filter((w) => w > jogLen + 2.5);

          let widened = false;
          for (const want of widenTargets) {
            if (k + 3 < pts.length - 1) {
              const targetC = round(coord0 + sign * want);
              const cand = pts.map((pt) => ({ ...pt }));
              if (s0H) {
                cand[k + 2].y = targetC;
                cand[k + 3].y = targetC;
              } else {
                cand[k + 2].x = targetC;
                cand[k + 3].x = targetC;
              }
              if (tryCommit(cand, WIDEN_LEN_WEIGHT)) {
                widened = true;
                break;
              }
            }
            if (k > 0) {
              const targetC = round(coord2 - sign * want);
              const cand = pts.map((pt) => ({ ...pt }));
              if (s0H) {
                cand[k].y = targetC;
                cand[k + 1].y = targetC;
              } else {
                cand[k].x = targetC;
                cand[k + 1].x = targetC;
              }
              if (tryCommit(cand, WIDEN_LEN_WEIGHT)) {
                widened = true;
                break;
              }
            }
            if (k === 0 && pts.length === 4 && sNode && tNode) {
              const [loS, hiS] = portFreeBand(sNode, edge.sourcePort);
              const [loT, hiT] = portFreeBand(tNode, edge.targetPort);
              const candS = round(coord2 - sign * want);
              if (candS >= loS - 1e-3 && candS <= hiS + 1e-3) {
                const c = round(Math.max(loS, Math.min(hiS, candS)));
                const cand = pts.map((pt) => ({ ...pt }));
                if (s0H) {
                  cand[0].y = c;
                  cand[1].y = c;
                } else {
                  cand[0].x = c;
                  cand[1].x = c;
                }
                if (tryCommit(cand, WIDEN_LEN_WEIGHT, c, undefined)) {
                  widened = true;
                  break;
                }
              }
              const candT = round(coord0 + sign * want);
              if (candT >= loT - 1e-3 && candT <= hiT + 1e-3) {
                const c = round(Math.max(loT, Math.min(hiT, candT)));
                const cand = pts.map((pt) => ({ ...pt }));
                if (s0H) {
                  cand[2].y = c;
                  cand[3].y = c;
                } else {
                  cand[2].x = c;
                  cand[3].x = c;
                }
                if (tryCommit(cand, WIDEN_LEN_WEIGHT, undefined, c)) {
                  widened = true;
                  break;
                }
              }
            }
          }
          if (widened) break;
        }
      }
    }
    if (!passChanged) break;
  }

  return anyChanged;
}

/** Recompute world bounding box covering all nodes and orthogonal edges. */
function computeOrthogonalBounds(nodes: PlacedNode[], edges: RoutedEdge[]): Rect2D {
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
    const pad = Math.max(e.strokeWidth, e.arrowWidth * 0.5) + 4;
    const pts = [e.sourcePort.point, ...e.waypoints, e.targetPort.point];
    for (const p of pts) {
      if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
      x0 = Math.min(x0, p.x - pad);
      y0 = Math.min(y0, p.y - pad);
      x1 = Math.max(x1, p.x + pad);
      y1 = Math.max(y1, p.y + pad);
    }
  }
  return {
    x: round(x0),
    y: round(y0),
    width: round(Math.max(1, x1 - x0)),
    height: round(Math.max(1, y1 - y0)),
  };
}

/**
 * Compute interior waypoints for one edge so the rendered polyline uses only
 * horizontal and vertical segments. Exported for single-edge callers/tests.
 */
export function orthogonalWaypoints(edge: RoutedEdge, nodes: PlacedNode[]): Point2D[] {
  if (edge.sourceId === edge.targetId) return edge.waypoints;
  const rects = nodes.map(rectOf);
  const { baseXs, baseYs } = buildStructuralGrid(rects);
  const emptyState: Stage1State = { hSegs: [], vSegs: [] };

  const direct = tryDirect01Bend(edge, rects, NODE_CLEARANCE) ?? tryDirect01Bend(edge, rects, MIN_NODE_CLEARANCE);
  if (direct && isAxisAligned(direct)) return direct.slice(1, -1);

  for (const m of [NODE_CLEARANCE, MIN_NODE_CLEARANCE, 1, 0]) {
    const path = routeWithAStar(edge, rects, baseXs, baseYs, emptyState, m);
    if (path && isAxisAligned(path)) return path.slice(1, -1);
  }

  const start = edge.sourcePort.point;
  const end = edge.targetPort.point;
  const fallback = simplifyPath(
    isHorizDir(normalToDir(edge.sourcePort.outwardNormal))
      ? [start, { x: end.x, y: start.y }, end]
      : [start, { x: start.x, y: end.y }, end],
  );
  return fallback.slice(1, -1);
}

/** Run Stage 1 (1A direct + 1B coherent Z-bundles + 1B.5 U-shapes + 1C A*) on aligned non-self edges. */
function runStage1Routing(
  nonSelfEdges: RoutedEdge[],
  rects: Rect[],
  baseXs: number[],
  baseYs: number[],
  crossingPenalty = CROSSING_PENALTY,
): AxisPath[] {
  const stage1State: Stage1State = { hSegs: [], vSegs: [] };
  const paths: AxisPath[] = new Array(nonSelfEdges.length);

  // Group facing-port bundles so siblings share the same Stage-1 corridor whenever possible
  const bundleGroups = new Map<string, number[]>();
  for (let i = 0; i < nonSelfEdges.length; i++) {
    const e = nonSelfEdges[i];
    const srcDir = normalToDir(e.sourcePort.outwardNormal);
    const tgtOutDir = normalToDir(e.targetPort.outwardNormal);
    const key =
      srcDir === oppositeDir(tgtOutDir)
        ? `${pairBundleKey(e)}|${isHorizDir(srcDir) ? "H" : "V"}`
        : `single:${i}`;
    let grp = bundleGroups.get(key);
    if (!grp) {
      grp = [];
      bundleGroups.set(key, grp);
    }
    grp.push(i);
  }

  // Stage 1A: Fast-path all clean 0-bend straight and 1-bend L-shape edges first
  const remainingIndices: number[] = [];
  for (let i = 0; i < nonSelfEdges.length; i++) {
    const e = nonSelfEdges[i];
    const direct =
      tryDirect01Bend(e, rects, NODE_CLEARANCE) ??
      tryDirect01Bend(e, rects, MIN_NODE_CLEARANCE);
    if (direct && isAxisAligned(direct)) {
      paths[i] = direct;
      recordStage1Path(e.id, direct, stage1State);
    } else {
      remainingIndices.push(i);
    }
  }

  // Stage 1B: Coherent 2-bend Z-shapes for facing bundles
  const stillRemaining: number[] = [];
  const handled = new Set<number>();

  // Sort bundles deterministically by size descending so large buses claim wide corridors first
  const sortedBundles = [...bundleGroups.values()]
    .map((idxs) => idxs.filter((i) => !paths[i]))
    .filter((idxs) => idxs.length > 0)
    .sort((a, b) => b.length - a.length || nonSelfEdges[a[0]].id.localeCompare(nonSelfEdges[b[0]].id));

  for (const idxs of sortedBundles) {
    const first = nonSelfEdges[idxs[0]];
    const srcDir = normalToDir(first.sourcePort.outwardNormal);
    const tgtOutDir = normalToDir(first.targetPort.outwardNormal);
    if (srcDir === oppositeDir(tgtOutDir)) {
      const horiz = isHorizDir(srcDir);
      const gridLines = horiz ? baseXs : baseYs;
      // Compute midpoint between bundle ports
      let midSum = 0;
      for (const i of idxs) {
        const e = nonSelfEdges[i];
        midSum += horiz
          ? (e.sourcePort.point.x + e.targetPort.point.x) * 0.5
          : (e.sourcePort.point.y + e.targetPort.point.y) * 0.5;
      }
      const bundleMid = midSum / idxs.length;
      // Include corridor offsets around bundleMid so secondary bundles can choose
      // crossing-free tracks cleanly above/below earlier larger buses.
      const extraCoords = [bundleMid];
      for (const delta of [-90, -54, -24, 24, 54, 90]) {
        extraCoords.push(bundleMid + delta);
      }
      const candCoords = insertSortedUnique(gridLines, extraCoords, 4.0);

      let bestCoord: number | null = null;
      let bestClearCount = 0;
      let bestScore = Infinity;
      let bestMargin = MIN_NODE_CLEARANCE;

      const corridorWallDistance = (c: number, sampleIdx: number): number => {
        const e = nonSelfEdges[sampleIdx];
        const loLong = horiz
          ? Math.min(e.sourcePort.point.y, e.targetPort.point.y)
          : Math.min(e.sourcePort.point.x, e.targetPort.point.x);
        const hiLong = horiz
          ? Math.max(e.sourcePort.point.y, e.targetPort.point.y)
          : Math.max(e.sourcePort.point.x, e.targetPort.point.x);
        let minWall = Infinity;
        for (const r of rects) {
          const rLo = horiz ? r.top : r.left;
          const rHi = horiz ? r.bottom : r.right;
          if (rHi + MIN_NODE_CLEARANCE < loLong || rLo - MIN_NODE_CLEARANCE > hiLong) continue;
          const rPerpLo = horiz ? r.left : r.top;
          const rPerpHi = horiz ? r.right : r.bottom;
          if (rPerpHi <= c) minWall = Math.min(minWall, c - rPerpHi);
          else if (rPerpLo >= c) minWall = Math.min(minWall, rPerpLo - c);
        }
        return minWall;
      };

      const candidateInteractionCost = (cand: AxisPath): number => {
        let cost = 0;
        for (let si = 0; si < cand.length - 1; si++) {
          const a = cand[si];
          const b = cand[si + 1];
          const isFixedSeg = si === 0 || si === cand.length - 2;
          if (Math.abs(a.y - b.y) <= EPS) {
            const y = (a.y + b.y) * 0.5;
            const lo = Math.min(a.x, b.x);
            const hi = Math.max(a.x, b.x);
            for (const vs of stage1State.vSegs) {
              if (vs.x > lo + EPS && vs.x < hi - EPS && y > vs.lo + EPS && y < vs.hi - EPS) {
                cost += 400;
              }
            }
            if (isFixedSeg) {
              for (const hs of stage1State.hSegs) {
                if (hs.fixed && paddedIntervalsOverlap(lo, hi, hs.lo, hs.hi, ENDPOINT_PAD)) {
                  cost += fixedWireProximityCost(Math.abs(hs.y - y), 600);
                }
              }
            }
          } else {
            const x = (a.x + b.x) * 0.5;
            const lo = Math.min(a.y, b.y);
            const hi = Math.max(a.y, b.y);
            for (const hs of stage1State.hSegs) {
              if (hs.y > lo + EPS && hs.y < hi - EPS && x > hs.lo + EPS && x < hs.hi - EPS) {
                cost += 400;
              }
            }
            if (isFixedSeg) {
              for (const vs of stage1State.vSegs) {
                if (vs.fixed && paddedIntervalsOverlap(lo, hi, vs.lo, vs.hi, ENDPOINT_PAD)) {
                  cost += fixedWireProximityCost(Math.abs(vs.x - x), 600);
                }
              }
            }
          }
        }
        return cost;
      };

      for (const c of candCoords) {
        let clearCount = 0;
        let firstClear = -1;
        let interactionSum = 0;
        for (const i of idxs) {
          const cand = buildZCandidate(nonSelfEdges[i], c);
          if (cand && pathClearOfNodes(cand, nonSelfEdges[i], rects, MIN_NODE_CLEARANCE)) {
            clearCount++;
            if (firstClear < 0) firstClear = i;
            interactionSum += candidateInteractionCost(cand);
          }
        }
        if (clearCount === 0) continue;
        const wallDist = corridorWallDistance(c, firstClear);
        const neededHalf = idxs.length * PREFERRED_TRACK_GAP * 0.5 + NODE_CLEARANCE;
        const wallPenalty = wallDist < neededHalf ? (neededHalf - wallDist) * 4 : 0;
        // Smooth wall-proximity penalty between MIN_NODE_CLEARANCE and NODE_CLEARANCE
        // instead of a lexicographic cliff between 13.9px and 14.0px!
        const tightMarginPenalty =
          wallDist < NODE_CLEARANCE
            ? 180 *
              Math.pow(
                (NODE_CLEARANCE - Math.max(MIN_NODE_CLEARANCE, wallDist)) /
                  Math.max(1, NODE_CLEARANCE - MIN_NODE_CLEARANCE),
                2,
              )
            : 0;
        const candScore =
          Math.abs(c - bundleMid) + wallPenalty + tightMarginPenalty + interactionSum / clearCount;
        if (
          clearCount > bestClearCount ||
          (clearCount === bestClearCount && candScore < bestScore)
        ) {
          bestClearCount = clearCount;
          bestCoord = c;
          bestScore = candScore;
          bestMargin = MIN_NODE_CLEARANCE;
        }
      }

      if (bestCoord !== null) {
        for (const i of idxs) {
          const cand = buildZCandidate(nonSelfEdges[i], bestCoord);
          if (cand && pathClearOfNodes(cand, nonSelfEdges[i], rects, bestMargin)) {
            paths[i] = cand;
            recordStage1Path(nonSelfEdges[i].id, cand, stage1State);
            handled.add(i);
          }
        }
      }
    }
  }

  for (const i of remainingIndices) {
    if (handled.has(i)) continue;
    // Stage 1B.5: Clean 2-bend U-shape for same-facing ports (N<->N, S<->S, E<->E, W<->W)
    const e = nonSelfEdges[i];
    const srcDir = normalToDir(e.sourcePort.outwardNormal);
    const tgtOutDir = normalToDir(e.targetPort.outwardNormal);
    if (srcDir === tgtOutDir) {
      const horiz = isHorizDir(srcDir);
      const sVal = horiz ? e.sourcePort.point.x : e.sourcePort.point.y;
      const tVal = horiz ? e.targetPort.point.x : e.targetPort.point.y;
      const dirSign = horiz ? DIR_DX[srcDir] : DIR_DY[srcDir];
      const baseOuter =
        dirSign > 0
          ? Math.max(sVal + MIN_STUB_SRC, tVal + MIN_STUB_TGT)
          : Math.min(sVal - MIN_STUB_SRC, tVal - MIN_STUB_TGT);
      const uCandidates = [
        baseOuter,
        baseOuter + dirSign * PREFERRED_TRACK_GAP,
        baseOuter + dirSign * OUTER_MARGIN,
      ];
      let bestU: AxisPath | null = null;
      for (const m of [NODE_CLEARANCE, MIN_NODE_CLEARANCE]) {
        for (const c of uCandidates) {
          const cand = buildUCandidate(e, c);
          if (cand && pathClearOfNodes(cand, e, rects, m)) {
            bestU = cand;
            break;
          }
        }
        if (bestU) break;
      }
      if (bestU) {
        paths[i] = bestU;
        recordStage1Path(e.id, bestU, stage1State);
        handled.add(i);
        continue;
      }
    }
    stillRemaining.push(i);
  }

  // Stage 1C: General obstacle-aware directional A* for all remaining edges.
  // Group siblings sharing the same (pair, srcSide, tgtSide) so multi-edge
  // perpendicular bundles route consecutively from innermost to outermost.
  const remBundleSize = new Map<string, number>();
  const remBundleKey = (e: RoutedEdge) => {
    const aFirst = e.sourceId < e.targetId;
    const nA = aFirst ? e.sourceId : e.targetId;
    const nB = aFirst ? e.targetId : e.sourceId;
    const sA = aFirst ? e.sourcePort.side : e.targetPort.side;
    const sB = aFirst ? e.targetPort.side : e.sourcePort.side;
    return `${nA}\0${sA}\0${nB}\0${sB}`;
  };
  for (const idx of stillRemaining) {
    const k = remBundleKey(nonSelfEdges[idx]);
    remBundleSize.set(k, (remBundleSize.get(k) ?? 0) + 1);
  }
  stillRemaining.sort((ia, ib) => {
    const ea = nonSelfEdges[ia];
    const eb = nonSelfEdges[ib];
    const ka = remBundleKey(ea);
    const kb = remBundleKey(eb);
    const sa = remBundleSize.get(ka) ?? 1;
    const sb = remBundleSize.get(kb) ?? 1;
    if (sa !== sb) return sb - sa;
    if (ka !== kb) return ka.localeCompare(kb);
    const da =
      Math.abs(ea.sourcePort.point.x - ea.targetPort.point.x) +
      Math.abs(ea.sourcePort.point.y - ea.targetPort.point.y);
    const db =
      Math.abs(eb.sourcePort.point.x - eb.targetPort.point.x) +
      Math.abs(eb.sourcePort.point.y - eb.targetPort.point.y);
    return da - db || ea.id.localeCompare(eb.id);
  });

  const countPathCrossings = (cand: AxisPath): number => {
    let x = 0;
    for (let si = 1; si < cand.length; si++) {
      const a = cand[si - 1];
      const b = cand[si];
      if (Math.abs(a.y - b.y) <= EPS) {
        const y = (a.y + b.y) * 0.5;
        const lo = Math.min(a.x, b.x);
        const hi = Math.max(a.x, b.x);
        for (const vs of stage1State.vSegs) {
          if (vs.x > lo + EPS && vs.x < hi - EPS && y > vs.lo + EPS && y < vs.hi - EPS) x++;
        }
      } else if (Math.abs(a.x - b.x) <= EPS) {
        const xv = (a.x + b.x) * 0.5;
        const lo = Math.min(a.y, b.y);
        const hi = Math.max(a.y, b.y);
        for (const hs of stage1State.hSegs) {
          if (hs.y > lo + EPS && hs.y < hi - EPS && xv > hs.lo + EPS && xv < hs.hi - EPS) x++;
        }
      }
    }
    return x;
  };

  // Project a sibling edge onto an already-routed representative spine path
  // sharing the same (pair, srcSide, tgtSide) bundle so all siblings share one
  // coherent corridor topology and fan out cleanly in Stage 2 without braiding.
  const projectSiblingOntoSpine = (
    sib: RoutedEdge,
    rep: RoutedEdge,
    repPath: AxisPath,
  ): AxisPath | null => {
    const spine = sib.sourceId === rep.sourceId ? repPath : [...repPath].reverse();
    if (spine.length < 3) return null;
    const S = sib.sourcePort.point;
    const T = sib.targetPort.point;
    const m = spine.length - 1;
    let cand: Point2D[];
    if (m === 2) {
      const firstH = Math.abs(spine[0].y - spine[1].y) <= EPS;
      cand = firstH ? [S, { x: T.x, y: S.y }, T] : [S, { x: S.x, y: T.y }, T];
    } else {
      const firstH = Math.abs(spine[0].y - spine[1].y) <= EPS;
      const lastH = Math.abs(spine[m - 1].y - spine[m].y) <= EPS;
      const p1 = firstH ? { x: spine[1].x, y: S.y } : { x: S.x, y: spine[1].y };
      const pm1 = lastH ? { x: spine[m - 1].x, y: T.y } : { x: T.x, y: spine[m - 1].y };
      cand = [S, p1, ...spine.slice(2, m - 1), pm1, T];
    }
    const simp = simplifyPath(cand);
    if (simp.length < 2 || !isAxisAligned(simp) || pathHasSelfIntersection(simp)) return null;
    // Verify exit and entry directions match outward normals (no backwards stabbing!)
    const sDir = normalToDir(sib.sourcePort.outwardNormal);
    const tOutDir = normalToDir(sib.targetPort.outwardNormal);
    const sDot = (simp[1].x - simp[0].x) * DIR_DX[sDir] + (simp[1].y - simp[0].y) * DIR_DY[sDir];
    const n = simp.length;
    const tDot =
      (simp[n - 2].x - simp[n - 1].x) * DIR_DX[tOutDir] +
      (simp[n - 2].y - simp[n - 1].y) * DIR_DY[tOutDir];
    if (sDot < 4 || tDot < 4) return null;
    if (!pathClearOfNodes(simp, sib, rects, MIN_NODE_CLEARANCE)) return null;
    // Ensure every shared interior segment has enough corridor room for the bundle
    // to fan out in Stage 2 without compressing below H2 parallel spacing (5.25px).
    const bCount = remBundleSize.get(remBundleKey(sib)) ?? 1;
    const minCorridorW = Math.max(5.8, (bCount - 1) * 5.6 + 2);
    for (let si = 1; si < simp.length - 2; si++) {
      const a = simp[si];
      const b = simp[si + 1];
      const segH = Math.abs(a.y - b.y) <= EPS;
      if (segH) {
        const y = (a.y + b.y) * 0.5;
        const lo = Math.min(a.x, b.x);
        const hi = Math.max(a.x, b.x);
        let topWall = -Infinity;
        let botWall = Infinity;
        for (const r of rects) {
          if (r.right + MIN_NODE_CLEARANCE > lo && r.left - MIN_NODE_CLEARANCE < hi) {
            if (r.bottom <= y + EPS && r.bottom > topWall) topWall = r.bottom;
            if (r.top >= y - EPS && r.top < botWall) botWall = r.top;
          }
        }
        if (Number.isFinite(topWall) && Number.isFinite(botWall)) {
          const avail = botWall - topWall - 2 * MIN_NODE_CLEARANCE;
          if (avail < minCorridorW) return null;
        }
      } else {
        const x = (a.x + b.x) * 0.5;
        const lo = Math.min(a.y, b.y);
        const hi = Math.max(a.y, b.y);
        let leftWall = -Infinity;
        let rightWall = Infinity;
        for (const r of rects) {
          if (r.bottom + MIN_NODE_CLEARANCE > lo && r.top - MIN_NODE_CLEARANCE < hi) {
            if (r.right <= x + EPS && r.right > leftWall) leftWall = r.right;
            if (r.left >= x - EPS && r.left < rightWall) rightWall = r.left;
          }
        }
        if (Number.isFinite(leftWall) && Number.isFinite(rightWall)) {
          const avail = rightWall - leftWall - 2 * MIN_NODE_CLEARANCE;
          if (avail < minCorridorW) return null;
        }
      }
    }
    return simp;
  };

  // Remember the first successfully routed representative path per bundle key
  const bundleSpine = new Map<string, { edge: RoutedEdge; path: AxisPath }>();
  for (let i = 0; i < nonSelfEdges.length; i++) {
    if (paths[i]) {
      const k = remBundleKey(nonSelfEdges[i]);
      if (!bundleSpine.has(k)) {
        bundleSpine.set(k, { edge: nonSelfEdges[i], path: paths[i] });
      }
    }
  }

  for (const i of stillRemaining) {
    const e = nonSelfEdges[i];
    const bKey = remBundleKey(e);
    const existingSpine = bundleSpine.get(bKey);
    if (existingSpine) {
      const projected = projectSiblingOntoSpine(e, existingSpine.edge, existingSpine.path);
      if (projected) {
        paths[i] = projected;
        recordStage1Path(e.id, projected, stage1State);
        continue;
      }
    }
    let routed: AxisPath | null = null;
    for (const m of [NODE_CLEARANCE, MIN_NODE_CLEARANCE, 2, 0]) {
      const cand = routeWithAStar(e, rects, baseXs, baseYs, stage1State, m, crossingPenalty);
      if (cand && isAxisAligned(cand) && pathClearOfNodes(cand, e, rects, 0.25)) {
        if (!routed) {
          routed = cand;
          // If the full-clearance route suffers heavy crossings (>= 3), also test
          // MIN_NODE_CLEARANCE (6px) in case a slightly tighter corridor eliminates them!
          if (m === NODE_CLEARANCE && countPathCrossings(cand) >= 3) {
            continue;
          }
          break;
        } else {
          const oldX = countPathCrossings(routed);
          const newX = countPathCrossings(cand);
          if (newX + 2 <= oldX) {
            routed = cand;
          }
          break;
        }
      }
    }
    if (!routed) {
      // Expand with generous outer perimeter rails and retry A* before ever falling back
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const r of rects) {
        if (r.left < minX) minX = r.left;
        if (r.right > maxX) maxX = r.right;
        if (r.top < minY) minY = r.top;
        if (r.bottom > maxY) maxY = r.bottom;
      }
      const perimXs = insertSortedUnique(baseXs, [minX - 56, minX - 28, maxX + 28, maxX + 56], 2.0);
      const perimYs = insertSortedUnique(baseYs, [minY - 56, minY - 28, maxY + 28, maxY + 56], 2.0);
      for (const m of [MIN_NODE_CLEARANCE, 2, 0.5]) {
        const cand = routeWithAStar(e, rects, perimXs, perimYs, { hSegs: [], vSegs: [] }, m, 0);
        if (cand && isAxisAligned(cand) && pathClearOfNodes(cand, e, rects, 0.25)) {
          routed = cand;
          break;
        }
      }
    }
    if (!routed) {
      const start = e.sourcePort.point;
      const end = e.targetPort.point;
      const c1 = simplifyPath(
        isHorizDir(normalToDir(e.sourcePort.outwardNormal))
          ? [start, { x: end.x, y: start.y }, end]
          : [start, { x: start.x, y: end.y }, end],
      );
      const c2 = simplifyPath(
        isHorizDir(normalToDir(e.sourcePort.outwardNormal))
          ? [start, { x: start.x, y: end.y }, end]
          : [start, { x: end.x, y: start.y }, end],
      );
      if (pathClearOfNodes(c1, e, rects, 0.25)) routed = c1;
      else if (pathClearOfNodes(c2, e, rects, 0.25)) routed = c2;
      else routed = c1;
    }
    paths[i] = routed;
    recordStage1Path(e.id, routed, stage1State);
    if (!bundleSpine.has(bKey)) {
      bundleSpine.set(bKey, { edge: e, path: routed });
    }
  }

  return paths;
}

/** Count exact orthogonal H-vs-V crossings and total bends for a Stage-1 path set. */
function measureStage1Quality(paths: AxisPath[]): { crossings: number; bends: number } {
  const hSegs: Array<{ ei: number; y: number; lo: number; hi: number }> = [];
  const vSegs: Array<{ ei: number; x: number; lo: number; hi: number }> = [];
  let bends = 0;
  for (let ei = 0; ei < paths.length; ei++) {
    const pts = paths[ei];
    if (!pts || pts.length < 2) continue;
    bends += Math.max(0, pts.length - 2);
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1];
      const b = pts[i];
      if (Math.abs(a.y - b.y) <= EPS) {
        hSegs.push({ ei, y: (a.y + b.y) * 0.5, lo: Math.min(a.x, b.x), hi: Math.max(a.x, b.x) });
      } else if (Math.abs(a.x - b.x) <= EPS) {
        vSegs.push({ ei, x: (a.x + b.x) * 0.5, lo: Math.min(a.y, b.y), hi: Math.max(a.y, b.y) });
      }
    }
  }
  let crossings = 0;
  for (const h of hSegs) {
    for (const v of vSegs) {
      if (h.ei === v.ei) continue;
      if (v.x > h.lo + 1 && v.x < h.hi - 1 && h.y > v.lo + 1 && h.y < v.hi - 1) {
        crossings++;
      }
    }
  }
  return { crossings, bends };
}

/**
 * Stage 1.5: Exact post-routing port-order refinement.
 * Using each wire's actual obstacle-routed stub length (`actualDistOut`) and
 * first/last perpendicular turn coordinate (`approachAlong`), reorder port
 * bundles along any node face where swapping strictly eliminates local
 * orthogonal stub-vs-bar crossings (e.g. placing lower-corridor wires on inner
 * slots and higher-corridor wires on outer slots so nested L/Z turns never cross).
 */
function refinePortOrderFromRoutedPaths(
  alignedNodes: PlacedNode[],
  alignedEdges: RoutedEdge[],
  nonSelfEdges: RoutedEdge[],
  paths: AxisPath[],
): boolean {
  const pathByEdgeId = new Map<string, AxisPath>();
  for (let i = 0; i < nonSelfEdges.length; i++) {
    pathByEdgeId.set(nonSelfEdges[i].id, paths[i]);
  }
  const edgeById = new Map<string, RoutedEdge>();
  for (const e of alignedEdges) edgeById.set(e.id, e);

  let anyReordered = false;

  for (const node of alignedNodes) {
    for (const side of ["N", "S", "E", "W"] as Side[]) {
      const isNS = side === "N" || side === "S";
      const sortedList = node.ports
        .filter((p) => p.side === side)
        .sort((a, b) => (isNS ? a.point.x - b.point.x : a.point.y - b.point.y));
      if (sortedList.length < 2) continue;

      const origSlots = sortedList.map((p) => (isNS ? p.point.x : p.point.y));

      interface RoutedSideBundle {
        key: string;
        ports: PortAssignment[];
        meanApproach: number;
        meanStubLen: number;
      }

      const bundleMap = new Map<
        string,
        { ports: PortAssignment[]; appSum: number; stubSum: number; firstIdx: number }
      >();

      for (let i = 0; i < sortedList.length; i++) {
        const p = sortedList[i];
        const edge = edgeById.get(p.edgeId);
        const opp = edge ? (p.end === "source" ? edge.targetPort : edge.sourcePort) : null;
        const bKey = opp ? `${opp.nodeId}\0${opp.side}` : `self:${p.edgeId}`;
        const pts = pathByEdgeId.get(p.edgeId);

        let approach = origSlots[i];
        let stubLen = 0;
        if (pts && pts.length >= 2) {
          const isSrc = p.end === "source";
          const p0 = isSrc ? pts[0] : pts[pts.length - 1];
          const p1 = isSrc ? pts[1] : pts[pts.length - 2];
          stubLen = isNS ? Math.abs(p1.y - p0.y) : Math.abs(p1.x - p0.x);
          if (pts.length >= 3) {
            const p2 = isSrc ? pts[2] : pts[pts.length - 3];
            approach = isNS ? p2.x : p2.y;
          } else {
            approach = isNS ? p1.x : p1.y;
          }
        }

        let rec = bundleMap.get(bKey);
        if (!rec) {
          rec = { ports: [], appSum: 0, stubSum: 0, firstIdx: i };
          bundleMap.set(bKey, rec);
        }
        rec.ports.push(p);
        rec.appSum += approach;
        rec.stubSum += stubLen;
      }

      const bundles: RoutedSideBundle[] = [...bundleMap.entries()]
        .sort((a, b) => a[1].firstIdx - b[1].firstIdx)
        .map(([key, r]) => ({
          key,
          ports: r.ports,
          meanApproach: r.appSum / r.ports.length,
          meanStubLen: r.stubSum / r.ports.length,
        }));
      if (bundles.length < 2) continue;

      const pairCross = (
        u: RoutedSideBundle,
        s1: number,
        v: RoutedSideBundle,
        s2: number,
      ): number => {
        const uX = u.meanApproach;
        const vX = v.meanApproach;
        const uD = u.meanStubLen;
        const vD = v.meanStubLen;
        if (uX > s2 + 1 && vX < s1 - 1) return 2;
        let c = 0;
        if (uX > s2 + 1 && uD < vD - 1) c++;
        if (vX < s1 - 1 && vD < uD - 1) c++;
        if (Math.abs(uD - vD) <= 4 && uX > vX + 1) c++;
        return c;
      };

      const evalOrder = (order: RoutedSideBundle[]): { cross: number; wireLen: number } => {
        const slotMeans = new Float64Array(order.length);
        let pos = 0;
        for (let i = 0; i < order.length; i++) {
          const len = order[i].ports.length;
          let sum = 0;
          for (let t = 0; t < len; t++) sum += origSlots[pos + t];
          slotMeans[i] = sum / Math.max(1, len);
          pos += len;
        }
        let cross = 0;
        let wireLen = 0;
        for (let i = 0; i < order.length; i++) {
          wireLen += Math.abs(order[i].meanApproach - slotMeans[i]) * order[i].ports.length;
          for (let j = i + 1; j < order.length; j++) {
            const pc = pairCross(order[i], slotMeans[i], order[j], slotMeans[j]);
            if (pc > 0) cross += pc * order[i].ports.length * order[j].ports.length;
          }
        }
        return { cross, wireLen };
      };

      const initialEval = evalOrder(bundles);
      if (initialEval.cross === 0) continue;

      let curEval = initialEval;
      let improved = true;
      let guard = 0;
      while (improved && guard++ < 40) {
        improved = false;
        let bestEval = curEval;
        let bestMove: { kind: "swap" | "move"; i: number; j: number } | null = null;
        const m = bundles.length;
        for (let i = 0; i < m; i++) {
          for (let j = i + 1; j < m; j++) {
            const tmp = bundles[i];
            bundles[i] = bundles[j];
            bundles[j] = tmp;
            const ev = evalOrder(bundles);
            bundles[j] = bundles[i];
            bundles[i] = tmp;
            if (
              ev.cross < bestEval.cross ||
              (ev.cross === bestEval.cross && ev.wireLen < bestEval.wireLen - 0.5)
            ) {
              bestEval = ev;
              bestMove = { kind: "swap", i, j };
            }
          }
        }
        if (m <= 12) {
          for (let i = 0; i < m; i++) {
            for (let j = 0; j < m; j++) {
              if (i === j || j === i + 1) continue;
              const cand = [...bundles];
              const [item] = cand.splice(i, 1);
              cand.splice(j > i ? j - 1 : j, 0, item);
              const ev = evalOrder(cand);
              if (
                ev.cross < bestEval.cross ||
                (ev.cross === bestEval.cross && ev.wireLen < bestEval.wireLen - 0.5)
              ) {
                bestEval = ev;
                bestMove = { kind: "move", i, j };
              }
            }
          }
        }
        if (bestMove) {
          if (bestMove.kind === "swap") {
            const tmp = bundles[bestMove.i];
            bundles[bestMove.i] = bundles[bestMove.j];
            bundles[bestMove.j] = tmp;
          } else {
            const [item] = bundles.splice(bestMove.i, 1);
            bundles.splice(bestMove.j > bestMove.i ? bestMove.j - 1 : bestMove.j, 0, item);
          }
          curEval = bestEval;
          improved = true;
        }
      }

      if (curEval.cross < initialEval.cross) {
        const reordered = bundles.flatMap((b) => b.ports);
        for (let i = 0; i < reordered.length; i++) {
          const p = reordered[i];
          const coord = origSlots[i];
          if (isNS) {
            p.point.x = coord;
            p.normX = Math.max(0.005, Math.min(0.995, (coord - node.x) / Math.max(1, node.width)));
          } else {
            p.point.y = coord;
            p.normY = Math.max(0.005, Math.min(0.995, (coord - node.y) / Math.max(1, node.height)));
          }
        }
        anyReordered = true;
      }
    }
  }

  return anyReordered;
}

export interface OrthogonalRoutingOptions {
  showEdgeLabels?: boolean;
  measureTextWidth?: (text: string, fontSize: number) => number;
  labelFontSize?: number;
}

/**
 * Orthogonal-native edge label placement.
 *
 * Places labels along the longest unobstructed horizontal (preferred) or
 * vertical straight segment of each orthogonal polyline, staggering candidate
 * positions along parallel buses and testing perpendicular side-offsets so
 * labels never overlap nodes, bends, arrowheads, other labels, or foreign wires.
 * Computes exact maxGraph `relativePos` in [-1, 1] plus `offsetX`/`offsetY` so
 * maxGraph renders every pill at the validated coordinate.
 */
function placeOrthogonalEdgeLabels(
  edges: RoutedEdge[],
  paths: AxisPath[],
  rects: Rect[],
  measureTextWidth?: (text: string, fontSize: number) => number,
  labelFontSize = 9.5,
): Array<EdgeLabelPlacement | null> {
  const placedRects: Rect2D[] = [];
  const results: Array<EdgeLabelPlacement | null> = new Array(edges.length).fill(null);

  interface PolySeg {
    edgeIdx: number;
    orient: "H" | "V";
    a: Point2D;
    b: Point2D;
    len: number;
    s0: number;
    s1: number;
  }

  const allSegs: PolySeg[] = [];
  const segsByEdge: PolySeg[][] = [];
  const totalLenByEdge: number[] = [];

  for (let ei = 0; ei < edges.length; ei++) {
    const pts = paths[ei];
    const segs: PolySeg[] = [];
    let acc = 0;
    if (pts && pts.length >= 2) {
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i];
        const b = pts[i + 1];
        const len = Math.hypot(b.x - a.x, b.y - a.y);
        if (len < 0.5) continue;
        const orient: "H" | "V" = Math.abs(b.y - a.y) <= Math.abs(b.x - a.x) ? "H" : "V";
        const seg: PolySeg = { edgeIdx: ei, orient, a, b, len, s0: acc, s1: acc + len };
        segs.push(seg);
        allSegs.push(seg);
        acc += len;
      }
    }
    segsByEdge.push(segs);
    totalLenByEdge.push(acc);
  }

  const rectHitsRect = (a: Rect2D, b: Rect2D, pad: number): boolean =>
    !(
      a.x + a.width + pad <= b.x ||
      b.x + b.width + pad <= a.x ||
      a.y + a.height + pad <= b.y ||
      b.y + b.height + pad <= a.y
    );

  const rectHitsAnyNode = (cand: Rect2D): boolean => {
    for (const r of rects) {
      if (
        !(
          cand.x + cand.width + 4 <= r.left ||
          r.right + 4 <= cand.x ||
          cand.y + cand.height + 4 <= r.top ||
          r.bottom + 4 <= cand.y
        )
      ) {
        return true;
      }
    }
    return false;
  };

  const rectHitsAnyLabel = (cand: Rect2D): boolean => {
    for (const pr of placedRects) {
      if (rectHitsRect(cand, pr, 3)) return true;
    }
    return false;
  };

  const countOtherWireOverlaps = (cand: Rect2D, ownEdgeIdx: number): { parallel: number; cross: number } => {
    let parallel = 0;
    let cross = 0;
    const cl = cand.x - 1;
    const cr = cand.x + cand.width + 1;
    const ct = cand.y - 1;
    const cb = cand.y + cand.height + 1;
    for (const s of allSegs) {
      if (s.edgeIdx === ownEdgeIdx) continue;
      if (s.orient === "H") {
        const y = (s.a.y + s.b.y) * 0.5;
        const lo = Math.min(s.a.x, s.b.x);
        const hi = Math.max(s.a.x, s.b.x);
        if (y >= ct && y <= cb && hi >= cl && lo <= cr) {
          parallel++;
        }
      } else {
        const x = (s.a.x + s.b.x) * 0.5;
        const lo = Math.min(s.a.y, s.b.y);
        const hi = Math.max(s.a.y, s.b.y);
        if (x >= cl && x <= cr && hi >= ct && lo <= cb) {
          cross++;
        }
      }
    }
    return { parallel, cross };
  };

  // Process shorter edges first so constrained edges get first pick of clear spans
  const order = edges.map((_, i) => i).sort((a, b) => totalLenByEdge[a] - totalLenByEdge[b]);
  const fracSchedules = [
    [0.5, 0.34, 0.66, 0.24, 0.76, 0.16, 0.84],
    [0.36, 0.64, 0.5, 0.22, 0.78, 0.14, 0.86],
    [0.64, 0.36, 0.5, 0.78, 0.22, 0.86, 0.14],
  ];

  for (let rank = 0; rank < order.length; rank++) {
    const ei = order[rank];
    const e = edges[ei];
    const text = (e.label ?? e.labelPlacement?.text ?? "").trim();
    if (!text) continue;
    const totalLen = totalLenByEdge[ei];
    const segs = segsByEdge[ei];
    if (totalLen < 20 || segs.length === 0) continue;

    const textW = measureTextWidth ? measureTextWidth(text, labelFontSize) : text.length * (labelFontSize * 0.6);
    const lw = Math.ceil(textW + 10);
    const lh = Math.ceil(labelFontSize * 1.68);
    const fracs = fracSchedules[ei % fracSchedules.length];

    // Sort candidate segments: horizontal first (longest first), then vertical (longest first)
    const rankedSegs = [...segs].sort((a, b) => {
      if (a.orient !== b.orient) return a.orient === "H" ? -1 : 1;
      return b.len - a.len;
    });

    let best: { placement: EdgeLabelPlacement; penalty: number } | null = null;
    const lastSeg = segs[segs.length - 1];

    for (const seg of rankedSegs) {
      const halfSpan = seg.orient === "H" ? lw * 0.5 : lh * 0.5;
      const isLastSeg = seg === lastSeg;
      const startPad = 5 + halfSpan;
      const endPad = (isLastSeg && e.directed ? 11 : 5) + halfSpan;
      const perpShift = (seg.orient === "H" ? lh * 0.5 : lw * 0.5) + 4;
      const offsets: Array<{ ox: number; oy: number; cost: number }> = [
        { ox: 0, oy: 0, cost: 0 },
        ...(seg.orient === "H"
          ? [
              { ox: 0, oy: -perpShift, cost: 16 },
              { ox: 0, oy: perpShift, cost: 16 },
            ]
          : [
              { ox: -perpShift, oy: 0, cost: 18 },
              { ox: perpShift, oy: 0, cost: 18 },
            ]),
      ];

      // On offset placements, the pill clears the arrowhead laterally, so we can fit tighter spans
      const minCenterLen = startPad + endPad - 4;
      const minOffsetLen = 12;
      if (seg.len < minOffsetLen) continue;

      for (const off of offsets) {
        const isOffset = off.ox !== 0 || off.oy !== 0;
        if (!isOffset && seg.len < minCenterLen) continue;
        const loDist = isOffset ? Math.min(seg.len * 0.5, 8) : startPad;
        const hiDist = isOffset ? Math.max(seg.len * 0.5, seg.len - (isLastSeg && e.directed ? 12 : 8)) : seg.len - endPad;
        if (hiDist < loDist - 2) continue;

        for (const f of fracs) {
          const distAlong = loDist + Math.max(0, hiDist - loDist) * f;
          const t = Math.max(0.05, Math.min(0.95, distAlong / seg.len));
          const ax = seg.a.x + (seg.b.x - seg.a.x) * t;
          const ay = seg.a.y + (seg.b.y - seg.a.y) * t;
          const cx = ax + off.ox;
          const cy = ay + off.oy;
          const cand: Rect2D = { x: cx - lw * 0.5, y: cy - lh * 0.5, width: lw, height: lh };

          if (rectHitsAnyNode(cand)) continue;
          if (rectHitsAnyLabel(cand)) continue;

          const wireHits = countOtherWireOverlaps(cand, ei);
          // Strictly forbid occluding ANY foreign wire (parallel OR perpendicular)
          if (wireHits.parallel >= 1 || wireHits.cross >= 1) continue;

          const arc = seg.s0 + seg.len * t;
          const relativePos = Math.max(-0.95, Math.min(0.95, (arc / totalLen) * 2 - 1));
          const penalty =
            (seg.orient === "V" ? 25 : 0) +
            off.cost +
            Math.abs(f - 0.5) * 12;

          if (!best || penalty < best.penalty) {
            best = {
              placement: {
                text,
                x: round(cand.x),
                y: round(cand.y),
                width: lw,
                height: lh,
                relativePos: round(relativePos),
                offsetX: round(off.ox),
                offsetY: round(off.oy),
              },
              penalty,
            };
            if (penalty === 0) break;
          }
        }
        if (best && best.penalty === 0) break;
      }
      if (best && best.penalty === 0) break;
    }

    if (best) {
      results[ei] = best.placement;
      placedRects.push({
        x: best.placement.x,
        y: best.placement.y,
        width: best.placement.width,
        height: best.placement.height,
      });
    }
  }

  return results;
}

const COLLINEAR_REPAIR_GAP = 2.2;
const COLLINEAR_BLOCK_HALF = 4.5;

interface CollinearOverlapHit {
  i: number;
  j: number;
  orient: Orient;
  coord: number;
  gap: number;
  overlap: number;
}

/** Collect all pairs of distinct edges whose collinear segments overlap with gap < `gapThreshold`. */
function collectCollinearOverlaps(
  paths: AxisPath[],
  gapThreshold = COLLINEAR_REPAIR_GAP,
): CollinearOverlapHit[] {
  const hits: CollinearOverlapHit[] = [];
  interface SegInfo {
    orient: Orient;
    c: number;
    lo: number;
    hi: number;
  }
  const perEdge: SegInfo[][] = paths.map((p) => {
    const segs: SegInfo[] = [];
    if (!p || p.length < 2) return segs;
    for (let k = 0; k < p.length - 1; k++) {
      const a = p[k];
      const b = p[k + 1];
      if (Math.abs(a.y - b.y) <= EPS) {
        const lo = Math.min(a.x, b.x);
        const hi = Math.max(a.x, b.x);
        if (hi - lo > 0.5) segs.push({ orient: "H", c: (a.y + b.y) * 0.5, lo, hi });
      } else if (Math.abs(a.x - b.x) <= EPS) {
        const lo = Math.min(a.y, b.y);
        const hi = Math.max(a.y, b.y);
        if (hi - lo > 0.5) segs.push({ orient: "V", c: (a.x + b.x) * 0.5, lo, hi });
      }
    }
    return segs;
  });

  for (let i = 0; i < perEdge.length; i++) {
    const s1List = perEdge[i];
    if (s1List.length === 0) continue;
    for (let j = i + 1; j < perEdge.length; j++) {
      const s2List = perEdge[j];
      if (s2List.length === 0) continue;
      for (const s1 of s1List) {
        for (const s2 of s2List) {
          if (s1.orient !== s2.orient) continue;
          const overlap = Math.min(s1.hi, s2.hi) - Math.max(s1.lo, s2.lo);
          if (overlap <= 1.0) continue;
          const gap = Math.abs(s1.c - s2.c);
          if (gap < gapThreshold) {
            hits.push({
              i,
              j,
              orient: s1.orient,
              coord: (s1.c + s2.c) * 0.5,
              gap,
              overlap,
            });
          }
        }
      }
    }
  }
  return hits;
}

/** Count collinear overlaps between `candPath` (for `edgeIdx`) and all other paths. */
function countCollinearOverlapsForEdge(
  paths: AxisPath[],
  edgeIdx: number,
  candPath: AxisPath,
  gapThreshold = COLLINEAR_REPAIR_GAP,
): number {
  let count = 0;
  for (let a = 0; a < candPath.length - 1; a++) {
    const p1 = candPath[a];
    const p2 = candPath[a + 1];
    const isH1 = Math.abs(p1.y - p2.y) <= EPS;
    const isV1 = Math.abs(p1.x - p2.x) <= EPS;
    if (!isH1 && !isV1) continue;
    const c1 = isH1 ? (p1.y + p2.y) * 0.5 : (p1.x + p2.x) * 0.5;
    const lo1 = isH1 ? Math.min(p1.x, p2.x) : Math.min(p1.y, p2.y);
    const hi1 = isH1 ? Math.max(p1.x, p2.x) : Math.max(p1.y, p2.y);
    if (hi1 - lo1 <= 0.5) continue;

    for (let k = 0; k < paths.length; k++) {
      if (k === edgeIdx) continue;
      const other = paths[k];
      if (!other || other.length < 2) continue;
      for (let b = 0; b < other.length - 1; b++) {
        const q1 = other[b];
        const q2 = other[b + 1];
        const isH2 = Math.abs(q1.y - q2.y) <= EPS;
        const isV2 = Math.abs(q1.x - q2.x) <= EPS;
        if (isH1 !== isH2 || isV1 !== isV2) continue;
        const c2 = isH2 ? (q1.y + q2.y) * 0.5 : (q1.x + q2.x) * 0.5;
        if (Math.abs(c1 - c2) >= gapThreshold) continue;
        const lo2 = isH2 ? Math.min(q1.x, q2.x) : Math.min(q1.y, q2.y);
        const hi2 = isH2 ? Math.max(q1.x, q2.x) : Math.max(q1.y, q2.y);
        if (Math.min(hi1, hi2) - Math.max(lo1, lo2) > 1.0) {
          count++;
        }
      }
    }
  }
  return count;
}

/** Count perpendicular crossings (same-pair and total) for `candPath` against all other paths. */
function countEdgeCrossingsAgainstAll(
  edges: RoutedEdge[],
  paths: AxisPath[],
  edgeIdx: number,
  candPath: AxisPath,
): { samePair: number; total: number } {
  const e1 = edges[edgeIdx];
  let samePair = 0;
  let total = 0;
  for (let k = 0; k < paths.length; k++) {
    if (k === edgeIdx) continue;
    const other = paths[k];
    if (!other || other.length < 2) continue;
    const e2 = edges[k];
    const isSame =
      (e1.sourceId === e2.sourceId && e1.targetId === e2.targetId) ||
      (e1.sourceId === e2.targetId && e1.targetId === e2.sourceId);
    for (let a = 0; a < candPath.length - 1; a++) {
      const p1 = candPath[a];
      const p2 = candPath[a + 1];
      const s1H = Math.abs(p1.y - p2.y) <= EPS;
      for (let b = 0; b < other.length - 1; b++) {
        const q1 = other[b];
        const q2 = other[b + 1];
        const s2H = Math.abs(q1.y - q2.y) <= EPS;
        if (s1H === s2H) continue;
        const hA = s1H ? p1 : q1;
        const hB = s1H ? p2 : q2;
        const vA = s1H ? q1 : p1;
        const vB = s1H ? q2 : p2;
        const hy = (hA.y + hB.y) * 0.5;
        const vx = (vA.x + vB.x) * 0.5;
        if (
          vx > Math.min(hA.x, hB.x) + EPS &&
          vx < Math.max(hA.x, hB.x) - EPS &&
          hy > Math.min(vA.y, vB.y) + EPS &&
          hy < Math.max(vA.y, vB.y) - EPS
        ) {
          total++;
          if (isSame) samePair++;
        }
      }
    }
  }
  return { samePair, total };
}

/**
 * Stage 2D: Hard collinear-overlap repair pass.
 *
 * When a staggered-node pinch traps multiple edges inside a corridor narrower than
 * Stage 2 can separate (causing collinear segments < 2.2px apart), reroute one
 * conflicting edge per pair using wire-blocked A* so it steps around the pinch
 * into an open corridor, strictly eliminating collinear overlaps without
 * regressing orthogonality, node clearance, or self-intersections.
 */
function repairCollinearOverlaps(
  nonSelfEdges: RoutedEdge[],
  paths: AxisPath[],
  rects: Rect[],
  baseXs: number[],
  baseYs: number[],
  crossingPenalty: number,
  gapThreshold = COLLINEAR_REPAIR_GAP,
  blockPad = COLLINEAR_BLOCK_HALF,
  maxPasses = 4,
): boolean {
  let repairedAny = false;

  // Precompute tight-clearance rails around node faces once for repair detours
  const tightXs: number[] = [];
  const tightYs: number[] = [];
  for (const r of rects) {
    tightXs.push(r.left - MIN_NODE_CLEARANCE, r.right + MIN_NODE_CLEARANCE);
    tightYs.push(r.top - MIN_NODE_CLEARANCE, r.bottom + MIN_NODE_CLEARANCE);
  }
  const repairBaseXs = insertSortedUnique(baseXs, tightXs, 1.0);
  const repairBaseYs = insertSortedUnique(baseYs, tightYs, 1.0);

  const tryRerouteEdge = (
    edgeIdx: number,
    hitCoordsH: number[],
    hitCoordsV: number[],
  ): {
    path: AxisPath;
    overlaps: number;
    hardOverlaps: number;
    samePairCrossings: number;
    totalCrossings: number;
    geoCost: number;
  } | null => {
    const edge = nonSelfEdges[edgeIdx];
    const oldOverlaps = countCollinearOverlapsForEdge(paths, edgeIdx, paths[edgeIdx], gapThreshold);
    if (oldOverlaps === 0) return null;
    const oldHard = countCollinearOverlapsForEdge(paths, edgeIdx, paths[edgeIdx], COLLINEAR_REPAIR_GAP);
    const oldCross = countEdgeCrossingsAgainstAll(nonSelfEdges, paths, edgeIdx, paths[edgeIdx]);

    // Build wire obstacles & soft congestion state from all OTHER edges
    const state: Stage1State = { hSegs: [], vSegs: [] };
    const bwH: Array<{ y: number; lo: number; hi: number }> = [];
    const bwV: Array<{ x: number; lo: number; hi: number }> = [];
    for (let k = 0; k < paths.length; k++) {
      if (k === edgeIdx) continue;
      const p = paths[k];
      if (!p || p.length < 2) continue;
      const oid = nonSelfEdges[k].id;
      for (let s = 0; s < p.length - 1; s++) {
        const a = p[s];
        const b = p[s + 1];
        const fixed = s === 0 || s === p.length - 2;
        if (Math.abs(a.y - b.y) <= EPS) {
          const y = (a.y + b.y) * 0.5;
          const lo = Math.min(a.x, b.x);
          const hi = Math.max(a.x, b.x);
          if (hi - lo > 0.5) {
            state.hSegs.push({ y, lo, hi, edgeId: oid, fixed });
            bwH.push({ y, lo, hi });
          }
        } else if (Math.abs(a.x - b.x) <= EPS) {
          const x = (a.x + b.x) * 0.5;
          const lo = Math.min(a.y, b.y);
          const hi = Math.max(a.y, b.y);
          if (hi - lo > 0.5) {
            state.vSegs.push({ x, lo, hi, edgeId: oid, fixed });
            bwV.push({ x, lo, hi });
          }
        }
      }
    }

    const extraXs: number[] = [];
    const extraYs: number[] = [];
    for (const c of hitCoordsV) {
      extraXs.push(c - 24, c - 14, c - 8, c - 6, c + 6, c + 8, c + 14, c + 24);
    }
    for (const c of hitCoordsH) {
      extraYs.push(c - 24, c - 14, c - 8, c - 6, c + 6, c + 8, c + 14, c + 24);
    }
    const localXs = extraXs.length > 0 ? insertSortedUnique(repairBaseXs, extraXs, 0.5) : repairBaseXs;
    const localYs = extraYs.length > 0 ? insertSortedUnique(repairBaseYs, extraYs, 0.5) : repairBaseYs;

    const attempts: Array<{ margin: number; pad: number; minClear: number }> = [
      { margin: NODE_CLEARANCE, pad: blockPad, minClear: MIN_NODE_CLEARANCE - 0.5 },
      { margin: MIN_NODE_CLEARANCE, pad: blockPad, minClear: MIN_NODE_CLEARANCE - 0.5 },
      ...(blockPad > 2.8 ? [{ margin: MIN_NODE_CLEARANCE, pad: Math.max(2.6, gapThreshold * 0.95), minClear: MIN_NODE_CLEARANCE - 0.5 }] : []),
    ];

    let best: {
      path: AxisPath;
      overlaps: number;
      hardOverlaps: number;
      samePairCrossings: number;
      totalCrossings: number;
      geoCost: number;
    } | null = null;

    for (const att of attempts) {
      const raw = routeWithAStar(
        edge,
        rects,
        localXs,
        localYs,
        state,
        att.margin,
        crossingPenalty,
        { hSegs: bwH, vSegs: bwV, pad: att.pad },
      );
      if (!raw) continue;
      const cand = simplifyPath(raw);
      if (!isAxisAligned(cand) || pathHasSelfIntersection(cand)) continue;
      if (!pathClearOfNodes(cand, edge, rects, att.minClear)) continue;
      if (edge.directed && cand.length >= 3) {
        const lastLen =
          Math.abs(cand[cand.length - 1].x - cand[cand.length - 2].x) +
          Math.abs(cand[cand.length - 1].y - cand[cand.length - 2].y);
        if (lastLen < 10.5) continue;
      }
      const overlaps = countCollinearOverlapsForEdge(paths, edgeIdx, cand, gapThreshold);
      if (overlaps >= oldOverlaps) continue;
      const hardOverlaps = countCollinearOverlapsForEdge(paths, edgeIdx, cand, COLLINEAR_REPAIR_GAP);
      if (hardOverlaps > oldHard) continue;
      const { samePair, total } = countEdgeCrossingsAgainstAll(nonSelfEdges, paths, edgeIdx, cand);
      // In H2-only clearance pass, never introduce new same-pair crossings
      if (gapThreshold > COLLINEAR_REPAIR_GAP + 0.5 && samePair > oldCross.samePair) continue;
      let len = 0;
      for (let s = 0; s < cand.length - 1; s++) {
        len += Math.abs(cand[s + 1].x - cand[s].x) + Math.abs(cand[s + 1].y - cand[s].y);
      }
      const bends = Math.max(0, cand.length - 2);
      const geoCost = bends * 60 + len * 0.2;
      const isBetter =
        !best ||
        hardOverlaps < best.hardOverlaps ||
        (hardOverlaps === best.hardOverlaps &&
          (overlaps < best.overlaps ||
            (overlaps === best.overlaps &&
              (samePair < best.samePairCrossings ||
                (samePair === best.samePairCrossings &&
                  (total < best.totalCrossings ||
                    (total === best.totalCrossings && geoCost < best.geoCost)))))));
      if (isBetter) {
        best = { path: cand, overlaps, hardOverlaps, samePairCrossings: samePair, totalCrossings: total, geoCost };
      }
      if (best && best.overlaps === 0 && best.samePairCrossings === 0) break;
    }

    return best;
  };

  const maxRepairReroutes = gapThreshold > COLLINEAR_REPAIR_GAP + 0.5 ? 16 : 48;
  let repairReroutes = 0;

  for (let pass = 0; pass < maxPasses; pass++) {
    if (repairReroutes >= maxRepairReroutes) break;
    const hits = collectCollinearOverlaps(paths, gapThreshold);
    if (hits.length === 0) break;

    // Group hits by unordered pair (i, j) and sort by worst overlap span descending
    const pairMap = new Map<string, { i: number; j: number; maxOverlap: number; hCoords: number[]; vCoords: number[] }>();
    for (const h of hits) {
      const key = `${h.i}\0${h.j}`;
      let entry = pairMap.get(key);
      if (!entry) {
        entry = { i: h.i, j: h.j, maxOverlap: h.overlap, hCoords: [], vCoords: [] };
        pairMap.set(key, entry);
      } else if (h.overlap > entry.maxOverlap) {
        entry.maxOverlap = h.overlap;
      }
      if (h.orient === "H") entry.hCoords.push(h.coord);
      else entry.vCoords.push(h.coord);
    }

    const pairs = Array.from(pairMap.values()).sort((a, b) => b.maxOverlap - a.maxOverlap);
    let passChanged = false;

    for (const pair of pairs) {
      if (repairReroutes >= maxRepairReroutes) break;
      // Skip if an earlier reroute in this pass already separated this pair
      if (countCollinearOverlapsForEdge(paths, pair.i, paths[pair.i], gapThreshold) === 0) continue;
      if (countCollinearOverlapsForEdge(paths, pair.j, paths[pair.j], gapThreshold) === 0) continue;
      repairReroutes++;

      const candI = tryRerouteEdge(pair.i, pair.hCoords, pair.vCoords);
      const candJ = tryRerouteEdge(pair.j, pair.hCoords, pair.vCoords);

      let chosenIdx = -1;
      let chosenPath: AxisPath | null = null;
      if (candI && candJ) {
        const pickI =
          candI.overlaps < candJ.overlaps ||
          (candI.overlaps === candJ.overlaps &&
            (candI.samePairCrossings < candJ.samePairCrossings ||
              (candI.samePairCrossings === candJ.samePairCrossings &&
                (candI.totalCrossings < candJ.totalCrossings ||
                  (candI.totalCrossings === candJ.totalCrossings && candI.geoCost <= candJ.geoCost)))));
        chosenIdx = pickI ? pair.i : pair.j;
        chosenPath = pickI ? candI.path : candJ.path;
      } else if (candI) {
        chosenIdx = pair.i;
        chosenPath = candI.path;
      } else if (candJ) {
        chosenIdx = pair.j;
        chosenPath = candJ.path;
      }

      if (chosenIdx >= 0 && chosenPath) {
        paths[chosenIdx] = chosenPath;
        passChanged = true;
        repairedAny = true;
      }
    }

    if (!passChanged) break;

    // Gently settle shared open corridors with a guarded nudge pass; revert if it reintroduces overlaps
    const beforeNudge = paths.map((p) => p.map((pt) => ({ ...pt })));
    const beforeCount = collectCollinearOverlaps(paths, gapThreshold).length;
    const beforeHardCount = collectCollinearOverlaps(paths, COLLINEAR_REPAIR_GAP).length;
    const settleIdeal = new Map<string, number>();
    runOrientationNudgePass(nonSelfEdges, paths, rects, "H", settleIdeal);
    runOrientationNudgePass(nonSelfEdges, paths, rects, "V", settleIdeal);
    const afterCount = collectCollinearOverlaps(paths, gapThreshold).length;
    const afterHardCount = collectCollinearOverlaps(paths, COLLINEAR_REPAIR_GAP).length;
    if (afterCount > beforeCount || afterHardCount > beforeHardCount) {
      for (let k = 0; k < beforeNudge.length; k++) {
        paths[k] = beforeNudge[k];
      }
    }
  }

  return repairedAny;
}

/** Outward unit normal for a cardinal node face. */
function sideOutwardNormal(side: Side): Point2D {
  switch (side) {
    case "N": return { x: 0, y: -1 };
    case "S": return { x: 0, y: 1 };
    case "E": return { x: 1, y: 0 };
    case "W": return { x: -1, y: 0 };
  }
}

/** Redistribute ports evenly along `side` of `node` without overlapping corners. */
function layoutPortsOnFace(node: PlacedNode, side: Side, facePorts: PortAssignment[]): void {
  const isNS = side === "N" || side === "S";
  const span = isNS ? node.width : node.height;
  const count = facePorts.length;
  if (count === 0) return;
  const pad = Math.min(16, Math.max(8, span * 0.1));
  const usable = Math.max(1, span - 2 * pad);
  const step = count > 1 ? usable / (count - 1) : 0;
  const norm = sideOutwardNormal(side);
  for (let i = 0; i < count; i++) {
    const p = facePorts[i];
    const offset = count === 1 ? span * 0.5 : pad + i * step;
    p.side = side;
    p.outwardNormal = { ...norm };
    if (isNS) {
      p.point = {
        x: round(node.x + offset),
        y: round(side === "N" ? node.y : node.y + node.height),
      };
      p.normX = Math.max(0.005, Math.min(0.995, offset / Math.max(1, node.width)));
      p.normY = side === "N" ? 0 : 1;
    } else {
      p.point = {
        x: round(side === "W" ? node.x : node.x + node.width),
        y: round(node.y + offset),
      };
      p.normX = side === "W" ? 0 : 1;
      p.normY = Math.max(0.005, Math.min(0.995, offset / Math.max(1, node.height)));
    }
  }
}

/** Compute path detour ratio against Manhattan distance between endpoints. */
function pathDetourRatio(path: AxisPath): number {
  if (!path || path.length < 2) return 1;
  const s = path[0];
  const t = path[path.length - 1];
  const manhattan = Math.abs(t.x - s.x) + Math.abs(t.y - s.y);
  if (manhattan <= 1) return 1;
  let len = 0;
  for (let i = 1; i < path.length; i++) {
    len += Math.abs(path[i].x - path[i - 1].x) + Math.abs(path[i].y - path[i - 1].y);
  }
  return len / manhattan;
}

/**
 * Stage 1.4: Multi-face port reassignment for high-detour / crossing bundles.
 *
 * When the initial cardinal face chosen by `assignSide` in solver.ts is blocked
 * by an intermediate box, A* is forced to wrap around the node (high detour,
 * extra bends, avoidable crossings — e.g. Tag Topology Bundled pairs). This pass
 * evaluates alternate open faces for the worst bundles and commits strictly
 * better face assignments while respecting per-face port capacity.
 */
function reassignHighDetourPortFaces(
  aligned: { nodes: PlacedNode[]; edges: RoutedEdge[] },
  nonSelfEdges: RoutedEdge[],
  paths: AxisPath[],
  rects: Rect[],
  baseXs: number[],
  baseYs: number[],
  stage1CrossPenalty: number,
  isPlanarGraph: boolean,
): { nodes: PlacedNode[]; edges: RoutedEdge[]; paths: AxisPath[]; changed: boolean } {
  const collectNonSelf = (edges: RoutedEdge[]) => {
    const list: RoutedEdge[] = [];
    for (const e of edges) {
      if (e.sourceId !== e.targetId) list.push(e);
    }
    return list;
  };

  const evalSummary = (edgeList: RoutedEdge[], pathList: AxisPath[]) => {
    const q = measureStage1Quality(pathList);
    let maxDet = 1;
    let sumDet = 0;
    let samePair = 0;
    for (let i = 0; i < pathList.length; i++) {
      const d = pathDetourRatio(pathList[i]);
      sumDet += d;
      if (d > maxDet) maxDet = d;
    }
    for (let i = 0; i < edgeList.length; i++) {
      const e1 = edgeList[i];
      const p1 = pathList[i];
      if (!p1 || p1.length < 2) continue;
      for (let j = i + 1; j < edgeList.length; j++) {
        const e2 = edgeList[j];
        const same =
          (e1.sourceId === e2.sourceId && e1.targetId === e2.targetId) ||
          (e1.sourceId === e2.targetId && e1.targetId === e2.sourceId);
        if (!same) continue;
        const p2 = pathList[j];
        if (!p2 || p2.length < 2) continue;
        let hit = false;
        for (let a = 1; a < p1.length && !hit; a++) {
          const s1H = Math.abs(p1[a - 1].y - p1[a].y) <= EPS;
          for (let b = 1; b < p2.length && !hit; b++) {
            const s2H = Math.abs(p2[b - 1].y - p2[b].y) <= EPS;
            if (s1H === s2H) continue;
            const hA = s1H ? p1[a - 1] : p2[b - 1];
            const hB = s1H ? p1[a] : p2[b];
            const vA = s1H ? p2[b - 1] : p1[a - 1];
            const vB = s1H ? p2[b] : p1[a];
            const hy = (hA.y + hB.y) * 0.5;
            const vx = (vA.x + vB.x) * 0.5;
            if (
              vx > Math.min(hA.x, hB.x) + EPS &&
              vx < Math.max(hA.x, hB.x) - EPS &&
              hy > Math.min(vA.y, vB.y) + EPS &&
              hy < Math.max(vA.y, vB.y) - EPS
            ) {
              samePair++;
              hit = true;
            }
          }
        }
      }
    }
    return { crossings: q.crossings, bends: q.bends, maxDet, sumDet, samePair };
  };

  let curAligned = aligned;
  let curNonSelf = nonSelfEdges;
  let curPaths = paths;
  let curEval = evalSummary(curNonSelf, curPaths);
  if (curEval.crossings === 0 && curEval.maxDet <= 1.32 && curEval.bends <= curNonSelf.length * 1.2) {
    return { nodes: curAligned.nodes, edges: curAligned.edges, paths: curPaths, changed: false };
  }

  let anyChanged = false;
  // Multi-face reassignment is targeted at planar graphs where a blocked cardinal
  // face would otherwise force avoidable crossings (e.g. Tag Topology Bundled pairs).
  // On dense non-planar graphs, solver.ts already balances 4-sided port capacity and
  // moving ports onto other faces can squeeze port pitch or trap interior bundles.
  if (!isPlanarGraph) {
    return { nodes: curAligned.nodes, edges: curAligned.edges, paths: curPaths, changed: false };
  }
  const MAX_BUNDLE_TRIALS = 10;
  const MIN_PORT_PITCH_REASSIGN = 9.5;
  let faceEvalsUsed = 0;
  const MAX_FACE_EVALS = 36;

  // Rank unordered node-pair bundles by severity (crossings, detour, bends)
  const pairSeverity = new Map<string, { pairKey: string; edgeIds: Set<string>; score: number }>();
  for (let i = 0; i < curNonSelf.length; i++) {
    const e = curNonSelf[i];
    const p = curPaths[i];
    const det = pathDetourRatio(p);
    const bends = Math.max(0, (p?.length ?? 2) - 2);
    const xc = countEdgeCrossingsAgainstAll(curNonSelf, curPaths, i, p);
    const bad =
      det > 1.32 ||
      bends >= 4 ||
      (isPlanarGraph && xc.total > 0) ||
      xc.samePair > 0;
    if (!bad) continue;
    const pk = pairBundleKey(e);
    const score = xc.total * 200 + (det - 1) * 120 + bends * 18;
    const existing = pairSeverity.get(pk);
    if (!existing) {
      pairSeverity.set(pk, { pairKey: pk, edgeIds: new Set([e.id]), score });
    } else {
      existing.edgeIds.add(e.id);
      if (score > existing.score) existing.score = score;
    }
  }

  // Include all edges belonging to each flagged pair so siblings always move together
  for (const e of curNonSelf) {
    const pk = pairBundleKey(e);
    const rec = pairSeverity.get(pk);
    if (rec) rec.edgeIds.add(e.id);
  }

  const candidates = [...pairSeverity.values()]
    .filter((c) => isPlanarGraph || c.edgeIds.size <= 2)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_BUNDLE_TRIALS);

  const ALL_SIDES: Side[] = ["N", "S", "E", "W"];

  for (const cand of candidates) {
    if (faceEvalsUsed >= MAX_FACE_EVALS) break;
    const sample = curNonSelf.find((e) => cand.edgeIds.has(e.id));
    if (!sample) continue;
    const uId = sample.sourceId < sample.targetId ? sample.sourceId : sample.targetId;
    const vId = sample.sourceId < sample.targetId ? sample.targetId : sample.sourceId;
    const uNodeCur = curAligned.nodes.find((n) => n.id === uId);
    const vNodeCur = curAligned.nodes.find((n) => n.id === vId);
    if (!uNodeCur || !vNodeCur) continue;

    // Candidate faces ordered toward the opposite node center
    const dx = vNodeCur.cx - uNodeCur.cx;
    const dy = vNodeCur.cy - uNodeCur.cy;
    const prefU: Side[] = [
      ...(dy < 0 ? (["N"] as Side[]) : (["S"] as Side[])),
      ...(dx >= 0 ? (["E"] as Side[]) : (["W"] as Side[])),
      ...ALL_SIDES,
    ].filter((s, idx, arr) => arr.indexOf(s) === idx);
    const prefV: Side[] = [
      ...(dy < 0 ? (["S"] as Side[]) : (["N"] as Side[])),
      ...(dx >= 0 ? (["W"] as Side[]) : (["E"] as Side[])),
      ...ALL_SIDES,
    ].filter((s, idx, arr) => arr.indexOf(s) === idx);

    const curUSide = sample.sourceId === uId ? sample.sourcePort.side : sample.targetPort.side;
    const curVSide = sample.sourceId === vId ? sample.sourcePort.side : sample.targetPort.side;

    // Build focused face-pair trials: move u face only, move v face only, or move both to preferred cardinal faces
    const faceTrials: Array<[Side, Side]> = [];
    for (const su of prefU.slice(0, 3)) {
      if (su !== curUSide) faceTrials.push([su, curVSide]);
    }
    for (const sv of prefV.slice(0, 3)) {
      if (sv !== curVSide) faceTrials.push([curUSide, sv]);
    }
    for (const su of prefU.slice(0, 2)) {
      for (const sv of prefV.slice(0, 2)) {
        if (su !== curUSide && sv !== curVSide) faceTrials.push([su, sv]);
      }
    }

    let bestTrial: {
      aligned: { nodes: PlacedNode[]; edges: RoutedEdge[] };
      nonSelf: RoutedEdge[];
      paths: AxisPath[];
      ev: ReturnType<typeof evalSummary>;
    } | null = null;

    for (const [newUSide, newVSide] of faceTrials) {
      if (faceEvalsUsed >= MAX_FACE_EVALS) break;
      // Capacity check: ensure the target face can hold existing + moved ports at >= MIN_PORT_PITCH_REASSIGN
      const bundleCount = cand.edgeIds.size;
      const uExistingOnNew = uNodeCur.ports.filter(
        (p) => p.side === newUSide && !cand.edgeIds.has(p.edgeId),
      ).length;
      const vExistingOnNew = vNodeCur.ports.filter(
        (p) => p.side === newVSide && !cand.edgeIds.has(p.edgeId),
      ).length;
      const uSpan = newUSide === "N" || newUSide === "S" ? uNodeCur.width : uNodeCur.height;
      const vSpan = newVSide === "N" || newVSide === "S" ? vNodeCur.width : vNodeCur.height;
      if (uExistingOnNew + bundleCount > 1 && uSpan < (uExistingOnNew + bundleCount - 1) * MIN_PORT_PITCH_REASSIGN + 14) {
        continue;
      }
      if (vExistingOnNew + bundleCount > 1 && vSpan < (vExistingOnNew + bundleCount - 1) * MIN_PORT_PITCH_REASSIGN + 14) {
        continue;
      }

      // On planar graphs, also try prepending moved ports to the start of the target face
      // (in case the existing ports sit on the blocked half and the opposite end is wide open).
      const slotPlacements: Array<"append" | "prepend"> = isPlanarGraph ? ["prepend", "append"] : ["append"];
      for (const slotMode of slotPlacements) {
        if (faceEvalsUsed >= MAX_FACE_EVALS) break;
        // Clone nodes & edges with reassigned sides
        const clonedNodes: PlacedNode[] = curAligned.nodes.map((n) => ({
          ...n,
          ports: n.ports.map((p) => ({ ...p, point: { ...p.point }, outwardNormal: { ...p.outwardNormal } })),
        }));
        const nodeMap = new Map(clonedNodes.map((n) => [n.id, n]));
        const uNode = nodeMap.get(uId)!;
        const vNode = nodeMap.get(vId)!;

        const touchedFaces = new Set<string>();
        for (const p of uNode.ports) {
          if (cand.edgeIds.has(p.edgeId) && p.side !== newUSide) {
            touchedFaces.add(`${uId}\0${p.side}`);
            touchedFaces.add(`${uId}\0${newUSide}`);
            p.side = newUSide;
          }
        }
        for (const p of vNode.ports) {
          if (cand.edgeIds.has(p.edgeId) && p.side !== newVSide) {
            touchedFaces.add(`${vId}\0${p.side}`);
            touchedFaces.add(`${vId}\0${newVSide}`);
            p.side = newVSide;
          }
        }
        if (touchedFaces.size === 0) break;

        for (const tf of touchedFaces) {
          const [nid, sStr] = tf.split("\0");
          const nd = nodeMap.get(nid)!;
          const side = sStr as Side;
          const isNS = side === "N" || side === "S";
          const existing = nd.ports
            .filter((p) => p.side === side && !cand.edgeIds.has(p.edgeId))
            .sort((a, b) => (isNS ? a.point.x - b.point.x : a.point.y - b.point.y));
          const moved = nd.ports
            .filter((p) => p.side === side && cand.edgeIds.has(p.edgeId))
            .sort((a, b) => (isNS ? a.point.x - b.point.x : a.point.y - b.point.y));
          const facePorts = slotMode === "prepend" ? [...moved, ...existing] : [...existing, ...moved];
          layoutPortsOnFace(nd, side, facePorts);
        }

        const portMap = new Map<string, PortAssignment>();
        for (const n of clonedNodes) {
          for (const p of n.ports) portMap.set(`${p.edgeId}\0${p.end}`, p);
        }
        const clonedEdges: RoutedEdge[] = curAligned.edges.map((e) => ({
          ...e,
          sourcePort: portMap.get(`${e.id}\0source`) ?? { ...e.sourcePort, point: { ...e.sourcePort.point } },
          targetPort: portMap.get(`${e.id}\0target`) ?? { ...e.targetPort, point: { ...e.targetPort.point } },
        }));

        faceEvalsUsed++;
        const trialAligned = alignOrthogonalPorts(clonedNodes, clonedEdges, rects, {
          preserveBundleOrder: true,
        });
        const trialNonSelf = collectNonSelf(trialAligned.edges);
        const trialPaths = runStage1Routing(trialNonSelf, rects, baseXs, baseYs, stage1CrossPenalty);
        const ev = evalSummary(trialNonSelf, trialPaths);

        // Never accept a non-planar face move that inflates total or max detour
        if (!isPlanarGraph && (ev.sumDet > curEval.sumDet + 0.15 || ev.maxDet > Math.max(1.4, curEval.maxDet))) {
          continue;
        }

        const refEv = bestTrial ? bestTrial.ev : curEval;
        const strictlyBetter =
          ev.samePair < refEv.samePair ||
          (ev.samePair === refEv.samePair &&
            (ev.crossings < refEv.crossings ||
              (ev.crossings === refEv.crossings &&
                (ev.bends < refEv.bends ||
                  (ev.bends === refEv.bends && ev.sumDet < refEv.sumDet - 0.12)))));
        if (strictlyBetter) {
          bestTrial = { aligned: trialAligned, nonSelf: trialNonSelf, paths: trialPaths, ev };
        }
      }
    }

    if (bestTrial) {
      curAligned = bestTrial.aligned;
      curNonSelf = bestTrial.nonSelf;
      curPaths = bestTrial.paths;
      curEval = bestTrial.ev;
      anyChanged = true;
    }
  }

  return { nodes: curAligned.nodes, edges: curAligned.edges, paths: curPaths, changed: anyChanged };
}

/**
 * Post-Stage-2 same-pair untangler.
 *
 * Eliminates any residual `H1-X:SAME_PAIR_CROSSING` between sibling parallel edges
 * connecting the exact same pair of nodes:
 *  A) Concentric interior-coordinate swap when two siblings share the same
 *     segment-orientation signature (fixes braided bundles where Stage 2 nudged
 *     an inner track outside an outer track, e.g. `tacl-2` × `tacl-3`).
 *  B) Spine-unification + sibling-blocked A* reroute when siblings took different
 *     homotopy paths around an obstacle (e.g. `tacl-5` × `tacl-6`).
 */
function untanglePostStage2SamePairCrossings(
  nonSelfEdges: RoutedEdge[],
  paths: AxisPath[],
  rects: Rect[],
  baseXs: number[],
  baseYs: number[],
  crossingPenalty: number,
): boolean {
  const segSig = (p: AxisPath): string => {
    const out: string[] = [];
    for (let i = 1; i < p.length; i++) {
      out.push(Math.abs(p[i].y - p[i - 1].y) <= EPS ? "H" : "V");
    }
    return out.join("");
  };

  const countTwoCross = (p1: AxisPath, p2: AxisPath): number => {
    let x = 0;
    for (let a = 1; a < p1.length; a++) {
      const s1H = Math.abs(p1[a - 1].y - p1[a].y) <= EPS;
      for (let b = 1; b < p2.length; b++) {
        const s2H = Math.abs(p2[b - 1].y - p2[b].y) <= EPS;
        if (s1H === s2H) continue;
        const hA = s1H ? p1[a - 1] : p2[b - 1];
        const hB = s1H ? p1[a] : p2[b];
        const vA = s1H ? p2[b - 1] : p1[a - 1];
        const vB = s1H ? p2[b] : p1[a];
        const hy = (hA.y + hB.y) * 0.5;
        const vx = (vA.x + vB.x) * 0.5;
        if (
          vx > Math.min(hA.x, hB.x) + EPS &&
          vx < Math.max(hA.x, hB.x) - EPS &&
          hy > Math.min(vA.y, vB.y) + EPS &&
          hy < Math.max(vA.y, vB.y) - EPS
        ) {
          x++;
        }
      }
    }
    return x;
  };

  const countTotalSamePair = (): number => {
    let total = 0;
    for (let i = 0; i < nonSelfEdges.length; i++) {
      const e1 = nonSelfEdges[i];
      for (let j = i + 1; j < nonSelfEdges.length; j++) {
        const e2 = nonSelfEdges[j];
        const same =
          (e1.sourceId === e2.sourceId && e1.targetId === e2.targetId) ||
          (e1.sourceId === e2.targetId && e1.targetId === e2.sourceId);
        if (!same) continue;
        total += countTwoCross(paths[i], paths[j]);
      }
    }
    return total;
  };

  let changedAny = false;
  if (countTotalSamePair() === 0) return false;

  // Pass A: Swap interior segment coordinates between crossing siblings with matching signatures
  for (let roundIdx = 0; roundIdx < 6; roundIdx++) {
    let swappedInRound = false;
    for (let i = 0; i < nonSelfEdges.length; i++) {
      const e1 = nonSelfEdges[i];
      for (let j = i + 1; j < nonSelfEdges.length; j++) {
        const e2 = nonSelfEdges[j];
        const same =
          (e1.sourceId === e2.sourceId && e1.targetId === e2.targetId) ||
          (e1.sourceId === e2.targetId && e1.targetId === e2.sourceId);
        if (!same) continue;
        const pairX = countTwoCross(paths[i], paths[j]);
        if (pairX === 0) continue;

        const p1 = paths[i];
        const p2Raw = paths[j];
        const reversed = e1.sourceId !== e2.sourceId;
        const p2 = reversed ? [...p2Raw].reverse() : p2Raw;
        if (p1.length !== p2.length || p1.length < 4) continue;
        const sig1 = segSig(p1);
        const sig2 = segSig(p2);
        if (sig1 !== sig2) continue;

        // Try swapping each interior segment k (1 .. m-2) individually, or all interior segments
        const m = p1.length - 1;
        const masks: number[][] = [];
        for (let k = 1; k < m - 1; k++) masks.push([k]);
        if (m >= 4) {
          const all: number[] = [];
          for (let k = 1; k < m - 1; k++) all.push(k);
          masks.push(all);
        }

        const beforeSP =
          countEdgeCrossingsAgainstAll(nonSelfEdges, paths, i, paths[i]).samePair +
          countEdgeCrossingsAgainstAll(nonSelfEdges, paths, j, paths[j]).samePair -
          pairX;

        for (const segIdxs of masks) {
          const c1 = p1.map((pt) => ({ ...pt }));
          const c2 = p2.map((pt) => ({ ...pt }));
          for (const k of segIdxs) {
            if (sig1[k] === "H") {
              const y1 = c1[k].y;
              const y2 = c2[k].y;
              c1[k].y = y2;
              c1[k + 1].y = y2;
              c2[k].y = y1;
              c2[k + 1].y = y1;
            } else {
              const x1 = c1[k].x;
              const x2 = c2[k].x;
              c1[k].x = x2;
              c1[k + 1].x = x2;
              c2[k].x = x1;
              c2[k + 1].x = x1;
            }
          }
          const s1 = simplifyPath(c1);
          const s2 = simplifyPath(reversed ? [...c2].reverse() : c2);
          if (!isAxisAligned(s1) || !isAxisAligned(s2)) continue;
          if (pathHasSelfIntersection(s1) || pathHasSelfIntersection(s2)) continue;
          if (!pathClearOfNodes(s1, e1, rects, MIN_NODE_CLEARANCE - 0.5)) continue;
          if (!pathClearOfNodes(s2, e2, rects, MIN_NODE_CLEARANCE - 0.5)) continue;

          // Verify outward port stubs still point outward and clear target arrowhead (>= 10.5px)
          const checkStubs = (e: RoutedEdge, cand: AxisPath): boolean => {
            if (cand.length < 2) return false;
            const sd = normalToDir(e.sourcePort.outwardNormal);
            const td = normalToDir(e.targetPort.outwardNormal);
            const sDot = (cand[1].x - cand[0].x) * DIR_DX[sd] + (cand[1].y - cand[0].y) * DIR_DY[sd];
            const n = cand.length;
            const tDot =
              (cand[n - 2].x - cand[n - 1].x) * DIR_DX[td] +
              (cand[n - 2].y - cand[n - 1].y) * DIR_DY[td];
            const minT = e.directed && n >= 3 ? 10.5 : 5;
            return sDot >= 5 && tDot >= minT;
          };
          if (!checkStubs(e1, s1) || !checkStubs(e2, s2)) continue;

          const saved1 = paths[i];
          const saved2 = paths[j];
          paths[i] = s1;
          paths[j] = s2;
          const afterPairX = countTwoCross(s1, s2);
          const afterSP =
            countEdgeCrossingsAgainstAll(nonSelfEdges, paths, i, s1).samePair +
            countEdgeCrossingsAgainstAll(nonSelfEdges, paths, j, s2).samePair -
            afterPairX;
          const afterHard =
            countCollinearOverlapsForEdge(paths, i, s1, COLLINEAR_REPAIR_GAP) +
            countCollinearOverlapsForEdge(paths, j, s2, COLLINEAR_REPAIR_GAP);

          if (afterSP < beforeSP && afterHard === 0) {
            swappedInRound = true;
            changedAny = true;
            break;
          } else {
            paths[i] = saved1;
            paths[j] = saved2;
          }
        }
      }
    }
    if (!swappedInRound) break;
  }

  // Pass B: For diverging siblings that still cross each other, project onto the cleaner sibling's
  // spine (offset onto nearby clear parallel rails) or reroute with sibling wires treated as obstacles.
  let aStarReroutesUsed = 0;
  const MAX_ASTAR_REROUTES = 18;

  for (let roundIdx = 0; roundIdx < 3; roundIdx++) {
    if (countTotalSamePair() === 0) break;
    let fixedInRound = false;

    const tightXs: number[] = [];
    const tightYs: number[] = [];
    for (const r of rects) {
      tightXs.push(r.left - MIN_NODE_CLEARANCE, r.right + MIN_NODE_CLEARANCE);
      tightYs.push(r.top - MIN_NODE_CLEARANCE, r.bottom + MIN_NODE_CLEARANCE);
    }
    const repairXs = insertSortedUnique(baseXs, tightXs, 1.0);
    const repairYs = insertSortedUnique(baseYs, tightYs, 1.0);

    for (let i = 0; i < nonSelfEdges.length; i++) {
      const e1 = nonSelfEdges[i];
      const curCross = countEdgeCrossingsAgainstAll(nonSelfEdges, paths, i, paths[i]);
      if (curCross.samePair === 0) continue;

      // Find sibling indices for the same unordered node pair
      const sibIdxs: number[] = [];
      for (let j = 0; j < nonSelfEdges.length; j++) {
        if (j === i) continue;
        const e2 = nonSelfEdges[j];
        const same =
          (e1.sourceId === e2.sourceId && e1.targetId === e2.targetId) ||
          (e1.sourceId === e2.targetId && e1.targetId === e2.sourceId);
        if (same) sibIdxs.push(j);
      }
      if (sibIdxs.length === 0) continue;

      const curH2 = countCollinearOverlapsForEdge(paths, i, paths[i], 5.35);

      const bestRef: { current: { path: AxisPath; sp: number; h2: number; total: number } | null } = {
        current: null,
      };
      const evalCand = (cand: AxisPath) => {
        const simp = simplifyPath(cand);
        if (simp.length < 2 || !isAxisAligned(simp) || pathHasSelfIntersection(simp)) return;
        const sd = normalToDir(e1.sourcePort.outwardNormal);
        const td = normalToDir(e1.targetPort.outwardNormal);
        const sDot = (simp[1].x - simp[0].x) * DIR_DX[sd] + (simp[1].y - simp[0].y) * DIR_DY[sd];
        const n = simp.length;
        const tDot =
          (simp[n - 2].x - simp[n - 1].x) * DIR_DX[td] +
          (simp[n - 2].y - simp[n - 1].y) * DIR_DY[td];
        const minT = e1.directed && n >= 3 ? 10.5 : 5;
        if (sDot < 5 || tDot < minT) return;
        if (!pathClearOfNodes(simp, e1, rects, MIN_NODE_CLEARANCE - 0.5)) return;
        const hard = countCollinearOverlapsForEdge(paths, i, simp, COLLINEAR_REPAIR_GAP);
        if (hard > 0) return;
        const xc = countEdgeCrossingsAgainstAll(nonSelfEdges, paths, i, simp);
        if (xc.samePair >= curCross.samePair) return;
        const h2 = countCollinearOverlapsForEdge(paths, i, simp, 5.35);
        if (h2 > curH2) return;
        const prev = bestRef.current;
        if (
          !prev ||
          xc.samePair < prev.sp ||
          (xc.samePair === prev.sp &&
            (h2 < prev.h2 || (h2 === prev.h2 && xc.total < prev.total)))
        ) {
          bestRef.current = { path: simp, sp: xc.samePair, h2, total: xc.total };
        }
      };

      // Try projecting e1 onto each sibling's spine with parallel offsets
      for (const si of sibIdxs) {
        const rep = nonSelfEdges[si];
        const repPath = paths[si];
        if (!repPath || repPath.length < 3) continue;
        const spine = e1.sourceId === rep.sourceId ? repPath : [...repPath].reverse();
        const S = e1.sourcePort.point;
        const T = e1.targetPort.point;
        const m = spine.length - 1;
        for (const shift of [0, 6.5, -6.5, 11, -11, 16, -16]) {
          const pts: Point2D[] = [S];
          if (m === 2) {
            const firstH = Math.abs(spine[0].y - spine[1].y) <= EPS;
            pts.push(firstH ? { x: T.x, y: S.y } : { x: S.x, y: T.y });
          } else {
            const firstH = Math.abs(spine[0].y - spine[1].y) <= EPS;
            const lastH = Math.abs(spine[m - 1].y - spine[m].y) <= EPS;
            const shifted = spine.slice(1, m).map((pt) => ({ x: pt.x + shift, y: pt.y + shift }));
            if (firstH) shifted[0].y = S.y;
            else shifted[0].x = S.x;
            if (lastH) shifted[shifted.length - 1].y = T.y;
            else shifted[shifted.length - 1].x = T.x;
            // Enforce strict alternation on shifted interior vertices
            let validChain = true;
            for (let k = 1; k < shifted.length; k++) {
              const segShouldBeH = Math.abs(spine[k].y - spine[k + 1].y) <= EPS;
              if (segShouldBeH) shifted[k].y = shifted[k - 1].y;
              else shifted[k].x = shifted[k - 1].x;
              if (!Number.isFinite(shifted[k].x) || !Number.isFinite(shifted[k].y)) validChain = false;
            }
            if (!validChain) continue;
            if (lastH) shifted[shifted.length - 1].y = T.y;
            else shifted[shifted.length - 1].x = T.x;
            pts.push(...shifted);
          }
          pts.push(T);
          evalCand(pts);
        }
      }

      // Also try wire-blocked A* treating sibling segments + tight wires as obstacles
      if ((!bestRef.current || bestRef.current.sp > 0) && aStarReroutesUsed < MAX_ASTAR_REROUTES) {
        aStarReroutesUsed++;
        const state: Stage1State = { hSegs: [], vSegs: [] };
        const bwH: Array<{ y: number; lo: number; hi: number }> = [];
        const bwV: Array<{ x: number; lo: number; hi: number }> = [];
        const extraXs: number[] = [];
        const extraYs: number[] = [];
        const sibSet = new Set(sibIdxs);
        for (let k = 0; k < paths.length; k++) {
          if (k === i) continue;
          const p = paths[k];
          if (!p || p.length < 2) continue;
          const isSib = sibSet.has(k);
          for (let s = 0; s < p.length - 1; s++) {
            const a = p[s];
            const b = p[s + 1];
            const fixed = s === 0 || s === p.length - 2;
            if (Math.abs(a.y - b.y) <= EPS) {
              const y = (a.y + b.y) * 0.5;
              const lo = Math.min(a.x, b.x);
              const hi = Math.max(a.x, b.x);
              if (hi - lo > 0.5) {
                state.hSegs.push({ y, lo, hi, edgeId: nonSelfEdges[k].id, fixed });
                bwH.push({ y, lo, hi });
                if (isSib) extraYs.push(y - 8, y + 8);
              }
            } else if (Math.abs(a.x - b.x) <= EPS) {
              const x = (a.x + b.x) * 0.5;
              const lo = Math.min(a.y, b.y);
              const hi = Math.max(a.y, b.y);
              if (hi - lo > 0.5) {
                state.vSegs.push({ x, lo, hi, edgeId: nonSelfEdges[k].id, fixed });
                bwV.push({ x, lo, hi });
                if (isSib) extraXs.push(x - 8, x + 8);
              }
            }
          }
        }
        const lx = insertSortedUnique(repairXs, extraXs, 0.5);
        const ly = insertSortedUnique(repairYs, extraYs, 0.5);
        for (const m of [NODE_CLEARANCE, MIN_NODE_CLEARANCE]) {
          const raw = routeWithAStar(e1, rects, lx, ly, state, m, crossingPenalty * 2, {
            hSegs: bwH,
            vSegs: bwV,
            pad: 5.4,
          });
          if (raw) evalCand(raw);
        }
      }

      if (bestRef.current) {
        paths[i] = bestRef.current.path;
        fixedInRound = true;
        changedAny = true;
      }
    }

    if (!fixedInRound) break;
  }

  return changedAny;
}

/** Produce a copy of the layout with every non-self edge routed orthogonally without overlap. */
export function applyOrthogonalRouting(
  result: LayoutResult,
  options: OrthogonalRoutingOptions = {},
): LayoutResult {
  const hasNonSelf = result.edges.some((e) => e.sourceId !== e.targetId);
  if (!hasNonSelf) return result;

  const rects = result.nodes.map(rectOf);

  // Stage 0: Align facing opposite-side ports cleanly so directly facing nodes
  // connect with 0-bend straight lines instead of tiny unnecessary jogs.
  let aligned = alignOrthogonalPorts(result.nodes, result.edges, rects);

  const collectNonSelf = (edges: RoutedEdge[]) => {
    const idxs: number[] = [];
    const list: RoutedEdge[] = [];
    for (let i = 0; i < edges.length; i++) {
      const e = edges[i];
      if (e.sourceId !== e.targetId) {
        idxs.push(i);
        list.push(e);
      }
    }
    return { idxs, list };
  };

  let { idxs: nonSelfIndices, list: nonSelfEdges } = collectNonSelf(aligned.edges);
  if (nonSelfEdges.length === 0) return result;

  const stage1CrossPenalty = CROSSING_PENALTY;

  const { baseXs, baseYs } = buildStructuralGrid(rects);
  let paths = runStage1Routing(nonSelfEdges, rects, baseXs, baseYs, stage1CrossPenalty);

  // Stage 1.4: Multi-face port reassignment for blocked-face high-detour / crossing bundles.
  {
    const reassigned = reassignHighDetourPortFaces(
      aligned,
      nonSelfEdges,
      paths,
      rects,
      baseXs,
      baseYs,
      stage1CrossPenalty,
      result.analysis.isPlanar,
    );
    if (reassigned.changed) {
      aligned = { nodes: reassigned.nodes, edges: reassigned.edges };
      const reNS = collectNonSelf(aligned.edges);
      nonSelfIndices = reNS.idxs;
      nonSelfEdges = reNS.list;
      paths = reassigned.paths;
    }
  }

  // Stage 1.5: Exact post-Stage-1 crossing-minimizing port-order refinement.
  // Only commits a re-routed pass when global orthogonal crossings strictly decrease
  // (or stay equal with fewer bends), guaranteeing monotonic improvement.
  for (let refinePass = 0; refinePass < 2; refinePass++) {
    const beforeQuality = measureStage1Quality(paths);
    if (beforeQuality.crossings === 0) break;

    const candAligned = alignOrthogonalPorts(aligned.nodes, aligned.edges, rects, {
      preserveBundleOrder: true,
    });
    const candNonSelf = collectNonSelf(candAligned.edges);
    const didReorder = refinePortOrderFromRoutedPaths(
      candAligned.nodes,
      candAligned.edges,
      candNonSelf.list,
      paths,
    );
    if (!didReorder) break;

    // Re-run Stage 0B/0C/0D straight-line alignment on the improved port order
    const reAligned = alignOrthogonalPorts(candAligned.nodes, candAligned.edges, rects, {
      preserveBundleOrder: true,
    });
    const reNonSelf = collectNonSelf(reAligned.edges);
    const rePaths = runStage1Routing(reNonSelf.list, rects, baseXs, baseYs, stage1CrossPenalty);
    const afterQuality = measureStage1Quality(rePaths);

    if (
      afterQuality.crossings < beforeQuality.crossings ||
      (afterQuality.crossings === beforeQuality.crossings && afterQuality.bends < beforeQuality.bends)
    ) {
      aligned = reAligned;
      nonSelfIndices = reNonSelf.idxs;
      nonSelfEdges = reNonSelf.list;
      paths = rePaths;
    } else {
      break;
    }
  }

  // Stage 1.6: Same-pair bundle untangle pass.
  // If any multi-edge bundle routed around an obstacle in a way that flipped its
  // concentric chirality (causing sibling wires between the exact same nodes to
  // cross each other), reverse its port slot ordering on the second face and
  // re-route when same-pair crossings strictly decrease.
  {
    const countSamePairCrossings = (
      edgeList: RoutedEdge[],
      pathList: AxisPath[],
    ): { total: number; offendingBundles: Set<string> } => {
      let total = 0;
      const offendingBundles = new Set<string>();
      for (let i = 0; i < edgeList.length; i++) {
        const e1 = edgeList[i];
        const p1 = pathList[i];
        if (!p1 || p1.length < 2) continue;
        for (let j = i + 1; j < edgeList.length; j++) {
          const e2 = edgeList[j];
          const samePair =
            (e1.sourceId === e2.sourceId && e1.targetId === e2.targetId) ||
            (e1.sourceId === e2.targetId && e1.targetId === e2.sourceId);
          if (!samePair) continue;
          const p2 = pathList[j];
          if (!p2 || p2.length < 2) continue;
          let hit = false;
          for (let a = 1; a < p1.length && !hit; a++) {
            const s1H = Math.abs(p1[a - 1].y - p1[a].y) <= EPS;
            for (let b = 1; b < p2.length && !hit; b++) {
              const s2H = Math.abs(p2[b - 1].y - p2[b].y) <= EPS;
              if (s1H === s2H) continue;
              const hA = s1H ? p1[a - 1] : p2[b - 1];
              const hB = s1H ? p1[a] : p2[b];
              const vA = s1H ? p2[b - 1] : p1[a - 1];
              const vB = s1H ? p2[b] : p1[a];
              const hy = (hA.y + hB.y) * 0.5;
              const vx = (vA.x + vB.x) * 0.5;
              if (
                vx > Math.min(hA.x, hB.x) + EPS &&
                vx < Math.max(hA.x, hB.x) - EPS &&
                hy > Math.min(vA.y, vB.y) + EPS &&
                hy < Math.max(vA.y, vB.y) - EPS
              ) {
                total++;
                hit = true;
              }
            }
          }
          if (hit) {
            const aFirst = e1.sourceId < e1.targetId;
            const nA = aFirst ? e1.sourceId : e1.targetId;
            const nB = aFirst ? e1.targetId : e1.sourceId;
            const sA = aFirst ? e1.sourcePort.side : e1.targetPort.side;
            const sB = aFirst ? e1.targetPort.side : e1.sourcePort.side;
            offendingBundles.add(`${nA}\0${sA}\0${nB}\0${sB}`);
          }
        }
      }
      return { total, offendingBundles };
    };

    const initialSP = countSamePairCrossings(nonSelfEdges, paths);
    if (initialSP.total > 0 && initialSP.offendingBundles.size > 0) {
      const clonedNodes: PlacedNode[] = aligned.nodes.map((n) => ({
        ...n,
        ports: n.ports.map((p) => ({ ...p, point: { ...p.point } })),
      }));
      const nodeMap = new Map(clonedNodes.map((n) => [n.id, n]));
      const portMap = new Map<string, PortAssignment>();
      for (const n of clonedNodes) {
        for (const p of n.ports) portMap.set(`${p.edgeId}\0${p.end}`, p);
      }
      const clonedEdges: RoutedEdge[] = aligned.edges.map((e) => ({
        ...e,
        sourcePort: portMap.get(`${e.id}\0source`) ?? { ...e.sourcePort, point: { ...e.sourcePort.point } },
        targetPort: portMap.get(`${e.id}\0target`) ?? { ...e.targetPort, point: { ...e.targetPort.point } },
      }));

      let flippedAny = false;
      for (const bKey of initialSP.offendingBundles) {
        const [nA, sA, nB, sB] = bKey.split("\0") as [string, Side, string, Side];
        const nodeB = nodeMap.get(nB);
        if (!nodeB) continue;
        const bundleEdgeIds = new Set<string>();
        for (const e of clonedEdges) {
          if (e.sourceId === e.targetId) continue;
          const aFirst = e.sourceId < e.targetId;
          const eNA = aFirst ? e.sourceId : e.targetId;
          const eNB = aFirst ? e.targetId : e.sourceId;
          const eSA = aFirst ? e.sourcePort.side : e.targetPort.side;
          const eSB = aFirst ? e.targetPort.side : e.sourcePort.side;
          if (eNA === nA && eNB === nB && eSA === sA && eSB === sB) {
            bundleEdgeIds.add(e.id);
          }
        }
        if (bundleEdgeIds.size < 2) continue;
        const isNS = sB === "N" || sB === "S";
        const bPorts = nodeB.ports
          .filter((p) => p.side === sB && bundleEdgeIds.has(p.edgeId))
          .sort((a, b) => (isNS ? a.point.x - b.point.x : a.point.y - b.point.y));
        if (bPorts.length < 2) continue;
        const origCoords = bPorts.map((p) => (isNS ? p.point.x : p.point.y));
        for (let k = 0; k < bPorts.length; k++) {
          const coord = origCoords[bPorts.length - 1 - k];
          if (isNS) {
            bPorts[k].point.x = coord;
            bPorts[k].normX = Math.max(0.005, Math.min(0.995, (coord - nodeB.x) / Math.max(1, nodeB.width)));
          } else {
            bPorts[k].point.y = coord;
            bPorts[k].normY = Math.max(0.005, Math.min(0.995, (coord - nodeB.y) / Math.max(1, nodeB.height)));
          }
        }
        flippedAny = true;
      }

      if (flippedAny) {
        const candNonSelf = collectNonSelf(clonedEdges);
        const candPaths = runStage1Routing(candNonSelf.list, rects, baseXs, baseYs, stage1CrossPenalty);
        const afterSP = countSamePairCrossings(candNonSelf.list, candPaths);
        // Same-pair crossings are hard H1-X violations: always commit whenever they strictly drop.
        if (afterSP.total < initialSP.total) {
          aligned = { nodes: clonedNodes, edges: clonedEdges };
          nonSelfIndices = candNonSelf.idxs;
          nonSelfEdges = candNonSelf.list;
          paths = candPaths;
        }
      }
    }
  }

  // Stage 2A: First globally nudge horizontal and vertical channels with VCG
  // crossing-free ordering so shared corridors fan out into distinct tracks.
  const idealMap = new Map<string, number>();
  for (let outer = 0; outer < 3; outer++) {
    const movedH = runOrientationNudgePass(nonSelfEdges, paths, rects, "H", idealMap);
    const movedV = runOrientationNudgePass(nonSelfEdges, paths, rects, "V", idealMap);
    if (!movedH && !movedV) break;
  }

  // Stage 2B: Only if two port-attached (fixed) segments STILL genuinely collide
  // after nudging, shorten or promote one and re-nudge (up to 3 passes).
  for (let promoPass = 0; promoPass < 3; promoPass++) {
    if (!promoteCollidingFixedSegments(nonSelfEdges, paths, rects)) break;
    idealMap.clear();
    for (let outer = 0; outer < 3; outer++) {
      const movedH = runOrientationNudgePass(nonSelfEdges, paths, rects, "H", idealMap);
      const movedV = runOrientationNudgePass(nonSelfEdges, paths, rects, "V", idealMap);
      if (!movedH && !movedV) break;
    }
    pruneRedundantHooks(nonSelfEdges, paths, rects);
  }

  // Stage 2C: Prune any redundant U-turn / backwards-dogleg hooks and eliminate
  // tiny opposite-direction turn jitters, then settle once if anything changed.
  const pruned2C = pruneRedundantHooks(nonSelfEdges, paths, rects);
  const deJittered2C = eliminateOppositeTurnJitters(
    aligned.nodes,
    aligned.edges,
    nonSelfEdges,
    paths,
    rects,
  );
  if (pruned2C || deJittered2C) {
    idealMap.clear();
    for (let outer = 0; outer < 2; outer++) {
      const movedH = runOrientationNudgePass(nonSelfEdges, paths, rects, "H", idealMap);
      const movedV = runOrientationNudgePass(nonSelfEdges, paths, rects, "V", idealMap);
      if (!movedH && !movedV) break;
    }
    pruneRedundantHooks(nonSelfEdges, paths, rects);
    eliminateOppositeTurnJitters(aligned.nodes, aligned.edges, nonSelfEdges, paths, rects);
  }

  // Stage 2D: Hard collinear-overlap repair (< 2.2px) followed by H2 parallel-clearance
  // repair (< 5.35px) so tracks never stay squeezed below the 5.25px H2 threshold.
  repairCollinearOverlaps(nonSelfEdges, paths, rects, baseXs, baseYs, stage1CrossPenalty, COLLINEAR_REPAIR_GAP, COLLINEAR_BLOCK_HALF, 4);
  repairCollinearOverlaps(nonSelfEdges, paths, rects, baseXs, baseYs, stage1CrossPenalty, 5.35, 5.5, 3);

  // Stage 2E: Post-Stage-2 same-pair untangler (concentric segment swaps + spine unification
  // + sibling-blocked reroute) to eliminate any remaining H1-X:SAME_PAIR_CROSSING violations.
  const untangled2E = untanglePostStage2SamePairCrossings(
    nonSelfEdges,
    paths,
    rects,
    baseXs,
    baseYs,
    stage1CrossPenalty,
  );
  if (untangled2E) {
    // Re-run H2 clearance repair if untangling created any tight parallel pair
    repairCollinearOverlaps(nonSelfEdges, paths, rects, baseXs, baseYs, stage1CrossPenalty, COLLINEAR_REPAIR_GAP, COLLINEAR_BLOCK_HALF, 2);
    repairCollinearOverlaps(nonSelfEdges, paths, rects, baseXs, baseYs, stage1CrossPenalty, 5.35, 5.5, 2);
  }

  // Stage 2F: Final hook & opposite-turn jitter cleanup so any path rerouted
  // during Stage 2D/2E receives the same anti-jitter pass as Stage 2C.
  pruneRedundantHooks(nonSelfEdges, paths, rects);
  eliminateOppositeTurnJitters(aligned.nodes, aligned.edges, nonSelfEdges, paths, rects);

  // Final simplification, strict 90° orthogonality + zero self-intersection guard & assembly
  const finalPaths: AxisPath[] = new Array(nonSelfIndices.length);
  const outEdges = aligned.edges.slice();
  for (let i = 0; i < nonSelfIndices.length; i++) {
    const origIdx = nonSelfIndices[i];
    const e = aligned.edges[origIdx];
    let finalPath = simplifyPath(paths[i]);
    if (pathHasSelfIntersection(finalPath)) {
      const excised = removeSelfIntersections(finalPath);
      if (isAxisAligned(excised) && !pathHasSelfIntersection(excised) && pathClearOfNodes(excised, e, rects, 0.5)) {
        finalPath = excised;
      }
    }
    if (
      !isAxisAligned(finalPath) ||
      pathHasSelfIntersection(finalPath) ||
      !pathClearOfNodes(finalPath, e, rects, 0.5)
    ) {
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const r of rects) {
        if (r.left < minX) minX = r.left;
        if (r.right > maxX) maxX = r.right;
        if (r.top < minY) minY = r.top;
        if (r.bottom > maxY) maxY = r.bottom;
      }
      const perimXs = insertSortedUnique(baseXs, [minX - 56, minX - 28, maxX + 28, maxX + 56], 2.0);
      const perimYs = insertSortedUnique(baseYs, [minY - 56, minY - 28, maxY + 28, maxY + 56], 2.0);
      const fallback =
        tryDirect01Bend(e, rects, MIN_NODE_CLEARANCE) ??
        routeWithAStar(e, rects, perimXs, perimYs, { hSegs: [], vSegs: [] }, MIN_NODE_CLEARANCE) ??
        routeWithAStar(e, rects, perimXs, perimYs, { hSegs: [], vSegs: [] }, 2) ??
        routeWithAStar(e, rects, perimXs, perimYs, { hSegs: [], vSegs: [] }, 0);
      if (
        fallback &&
        isAxisAligned(fallback) &&
        !pathHasSelfIntersection(fallback) &&
        pathClearOfNodes(fallback, e, rects, 0.25)
      ) {
        finalPath = simplifyPath(fallback);
      } else {
        const start = e.sourcePort.point;
        const end = e.targetPort.point;
        finalPath = simplifyPath(
          isHorizDir(normalToDir(e.sourcePort.outwardNormal))
            ? [start, { x: end.x, y: start.y }, end]
            : [start, { x: start.x, y: end.y }, end],
        );
      }
    }
    finalPaths[i] = finalPath;
    outEdges[origIdx] = {
      ...e,
      routeKind: "polyline" as const,
      waypoints: finalPath.slice(1, -1),
      labelPlacement: null,
    };
  }

  if (options.showEdgeLabels) {
    const placedLabels = placeOrthogonalEdgeLabels(
      nonSelfEdges,
      finalPaths,
      rects,
      options.measureTextWidth,
      options.labelFontSize ?? 9.5,
    );
    for (let i = 0; i < nonSelfIndices.length; i++) {
      const origIdx = nonSelfIndices[i];
      outEdges[origIdx] = {
        ...outEdges[origIdx],
        labelPlacement: placedLabels[i],
      };
    }
  }

  const { validation, orthogonalMetrics } = validateOrthogonalScene(
    result.analysis,
    aligned.nodes,
    outEdges,
  );

  return {
    ...result,
    routingMode: "orthogonal",
    nodes: aligned.nodes,
    edges: outEdges,
    validation,
    orthogonalMetrics,
    bounds: computeOrthogonalBounds(aligned.nodes, outEdges),
  };
}

/**
 * Re-apply orthogonal edge labels (and refresh validation/bounds) on an
 * already-routed orthogonal scene without re-running Stages 0–2E routing.
 */
export function reapplyOrthogonalEdgeLabels(
  routedResult: LayoutResult,
  options: OrthogonalRoutingOptions = {},
): LayoutResult {
  if (routedResult.routingMode !== "orthogonal") {
    return applyOrthogonalRouting(routedResult, options);
  }
  const rects = routedResult.nodes.map(rectOf);
  const nonSelfIndices: number[] = [];
  const nonSelfEdges: RoutedEdge[] = [];
  const finalPaths: AxisPath[] = [];
  for (let i = 0; i < routedResult.edges.length; i++) {
    const e = routedResult.edges[i];
    if (e.sourceId !== e.targetId) {
      nonSelfIndices.push(i);
      nonSelfEdges.push(e);
      finalPaths.push([e.sourcePort.point, ...e.waypoints, e.targetPort.point]);
    }
  }
  if (nonSelfEdges.length === 0) return routedResult;

  const outEdges = routedResult.edges.map((e) => ({ ...e, labelPlacement: null as RoutedEdge["labelPlacement"] }));
  if (options.showEdgeLabels) {
    const placedLabels = placeOrthogonalEdgeLabels(
      nonSelfEdges,
      finalPaths,
      rects,
      options.measureTextWidth,
      options.labelFontSize ?? 9.5,
    );
    for (let i = 0; i < nonSelfIndices.length; i++) {
      const origIdx = nonSelfIndices[i];
      outEdges[origIdx] = {
        ...outEdges[origIdx],
        labelPlacement: placedLabels[i],
      };
    }
  }

  const { validation, orthogonalMetrics } = validateOrthogonalScene(
    routedResult.analysis,
    routedResult.nodes,
    outEdges,
  );

  return {
    ...routedResult,
    edges: outEdges,
    validation,
    orthogonalMetrics,
    bounds: computeOrthogonalBounds(routedResult.nodes, outEdges),
  };
}
