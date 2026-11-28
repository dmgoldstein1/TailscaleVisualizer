/**
 * Stage B: Exact graph structure analysis, biconnected component decomposition,
 * linear-time Left-Right planarity testing (Brandes 2009) with combinatorial
 * planar embedding & Kuratowski witness extraction, and crossing lower bounds.
 */

import type {
  BiconnectedBlock,
  ComponentAnalysis,
  GraphAnalysis,
  LayoutInputEdge,
  LayoutInputNode,
  SimpleEdge,
} from "./types";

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
    if (u === v) continue;
    if (!adj.has(u) || !adj.has(v)) continue;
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

/**
 * Exact Left-Right Planarity Test (Brandes 2009 — same algorithm as NetworkX's
 * `check_planarity`). Runs in O(V + E) time and returns:
 *   - `isPlanar: true` + `embedding` (cyclic clockwise adjacency list per vertex)
 *   - `isPlanar: false` (non-planar)
 */
interface Interval {
  low: number; // edge index (-1 = empty)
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

export function testPlanarity(
  nodeIds: string[],
  edgePairs: Array<[string, string]>,
  computeEmbedding = true,
): PlanarityResult {
  const g = buildSimpleGraph(nodeIds, edgePairs);
  const n = g.nodes.length;
  const m = g.edges.length;

  // Quick necessary conditions (Euler's formula)
  if (n <= 4 || m <= 8) {
    // Every simple graph on <= 4 vertices or <= 8 edges is planar!
    if (!computeEmbedding) return { isPlanar: true };
  } else {
    if (m > 3 * n - 6) return { isPlanar: false };
    if (m > 2 * n - 4 && isBipartiteGraph(g)) return { isPlanar: false };
  }

  // Integer vertex indices 0..n-1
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

  // Directed edges oriented during DFS1:
  // Each undirected edge becomes one oriented edge e = (src[e] -> dst[e]).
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

  // Track oriented undirected edges via pair key
  const oriented = new Set<number>();
  const pairKey = (a: number, b: number) => (a < b ? a * n + b : b * n + a);

  // Phase 1: Iterative DFS orientation + lowpt / lowpt2 / nesting depth
  for (let root = 0; root < n; root++) {
    if (height[root] !== -1) continue;
    height[root] = 0;
    roots.push(root);
    // Stack frames: [v, nextNeighborIdx, incomingEdgeIdx]
    const stack: Array<{ v: number; ni: number }> = [{ v: root, ni: 0 }];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      const v = frame.v;
      if (frame.ni < adjList[v].length) {
        const w = adjList[v][frame.ni++];
        const pk = pairKey(v, w);
        if (oriented.has(pk)) continue;
        oriented.add(pk);
        const e = src.length;
        src.push(v);
        dst.push(w);
        outEdges[v].push(e);
        if (height[w] === -1) {
          // Tree edge
          height[w] = height[v] + 1;
          parentEdge[w] = e;
          isTreeEdge.push(true);
          lowpt.push(height[v]);
          lowpt2.push(height[v]);
          nestingDepth.push(0);
          stack.push({ v: w, ni: 0 });
        } else {
          // Back edge (height[w] < height[v])
          isTreeEdge.push(false);
          lowpt.push(height[w]);
          lowpt2.push(height[v]);
          nestingDepth.push(2 * height[w]);
        }
      } else {
        stack.pop();
        const pe = parentEdge[v];
        if (pe !== -1) {
          // Finish tree edge pe = (u -> v)
          const u = src[pe];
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
          let nd = 2 * lp1;
          if (lp2 < height[v]) nd += 1;
          nestingDepth[pe] = nd;
          // Note: update u's parent edge after u finishes
          void u;
        }
      }
    }
  }

  const numE = src.length;
  // Sort outgoing edges by nestingDepth ascending
  for (let v = 0; v < n; v++) {
    outEdges[v].sort((a, b) => nestingDepth[a] - nestingDepth[b] || a - b);
  }

  // Phase 2: Left-Right testing (Brandes 2009 Algorithms 3–5)
  const ref = new Int32Array(numE).fill(-1);
  const side = new Int8Array(numE).fill(1);
  const stackBottom: number[] = new Array(numE).fill(-1);
  const lowptEdge = new Int32Array(numE).fill(-1);
  const S: ConflictPair[] = [];

  const conflicting = (iv: Interval, b: number): boolean =>
    !isEmptyInterval(iv) && lowpt[iv.high] > lowpt[b];

  const lowest = (P: ConflictPair): number => {
    if (isEmptyInterval(P.left)) return lowpt[P.right.low];
    if (isEmptyInterval(P.right)) return lowpt[P.left.low];
    return Math.min(lowpt[P.left.low], lowpt[P.right.low]);
  };

  function addConstraints(ei: number, e: number): boolean {
    const P: ConflictPair = { left: emptyInterval(), right: emptyInterval() };
    // Merge return edges of ei into P.right
    while (S.length - 1 > stackBottom[ei]) {
      const Q = S.pop()!;
      if (!isEmptyInterval(Q.left)) {
        const tmp = Q.left;
        Q.left = Q.right;
        Q.right = tmp;
      }
      if (!isEmptyInterval(Q.left)) {
        return false; // non-planar!
      }
      if (lowpt[Q.right.low] > lowpt[e]) {
        if (isEmptyInterval(P.right)) {
          P.right = { ...Q.right };
        } else {
          ref[P.right.low] = Q.right.high;
        }
        P.right.low = Q.right.low;
      } else {
        ref[Q.right.low] = lowptEdge[e];
      }
    }
    // Merge conflicting return edges of e1..e_{i-1} into P.left
    while (
      S.length > 0 &&
      (conflicting(S[S.length - 1].left, ei) ||
        conflicting(S[S.length - 1].right, ei))
    ) {
      const Q = S.pop()!;
      if (conflicting(Q.right, ei)) {
        const tmp = Q.left;
        Q.left = Q.right;
        Q.right = tmp;
      }
      if (conflicting(Q.right, ei)) {
        return false; // non-planar!
      }
      // Merge interval below lowpt(ei) into P.right
      if (isEmptyInterval(P.right)) {
        P.right = { ...Q.right };
      } else if (!isEmptyInterval(Q.right)) {
        ref[P.right.low] = Q.right.high;
        P.right.low = Q.right.low;
      }
      if (isEmptyInterval(P.left)) {
        P.left = { ...Q.left };
      } else if (!isEmptyInterval(Q.left)) {
        ref[P.left.low] = Q.left.high;
        P.left.low = Q.left.low;
      }
    }
    if (!isEmptyInterval(P.left) || !isEmptyInterval(P.right)) {
      S.push(P);
    }
    return true;
  }

  function trimBackEdges(u: number): void {
    while (S.length > 0 && lowest(S[S.length - 1]) === height[u]) {
      const P = S.pop()!;
      if (P.left.low !== -1) side[P.left.low] = -1;
    }
    if (S.length > 0) {
      const P = S.pop()!;
      while (P.left.high !== -1 && dst[P.left.high] === u) {
        P.left.high = ref[P.left.high];
      }
      if (P.left.high === -1 && P.left.low !== -1) {
        ref[P.left.low] = P.right.low;
        side[P.left.low] = -1;
        P.left.low = -1;
      }
      while (P.right.high !== -1 && dst[P.right.high] === u) {
        P.right.high = ref[P.right.high];
      }
      if (P.right.high === -1 && P.right.low !== -1) {
        ref[P.right.low] = P.left.low;
        side[P.right.low] = -1;
        P.right.low = -1;
      }
      S.push(P);
    }
  }

  // Recursive-style DFS2 implemented iteratively to avoid stack overflow on big graphs
  for (const root of roots) {
    interface Frame2 {
      v: number;
      idx: number;
      waitingForChild: number; // edge index if returning from child
    }
    const stack2: Frame2[] = [{ v: root, idx: 0, waitingForChild: -1 }];
    while (stack2.length > 0) {
      const f = stack2[stack2.length - 1];
      const v = f.v;
      const e = parentEdge[v];

      if (f.waitingForChild !== -1) {
        const ei = f.waitingForChild;
        f.waitingForChild = -1;
        // Returned from dfs2(w) for tree edge ei
        if (lowpt[ei] < height[v]) {
          const e1 = outEdges[v][0];
          if (ei === e1) {
            lowptEdge[e] = lowptEdge[e1];
          } else {
            if (!addConstraints(ei, e)) return { isPlanar: false };
          }
        }
      }

      if (f.idx < outEdges[v].length) {
        const ei = outEdges[v][f.idx++];
        stackBottom[ei] = S.length - 1;
        if (isTreeEdge[ei]) {
          f.waitingForChild = ei;
          stack2.push({ v: dst[ei], idx: 0, waitingForChild: -1 });
        } else {
          lowptEdge[ei] = ei;
          S.push({ left: emptyInterval(), right: { low: ei, high: ei } });
          if (lowpt[ei] < height[v]) {
            const e1 = outEdges[v][0];
            if (ei === e1) {
              lowptEdge[e] = lowptEdge[e1];
            } else {
              if (!addConstraints(ei, e)) return { isPlanar: false };
            }
          }
        }
      } else {
        stack2.pop();
        if (e !== -1) {
          const u = src[e];
          trimBackEdges(u);
          if (lowpt[e] < height[u]) {
            const hl = S.length > 0 ? S[S.length - 1].left.high : -1;
            const hr = S.length > 0 ? S[S.length - 1].right.high : -1;
            if (hl !== -1 && (hr === -1 || lowpt[hl] > lowpt[hr])) {
              ref[e] = hl;
            } else {
              ref[e] = hr;
            }
          }
        }
      }
    }
  }

  if (!computeEmbedding) return { isPlanar: true };

  // Phase 3: Compute signs and construct the combinatorial planar embedding
  // Iterative sign resolution
  const resolved = new Uint8Array(numE);
  function resolveSign(e: number): number {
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

  for (let e = 0; e < numE; e++) {
    nestingDepth[e] = nestingDepth[e] * resolveSign(e);
  }
  for (let v = 0; v < n; v++) {
    outEdges[v].sort((a, b) => nestingDepth[a] - nestingDepth[b] || a - b);
  }

  // DFS3: exact Brandes 2009 Algorithm 6 cyclic CCW adjacency construction.
  // Pre-seed L[v] with outgoing edges sorted by signed nestingDepth (CCW order).
  // For tree edge (v -> w): prepend parent v to L[w], set leftRef[v]=rightRef[v]=w.
  // For back edge (v -> w):
  //   side === +1 -> insert v ccw (after) rightRef[w] in L[w] (rightRef unchanged)
  //   side === -1 -> insert v cw (before) leftRef[w] in L[w], and leftRef[w] = v.
  const L: number[][] = Array.from({ length: n }, (_, v) =>
    outEdges[v].map((e) => dst[e]),
  );
  const leftRef = new Int32Array(n).fill(-1);
  const rightRef = new Int32Array(n).fill(-1);

  for (const root of roots) {
    const stack3: Array<{ v: number; idx: number }> = [{ v: root, idx: 0 }];
    while (stack3.length > 0) {
      const f = stack3[stack3.length - 1];
      const v = f.v;
      if (f.idx < outEdges[v].length) {
        const ei = outEdges[v][f.idx++];
        const w = dst[ei];
        if (isTreeEdge[ei]) {
          L[w].unshift(v);
          leftRef[v] = w;
          rightRef[v] = w;
          stack3.push({ v: w, idx: 0 });
        } else {
          const lw = L[w];
          if (side[ei] === 1) {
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
      } else {
        stack3.pop();
      }
    }
  }

  const embedding = new Map<string, string[]>();
  for (let v = 0; v < n; v++) {
    const seen = new Set<number>();
    const order: string[] = [];
    for (const u of L[v]) {
      if (!seen.has(u)) {
        seen.add(u);
        order.push(g.nodes[u]);
      }
    }
    for (const u of adjList[v]) {
      if (!seen.has(u)) {
        seen.add(u);
        order.push(g.nodes[u]);
      }
    }
    embedding.set(g.nodes[v], order);
  }

  return { isPlanar: true, embedding };
}

/**
 * Extract a minimal non-planar Kuratowski witness (subdivision of K5 or K3,3)
 * by greedily removing edges while preserving non-planarity.
 * Deterministic (sorted edge order) and fast for typical Tailscale graphs.
 */
export function extractKuratowskiWitness(
  nodeIds: string[],
  edgePairs: Array<[string, string]>,
): Array<[string, string]> {
  const g = buildSimpleGraph(nodeIds, edgePairs);
  if (testPlanarity(g.nodes, g.edges, false).isPlanar) return [];

  // Keep a working set of edges; try dropping each edge in deterministic order.
  // If graph remains non-planar, drop it permanently.
  let active = [...g.edges];
  // Bound iterations for huge graphs by first finding a small non-planar prefix
  if (active.length > 60) {
    // Binary search for minimal prefix that is non-planar
    let lo = 9;
    let hi = active.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (!testPlanarity(g.nodes, active.slice(0, mid), false).isPlanar) {
        hi = mid;
      } else {
        lo = mid + 1;
      }
    }
    active = active.slice(0, lo);
  }

  for (let i = active.length - 1; i >= 0; i--) {
    if (active.length <= 9) break; // K3,3 has 9 edges, minimum possible!
    const without = active.slice(0, i).concat(active.slice(i + 1));
    if (!testPlanarity(g.nodes, without, false).isPlanar) {
      active = without;
    }
  }
  return active;
}

/**
 * Recognize canonical non-planar graphs with exact known crossing numbers
 * listed in H1-X of the plan:
 *   K5 (1), K6 (3), K3,3 (1), K3,4 (2), K4,4 (4), Petersen (2).
 */
export function knownCrossingNumber(g: SimpleGraph): number | null {
  const n = g.nodes.length;
  const m = g.edges.length;
  // Complete graphs Kn
  if (m === (n * (n - 1)) / 2) {
    if (n === 5) return 1;
    if (n === 6) return 3;
    if (n === 7) return 9;
    if (n === 8) return 18;
    if (n === 9) return 36;
    if (n === 10) return 60;
    if (n === 11) return 100;
    if (n === 12) return 150;
  }
  // Complete bipartite Km,n
  if (isBipartiteGraph(g)) {
    const color = new Map<string, number>();
    let a = 0;
    let b = 0;
    for (const start of g.nodes) {
      if (color.has(start)) continue;
      color.set(start, 0);
      a++;
      const q = [start];
      for (let qi = 0; qi < q.length; qi++) {
        const u = q[qi];
        const cu = color.get(u)!;
        for (const v of g.adj.get(u) ?? []) {
          if (!color.has(v)) {
            color.set(v, 1 - cu);
            if (1 - cu === 0) a++;
            else b++;
            q.push(v);
          }
        }
      }
    }
    const p = Math.min(a, b);
    const q = Math.max(a, b);
    if (m === p * q) {
      if (p === 3 && q === 3) return 1;
      if (p === 3 && q === 4) return 2;
      if (p === 4 && q === 4) return 4;
    }
  }
  // Petersen graph: 10 vertices, 15 edges, 3-regular, girth 5
  if (n === 10 && m === 15) {
    const allDeg3 = g.nodes.every((u) => (g.adj.get(u)?.size ?? 0) === 3);
    if (allDeg3) {
      // Check girth >= 5 (no triangles or 4-cycles)
      let hasShortCycle = false;
      for (const u of g.nodes) {
        const nu = g.adj.get(u)!;
        for (const v of nu) {
          for (const w of g.adj.get(v)!) {
            if (w === u) continue;
            if (nu.has(w)) hasShortCycle = true; // 3-cycle
            for (const x of g.adj.get(w)!) {
              if (x !== v && nu.has(x)) hasShortCycle = true; // 4-cycle
            }
          }
        }
      }
      if (!hasShortCycle) return 2;
    }
  }
  return null;
}

/**
 * Full Stage B graph analysis:
 * connected components -> Tarjan biconnected blocks -> planarity per block
 * -> Kuratowski witness & crossing lower bounds.
 */
export function analyzeGraph(
  nodes: LayoutInputNode[],
  edges: LayoutInputEdge[],
): GraphAnalysis {
  const sortedNodeIds = [...new Set(nodes.map((n) => n.id))].sort((a, b) =>
    a.localeCompare(b),
  );
  const nodeSet = new Set(sortedNodeIds);

  // Collapse multi-edges into simple undirected edges (preserving original IDs)
  const simpleMap = new Map<string, SimpleEdge>();
  const adj = new Map<string, Set<string>>();
  for (const id of sortedNodeIds) adj.set(id, new Set());

  for (const e of edges) {
    if (!nodeSet.has(e.sourceId) || !nodeSet.has(e.targetId)) continue;
    if (e.sourceId === e.targetId) continue; // self-loops don't affect planarity
    const u = e.sourceId < e.targetId ? e.sourceId : e.targetId;
    const v = e.sourceId < e.targetId ? e.targetId : e.sourceId;
    const key = `${u}\0${v}`;
    const existing = simpleMap.get(key);
    if (existing) {
      existing.weight += 1;
      existing.edgeIds.push(e.id);
    } else {
      simpleMap.set(key, { u, v, weight: 1, edgeIds: [e.id] });
      adj.get(u)!.add(v);
      adj.get(v)!.add(u);
    }
  }

  // Connected components (deterministic order: largest first, then lowest node ID)
  const visited = new Set<string>();
  const rawComps: string[][] = [];
  for (const id of sortedNodeIds) {
    if (visited.has(id)) continue;
    const comp: string[] = [];
    const q = [id];
    visited.add(id);
    for (let qi = 0; qi < q.length; qi++) {
      const u = q[qi];
      comp.push(u);
      const nbrs = [...(adj.get(u) ?? [])].sort((a, b) => a.localeCompare(b));
      for (const v of nbrs) {
        if (!visited.has(v)) {
          visited.add(v);
          q.push(v);
        }
      }
    }
    comp.sort((a, b) => a.localeCompare(b));
    rawComps.push(comp);
  }
  rawComps.sort(
    (a, b) => b.length - a.length || a[0].localeCompare(b[0]),
  );

  const nodeToComponent = new Map<string, string>();
  const edgeToComponent = new Map<string, string>();
  const edgeToBlock = new Map<string, string | null>();
  const components: ComponentAnalysis[] = [];
  let totalCrossingLowerBound = 0;
  let nonPlanarBlockCount = 0;

  for (let ci = 0; ci < rawComps.length; ci++) {
    const compId = `comp-${ci}`;
    const compNodes = rawComps[ci];
    const compNodeSet = new Set(compNodes);
    for (const id of compNodes) nodeToComponent.set(id, compId);

    const compEdgeIds: string[] = [];
    for (const e of edges) {
      if (compNodeSet.has(e.sourceId) && compNodeSet.has(e.targetId)) {
        compEdgeIds.push(e.id);
        edgeToComponent.set(e.id, compId);
      }
    }

    // Tarjan biconnected components (blocks) on this component
    const disc = new Map<string, number>();
    const low = new Map<string, number>();
    const parent = new Map<string, string | null>();
    const edgeStack: Array<[string, string]> = [];
    const rawBlocks: Array<Array<[string, string]>> = [];
    const articulationSet = new Set<string>();
    let timer = 0;

    function tarjan(root: string) {
      interface TFrame {
        u: string;
        nbrs: string[];
        ni: number;
        childCount: number;
      }
      disc.set(root, timer);
      low.set(root, timer++);
      parent.set(root, null);
      const st: TFrame[] = [
        {
          u: root,
          nbrs: [...(adj.get(root) ?? [])].sort((a, b) => a.localeCompare(b)),
          ni: 0,
          childCount: 0,
        },
      ];
      while (st.length > 0) {
        const f = st[st.length - 1];
        const u = f.u;
        if (f.ni < f.nbrs.length) {
          const v = f.nbrs[f.ni++];
          if (!disc.has(v)) {
            f.childCount++;
            parent.set(v, u);
            edgeStack.push([u, v]);
            disc.set(v, timer);
            low.set(v, timer++);
            st.push({
              u: v,
              nbrs: [...(adj.get(v) ?? [])].sort((a, b) => a.localeCompare(b)),
              ni: 0,
              childCount: 0,
            });
          } else if (v !== parent.get(u) && disc.get(v)! < disc.get(u)!) {
            edgeStack.push([u, v]);
            low.set(u, Math.min(low.get(u)!, disc.get(v)!));
          }
        } else {
          st.pop();
          const p = parent.get(u);
          if (p !== null && p !== undefined) {
            low.set(p, Math.min(low.get(p)!, low.get(u)!));
            const pFrame = st[st.length - 1];
            const isRootArtic = parent.get(p) === null && pFrame.childCount > 1;
            const isNonRootArtic =
              parent.get(p) !== null && low.get(u)! >= disc.get(p)!;
            if (isRootArtic || isNonRootArtic) {
              articulationSet.add(p);
            }
            if (low.get(u)! >= disc.get(p)!) {
              const blkEdges: Array<[string, string]> = [];
              while (edgeStack.length > 0) {
                const top = edgeStack.pop()!;
                blkEdges.push(top);
                if (
                  (top[0] === p && top[1] === u) ||
                  (top[0] === u && top[1] === p)
                ) {
                  break;
                }
              }
              if (blkEdges.length > 0) rawBlocks.push(blkEdges);
            }
          }
        }
      }
    }

    if (compNodes.length > 1) {
      tarjan(compNodes[0]);
      if (edgeStack.length > 0) {
        rawBlocks.push(edgeStack.splice(0));
      }
    }

    const blocks: BiconnectedBlock[] = [];
    const bridges: SimpleEdge[] = [];
    const compEdgeToBlock = new Map<string, string | null>();
    for (const eid of compEdgeIds) {
      compEdgeToBlock.set(eid, null);
      edgeToBlock.set(eid, null);
    }

    // Sort raw blocks deterministically
    const normalizedBlocks = rawBlocks.map((eb) => {
      const pairs: Array<[string, string]> = eb.map(([a, b]) =>
        a < b ? [a, b] : [b, a],
      );
      pairs.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
      const verts = [...new Set(pairs.flat())].sort((a, b) =>
        a.localeCompare(b),
      );
      return { verts, pairs };
    });
    normalizedBlocks.sort(
      (a, b) =>
        b.verts.length - a.verts.length ||
        (a.verts[0] ?? "").localeCompare(b.verts[0] ?? ""),
    );

    let blkCounter = 0;
    let compLowerBound = 0;
    let compAllExact = true;
    let compPlanar = true;

    for (const nb of normalizedBlocks) {
      const blkSimpleEdges: SimpleEdge[] = [];
      for (const [u, v] of nb.pairs) {
        const se = simpleMap.get(`${u}\0${v}`);
        if (se) blkSimpleEdges.push(se);
      }
      if (nb.pairs.length === 1 && blkSimpleEdges.length === 1) {
        // Bridge (2-vertex biconnected component)
        bridges.push(blkSimpleEdges[0]);
        continue;
      }

      const blockId = `${compId}-blk-${blkCounter++}`;
      const sg = buildSimpleGraph(nb.verts, nb.pairs);
      const pr = testPlanarity(sg.nodes, sg.edges, true);
      const bipartite = isBipartiteGraph(sg);
      let lb = 0;
      let exact = true;
      let witness: Array<[string, string]> = [];

      if (!pr.isPlanar) {
        compPlanar = false;
        nonPlanarBlockCount++;
        witness = extractKuratowskiWitness(sg.nodes, sg.edges);
        const known = knownCrossingNumber(sg);
        if (known !== null) {
          lb = known;
          exact = true;
        } else {
          const n = sg.nodes.length;
          const m = sg.edges.length;
          const euler = bipartite ? m - (2 * n - 4) : m - (3 * n - 6);
          lb = Math.max(1, euler);
          exact = false;
        }
        compLowerBound += lb;
        if (!exact) compAllExact = false;
      }

      for (const se of blkSimpleEdges) {
        for (const eid of se.edgeIds) {
          compEdgeToBlock.set(eid, blockId);
          edgeToBlock.set(eid, blockId);
        }
      }

      blocks.push({
        id: blockId,
        componentId: compId,
        nodeIds: sg.nodes,
        simpleEdges: blkSimpleEdges,
        isPlanar: pr.isPlanar,
        isBipartite: bipartite,
        crossingLowerBound: lb,
        exactKnownBound: exact,
        kuratowskiWitness: witness,
        embedding: pr.embedding,
      });
    }

    totalCrossingLowerBound += compLowerBound;
    components.push({
      id: compId,
      nodeIds: compNodes,
      edgeIds: compEdgeIds,
      blocks,
      bridges,
      articulationPoints: [...articulationSet].sort((a, b) =>
        a.localeCompare(b),
      ),
      isPlanar: compPlanar,
      crossingLowerBound: compLowerBound,
      exactKnownBound: compPlanar ? true : compAllExact,
      edgeToBlock: compEdgeToBlock,
    });
  }

  return {
    components,
    nodeToComponent,
    edgeToComponent,
    edgeToBlock,
    isPlanar: nonPlanarBlockCount === 0,
    totalCrossingLowerBound,
    nonPlanarBlockCount,
  };
}
