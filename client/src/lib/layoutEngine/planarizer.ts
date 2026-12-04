/**
 * Stage B/C: Weighted Planarization & Crossing-Free Planar Embedding Engine.
 */

import { testPlanarity } from "./planarity";
import type { SimpleEdge } from "./types";

export { buildSimpleGraph } from "./planarity";
export { tutteEmbedPlanar, countStraightCrossings } from "./tutteEmbedding";

export interface PlanarFace {
  id: number;
  /** Cyclic list of vertex IDs around the face boundary. */
  vertices: string[];
  /** Undirected edge keys ("u\0v" with u < v) bordering this face. */
  edgeKeys: string[];
}

export interface PlanarizedEdgePath {
  u: string;
  v: string;
  weight: number;
  /** Ordered chain of vertices `[u, x1, x2, ..., v]` where xi are crossing dummies. */
  chain: string[];
}

export interface PlanarizationResult {
  realVertices: string[];
  dummyVertices: string[];
  edgePaths: PlanarizedEdgePath[];
  planarEdges: Array<[string, string]>;
  embedding: Map<string, string[]>;
  weightedCrossings: number;
  simpleCrossings: number;
}

export function edgeKey(a: string, b: string): string {
  return a < b ? `${a}\0${b}` : `${b}\0${a}`;
}

function traceFaceBoundary(
  startU: string,
  startV: string,
  embedding: Map<string, string[]>,
  nextIndexMap: Map<string, Map<string, number>>,
  visitedDarts: Set<string>,
): { vertices: string[]; edgeKeys: string[] } {
  const faceVerts: string[] = [];
  const faceEdges: string[] = [];
  let curU = startU;
  let curV = startV;
  for (let guard = 0; guard < 10_000; guard++) {
    const dk = `${curU}\0${curV}`;
    if (visitedDarts.has(dk)) break;
    visitedDarts.add(dk);
    faceVerts.push(curU);
    faceEdges.push(edgeKey(curU, curV));
    const vNbrs = embedding.get(curV) ?? [];
    if (vNbrs.length === 0) break;
    const idx = nextIndexMap.get(curV)?.get(curU) ?? 0;
    curU = curV;
    curV = vNbrs[(idx - 1 + vNbrs.length) % vNbrs.length];
  }
  return { vertices: faceVerts, edgeKeys: faceEdges };
}

/**
 * Extract all faces of a connected planar embedding using half-edge (dart) traversal.
 */
export function extractFaces(embedding: Map<string, string[]>): PlanarFace[] {
  const visitedDarts = new Set<string>();
  const faces: PlanarFace[] = [];
  const nextIndexMap = new Map<string, Map<string, number>>();
  for (const [v, nbrs] of embedding) {
    const m = new Map<string, number>();
    nbrs.forEach((u, i) => m.set(u, i));
    nextIndexMap.set(v, m);
  }

  const verts = [...embedding.keys()].sort((a, b) => a.localeCompare(b));
  for (const u of verts) {
    for (const v of embedding.get(u) ?? []) {
      if (visitedDarts.has(`${u}\0${v}`)) continue;
      const boundary = traceFaceBoundary(u, v, embedding, nextIndexMap, visitedDarts);
      if (boundary.vertices.length >= 2) {
        faces.push({ id: faces.length, ...boundary });
      }
    }
  }
  return faces;
}

interface DualInsertionContext {
  emb: Map<string, string[]>;
  segWeight: Map<string, number>;
  segOwnerEdge: Map<string, string>;
  origKey: string;
  u: string;
  v: string;
  edgeW: number;
  nextDummyId: () => string;
}

interface DualInsertionOutcome {
  addedDummies: string[];
  crossedSegKeys: string[];
  newSegments: Array<[string, string]>;
  crossingCost: number;
}

function indexFacesForDual(faces: PlanarFace[]): {
  edgeToFaces: Map<string, number[]>;
  vertToFaces: Map<string, Set<number>>;
} {
  const edgeToFaces = new Map<string, number[]>();
  const vertToFaces = new Map<string, Set<number>>();
  for (const f of faces) {
    for (const vert of f.vertices) {
      const s = vertToFaces.get(vert) ?? new Set<number>();
      s.add(f.id);
      vertToFaces.set(vert, s);
    }
    for (const ek of f.edgeKeys) {
      const arr = edgeToFaces.get(ek) ?? [];
      if (!arr.includes(f.id)) arr.push(f.id);
      edgeToFaces.set(ek, arr);
    }
  }
  return { edgeToFaces, vertToFaces };
}

function buildDualAdjacencyGraph(
  faces: PlanarFace[],
  edgeToFaces: Map<string, number[]>,
  ctx: DualInsertionContext,
): Map<number, Array<{ to: number; ek: string; cost: number }>> {
  const ownerEndpoints = new Map<string, [string, string]>();
  for (const [, ok] of ctx.segOwnerEdge) {
    if (!ownerEndpoints.has(ok)) {
      const [oa, ob] = ok.split("\0");
      ownerEndpoints.set(ok, [oa, ob]);
    }
  }
  const dualAdj = new Map<number, Array<{ to: number; ek: string; cost: number }>>();
  for (const f of faces) dualAdj.set(f.id, []);

  for (const [ek, fids] of edgeToFaces) {
    if (fids.length !== 2) continue;
    const owner = ctx.segOwnerEdge.get(ek);
    if (owner) {
      if (owner === ctx.origKey) continue;
      const [oa, ob] = ownerEndpoints.get(owner) ?? ["", ""];
      if (oa === ctx.u || oa === ctx.v || ob === ctx.u || ob === ctx.v) continue;
    }
    const cost = ctx.edgeW * (ctx.segWeight.get(ek) ?? 1) + 0.001;
    const [f1, f2] = fids;
    dualAdj.get(f1)!.push({ to: f2, ek, cost });
    dualAdj.get(f2)!.push({ to: f1, ek, cost });
  }
  return dualAdj;
}

function runDualDijkstra(
  startFaces: Set<number>,
  goalFaces: Set<number>,
  dualAdj: Map<number, Array<{ to: number; ek: string; cost: number }>>,
): { bestGoal: number; bestDist: number; prevFace: Map<number, { from: number; ek: string } | null> } {
  const distMap = new Map<number, number>();
  const prevFace = new Map<number, { from: number; ek: string } | null>();
  const pq: Array<{ f: number; d: number }> = [];
  for (const sf of startFaces) {
    distMap.set(sf, 0);
    prevFace.set(sf, null);
    pq.push({ f: sf, d: 0 });
  }

  let bestGoal = -1;
  let bestDist = Infinity;
  while (pq.length > 0) {
    pq.sort((a, b) => a.d - b.d || a.f - b.f);
    const cur = pq.shift()!;
    if (cur.d > (distMap.get(cur.f) ?? Infinity)) continue;
    if (goalFaces.has(cur.f)) {
      bestGoal = cur.f;
      bestDist = cur.d;
      break;
    }
    for (const edge of dualAdj.get(cur.f) ?? []) {
      const nd = cur.d + edge.cost;
      if (nd < (distMap.get(edge.to) ?? Infinity)) {
        distMap.set(edge.to, nd);
        prevFace.set(edge.to, { from: cur.f, ek: edge.ek });
        pq.push({ f: edge.to, d: nd });
      }
    }
  }
  return { bestGoal, bestDist, prevFace };
}

function insertEdgeViaDual(ctx: DualInsertionContext): DualInsertionOutcome | null {
  const faces = extractFaces(ctx.emb);
  if (faces.length === 0) return null;

  const { edgeToFaces, vertToFaces } = indexFacesForDual(faces);
  const startFaces = vertToFaces.get(ctx.u);
  const goalFaces = vertToFaces.get(ctx.v);
  if (!startFaces || !goalFaces || startFaces.size === 0 || goalFaces.size === 0) {
    return null;
  }
  for (const sf of startFaces) {
    if (goalFaces.has(sf)) {
      return { addedDummies: [], crossedSegKeys: [], newSegments: [[ctx.u, ctx.v]], crossingCost: 0 };
    }
  }

  const dualAdj = buildDualAdjacencyGraph(faces, edgeToFaces, ctx);
  const { bestGoal, bestDist, prevFace } = runDualDijkstra(startFaces, goalFaces, dualAdj);
  if (bestGoal === -1) return null;

  const crossedSegKeys: string[] = [];
  for (let cf = bestGoal; ; ) {
    const p = prevFace.get(cf);
    if (!p) break;
    crossedSegKeys.push(p.ek);
    cf = p.from;
  }
  crossedSegKeys.reverse();

  const crossedOwners = new Set<string>();
  for (const ek of crossedSegKeys) {
    const owner = ctx.segOwnerEdge.get(ek) ?? ek;
    if (crossedOwners.has(owner)) return null;
    crossedOwners.add(owner);
  }

  const addedDummies = crossedSegKeys.map(() => ctx.nextDummyId());
  const newSegments: Array<[string, string]> = [];
  let prevV = ctx.u;
  for (const d of addedDummies) {
    newSegments.push([prevV, d]);
    prevV = d;
  }
  newSegments.push([prevV, ctx.v]);
  return { addedDummies, crossedSegKeys, newSegments, crossingCost: Math.round(bestDist) };
}

function buildMaximalPlanarSubgraph(nodeIds: string[], orderedEdges: SimpleEdge[]) {
  const planarSegs: Array<[string, string]> = [];
  const segWeight = new Map<string, number>();
  const segOwner = new Map<string, string>();
  const edgeChains = new Map<string, string[]>();
  const remaining: SimpleEdge[] = [];

  for (const se of orderedEdges) {
    const candidate = [...planarSegs, [se.u, se.v] as [string, string]];
    if (testPlanarity(nodeIds, candidate, false).isPlanar) {
      planarSegs.push([se.u, se.v]);
      const k = edgeKey(se.u, se.v);
      segWeight.set(k, se.weight);
      segOwner.set(k, k);
      edgeChains.set(k, [se.u, se.v]);
    } else {
      remaining.push(se);
    }
  }
  return { planarSegs, segWeight, segOwner, edgeChains, remaining };
}

function spliceDummyIntoChain(chain: string[] | undefined, a: string, b: string, dummy: string): void {
  if (!chain) return;
  for (let ci = 0; ci < chain.length - 1; ci++) {
    if (
      (chain[ci] === a && chain[ci + 1] === b) ||
      (chain[ci] === b && chain[ci + 1] === a)
    ) {
      chain.splice(ci + 1, 0, dummy);
      return;
    }
  }
}

function applyDualSplit(
  se: SimpleEdge,
  origKey: string,
  ins: DualInsertionOutcome,
  planarSegs: Array<[string, string]>,
  segWeight: Map<string, number>,
  segOwner: Map<string, string>,
  edgeChains: Map<string, string[]>,
  allVerts: string[],
  dummyVertices: string[],
): number | null {
  let addedWeighted = 0;
  for (let i = 0; i < ins.crossedSegKeys.length; i++) {
    const ck = ins.crossedSegKeys[i];
    const dummy = ins.addedDummies[i];
    allVerts.push(dummy);
    dummyVertices.push(dummy);

    const segIdx = planarSegs.findIndex(([a, b]) => edgeKey(a, b) === ck);
    if (segIdx < 0) return null;
    const [a, b] = planarSegs[segIdx];
    const wOther = segWeight.get(ck) ?? 1;
    const ownerOther = segOwner.get(ck) ?? ck;
    addedWeighted += se.weight * wOther;

    planarSegs.splice(segIdx, 1, [a, dummy], [dummy, b]);
    segWeight.delete(ck);
    segOwner.delete(ck);
    const ka = edgeKey(a, dummy);
    const kb = edgeKey(dummy, b);
    segWeight.set(ka, wOther);
    segWeight.set(kb, wOther);
    segOwner.set(ka, ownerOther);
    segOwner.set(kb, ownerOther);
    spliceDummyIntoChain(edgeChains.get(ownerOther), a, b, dummy);
  }
  for (const [a, b] of ins.newSegments) {
    planarSegs.push([a, b]);
    const k = edgeKey(a, b);
    segWeight.set(k, se.weight);
    segOwner.set(k, origKey);
  }
  edgeChains.set(origKey, [se.u, ...ins.addedDummies, se.v]);
  return addedWeighted;
}

function runSinglePlanarization(
  nodeIds: string[],
  orderedEdges: SimpleEdge[],
): PlanarizationResult | null {
  const { planarSegs, segWeight, segOwner, edgeChains, remaining } =
    buildMaximalPlanarSubgraph(nodeIds, orderedEdges);

  const allVerts = [...nodeIds];
  const dummyVertices: string[] = [];
  let dummySeq = 0;
  let weightedCrossings = 0;
  let curEmb = testPlanarity(allVerts, planarSegs, true).embedding;
  if (!curEmb) return null;

  for (const se of remaining) {
    const origKey = edgeKey(se.u, se.v);
    const ins = insertEdgeViaDual({
      emb: curEmb,
      segWeight,
      segOwnerEdge: segOwner,
      origKey,
      u: se.u,
      v: se.v,
      edgeW: se.weight,
      nextDummyId: () => `__x_${dummySeq++}`,
    });
    if (!ins) return null;
    const addedWeighted = applyDualSplit(
      se, origKey, ins, planarSegs, segWeight, segOwner, edgeChains, allVerts, dummyVertices,
    );
    if (addedWeighted === null) return null;
    weightedCrossings += addedWeighted;

    const nextPlanar = testPlanarity(allVerts, planarSegs, true);
    if (!nextPlanar.isPlanar || !nextPlanar.embedding) return null;
    curEmb = nextPlanar.embedding;
  }

  return {
    realVertices: [...nodeIds],
    dummyVertices,
    edgePaths: orderedEdges.map((se) => ({
      u: se.u, v: se.v, weight: se.weight,
      chain: edgeChains.get(edgeKey(se.u, se.v)) ?? [se.u, se.v],
    })),
    planarEdges: planarSegs,
    embedding: curEmb,
    weightedCrossings,
    simpleCrossings: dummyVertices.length,
  };
}

function buildTrialOrder(weightGroups: SimpleEdge[][], trial: number): SimpleEdge[] {
  const ordered: SimpleEdge[] = [];
  for (let gi = 0; gi < weightGroups.length; gi++) {
    const grp = weightGroups[gi];
    if (trial === 0 || grp.length <= 1) {
      ordered.push(...grp);
    } else {
      const shift = (trial * 3 + gi * 5) % grp.length;
      const rotated = grp.slice(shift).concat(grp.slice(0, shift));
      if (trial % 2 === 1) rotated.reverse();
      ordered.push(...rotated);
    }
  }
  return ordered;
}

/**
 * Multi-start weighted planarization for a non-planar biconnected block.
 */
export function planarizeBlock(
  nodeIds: string[],
  simpleEdges: SimpleEdge[],
  targetLowerBound = 1,
  maxTrials = 16,
): PlanarizationResult | null {
  const base = [...simpleEdges].sort(
    (a, b) => b.weight - a.weight || a.u.localeCompare(b.u) || a.v.localeCompare(b.v),
  );
  const weightGroups: SimpleEdge[][] = [];
  for (const se of base) {
    const last = weightGroups[weightGroups.length - 1];
    if (last && last[0].weight === se.weight) last.push(se);
    else weightGroups.push([se]);
  }

  let best: PlanarizationResult | null = null;
  const consider = (ordered: SimpleEdge[]): boolean => {
    const res = runSinglePlanarization(nodeIds, ordered);
    if (!res) return false;
    if (
      !best ||
      res.weightedCrossings < best.weightedCrossings ||
      (res.weightedCrossings === best.weightedCrossings &&
        res.simpleCrossings < best.simpleCrossings)
    ) {
      best = res;
      if (best.simpleCrossings <= targetLowerBound && best.weightedCrossings <= targetLowerBound) {
        return true;
      }
    }
    return false;
  };

  for (const cand of [...base].reverse().slice(0, Math.min(12, base.length))) {
    const ordered = base.filter((e) => e !== cand);
    ordered.push(cand);
    if (consider(ordered)) return best;
  }
  for (let trial = 0; trial < maxTrials; trial++) {
    if (consider(buildTrialOrder(weightGroups, trial))) break;
  }
  return best;
}
