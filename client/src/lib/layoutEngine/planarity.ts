/**
 * Stage B: Linear-time Left-Right planarity testing (Brandes 2009) with
 * combinatorial planar embedding, plus re-exports for graph structure analysis.
 */

export {
  analyzeGraph,
  extractKuratowskiWitness,
  knownCrossingNumber,
} from "./graphAnalysis";

export interface SimpleGraph {
  nodes: string[];
  adj: Map<string, Set<string>>;
  edges: Array<[string, string]>;
}

export function buildSimpleGraph(
  nodeIds: string[],
  edgePairs: Array<[string, string]>,
): SimpleGraph {
  const sortedNodes = [...new Set(nodeIds)].sort((a, b) => a.localeCompare(b));
  const adj = new Map<string, Set<string>>();
  for (const id of sortedNodes) adj.set(id, new Set());
  const seen = new Set<string>();
  const edges: Array<[string, string]> = [];
  for (const [u, v] of edgePairs) {
    if (u === v || !adj.has(u) || !adj.has(v)) continue;
    const key = u < v ? `${u}\0${v}` : `${v}\0${u}`;
    if (seen.has(key)) continue;
    seen.add(key);
    adj.get(u)!.add(v);
    adj.get(v)!.add(u);
    edges.push(u < v ? [u, v] : [v, u]);
  }
  edges.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
  return { nodes: sortedNodes, adj, edges };
}

/** Check if an undirected simple graph is bipartite via deterministic BFS 2-coloring. */
export function isBipartiteGraph(g: SimpleGraph): boolean {
  const color = new Map<string, number>();
  for (const start of g.nodes) {
    if (color.has(start)) continue;
    color.set(start, 0);
    const q: string[] = [start];
    for (let qi = 0; qi < q.length; qi++) {
      const u = q[qi];
      const cu = color.get(u)!;
      for (const v of g.adj.get(u) ?? []) {
        const cv = color.get(v);
        if (cv === undefined) {
          color.set(v, 1 - cu);
          q.push(v);
        } else if (cv === cu) {
          return false;
        }
      }
    }
  }
  return true;
}

interface Interval {
  low: number;
  high: number;
}

interface ConflictPair {
  left: Interval;
  right: Interval;
}

function emptyInterval(): Interval {
  return { low: -1, high: -1 };
}

function isEmptyInterval(iv: Interval): boolean {
  return iv.low === -1 && iv.high === -1;
}

export interface PlanarityResult {
  isPlanar: boolean;
  /** Clockwise cyclic order of neighbors around each node when planar. */
  embedding?: Map<string, string[]>;
}

interface LrOrientation {
  n: number;
  adjList: number[][];
  src: number[];
  dst: number[];
  height: Int32Array;
  parentEdge: Int32Array;
  outEdges: number[][];
  lowpt: number[];
  lowpt2: number[];
  nestingDepth: number[];
  isTreeEdge: boolean[];
  roots: number[];
}

interface LrTestState extends LrOrientation {
  ref: Int32Array;
  side: Int8Array;
  stackBottom: number[];
  lowptEdge: Int32Array;
  S: ConflictPair[];
}

function buildAdjacencyList(g: SimpleGraph): { n: number; adjList: number[][] } {
  const n = g.nodes.length;
  const idxOf = new Map<string, number>();
  g.nodes.forEach((id, i) => idxOf.set(id, i));
  const adjList: number[][] = Array.from({ length: n }, () => []);
  for (const [uStr, vStr] of g.edges) {
    const u = idxOf.get(uStr)!;
    const v = idxOf.get(vStr)!;
    adjList[u].push(v);
    adjList[v].push(u);
  }
  for (let i = 0; i < n; i++) adjList[i].sort((a, b) => a - b);
  return { n, adjList };
}

function updateParentLowpoints(
  v: number,
  pe: number,
  height: Int32Array,
  outEdges: number[][],
  lowpt: number[],
  lowpt2: number[],
  nestingDepth: number[],
): void {
  let lp1 = height[v];
  let lp2 = height[v];
  for (const e of outEdges[v]) {
    if (lowpt[e] < lp1) {
      lp2 = Math.min(lp1, lowpt2[e]);
      lp1 = lowpt[e];
    } else if (lowpt[e] > lp1) {
      lp2 = Math.min(lp2, lowpt[e]);
    } else {
      lp2 = Math.min(lp2, lowpt2[e]);
    }
  }
  lowpt[pe] = lp1;
  lowpt2[pe] = lp2;
  nestingDepth[pe] = 2 * lp1 + (lp2 < height[v] ? 1 : 0);
}

function runOrientationDfs(n: number, adjList: number[][]): LrOrientation {
  const src: number[] = [];
  const dst: number[] = [];
  const height = new Int32Array(n).fill(-1);
  const parentEdge = new Int32Array(n).fill(-1);
  const outEdges: number[][] = Array.from({ length: n }, () => []);
  const lowpt: number[] = [];
  const lowpt2: number[] = [];
  const nestingDepth: number[] = [];
  const isTreeEdge: boolean[] = [];
  const roots: number[] = [];
  const oriented = new Set<number>();

  for (let root = 0; root < n; root++) {
    if (height[root] !== -1) continue;
    height[root] = 0;
    roots.push(root);
    const stack: Array<{ v: number; ni: number }> = [{ v: root, ni: 0 }];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      const v = frame.v;
      if (frame.ni >= adjList[v].length) {
        stack.pop();
        if (parentEdge[v] !== -1) {
          updateParentLowpoints(v, parentEdge[v], height, outEdges, lowpt, lowpt2, nestingDepth);
        }
        continue;
      }
      const w = adjList[v][frame.ni++];
      const pk = v < w ? v * n + w : w * n + v;
      if (oriented.has(pk)) continue;
      oriented.add(pk);
      const e = src.length;
      src.push(v);
      dst.push(w);
      outEdges[v].push(e);
      if (height[w] === -1) {
        height[w] = height[v] + 1;
        parentEdge[w] = e;
        isTreeEdge.push(true);
        lowpt.push(height[v]);
        lowpt2.push(height[v]);
        nestingDepth.push(0);
        stack.push({ v: w, ni: 0 });
      } else {
        isTreeEdge.push(false);
        lowpt.push(height[w]);
        lowpt2.push(height[v]);
        nestingDepth.push(2 * height[w]);
      }
    }
  }

  for (let v = 0; v < n; v++) {
    outEdges[v].sort((a, b) => nestingDepth[a] - nestingDepth[b] || a - b);
  }
  return {
    n, adjList, src, dst, height, parentEdge, outEdges,
    lowpt, lowpt2, nestingDepth, isTreeEdge, roots,
  };
}

function conflicting(state: LrTestState, iv: Interval, b: number): boolean {
  return !isEmptyInterval(iv) && state.lowpt[iv.high] > state.lowpt[b];
}

function lowestConflictLowpt(state: LrTestState, P: ConflictPair): number {
  if (isEmptyInterval(P.left)) return state.lowpt[P.right.low];
  if (isEmptyInterval(P.right)) return state.lowpt[P.left.low];
  return Math.min(state.lowpt[P.left.low], state.lowpt[P.right.low]);
}

function mergeReturnEdgesOfCurrent(
  state: LrTestState,
  ei: number,
  e: number,
  P: ConflictPair,
): boolean {
  while (state.S.length - 1 > state.stackBottom[ei]) {
    const Q = state.S.pop()!;
    if (!isEmptyInterval(Q.left)) {
      const tmp = Q.left;
      Q.left = Q.right;
      Q.right = tmp;
    }
    if (!isEmptyInterval(Q.left)) return false;
    if (state.lowpt[Q.right.low] > state.lowpt[e]) {
      if (isEmptyInterval(P.right)) {
        P.right = { ...Q.right };
      } else {
        state.ref[P.right.low] = Q.right.high;
      }
      P.right.low = Q.right.low;
    } else {
      state.ref[Q.right.low] = state.lowptEdge[e];
    }
  }
  return true;
}

function mergeConflictingSiblingIntervals(
  state: LrTestState,
  ei: number,
  P: ConflictPair,
): boolean {
  while (
    state.S.length > 0 &&
    (conflicting(state, state.S[state.S.length - 1].left, ei) ||
      conflicting(state, state.S[state.S.length - 1].right, ei))
  ) {
    const Q = state.S.pop()!;
    if (conflicting(state, Q.right, ei)) {
      const tmp = Q.left;
      Q.left = Q.right;
      Q.right = tmp;
    }
    if (conflicting(state, Q.right, ei)) return false;
    if (isEmptyInterval(P.right)) {
      P.right = { ...Q.right };
    } else if (!isEmptyInterval(Q.right)) {
      state.ref[P.right.low] = Q.right.high;
      P.right.low = Q.right.low;
    }
    if (isEmptyInterval(P.left)) {
      P.left = { ...Q.left };
    } else if (!isEmptyInterval(Q.left)) {
      state.ref[P.left.low] = Q.left.high;
      P.left.low = Q.left.low;
    }
  }
  return true;
}

function addConstraints(state: LrTestState, ei: number, e: number): boolean {
  const P: ConflictPair = { left: emptyInterval(), right: emptyInterval() };
  if (!mergeReturnEdgesOfCurrent(state, ei, e, P)) return false;
  if (!mergeConflictingSiblingIntervals(state, ei, P)) return false;
  if (!isEmptyInterval(P.left) || !isEmptyInterval(P.right)) {
    state.S.push(P);
  }
  return true;
}

function trimIntervalSide(
  state: LrTestState,
  u: number,
  primary: Interval,
  opposite: Interval,
): void {
  while (primary.high !== -1 && state.dst[primary.high] === u) {
    primary.high = state.ref[primary.high];
  }
  if (primary.high === -1 && primary.low !== -1) {
    state.ref[primary.low] = opposite.low;
    state.side[primary.low] = -1;
    primary.low = -1;
  }
}

function trimBackEdges(state: LrTestState, u: number): void {
  while (state.S.length > 0 && lowestConflictLowpt(state, state.S[state.S.length - 1]) === state.height[u]) {
    const P = state.S.pop()!;
    if (P.left.low !== -1) state.side[P.left.low] = -1;
  }
  if (state.S.length > 0) {
    const P = state.S.pop()!;
    trimIntervalSide(state, u, P.left, P.right);
    trimIntervalSide(state, u, P.right, P.left);
    state.S.push(P);
  }
}

function integrateLowptReturn(state: LrTestState, v: number, ei: number, e: number): boolean {
  if (state.lowpt[ei] >= state.height[v]) return true;
  const e1 = state.outEdges[v][0];
  if (ei === e1) {
    state.lowptEdge[e] = state.lowptEdge[e1];
    return true;
  }
  return addConstraints(state, ei, e);
}

function finishLrVertexEdge(state: LrTestState, e: number): void {
  if (e === -1) return;
  const u = state.src[e];
  trimBackEdges(state, u);
  if (state.lowpt[e] < state.height[u]) {
    const hl = state.S.length > 0 ? state.S[state.S.length - 1].left.high : -1;
    const hr = state.S.length > 0 ? state.S[state.S.length - 1].right.high : -1;
    state.ref[e] = hl !== -1 && (hr === -1 || state.lowpt[hl] > state.lowpt[hr]) ? hl : hr;
  }
}

function runLrTest(ori: LrOrientation): LrTestState | null {
  const numE = ori.src.length;
  const state: LrTestState = {
    ...ori,
    ref: new Int32Array(numE).fill(-1),
    side: new Int8Array(numE).fill(1),
    stackBottom: new Array(numE).fill(-1),
    lowptEdge: new Int32Array(numE).fill(-1),
    S: [],
  };

  for (const root of state.roots) {
    const stack2: Array<{ v: number; idx: number; waitingForChild: number }> = [
      { v: root, idx: 0, waitingForChild: -1 },
    ];
    while (stack2.length > 0) {
      const f = stack2[stack2.length - 1];
      const v = f.v;
      const e = state.parentEdge[v];
      if (f.waitingForChild !== -1) {
        const ei = f.waitingForChild;
        f.waitingForChild = -1;
        if (!integrateLowptReturn(state, v, ei, e)) return null;
      }
      if (f.idx < state.outEdges[v].length) {
        const ei = state.outEdges[v][f.idx++];
        state.stackBottom[ei] = state.S.length - 1;
        if (state.isTreeEdge[ei]) {
          f.waitingForChild = ei;
          stack2.push({ v: state.dst[ei], idx: 0, waitingForChild: -1 });
        } else {
          state.lowptEdge[ei] = ei;
          state.S.push({ left: emptyInterval(), right: { low: ei, high: ei } });
          if (!integrateLowptReturn(state, v, ei, e)) return null;
        }
      } else {
        stack2.pop();
        finishLrVertexEdge(state, e);
      }
    }
  }
  return state;
}

function resolveEdgeSign(e: number, resolved: Uint8Array, side: Int8Array, ref: Int32Array): number {
  if (resolved[e]) return side[e];
  const path: number[] = [];
  let cur = e;
  while (cur !== -1 && !resolved[cur] && ref[cur] !== -1) {
    path.push(cur);
    cur = ref[cur];
  }
  let acc = cur === -1 ? 1 : side[cur];
  if (cur !== -1) resolved[cur] = 1;
  for (let i = path.length - 1; i >= 0; i--) {
    const pe = path[i];
    acc = side[pe] * acc;
    side[pe] = acc as 1 | -1;
    ref[pe] = -1;
    resolved[pe] = 1;
  }
  return side[e];
}

function insertBackEdgeIntoCyclicList(
  L: number[][],
  leftRef: Int32Array,
  rightRef: Int32Array,
  sideVal: number,
  v: number,
  w: number,
): void {
  const lw = L[w];
  if (sideVal === 1) {
    const rr = rightRef[w];
    const idx = rr !== -1 ? lw.indexOf(rr) : -1;
    if (idx === -1) lw.push(v);
    else lw.splice(idx + 1, 0, v);
  } else {
    const lr = leftRef[w];
    const idx = lr !== -1 ? lw.indexOf(lr) : -1;
    if (idx === -1) lw.unshift(v);
    else lw.splice(idx, 0, v);
    leftRef[w] = v;
  }
}

function buildPlanarEmbedding(state: LrTestState, g: SimpleGraph): Map<string, string[]> {
  const numE = state.src.length;
  const resolved = new Uint8Array(numE);
  for (let e = 0; e < numE; e++) {
    state.nestingDepth[e] *= resolveEdgeSign(e, resolved, state.side, state.ref);
  }
  for (let v = 0; v < state.n; v++) {
    state.outEdges[v].sort((a, b) => state.nestingDepth[a] - state.nestingDepth[b] || a - b);
  }

  const L: number[][] = Array.from({ length: state.n }, (_, v) =>
    state.outEdges[v].map((e) => state.dst[e]),
  );
  const leftRef = new Int32Array(state.n).fill(-1);
  const rightRef = new Int32Array(state.n).fill(-1);

  for (const root of state.roots) {
    const stack3: Array<{ v: number; idx: number }> = [{ v: root, idx: 0 }];
    while (stack3.length > 0) {
      const f = stack3[stack3.length - 1];
      const v = f.v;
      if (f.idx >= state.outEdges[v].length) {
        stack3.pop();
        continue;
      }
      const ei = state.outEdges[v][f.idx++];
      const w = state.dst[ei];
      if (state.isTreeEdge[ei]) {
        L[w].unshift(v);
        leftRef[v] = w;
        rightRef[v] = w;
        stack3.push({ v: w, idx: 0 });
      } else {
        insertBackEdgeIntoCyclicList(L, leftRef, rightRef, state.side[ei], v, w);
      }
    }
  }

  const embedding = new Map<string, string[]>();
  for (let v = 0; v < state.n; v++) {
    const seen = new Set<number>();
    const order: string[] = [];
    for (const u of L[v]) {
      if (!seen.has(u)) {
        seen.add(u);
        order.push(g.nodes[u]);
      }
    }
    for (const u of state.adjList[v]) {
      if (!seen.has(u)) {
        seen.add(u);
        order.push(g.nodes[u]);
      }
    }
    embedding.set(g.nodes[v], order);
  }
  return embedding;
}

/**
 * Exact Left-Right Planarity Test (Brandes 2009 — same algorithm as NetworkX's
 * `check_planarity`).
 */
export function testPlanarity(
  nodeIds: string[],
  edgePairs: Array<[string, string]>,
  computeEmbedding = true,
): PlanarityResult {
  const g = buildSimpleGraph(nodeIds, edgePairs);
  const n = g.nodes.length;
  const m = g.edges.length;

  if (n <= 4 || m <= 8) {
    if (!computeEmbedding) return { isPlanar: true };
  } else {
    if (m > 3 * n - 6) return { isPlanar: false };
    if (m > 2 * n - 4 && isBipartiteGraph(g)) return { isPlanar: false };
  }

  const { adjList } = buildAdjacencyList(g);
  const orientation = runOrientationDfs(n, adjList);
  const lrState = runLrTest(orientation);
  if (!lrState) return { isPlanar: false };
  if (!computeEmbedding) return { isPlanar: true };

  return {
    isPlanar: true,
    embedding: buildPlanarEmbedding(lrState, g),
  };
}
