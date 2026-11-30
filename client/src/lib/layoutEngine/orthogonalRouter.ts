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
  LayoutResult,
  PlacedNode,
  Point2D,
  PortAssignment,
  Rect2D,
  RoutedEdge,
  Side,
} from "./types";
import { segmentIntersection } from "./geometry";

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
): number {
  let penalty = 0;
  if (Math.abs(a.y - b.y) <= EPS) {
    const y = (a.y + b.y) * 0.5;
    const lo = Math.min(a.x, b.x);
    const hi = Math.max(a.x, b.x);
    let parallelCount = 0;
    for (const hs of state.hSegs) {
      if (Math.min(hs.hi, hi) + ENDPOINT_PAD <= Math.max(hs.lo, lo) - ENDPOINT_PAD) continue;
      const d = Math.abs(hs.y - y);
      if (hs.fixed && d < MIN_TRACK_GAP) {
        penalty += FIXED_OVERLAP_PENALTY;
      } else if (d < PREFERRED_TRACK_GAP) {
        parallelCount++;
      }
    }
    if (parallelCount > 0) {
      // Estimate available vertical height of this corridor to detect tight cracks
      let topBound = -Infinity;
      let botBound = Infinity;
      for (const r of rects) {
        if (r.right + MIN_NODE_CLEARANCE > lo && r.left - MIN_NODE_CLEARANCE < hi) {
          if (r.bottom <= y + EPS && r.bottom > topBound) topBound = r.bottom;
          if (r.top >= y - EPS && r.top < botBound) botBound = r.top;
        }
      }
      const avail =
        Number.isFinite(topBound) && Number.isFinite(botBound)
          ? Math.max(0, botBound - topBound - 2 * MIN_NODE_CLEARANCE)
          : 500;
      const needed = (parallelCount + 1) * MIN_TRACK_GAP;
      penalty += parallelCount * (hi - lo) * CONGESTION_DENSITY;
      if (needed > avail) penalty += OVERFLOW_PENALTY;
    }
    for (const vs of state.vSegs) {
      if (vs.x > lo + EPS && vs.x < hi - EPS && y > vs.lo + EPS && y < vs.hi - EPS) {
        penalty += CROSSING_PENALTY;
      }
    }
  } else {
    const x = (a.x + b.x) * 0.5;
    const lo = Math.min(a.y, b.y);
    const hi = Math.max(a.y, b.y);
    let parallelCount = 0;
    for (const vs of state.vSegs) {
      if (Math.min(vs.hi, hi) + ENDPOINT_PAD <= Math.max(vs.lo, lo) - ENDPOINT_PAD) continue;
      const d = Math.abs(vs.x - x);
      if (vs.fixed && d < MIN_TRACK_GAP) {
        penalty += FIXED_OVERLAP_PENALTY;
      } else if (d < PREFERRED_TRACK_GAP) {
        parallelCount++;
      }
    }
    if (parallelCount > 0) {
      let leftBound = -Infinity;
      let rightBound = Infinity;
      for (const r of rects) {
        if (r.bottom + MIN_NODE_CLEARANCE > lo && r.top - MIN_NODE_CLEARANCE < hi) {
          if (r.right <= x + EPS && r.right > leftBound) leftBound = r.right;
          if (r.left >= x - EPS && r.left < rightBound) rightBound = r.left;
        }
      }
      const avail =
        Number.isFinite(leftBound) && Number.isFinite(rightBound)
          ? Math.max(0, rightBound - leftBound - 2 * MIN_NODE_CLEARANCE)
          : 500;
      const needed = (parallelCount + 1) * MIN_TRACK_GAP;
      penalty += parallelCount * (hi - lo) * CONGESTION_DENSITY;
      if (needed > avail) penalty += OVERFLOW_PENALTY;
    }
    for (const hs of state.hSegs) {
      if (hs.y > lo + EPS && hs.y < hi - EPS && x > hs.lo + EPS && x < hs.hi - EPS) {
        penalty += CROSSING_PENALTY;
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
        if (distToFace > 0 && distToFace < limit * 2 + 10) {
          limit = Math.min(limit, Math.max(3, (distToFace - 10) * 0.45));
        }
      }
    } else {
      if (port.x > r.left - MIN_NODE_CLEARANCE && port.x < r.right + MIN_NODE_CLEARANCE) {
        const distToFace = dy > 0 ? r.top - port.y : port.y - r.bottom;
        if (distToFace > 0 && distToFace < limit * 2 + 10) {
          limit = Math.min(limit, Math.max(3, (distToFace - 10) * 0.45));
        }
      }
    }
  }
  return round(limit);
}

/** Directional A* on the augmented structural corridor grid for one edge. */
function routeWithAStar(
  edge: RoutedEdge,
  rects: Rect[],
  baseXs: number[],
  baseYs: number[],
  stage1State: Stage1State,
  margin: number,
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

  const xs = insertSortedUnique(baseXs, [start.x, stubStart.x, stubEnd.x, end.x], 0.5);
  const ys = insertSortedUnique(baseYs, [start.y, stubStart.y, stubEnd.y, end.y], 0.5);
  const W = xs.length;
  const H = ys.length;

  const sIx = findClosestIndex(xs, stubStart.x);
  const sIy = findClosestIndex(ys, stubStart.y);
  const eIx = findClosestIndex(xs, stubEnd.x);
  const eIy = findClosestIndex(ys, stubEnd.y);

  // Precompute blocked grid edges for horizontal (ix -> ix+1 at iy) and vertical (iy -> iy+1 at ix)
  const hBlocked = new Uint8Array(H * Math.max(1, W - 1));
  const vBlocked = new Uint8Array(Math.max(1, H - 1) * W);

  // For each rect, mark all intersecting grid segments blocked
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
          hBlocked[rowOff + ix] = 1;
        }
      }
    }
    // Vertical segments: x strictly in (l, ri), [y0, y1] overlaps (t, b)
    for (let ix = 0; ix < W; ix++) {
      const x = xs[ix];
      if (x <= l + EPS || x >= ri - EPS) continue;
      for (let iy = 0; iy < H - 1; iy++) {
        if (ys[iy + 1] > t + EPS && ys[iy] < b - EPS) {
          vBlocked[iy * W + ix] = 1;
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
        const finishCost = g + (d === goalInDir ? 0 : BEND_PENALTY);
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

      let blocked = false;
      if (nd === 0) blocked = hBlocked[iy * (W - 1) + ix] === 1;
      else if (nd === 1) blocked = hBlocked[iy * (W - 1) + nix] === 1;
      else if (nd === 2) blocked = vBlocked[iy * W + ix] === 1;
      else blocked = vBlocked[niy * W + ix] === 1;

      if (blocked) {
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
      const turnCost = nd === d ? 0 : BEND_PENALTY;
      const interCost = stepInteractionPenalty(
        { x: xs[ix], y: ys[iy] },
        { x: xs[nix], y: ys[niy] },
        stage1State,
        rects,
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

  // Stitch exact port endpoints onto the stub endpoints
  const full: Point2D[] = [start, stubStart, ...rev, stubEnd, end];
  return simplifyPath(full);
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
    off: Float64Array;
    totalOff: number;
    slack: number;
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

      // Stage 0A: Contiguous bundle de-interleaving & crossing-free facing bundle order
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
      const off = new Float64Array(list.length);
      let sumSeps = 0;
      const minComfortSep = list.length >= 6 ? 13.0 : 12.0;
      for (let i = 1; i < list.length; i++) {
        const pA = list[i - 1];
        const pB = list[i];
        const eA = edgeById.get(pA.edgeId);
        const eB = edgeById.get(pB.edgeId);
        const wA = eA?.strokeWidth ?? 1.75;
        const wB = eB?.strokeWidth ?? 1.75;
        const h2Min = Math.max(
          minComfortSep,
          3 * Math.max(wA, wB) + pA.paintedHalfWidth + pB.paintedHalfWidth + 0.6,
        );
        const existingGap = origPos[i] - origPos[i - 1];
        seps[i] = Math.min(existingGap, h2Min);
        sumSeps += seps[i];
        off[i] = sumSeps;
      }

      const slack = Math.max(0, hiBound - loBound - sumSeps);
      const grp: SideGroup = {
        node,
        side,
        isNS,
        loBound,
        hiBound,
        ports: list,
        origPos,
        seps,
        off,
        totalOff: sumSeps,
        slack,
      };
      groups.push(grp);
      groupByKey.set(`${node.id}\0${side}`, grp);
      for (let i = 0; i < list.length; i++) {
        portIndexInGroup.set(`${list[i].edgeId}\0${list[i].end}`, i);
      }
    }
  }

  // Process freer sides after tighter sides, over 6 sweeps so coupled chains
  // converge onto exact 0-bend straight-line alignments without micro-jogs.
  groups.sort((a, b) => a.slack - b.slack || a.node.id.localeCompare(b.node.id));

  for (let sweep = 0; sweep < 6; sweep++) {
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
      const anchorWeight = grp.slack < 20 ? 6 : 1;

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

          const leftClear = rSideLo - NODE_CLEARANCE;
          const rightClear = rSideHi + NODE_CLEARANCE;
          const canFitLeft = leftClear >= grp.loBound + off[i];
          const canFitRight = rightClear <= grp.hiBound - (totalOff - off[i]);
          const oppCenter = grp.isNS
            ? (nodeById.get(opp.nodeId)?.cx ?? oppCoord)
            : (nodeById.get(opp.nodeId)?.cy ?? oppCoord);
          const obsCenter = (rSideLo + rSideHi) * 0.5;

          if (canFitLeft && (!canFitRight || oppCenter <= obsCenter || grp.origPos[i] <= obsCenter)) {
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
        weights[i] = 40;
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

    // Find genuinely colliding pairs of fixed segments on different edges
    for (let i = 0; i < fixed.length; i++) {
      const a = fixed[i];
      for (let j = i + 1; j < fixed.length; j++) {
        const b = fixed[j];
        if (a.edgeIdx === b.edgeIdx) continue;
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

          // Verify shifted perpendicular segment clears all nodes
          const pA = isH ? { x: newLong, y: pts[movSegIdx].y } : { x: pts[movSegIdx].x, y: newLong };
          const pB = isH ? { x: newLong, y: pts[movSegIdx + 1].y } : { x: pts[movSegIdx + 1].x, y: newLong };
          if (!segmentClearOfNodes(pA, pB, rects, MIN_NODE_CLEARANCE)) return false;

          pts[movSegIdx] = pA;
          pts[movSegIdx + 1] = pB;
          rec.lo = Math.min(portLong, newLong);
          rec.hi = Math.max(portLong, newLong);
          rec.len = rec.hi - rec.lo;
          return true;
        };

        if (tryShorten(a, b) || tryShorten(b, a)) {
          anyChanged = true;
          continue;
        }

        // Try B (clean dogleg): pick the longer segment and shift cleanly (>= MIN_SEG_LEN)
        const target = a.len >= b.len ? a : b;
        const key = `${target.edgeIdx}:${target.segIdx}`;
        if (promoted.has(key)) continue;

        const pts = paths[target.edgeIdx];
        const edge = edges[target.edgeIdx];
        const minNeed = target.isBoth
          ? MIN_STUB_SRC + MIN_STUB_TGT + 8
          : (target.isStart ? MIN_STUB_SRC : MIN_STUB_TGT) + 8;
        if (target.len < minNeed) continue;

        const si = target.segIdx;
        const p0 = pts[si];
        const p1 = pts[si + 1];

        // Choose a clear perpendicular offset outside nearby fixed segments,
        // and avoid creating a microscopic kink (< MIN_SEG_LEN)
        const findClearShift = (baseCoord: number, prefSign: number): number => {
          const forbidden: Array<[number, number]> = [
            [baseCoord - MIN_SEG_LEN, baseCoord + MIN_SEG_LEN],
          ];
          for (const f of fixed) {
            if (f.edgeIdx === target.edgeIdx) continue;
            if (!paddedIntervalsOverlap(target.lo, target.hi, f.lo, f.hi, ENDPOINT_PAD)) continue;
            const g = requiredGap(target.w, f.w, false);
            forbidden.push([f.coord - g, f.coord + g]);
          }
          const free = subtractForbidden(baseCoord - 240, baseCoord + 240, forbidden);
          const prefTarget = baseCoord + prefSign * PREFERRED_TRACK_GAP;
          const best = closestAllowed(free, prefTarget);
          return best !== null ? round(best - baseCoord) : prefSign * PREFERRED_TRACK_GAP;
        };

        if (target.isBoth) {
          const dir = normalToDir(edge.sourcePort.outwardNormal);
          const sLen = safeStubLength(p0, dir, MIN_STUB_SRC, edge.sourceId, rects);
          const tLen = safeStubLength(p1, oppositeDir(dir), MIN_STUB_TGT, edge.targetId, rects);
          if (sLen + tLen + 4 >= target.len) continue;
          const m0 = { x: round(p0.x + DIR_DX[dir] * sLen), y: round(p0.y + DIR_DY[dir] * sLen) };
          const m1 = { x: round(p1.x - DIR_DX[dir] * tLen), y: round(p1.y - DIR_DY[dir] * tLen) };
          const shift = findClearShift(target.coord, 1);
          if (orient === "H") {
            paths[target.edgeIdx] = [p0, m0, { x: m0.x, y: round(m0.y + shift) }, { x: m1.x, y: round(m1.y + shift) }, m1, p1];
          } else {
            paths[target.edgeIdx] = [p0, m0, { x: round(m0.x + shift), y: m0.y }, { x: round(m1.x + shift), y: m1.y }, m1, p1];
          }
          promoted.add(key);
          anyChanged = true;
        } else if (target.isStart) {
          const dir = normalToDir(edge.sourcePort.outwardNormal);
          const sLen = safeStubLength(p0, dir, MIN_STUB_SRC, edge.sourceId, rects);
          if (sLen + 4 >= target.len) continue;
          const stub = { x: round(p0.x + DIR_DX[dir] * sLen), y: round(p0.y + DIR_DY[dir] * sLen) };
          const p2 = pts[2];
          const perpSign = orient === "H" ? (p2.y >= p1.y ? 1 : -1) : (p2.x >= p1.x ? 1 : -1);
          const shift = findClearShift(target.coord, perpSign);
          const shiftedStub = orient === "H" ? { x: stub.x, y: round(stub.y + shift) } : { x: round(stub.x + shift), y: stub.y };
          const shiftedCorner = orient === "H" ? { x: p1.x, y: round(p1.y + shift) } : { x: round(p1.x + shift), y: p1.y };
          paths[target.edgeIdx] = [p0, stub, shiftedStub, shiftedCorner, ...pts.slice(2)];
          promoted.add(key);
          anyChanged = true;
        } else {
          const dirOut = normalToDir(edge.targetPort.outwardNormal);
          const tLen = safeStubLength(p1, dirOut, MIN_STUB_TGT, edge.targetId, rects);
          if (tLen + 4 >= target.len) continue;
          const stub = { x: round(p1.x + DIR_DX[dirOut] * tLen), y: round(p1.y + DIR_DY[dirOut] * tLen) };
          const pPrev = pts[si - 1];
          const perpSign = orient === "H" ? (pPrev.y >= p0.y ? 1 : -1) : (pPrev.x >= p0.x ? 1 : -1);
          const shift = findClearShift(target.coord, perpSign);
          const shiftedCorner = orient === "H" ? { x: p0.x, y: round(p0.y + shift) } : { x: round(p0.x + shift), y: p0.y };
          const shiftedStub = orient === "H" ? { x: stub.x, y: round(stub.y + shift) } : { x: round(stub.x + shift), y: stub.y };
          paths[target.edgeIdx] = [...pts.slice(0, si), shiftedCorner, shiftedStub, stub, p1];
          promoted.add(key);
          anyChanged = true;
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

  // Adaptive node clearance: use full NODE_CLEARANCE when corridor is spacious,
  // shrink gracefully only in tight corridors between two close nodes.
  const rawGap = Number.isFinite(rawMin) && Number.isFinite(rawMax) ? rawMax - rawMin : Infinity;
  const margin =
    rawGap >= 2 * NODE_CLEARANCE + MIN_TRACK_GAP
      ? NODE_CLEARANCE
      : Math.max(2, Math.min(NODE_CLEARANCE, rawGap * 0.2));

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

  // 3. Bound open exterior sides so perimeter channels stay compact
  const maxOpenDrift = 280;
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

    // Centering pass: compute how far the entire block can shift toward avgIdeal
    // without violating any segment's maxCoord or hitting a fixed-segment exclusion zone.
    const curMid = (Math.min(...placed) + Math.max(...placed)) * 0.5;
    const wantShift = avgIdeal - curMid;
    if (wantShift > 0.5) {
      let maxShift = wantShift;
      for (let i = 0; i < k; i++) {
        // Find end of the free interval containing placed[i]
        let intervalEnd = ordered[i].maxCoord;
        for (const [a, b] of frees[i]) {
          if (placed[i] >= a - EPS && placed[i] <= b + EPS) {
            intervalEnd = b;
            break;
          }
        }
        maxShift = Math.min(maxShift, intervalEnd - placed[i]);
      }
      if (maxShift > 0.5) {
        for (let i = 0; i < k; i++) placed[i] += maxShift;
      }
    }

    return placed.map(round);
  };

  const availSpan = Math.max(4, commonMax - commonMin);
  const tightStep = Math.max(3, availSpan / Math.max(1, numTracks - 1));
  const stepCandidates = [
    [prefStep, MIN_TRACK_GAP],
    [10, MIN_TRACK_GAP],
    [MIN_TRACK_GAP, MIN_TRACK_GAP],
    [8.2, 8.0],
    [7.5, 7.2],
    [Math.min(7.2, tightStep), 7.0],
    [Math.min(6, tightStep), 6],
    [Math.max(2.5, tightStep * 0.8), 4],
    [Math.max(1.5, tightStep * 0.5), 2.5],
  ];

  for (const [st, fg] of stepCandidates) {
    const res = tryStep(st, fg);
    if (res) return res;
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
        if (!fixed) {
          const prevPerp = isH ? pts[si - 1].y : pts[si - 1].x;
          const nextPerp = isH ? pts[si + 2].y : pts[si + 2].x;
          const dirAtA: -1 | 1 = prevPerp < coord ? -1 : 1;
          const dirAtB: -1 | 1 = nextPerp < coord ? -1 : 1;
          if (aLong <= bLong) {
            dirLo = dirAtA;
            dirHi = dirAtB;
          } else {
            dirLo = dirAtB;
            dirHi = dirAtA;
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

    // Build neighborhood graph at MAX_SPACIOUS_TRACK_GAP + 2 so any expanding cluster
    // immediately absorbs nearby tracks instead of ping-ponging across rounds, while
    // only solving components that actually contain a conflict!
    const n = movableSegs.length;
    const adj: number[][] = Array.from({ length: n }, () => []);
    const hasViolation = new Uint8Array(n);
    const mergeRadius = MAX_SPACIOUS_TRACK_GAP + 2;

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

        const sameCorridorBundle =
          roundIdx === 0 &&
          a.bundleKey === b.bundleKey &&
          sep < 48 &&
          Math.min(a.maxCoord, b.maxCoord) > Math.max(a.minCoord, b.minCoord);

        if (sep < mergeRadius || sameCorridorBundle) {
          adj[i].push(j);
          adj[j].push(i);
          if (sep < minReq || (roundIdx === 0 && (sep < prefReq || sameCorridorBundle))) {
            hasViolation[i] = 1;
            hasViolation[j] = 1;
          }
        }
      }
    }

    // Connected components — solve only components with an actual conflict
    const visited = new Uint8Array(n);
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

      const cluster = compIndices.map((idx) => movableSegs[idx]);
      const { ordered, hasVcgEdge } = orderClusterWithVCG(cluster);
      const newCoords = placeOrderedCluster(ordered, hasVcgEdge, fixedSegs);

      for (let ci = 0; ci < ordered.length; ci++) {
        const seg = ordered[ci];
        const nc = newCoords[ci];
        if (Math.abs(nc - seg.coord) > 0.05) {
          movedThisRound = true;
          anyMoved = true;
        }
        const pts = paths[seg.edgeIdx];
        if (isH) {
          pts[seg.segIdx] = { x: pts[seg.segIdx].x, y: nc };
          pts[seg.segIdx + 1] = { x: pts[seg.segIdx + 1].x, y: nc };
        } else {
          pts[seg.segIdx] = { x: nc, y: pts[seg.segIdx].y };
          pts[seg.segIdx + 1] = { x: nc, y: pts[seg.segIdx + 1].y };
        }
      }
    }

    if (!movedThisRound) break;
  }

  return anyMoved;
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

/** Produce a copy of the layout with every non-self edge routed orthogonally without overlap. */
export function applyOrthogonalRouting(result: LayoutResult): LayoutResult {
  const hasNonSelf = result.edges.some((e) => e.sourceId !== e.targetId);
  if (!hasNonSelf) return result;

  const rects = result.nodes.map(rectOf);

  // Stage 0: Align facing opposite-side ports cleanly so directly facing nodes
  // connect with 0-bend straight lines instead of tiny unnecessary jogs.
  const aligned = alignOrthogonalPorts(result.nodes, result.edges, rects);

  const nonSelfIndices: number[] = [];
  const nonSelfEdges: RoutedEdge[] = [];
  for (let i = 0; i < aligned.edges.length; i++) {
    const e = aligned.edges[i];
    if (e.sourceId !== e.targetId) {
      nonSelfIndices.push(i);
      nonSelfEdges.push(e);
    }
  }
  if (nonSelfEdges.length === 0) return result;

  const { baseXs, baseYs } = buildStructuralGrid(rects);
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

      // Score each candidate corridor by:
      //  1. Maximum number of bundle siblings that clear all nodes on it
      //  2. Full node clearance margin
      //  3. Minimal crossings & fixed-port conflicts + balanced wall clearance + proximity to bundleMid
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
                // Crossing another track is far worse than a detour: prefer
                // an extra bend over drawing through an existing line.
                cost += 400;
              }
            }
            if (isFixedSeg) {
              for (const hs of stage1State.hSegs) {
                if (
                  hs.fixed &&
                  Math.abs(hs.y - y) < MIN_TRACK_GAP &&
                  paddedIntervalsOverlap(lo, hi, hs.lo, hs.hi, ENDPOINT_PAD)
                ) {
                  cost += 600;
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
                if (
                  vs.fixed &&
                  Math.abs(vs.x - x) < MIN_TRACK_GAP &&
                  paddedIntervalsOverlap(lo, hi, vs.lo, vs.hi, ENDPOINT_PAD)
                ) {
                  cost += 600;
                }
              }
            }
          }
        }
        return cost;
      };

      for (const margin of [NODE_CLEARANCE, MIN_NODE_CLEARANCE]) {
        for (const c of candCoords) {
          let clearCount = 0;
          let firstClear = -1;
          let interactionSum = 0;
          for (const i of idxs) {
            const cand = buildZCandidate(nonSelfEdges[i], c);
            if (cand && pathClearOfNodes(cand, nonSelfEdges[i], rects, margin)) {
              clearCount++;
              if (firstClear < 0) firstClear = i;
              interactionSum += candidateInteractionCost(cand);
            }
          }
          if (clearCount === 0) continue;
          const wallDist = corridorWallDistance(c, firstClear);
          const neededHalf = idxs.length * PREFERRED_TRACK_GAP * 0.5 + NODE_CLEARANCE;
          // Strongly penalize corridors that hug a node wall when spacious open corridors exist
          const wallPenalty = wallDist < neededHalf ? (neededHalf - wallDist) * 4 : 0;
          const candScore = Math.abs(c - bundleMid) + wallPenalty + interactionSum / clearCount;
          if (
            clearCount > bestClearCount ||
            (clearCount === bestClearCount && margin > bestMargin) ||
            (clearCount === bestClearCount && margin === bestMargin && candScore < bestScore)
          ) {
            bestClearCount = clearCount;
            bestCoord = c;
            bestScore = candScore;
            bestMargin = margin;
          }
        }
        if (bestClearCount === idxs.length) break;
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

  // Stage 1C: General obstacle-aware directional A* for all remaining edges
  // Sort deterministically by Manhattan distance ascending (short local detours first)
  stillRemaining.sort((ia, ib) => {
    const ea = nonSelfEdges[ia];
    const eb = nonSelfEdges[ib];
    const da =
      Math.abs(ea.sourcePort.point.x - ea.targetPort.point.x) +
      Math.abs(ea.sourcePort.point.y - ea.targetPort.point.y);
    const db =
      Math.abs(eb.sourcePort.point.x - eb.targetPort.point.x) +
      Math.abs(eb.sourcePort.point.y - eb.targetPort.point.y);
    return da - db || ea.id.localeCompare(eb.id);
  });

  for (const i of stillRemaining) {
    const e = nonSelfEdges[i];
    let routed: AxisPath | null = null;
    for (const m of [NODE_CLEARANCE, MIN_NODE_CLEARANCE, 2, 0]) {
      routed = routeWithAStar(e, rects, baseXs, baseYs, stage1State, m);
      if (routed && isAxisAligned(routed)) break;
    }
    if (!routed || !isAxisAligned(routed)) {
      const start = e.sourcePort.point;
      const end = e.targetPort.point;
      routed = simplifyPath(
        isHorizDir(normalToDir(e.sourcePort.outwardNormal))
          ? [start, { x: end.x, y: start.y }, end]
          : [start, { x: start.x, y: end.y }, end],
      );
    }
    paths[i] = routed;
    recordStage1Path(e.id, routed, stage1State);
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
  // after nudging, shorten or promote the longer one and re-nudge!
  if (promoteCollidingFixedSegments(nonSelfEdges, paths, rects)) {
    idealMap.clear();
    for (let outer = 0; outer < 3; outer++) {
      const movedH = runOrientationNudgePass(nonSelfEdges, paths, rects, "H", idealMap);
      const movedV = runOrientationNudgePass(nonSelfEdges, paths, rects, "V", idealMap);
      if (!movedH && !movedV) break;
    }
  }

  // Final simplification & assembly
  const outEdges = aligned.edges.slice();
  for (let i = 0; i < nonSelfIndices.length; i++) {
    const origIdx = nonSelfIndices[i];
    const e = aligned.edges[origIdx];
    const finalPath = simplifyPath(paths[i]);
    outEdges[origIdx] = {
      ...e,
      routeKind: "polyline" as const,
      waypoints: finalPath.slice(1, -1),
    };
  }

  return {
    ...result,
    nodes: aligned.nodes,
    edges: outEdges,
    bounds: computeOrthogonalBounds(aligned.nodes, outEdges),
  };
}
