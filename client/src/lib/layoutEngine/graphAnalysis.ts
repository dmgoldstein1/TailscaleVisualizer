import type {
  BiconnectedBlock,
  ComponentAnalysis,
  GraphAnalysis,
  LayoutInputEdge,
  LayoutInputNode,
  SimpleEdge,
} from "./types";
import {
  buildSimpleGraph,
  isBipartiteGraph,
  testPlanarity,
  type SimpleGraph,
} from "./planarity";

function minimalNonPlanarPrefix(
  nodes: string[],
  active: Array<[string, string]>,
): Array<[string, string]> {
  let lo = 9;
  let hi = active.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (!testPlanarity(nodes, active.slice(0, mid), false).isPlanar) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  return active.slice(0, lo);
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

  let active = [...g.edges];
  if (active.length > 60) {
    active = minimalNonPlanarPrefix(g.nodes, active);
  }
  for (let i = active.length - 1; i >= 0; i--) {
    if (active.length <= 9) break;
    const without = active.slice(0, i).concat(active.slice(i + 1));
    if (!testPlanarity(g.nodes, without, false).isPlanar) {
      active = without;
    }
  }
  return active;
}

const COMPLETE_CROSSINGS: Readonly<Record<number, number>> = {
  5: 1,
  6: 3,
  7: 9,
  8: 18,
  9: 36,
  10: 60,
  11: 100,
  12: 150,
};

function completeBipartiteCrossingNumber(g: SimpleGraph, m: number): number | null {
  if (!isBipartiteGraph(g)) return null;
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
        if (color.has(v)) continue;
        color.set(v, 1 - cu);
        if (1 - cu === 0) a++;
        else b++;
        q.push(v);
      }
    }
  }
  const p = Math.min(a, b);
  const qSize = Math.max(a, b);
  if (m !== p * qSize) return null;
  if (p === 3 && qSize === 3) return 1;
  if (p === 3 && qSize === 4) return 2;
  if (p === 4 && qSize === 4) return 4;
  return null;
}

function hasCycleUpTo4(g: SimpleGraph): boolean {
  for (const u of g.nodes) {
    const nu = g.adj.get(u)!;
    for (const v of nu) {
      for (const w of g.adj.get(v)!) {
        if (w === u) continue;
        if (nu.has(w)) return true;
        for (const x of g.adj.get(w)!) {
          if (x !== v && nu.has(x)) return true;
        }
      }
    }
  }
  return false;
}

/**
 * Recognize canonical non-planar graphs with exact known crossing numbers
 * listed in H1-X of the plan:
 *   K5 (1), K6 (3), K3,3 (1), K3,4 (2), K4,4 (4), Petersen (2).
 */
export function knownCrossingNumber(g: SimpleGraph): number | null {
  const n = g.nodes.length;
  const m = g.edges.length;
  if (m === (n * (n - 1)) / 2 && COMPLETE_CROSSINGS[n] !== undefined) {
    return COMPLETE_CROSSINGS[n];
  }
  const bip = completeBipartiteCrossingNumber(g, m);
  if (bip !== null) return bip;
  if (
    n === 10 &&
    m === 15 &&
    g.nodes.every((u) => (g.adj.get(u)?.size ?? 0) === 3) &&
    !hasCycleUpTo4(g)
  ) {
    return 2;
  }
  return null;
}

function indexSimpleEdges(
  sortedNodeIds: string[],
  edges: LayoutInputEdge[],
): { simpleMap: Map<string, SimpleEdge>; adj: Map<string, Set<string>> } {
  const nodeSet = new Set(sortedNodeIds);
  const simpleMap = new Map<string, SimpleEdge>();
  const adj = new Map<string, Set<string>>();
  for (const id of sortedNodeIds) adj.set(id, new Set());

  for (const e of edges) {
    if (!nodeSet.has(e.sourceId) || !nodeSet.has(e.targetId)) continue;
    if (e.sourceId === e.targetId) continue;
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
  return { simpleMap, adj };
}

function findConnectedComponents(
  sortedNodeIds: string[],
  adj: Map<string, Set<string>>,
): string[][] {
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
  rawComps.sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]));
  return rawComps;
}

function popBlockUntilEdge(
  edgeStack: Array<[string, string]>,
  p: string,
  u: string,
): Array<[string, string]> {
  const blkEdges: Array<[string, string]> = [];
  while (edgeStack.length > 0) {
    const top = edgeStack.pop()!;
    blkEdges.push(top);
    if ((top[0] === p && top[1] === u) || (top[0] === u && top[1] === p)) {
      break;
    }
  }
  return blkEdges;
}

interface TarjanState {
  disc: Map<string, number>;
  low: Map<string, number>;
  parent: Map<string, string | null>;
  edgeStack: Array<[string, string]>;
  rawBlocks: Array<Array<[string, string]>>;
  articulationSet: Set<string>;
  timer: number;
}

function stepTarjanPop(
  u: string,
  stLenParentFrameChildCount: number | undefined,
  state: TarjanState,
): void {
  const p = state.parent.get(u);
  if (p === null || p === undefined) return;
  state.low.set(p, Math.min(state.low.get(p)!, state.low.get(u)!));
  const isRootArtic =
    state.parent.get(p) === null && (stLenParentFrameChildCount ?? 0) > 1;
  const isNonRootArtic =
    state.parent.get(p) !== null && state.low.get(u)! >= state.disc.get(p)!;
  if (isRootArtic || isNonRootArtic) {
    state.articulationSet.add(p);
  }
  if (state.low.get(u)! >= state.disc.get(p)!) {
    const blkEdges = popBlockUntilEdge(state.edgeStack, p, u);
    if (blkEdges.length > 0) state.rawBlocks.push(blkEdges);
  }
}

function extractTarjanBlocks(
  compNodes: string[],
  adj: Map<string, Set<string>>,
): { rawBlocks: Array<Array<[string, string]>>; articulationSet: Set<string> } {
  const state: TarjanState = {
    disc: new Map(),
    low: new Map(),
    parent: new Map(),
    edgeStack: [],
    rawBlocks: [],
    articulationSet: new Set(),
    timer: 0,
  };
  if (compNodes.length <= 1) {
    return { rawBlocks: state.rawBlocks, articulationSet: state.articulationSet };
  }

  const root = compNodes[0];
  state.disc.set(root, state.timer);
  state.low.set(root, state.timer++);
  state.parent.set(root, null);
  const st = [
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
      if (!state.disc.has(v)) {
        f.childCount++;
        state.parent.set(v, u);
        state.edgeStack.push([u, v]);
        state.disc.set(v, state.timer);
        state.low.set(v, state.timer++);
        st.push({
          u: v,
          nbrs: [...(adj.get(v) ?? [])].sort((a, b) => a.localeCompare(b)),
          ni: 0,
          childCount: 0,
        });
      } else if (v !== state.parent.get(u) && state.disc.get(v)! < state.disc.get(u)!) {
        state.edgeStack.push([u, v]);
        state.low.set(u, Math.min(state.low.get(u)!, state.disc.get(v)!));
      }
    } else {
      st.pop();
      stepTarjanPop(u, st[st.length - 1]?.childCount, state);
    }
  }
  if (state.edgeStack.length > 0) {
    state.rawBlocks.push(state.edgeStack.splice(0));
  }
  return { rawBlocks: state.rawBlocks, articulationSet: state.articulationSet };
}

function normalizeBlocks(rawBlocks: Array<Array<[string, string]>>) {
  const normalized = rawBlocks.map((eb) => {
    const pairs: Array<[string, string]> = eb.map(([a, b]) =>
      a < b ? [a, b] : [b, a],
    );
    pairs.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    const verts = [...new Set(pairs.flat())].sort((a, b) => a.localeCompare(b));
    return { verts, pairs };
  });
  normalized.sort(
    (a, b) =>
      b.verts.length - a.verts.length ||
      (a.verts[0] ?? "").localeCompare(b.verts[0] ?? ""),
  );
  return normalized;
}

function analyzeNonBridgeBlock(
  compId: string,
  blockId: string,
  verts: string[],
  pairs: Array<[string, string]>,
  blkSimpleEdges: SimpleEdge[],
): { block: BiconnectedBlock; lb: number; exact: boolean } {
  const sg = buildSimpleGraph(verts, pairs);
  const pr = testPlanarity(sg.nodes, sg.edges, true);
  const bipartite = isBipartiteGraph(sg);
  let lb = 0;
  let exact = true;
  let witness: Array<[string, string]> = [];

  if (!pr.isPlanar) {
    witness = extractKuratowskiWitness(sg.nodes, sg.edges);
    const known = knownCrossingNumber(sg);
    if (known !== null) {
      lb = known;
      exact = true;
    } else {
      const n = sg.nodes.length;
      const m = sg.edges.length;
      lb = Math.max(1, bipartite ? m - (2 * n - 4) : m - (3 * n - 6));
      exact = false;
    }
  }

  return {
    block: {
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
    },
    lb,
    exact,
  };
}

function analyzeSingleComponent(
  ci: number,
  compNodes: string[],
  edges: LayoutInputEdge[],
  adj: Map<string, Set<string>>,
  simpleMap: Map<string, SimpleEdge>,
  nodeToComponent: Map<string, string>,
  edgeToComponent: Map<string, string>,
  edgeToBlock: Map<string, string | null>,
): { component: ComponentAnalysis; nonPlanarBlocks: number } {
  const compId = `comp-${ci}`;
  const compNodeSet = new Set(compNodes);
  for (const id of compNodes) nodeToComponent.set(id, compId);

  const compEdgeIds: string[] = [];
  for (const e of edges) {
    if (compNodeSet.has(e.sourceId) && compNodeSet.has(e.targetId)) {
      compEdgeIds.push(e.id);
      edgeToComponent.set(e.id, compId);
    }
  }

  const { rawBlocks, articulationSet } = extractTarjanBlocks(compNodes, adj);
  const blocks: BiconnectedBlock[] = [];
  const bridges: SimpleEdge[] = [];
  const compEdgeToBlock = new Map<string, string | null>();
  for (const eid of compEdgeIds) {
    compEdgeToBlock.set(eid, null);
    edgeToBlock.set(eid, null);
  }

  let blkCounter = 0;
  let compLowerBound = 0;
  let compAllExact = true;
  let compPlanar = true;
  let nonPlanarBlocks = 0;

  for (const nb of normalizeBlocks(rawBlocks)) {
    const blkSimpleEdges: SimpleEdge[] = [];
    for (const [u, v] of nb.pairs) {
      const se = simpleMap.get(`${u}\0${v}`);
      if (se) blkSimpleEdges.push(se);
    }
    if (nb.pairs.length === 1 && blkSimpleEdges.length === 1) {
      bridges.push(blkSimpleEdges[0]);
      continue;
    }
    const blockId = `${compId}-blk-${blkCounter++}`;
    const analyzed = analyzeNonBridgeBlock(compId, blockId, nb.verts, nb.pairs, blkSimpleEdges);
    if (!analyzed.block.isPlanar) {
      compPlanar = false;
      nonPlanarBlocks++;
      compLowerBound += analyzed.lb;
      if (!analyzed.exact) compAllExact = false;
    }
    for (const se of blkSimpleEdges) {
      for (const eid of se.edgeIds) {
        compEdgeToBlock.set(eid, blockId);
        edgeToBlock.set(eid, blockId);
      }
    }
    blocks.push(analyzed.block);
  }

  return {
    component: {
      id: compId,
      nodeIds: compNodes,
      edgeIds: compEdgeIds,
      blocks,
      bridges,
      articulationPoints: [...articulationSet].sort((a, b) => a.localeCompare(b)),
      isPlanar: compPlanar,
      crossingLowerBound: compLowerBound,
      exactKnownBound: compPlanar ? true : compAllExact,
      edgeToBlock: compEdgeToBlock,
    },
    nonPlanarBlocks,
  };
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
  const { simpleMap, adj } = indexSimpleEdges(sortedNodeIds, edges);
  const rawComps = findConnectedComponents(sortedNodeIds, adj);

  const nodeToComponent = new Map<string, string>();
  const edgeToComponent = new Map<string, string>();
  const edgeToBlock = new Map<string, string | null>();
  const components: ComponentAnalysis[] = [];
  let totalCrossingLowerBound = 0;
  let nonPlanarBlockCount = 0;

  for (let ci = 0; ci < rawComps.length; ci++) {
    const res = analyzeSingleComponent(
      ci, rawComps[ci], edges, adj, simpleMap,
      nodeToComponent, edgeToComponent, edgeToBlock,
    );
    components.push(res.component);
    totalCrossingLowerBound += res.component.crossingLowerBound;
    nonPlanarBlockCount += res.nonPlanarBlocks;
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
