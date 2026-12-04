import type { Point2D } from "./types";
import { extractFaces, type PlanarFace } from "./planarizer";

function circleFallbackPositions(vertices: string[], radius: number): Map<string, Point2D> {
  const pos = new Map<string, Point2D>();
  vertices.forEach((v, i) => {
    const ang = (2 * Math.PI * i) / vertices.length - Math.PI / 2;
    pos.set(v, { x: radius * Math.cos(ang), y: radius * Math.sin(ang) });
  });
  return pos;
}

function selectOuterFace(
  faces: PlanarFace[],
  dummySet: Set<string>,
  preferredOuterVerts: Set<string>,
): PlanarFace {
  let outerFace = faces[0];
  let bestScore = -1;
  for (const f of faces) {
    const uniq = new Set(f.vertices);
    if (uniq.size < 3) continue;
    let realCount = 0;
    let prefCount = 0;
    for (const v of uniq) {
      if (!dummySet.has(v)) realCount++;
      if (preferredOuterVerts.has(v)) prefCount++;
    }
    const score = prefCount * 10000 + realCount * 100 + uniq.size;
    if (score > bestScore) {
      bestScore = score;
      outerFace = f;
    }
  }
  return outerFace;
}

function deduplicateOuterCycle(face: PlanarFace): { cycle: string[]; set: Set<string> } {
  const cycle: string[] = [];
  const set = new Set<string>();
  for (const v of face.vertices) {
    if (!set.has(v)) {
      set.add(v);
      cycle.push(v);
    }
  }
  return { cycle, set };
}

function buildTriangulatedTutteAdj(
  vertices: string[],
  edges: Array<[string, string]>,
  faces: PlanarFace[],
  outerFaceId: number,
): { tutteAdj: Map<string, string[]>; virtualVerts: string[] } {
  const tutteAdj = new Map<string, string[]>();
  for (const v of vertices) tutteAdj.set(v, []);
  for (const [u, v] of edges) {
    tutteAdj.get(u)?.push(v);
    tutteAdj.get(v)?.push(u);
  }
  const virtualVerts: string[] = [];
  for (const f of faces) {
    if (f.id === outerFaceId) continue;
    const uniq = [...new Set(f.vertices)];
    if (uniq.length < 4) continue;
    const vid = `__face_${f.id}`;
    virtualVerts.push(vid);
    tutteAdj.set(vid, [...uniq]);
    for (const u of uniq) {
      tutteAdj.get(u)?.push(vid);
    }
  }
  return { tutteAdj, virtualVerts };
}

function relaxInteriorPositions(
  interior: string[],
  tutteAdj: Map<string, string[]>,
  pos: Map<string, Point2D>,
): void {
  for (const v of interior) pos.set(v, { x: 0, y: 0 });
  for (let iter = 0; iter < 400; iter++) {
    let maxMove = 0;
    for (const v of interior) {
      const nbrs = tutteAdj.get(v) ?? [];
      if (nbrs.length === 0) continue;
      let sx = 0;
      let sy = 0;
      for (const u of nbrs) {
        const pu = pos.get(u)!;
        sx += pu.x;
        sy += pu.y;
      }
      const nx = sx / nbrs.length;
      const ny = sy / nbrs.length;
      const cur = pos.get(v)!;
      maxMove = Math.max(maxMove, Math.hypot(nx - cur.x, ny - cur.y));
      cur.x = nx;
      cur.y = ny;
    }
    if (maxMove < 1e-4) break;
  }
}

/**
 * Tutte Barycentric Embedding with virtual face-center triangulation.
 */
export function tutteEmbedPlanar(
  vertices: string[],
  edges: Array<[string, string]>,
  embedding: Map<string, string[]>,
  outerRadius = 320,
  dummySet: Set<string> = new Set(),
  preferredOuterVerts: Set<string> = new Set(),
): Map<string, Point2D> {
  const pos = new Map<string, Point2D>();
  if (vertices.length === 0) return pos;
  if (vertices.length === 1) {
    pos.set(vertices[0], { x: 0, y: 0 });
    return pos;
  }
  if (vertices.length === 2) {
    pos.set(vertices[0], { x: -outerRadius * 0.5, y: 0 });
    pos.set(vertices[1], { x: outerRadius * 0.5, y: 0 });
    return pos;
  }

  const faces = extractFaces(embedding);
  if (faces.length === 0) {
    return circleFallbackPositions(vertices, outerRadius);
  }

  const outerFace = selectOuterFace(faces, dummySet, preferredOuterVerts);
  const { cycle: outerCycle, set: outerSet } = deduplicateOuterCycle(outerFace);
  const { tutteAdj, virtualVerts } = buildTriangulatedTutteAdj(vertices, edges, faces, outerFace.id);

  for (let i = 0; i < outerCycle.length; i++) {
    const ang = (2 * Math.PI * i) / outerCycle.length - Math.PI / 2;
    pos.set(outerCycle[i], {
      x: outerRadius * Math.cos(ang),
      y: outerRadius * Math.sin(ang),
    });
  }

  const interior = [...vertices, ...virtualVerts].filter((v) => !outerSet.has(v));
  relaxInteriorPositions(interior, tutteAdj, pos);

  const out = new Map<string, Point2D>();
  for (const v of vertices) {
    out.set(v, pos.get(v) ?? { x: 0, y: 0 });
  }
  return out;
}

function segmentsProperlyCross(a1: Point2D, a2: Point2D, b1: Point2D, b2: Point2D): boolean {
  const d1x = a2.x - a1.x;
  const d1y = a2.y - a1.y;
  const d2x = b2.x - b1.x;
  const d2y = b2.y - b1.y;
  const denom = d1x * d2y - d1y * d2x;
  if (Math.abs(denom) < 1e-9) return false;
  const t = ((b1.x - a1.x) * d2y - (b1.y - a1.y) * d2x) / denom;
  const u = ((b1.x - a1.x) * d1y - (b1.y - a1.y) * d1x) / denom;
  return t > 1e-6 && t < 1 - 1e-6 && u > 1e-6 && u < 1 - 1e-6;
}

/** Verify straight-line crossing count of a point placement (for assertions/tests). */
export function countStraightCrossings(
  pos: Map<string, Point2D>,
  edges: Array<[string, string]>,
): number {
  let count = 0;
  for (let i = 0; i < edges.length; i++) {
    const [u1, v1] = edges[i];
    const a1 = pos.get(u1);
    const a2 = pos.get(v1);
    if (!a1 || !a2) continue;
    for (let j = i + 1; j < edges.length; j++) {
      const [u2, v2] = edges[j];
      if (u1 === u2 || u1 === v2 || v1 === u2 || v1 === v2) continue;
      const b1 = pos.get(u2);
      const b2 = pos.get(v2);
      if (b1 && b2 && segmentsProperlyCross(a1, a2, b1, b2)) count++;
    }
  }
  return count;
}
