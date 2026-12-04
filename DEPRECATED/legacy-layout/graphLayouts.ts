import type { Device, Connection } from "@shared/schema";

/**
 * Graph-drawing layout engine.
 *
 * Implements the eight layout families from PlanningArtifacts/research/Graph-Drawing-Algorithms.md
 * (§1 table) plus the adjacency-matrix alternative from §5, all as
 * dependency-free pure functions over the app's Device/Connection model:
 *
 *  1. hierarchical — Sugiyama-style layered layout (BFS layers from the
 *     coordinator + barycenter sweeps for edge-crossing minimization, §2B)
 *  2. force       — Fruchterman–Reingold force-directed placement
 *  3. orthogonal  — layered placement with Manhattan (H/V) edge routing
 *  4. compound    — nested group containers (VLAN/subnet style, §2A)
 *  5. bundled     — circular placement with force-directed edge bundling
 *                    curves routed toward a shared center (§2C)
 *  6. radial      — concentric rings around the coordinator (§1)
 *  7. constraint  — strict alignment: columns = device type, rows ordered
 *                    by status (alignment/grouping/spacing rules, §1)
 *  8. community   — multilevel label-propagation clustering rendered as
 *                    collapsible supernodes (§1)
 *  9. matrix      — adjacency-matrix grid for dense many-to-many views (§5)
 *
 * Cross-cutting primitives (§2) are handled by the renderer, not here:
 *  - edge aggregation  (§2C) via aggregateEdges()
 *  - focus-plus-context (§2D) via neighborsOf()
 *  - semantic zoom     (§2D) via the scale-aware renderer
 *  - stable layout     (§2E) via caller-preserved positions + nodeOffsets
 *
 * LEGIBILITY CONTRACT: every visualization built on this engine must
 * satisfy PlanningArtifacts/research/GRAPH_LEGIBILITY.md — no text on text, no text on
 * nodes, verified by scripts/verify-layouts*.mjs. Read that file before
 * changing any layout, placement, badge, label, or node-body code.
 */

export const VIEW_W = 800;
export const VIEW_H = 600;

export type LayoutMode =
  | "force"
  | "hierarchical"
  | "orthogonal"
  | "radial"
  | "compound"
  | "bundled"
  | "constraint"
  | "community"
  | "matrix";

export interface LayoutMeta {
  id: LayoutMode;
  label: string;
  subtitle: string;
  description: string;
}

export const LAYOUTS: LayoutMeta[] = [
  {
    id: "force",
    label: "Force-directed",
    subtitle: "Peer mesh · attraction + repulsion",
    description:
      "Simulates attraction along edges and repulsion between nodes so connected devices cluster naturally. Best for peer-to-peer networks without a clear hierarchy.",
  },
  {
    id: "hierarchical",
    label: "Hierarchical (Sugiyama)",
    subtitle: "Layers · crossing minimization",
    description:
      "Organizes nodes into layers flowing from the coordinator and reorders each layer (barycenter sweeps) to minimize edge crossings. Best for routers, dependencies and data flow.",
  },
  {
    id: "orthogonal",
    label: "Orthogonal routing",
    subtitle: "Layered + Manhattan edges",
    description:
      "Same layered placement as Hierarchical, but edges use horizontal/vertical segments only — clean infrastructure / circuit-diagram style.",
  },
  {
    id: "radial",
    label: "Radial / concentric",
    subtitle: "Rings around coordinator",
    description:
      "Places the coordinator at the center with BFS rings around it. Best for exploring everything connected to a given machine.",
  },
  {
    id: "compound",
    label: "Compound groups",
    subtitle: "Nested containers by type",
    description:
      "Groups devices into parent containers (server / desktop / mobile / other). Best for VLANs, subnets and large fleets shown as nested regions.",
  },
  {
    id: "bundled",
    label: "Edge bundling",
    subtitle: "Shared routes for dense edges",
    description:
      "Keeps every connection but routes curves through shared control points near the center, like cables in a tray. Best for many overlapping connections.",
  },
  {
    id: "constraint",
    label: "Constraint grid",
    subtitle: "Aligned columns + ordered rows",
    description:
      "Enforces alignment rules: columns are device types, rows are ordered by status. Best for keeping network topology logically organized at a glance.",
  },
  {
    id: "community",
    label: "Community clusters",
    subtitle: "Multilevel · collapsible",
    description:
      "Detects communities with label propagation and collapses each into a supernode. Click a cluster to expand. Best for hundreds of machines shown as a few groups.",
  },
  {
    id: "matrix",
    label: "Adjacency matrix",
    subtitle: "Dense many-to-many grid",
    description:
      "Grid of senders × receivers — filled where a connection exists. Sacrifices topology shape but stays readable when lines would become spaghetti.",
  },
];

export interface XY {
  x: number;
  y: number;
}

export interface GroupBox extends XY {
  id: string;
  label: string;
  w: number;
  h: number;
  memberIds: number[];
}

export interface LayoutResult {
  positions: Map<number, XY>;
  /** Present for compound / community modes. */
  groups?: GroupBox[];
  /** Present for community mode: device id -> community id. */
  communityOf?: Map<number, string>;
}

// ---------------------------------------------------------------------------
// Graph helpers
// ---------------------------------------------------------------------------

export function buildAdjacency(
  devices: Device[],
  connections: Connection[],
): Map<number, Set<number>> {
  const adj = new Map<number, Set<number>>();
  for (const d of devices) adj.set(d.id, new Set());
  for (const c of connections) {
    adj.get(c.fromDeviceId)?.add(c.toDeviceId);
    adj.get(c.toDeviceId)?.add(c.fromDeviceId);
  }
  return adj;
}

export function neighborsOf(
  deviceId: number,
  connections: Connection[],
): Set<number> {
  const out = new Set<number>([deviceId]);
  for (const c of connections) {
    if (c.fromDeviceId === deviceId) out.add(c.toDeviceId);
    if (c.toDeviceId === deviceId) out.add(c.fromDeviceId);
  }
  return out;
}

/** BFS layers outward from root (fallback: highest-degree node). */
export function bfsLayers(
  devices: Device[],
  connections: Connection[],
  rootId?: number,
): number[][] {
  const adj = buildAdjacency(devices, connections);
  const ids = devices.map((d) => d.id);
  if (ids.length === 0) return [];
  let root = rootId;
  if (root === undefined || !adj.has(root)) {
    const coordinator = devices.find((d) => d.isCoordinator);
    if (coordinator) root = coordinator.id;
    else {
      let best = ids[0];
      let bestDeg = -1;
      for (const id of ids) {
        const deg = adj.get(id)?.size ?? 0;
        if (deg > bestDeg) {
          bestDeg = deg;
          best = id;
        }
      }
      root = best;
    }
  }
  const seen = new Set<number>([root]);
  const layers: number[][] = [[root]];
  let frontier = [root];
  while (frontier.length > 0) {
    const next: number[] = [];
    for (const id of frontier) {
      for (const nb of adj.get(id) ?? []) {
        if (!seen.has(nb)) {
          seen.add(nb);
          next.push(nb);
        }
      }
    }
    if (next.length === 0) break;
    layers.push(next);
    frontier = next;
  }
  // Disconnected leftovers each get their own trailing layer.
  const leftover = ids.filter((id) => !seen.has(id));
  for (const id of leftover) layers.push([id]);
  return layers;
}

/** One barycenter sweep: reorder `layer` by mean neighbor position. */
function barycenterOrder(
  layer: number[],
  neighborRank: Map<number, number>,
  adjacency: Map<number, Set<number>>,
): number[] {
  return [...layer]
    .map((id, i) => {
      const nbs = [...(adjacency.get(id) ?? [])].filter((n) =>
        neighborRank.has(n),
      );
      const mean =
        nbs.length > 0
          ? nbs.reduce((s, n) => s + (neighborRank.get(n) ?? 0), 0) / nbs.length
          : i;
      return { id, mean, i };
    })
    .sort((a, b) => a.mean - b.mean || a.i - b.i)
    .map((e) => e.id);
}

// ---------------------------------------------------------------------------
// Layouts
// ---------------------------------------------------------------------------

function centerFallback(
  devices: Device[],
  w = VIEW_W,
  h = VIEW_H,
): Map<number, XY> {
  const m = new Map<number, XY>();
  const cx = w / 2;
  const cy = h / 2;
  const r = Math.min(w, h) * 0.3;
  devices.forEach((d, i) => {
    const a = devices.length > 1 ? (i / devices.length) * 2 * Math.PI : 0;
    m.set(d.id, { x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r });
  });
  return m;
}

/** Measures a node's rendered body (used so layouts clear tall nodes). */
export type NodeMeasurer = (d: Device) => { w: number; h: number };

const FALLBACK_NODE_H = 54;
/** Column headers live above this viewBox y; rows must start below it. */
const HEADER_CLEAR_Y = 64;

function measuredHeight(
  d: Device | undefined,
  measure?: NodeMeasurer,
): number {
  if (!d) return FALLBACK_NODE_H;
  return measure ? measure(d).h : FALLBACK_NODE_H;
}

/** 1–2. Layered placement shared by hierarchical + orthogonal. */
export function computeLayeredPositions(
  devices: Device[],
  connections: Connection[],
  w = VIEW_W,
  h = VIEW_H,
  measure?: NodeMeasurer,
): Map<number, XY> {
  if (devices.length === 0) return new Map();
  const adj = buildAdjacency(devices, connections);
  const coordinator = devices.find((d) => d.isCoordinator);
  const layers = bfsLayers(
    devices,
    connections,
    coordinator?.id,
  );
  // Two barycenter sweeps (down then up) to reduce crossings (§2B).
  for (let sweep = 0; sweep < 2; sweep++) {
    for (let l = 1; l < layers.length; l++) {
      const rank = new Map(layers[l - 1].map((id, i) => [id, i] as const));
      layers[l] = barycenterOrder(layers[l], rank, adj);
    }
    for (let l = layers.length - 2; l >= 0; l--) {
      const rank = new Map(layers[l + 1].map((id, i) => [id, i] as const));
      layers[l] = barycenterOrder(layers[l], rank, adj);
    }
  }
  const padX = 70;
  const padTop = 70;
  const padBottom = 70;
  const usableH = h - padTop - padBottom;
  const byId = new Map(devices.map((d) => [d.id, d] as const));
  // Stack layers by true node heights so tall rounded-rect nodes in
  // adjacent layers can never overlap; fall back to even spacing when
  // the stack would overflow the viewBox.
  const maxH = layers.map((layer) =>
    Math.max(...layer.map((id) => measuredHeight(byId.get(id), measure))),
  );
  const layerGap = 26;
  const totalH =
    maxH.reduce((s, v) => s + v, 0) + layerGap * (layers.length - 1);
  const layerCenterY: number[] = [];
  if (layers.length === 1) {
    layerCenterY.push(h / 2);
  } else if (totalH <= usableH) {
    let y = padTop;
    layers.forEach((_, li) => {
      layerCenterY.push(y + maxH[li] / 2);
      y += maxH[li] + layerGap;
    });
  } else {
    const gapY = usableH / (layers.length - 1);
    layers.forEach((_, li) => layerCenterY.push(padTop + li * gapY));
  }
  const pos = new Map<number, XY>();
  layers.forEach((layer, li) => {
    const y = layerCenterY[li];
    layer.forEach((id, i) => {
      const x =
        layer.length === 1
          ? w / 2
          : padX + (i / (layer.length - 1)) * (w - padX * 2);
      pos.set(id, { x, y });
    });
  });
  return pos;
}

/** 6. Concentric rings around the coordinator. */
export function computeRadialPositions(
  devices: Device[],
  connections: Connection[],
  w = VIEW_W,
  h = VIEW_H,
): Map<number, XY> {
  if (devices.length === 0) return new Map();
  const coordinator = devices.find((d) => d.isCoordinator);
  const layers = bfsLayers(devices, connections, coordinator?.id);
  const cx = w / 2;
  const cy = h / 2;
  const maxR = Math.min(w, h) / 2 - 60;
  const pos = new Map<number, XY>();
  layers.forEach((layer, li) => {
    if (li === 0) {
      for (const id of layer) pos.set(id, { x: cx, y: cy });
      return;
    }
    const r =
      layers.length <= 2
        ? maxR
        : (li / (layers.length - 1)) * maxR || maxR * 0.5;
    layer.forEach((id, i) => {
      const a = (i / layer.length) * 2 * Math.PI - Math.PI / 2;
      pos.set(id, { x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r });
    });
  });
  return pos;
}

/**
 * Enumerate maximal complete subgraphs (Bron–Kerbosch with pivot,
 * deterministic tie-breaking). Only cliques of 3+ nodes are returned —
 * a pair is just an edge, which force-directed placement already draws
 * straight. Capped as a safety valve; tailnets are small in practice.
 */
export function maximalCliques(
  ids: number[],
  adj: Map<number, Set<number>>,
): number[][] {
  const cliques: number[][] = [];
  const order = new Map(ids.map((id, i) => [id, i]));
  const rank = (id: number): number => order.get(id) ?? 0;

  const bronKerbosch = (
    r: number[],
    p: Set<number>,
    x: Set<number>,
  ): void => {
    if (cliques.length > 5000) return;
    if (p.size === 0 && x.size === 0) {
      if (r.length >= 3) cliques.push([...r]);
      return;
    }
    const union = [...p, ...x].sort((a, b) => rank(a) - rank(b));
    let pivot = union[0];
    let best = -1;
    for (const u of union) {
      const nb = adj.get(u);
      let c = 0;
      for (const v of p) if (nb?.has(v)) c++;
      if (c > best) {
        best = c;
        pivot = u;
      }
    }
    const pivNb = adj.get(pivot) ?? new Set<number>();
    const cands = [...p]
      .sort((a, b) => rank(a) - rank(b))
      .filter((v) => !pivNb.has(v));
    for (const v of cands) {
      const nb = adj.get(v) ?? new Set<number>();
      bronKerbosch(
        [...r, v],
        new Set([...p].filter((u) => nb.has(u))),
        new Set([...x].filter((u) => nb.has(u))),
      );
      p.delete(v);
      x.add(v);
    }
  };

  bronKerbosch([], new Set(ids), new Set());
  // Largest first; ties broken deterministically by smallest member.
  cliques.sort(
    (a, b) => b.length - a.length || Math.min(...a) - Math.min(...b),
  );
  return cliques;
}

/**
 * Snap every mutually-connected node cluster onto a geometrically
 * regular n-gon. Each node is claimed by its largest clique only, so
 * overlapping cliques resolve deterministically. Members keep their
 * angular order around the force-layout centroid (minimal, stable move)
 * and the radius fits the largest member body plus padding, so the
 * polygon never self-overlaps.
 */
export function snapCliquesToPolygons(
  pts: { id: number; x: number; y: number }[],
  adj: Map<number, Set<number>>,
  half: (id: number) => { hw: number; hh: number },
  w = VIEW_W,
  h = VIEW_H,
  previous?: Map<number, XY>,
): Map<number, number> {
  const byId = new Map(pts.map((p) => [p.id, p]));
  const cliques = maximalCliques(
    pts.map((p) => p.id),
    adj,
  );
  const claimed = new Set<number>();
  const lockedTo = new Map<number, number>();
  cliques.forEach((clique, gi) => {
    const free = clique.filter((id) => !claimed.has(id));
    if (free.length < 3) return;
    for (const id of free) claimed.add(id);
    const n = free.length;
    // Slot assignment must be position-coherent across solves: members
    // that have a position in the previous solve keep their angular
    // order around the previous clique center, so the same device keeps
    // the same neighborhood on the polygon when the clique grows or
    // shrinks (a device rejoining must not re-scramble the whole
    // arrangement — only the returner travels, to a trailing slot).
    // Members without a previous position (fresh joins) append after
    // the coherent prefix, ordered by their current angle for
    // determinism. With no previous positions at all, fall back to
    // this solve's own force positions.
    let cx = 0;
    let cy = 0;
    let prevCenter: { cx: number; cy: number } | null = null;
    const known: number[] = [];
    const fresh: number[] = [];
    if (previous && previous.size > 0) {
      let sx = 0;
      let sy = 0;
      for (const id of free) {
        const p = previous.get(id);
        if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) {
          known.push(id);
          sx += p.x;
          sy += p.y;
        } else {
          fresh.push(id);
        }
      }
      if (known.length > 0) {
        prevCenter = { cx: sx / known.length, cy: sy / known.length };
      }
    } else {
      fresh.push(...free);
    }
    if (prevCenter) {
      cx = prevCenter.cx;
      cy = prevCenter.cy;
    } else {
      for (const id of free) {
        const p = byId.get(id)!;
        cx += p.x;
        cy += p.y;
      }
      cx /= n;
      cy /= n;
    }
    const pointFor = (id: number, fromPrev: boolean): XY =>
      fromPrev && prevCenter && previous
        ? (previous.get(id) ?? byId.get(id)!)
        : byId.get(id)!;
    const byAngle = (ids: number[], fromPrev: boolean) =>
      ids
        .map((id) => {
          const p = pointFor(id, fromPrev);
          return { id, a: Math.atan2(p.y - cy, p.x - cx) };
        })
        .sort((u, v) => u.a - v.a || u.id - v.id);
    const orderedKnown = byAngle(known, true);
    if (prevCenter && orderedKnown.length > 0) {
      // Phase anchor: slot 0 sits at angle −π/2 while atan2 sorts from
      // −π/…π, and ascending order alone would rotate the ring by one
      // slot on every solve. Rotate so the member closest to the
      // starting phase keeps slot 0 — with identical inputs this makes
      // the polygon byte-identical to the previous solve.
      const phaseDelta = (a: number) =>
        Math.abs(Math.atan2(Math.sin(a + Math.PI / 2), Math.cos(a + Math.PI / 2)));
      let best = 0;
      let bestDelta = Number.POSITIVE_INFINITY;
      orderedKnown.forEach((m, i) => {
        const d = phaseDelta(m.a);
        if (d < bestDelta) {
          bestDelta = d;
          best = i;
        }
      });
      if (best > 0) orderedKnown.push(...orderedKnown.splice(0, best));
    }
    // Fresh members take the trailing slots, so returning devices glide
    // in without displacing the coherent prefix.
    const ordered = [...orderedKnown, ...byAngle(fresh, false)];
    let maxB = 0;
    for (const id of free) {
      const h = half(id);
      maxB = Math.max(maxB, Math.hypot(h.hw, h.hh));
    }
    const rIdeal = (2 * maxB + 12) / (2 * Math.sin(Math.PI / n));
    // Only a fitting polygon is locked: shrinking one to force it
    // on-canvas would stack its bodies, which the no-overlap invariant
    // forbids. An oversized clique stays unlocked and de-overlaps
    // symmetrically instead (still overlap-free, just not perfectly
    // regular).
    const rFit = Math.max(0, Math.min(w, h) / 2 - maxB - 8);
    const fits = rIdeal <= rFit + 1e-9;
    const r = fits ? rIdeal : rFit;
    // Nudge the center just enough that the whole polygon (plus the
    // largest member body) fits inside the viewBox — a pure translation,
    // so regularity is preserved exactly.
    const need = r + maxB + 8;
    const ccx = 2 * need <= w ? Math.min(Math.max(cx, need), w - need) : w / 2;
    const ccy = 2 * need <= h ? Math.min(Math.max(cy, need), h - need) : h / 2;
    ordered.forEach((m, k) => {
      const a = -Math.PI / 2 + (k / n) * 2 * Math.PI;
      const p = byId.get(m.id)!;
      p.x = ccx + Math.cos(a) * r;
      p.y = ccy + Math.sin(a) * r;
      if (fits) lockedTo.set(m.id, gi);
    });
  });
  return lockedTo;
}

/** 2. Size-aware Fruchterman–Reingold force-directed placement.
 *
 *  Differences from the textbook version, all motivated by legibility:
 *  - repulsion is rectangle-aware: overlapping node bodies push apart
 *    along the smaller-penetration axis instead of point-repelling,
 *  - a deterministic circular seed is always used (stored coordinates
 *    are effectively random per backend restart and produced a
 *    different jumble on every load),
 *  - a final de-overlap pass guarantees no two node bodies touch,
 *  - nodes are clamped with per-node margins so wide/tall bodies are
 *    never cut off at the viewBox edge,
 *  - `previous` seeds the solve from an earlier arrangement of the same
 *    devices (incremental layout, §2E): when topology changes — e.g. a
 *    device reconnecting joins the mesh — nodes relax from where they
 *    already are instead of teleporting back to the circular seed.
 */
export function computeForcePositions(
  devices: Device[],
  connections: Connection[],
  w = VIEW_W,
  h = VIEW_H,
  measure?: NodeMeasurer,
  previous?: Map<number, XY>,
): Map<number, XY> {
  if (devices.length === 0) return new Map();
  const devById = new Map(devices.map((d) => [d.id, d] as const));
  const half = (id: number): { hw: number; hh: number } => {
    if (!measure) return { hw: 30, hh: 30 };
    const b = measure(devById.get(id)!);
    return { hw: b.w / 2 + 10, hh: b.h / 2 + 10 };
  };
  const clamp = (p: { x: number; y: number }, id: number) => {
    const { hw, hh } = half(id);
    const loX = Math.min(hw + 8, w / 2);
    const hiX = Math.max(w - hw - 8, w / 2);
    const loY = Math.min(hh + 8, h / 2);
    const hiY = Math.max(h - hh - 8, h / 2);
    p.x = Math.max(loX, Math.min(hiX, p.x));
    p.y = Math.max(loY, Math.min(hiY, p.y));
  };
  const seedR = Math.min(w, h) * 0.3;
  // Deterministic device order (stable tailnet id): the API/storage order
  // is not guaranteed, and iteration order would otherwise leak into the
  // result, producing a different arrangement for the same tailnet.
  const ordered = [...devices].sort((a, b) =>
    a.tailscaleId < b.tailscaleId
      ? -1
      : a.tailscaleId > b.tailscaleId
        ? 1
        : a.id - b.id,
  );
  const pts = ordered.map((d, i) => {
    // Incremental layout: prefer the device's position from the previous
    // solve so changes adjust from the current arrangement. New devices
    // (or devices with no stored position) fall back to the circle.
    const prev = previous?.get(d.id);
    if (prev && Number.isFinite(prev.x) && Number.isFinite(prev.y)) {
      return { id: d.id, x: prev.x, y: prev.y };
    }
    const a = ordered.length > 1 ? (i / ordered.length) * 2 * Math.PI : 0;
    return {
      id: d.id,
      x: w / 2 + Math.cos(a) * seedR,
      y: h / 2 + Math.sin(a) * seedR,
    };
  });
  const adj = buildAdjacency(devices, connections);
  const n = pts.length;
  const area = w * h;
  // Dense tailnets need a shorter natural edge length, otherwise
  // repulsion from dozens of neighbors overwhelms attraction and every
  // node ends up pinned to the viewBox walls.
  const avgDeg =
    n > 1
      ? [...adj.values()].reduce((s, s2) => s + s2.size, 0) / n
      : 0;
  const k = Math.sqrt(area / Math.max(n, 1)) / Math.sqrt(1 + avgDeg);
  // Incremental solves start from the last arrangement: they only need
  // to RELAX toward the new equilibrium, not re-explore from scratch —
  // a smaller starting temperature and iteration count keep bystander
  // nodes anchored near where they already are.
  const incremental = previous !== undefined && previous.size > 0;
  const iterations = incremental ? 60 : 150;
  let temp = Math.min(w, h) * (incremental ? 0.05 : 0.125);
  const cooling = 0.94;
  const edgeSet = new Set(
    connections.map((c) => `${c.fromDeviceId}>${c.toDeviceId}`),
  );
  const hasEdge = (a: number, b: number) =>
    edgeSet.has(`${a}>${b}`) || edgeSet.has(`${b}>${a}`);
  const byId = new Map(pts.map((p) => [p.id, p]));

  for (let iter = 0; iter < iterations; iter++) {
    const disp = new Map<number, XY>();
    for (const p of pts) disp.set(p.id, { x: 0, y: 0 });
    // Rectangle-aware repulsion (all pairs).
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const a = pts[i];
        const b = pts[j];
        let dx = a.x - b.x;
        let dy = a.y - b.y;
        if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) {
          dx = a.id <= b.id ? 0.5 : -0.5;
        }
        const dist = Math.hypot(dx, dy) || 0.01;
        const ah = half(a.id);
        const bh = half(b.id);
        const ox = ah.hw + bh.hw - Math.abs(dx);
        const oy = ah.hh + bh.hh - Math.abs(dy);
        let fx: number;
        let fy: number;
        if (ox > 0 && oy > 0) {
          // Bodies overlap: shove apart along the smaller penetration.
          if (ox < oy) {
            const s = dx >= 0 ? 1 : -1;
            fx = s * ox * 8;
            fy = 0;
          } else {
            const s = dy >= 0 ? 1 : -1;
            fx = 0;
            fy = s * oy * 8;
          }
        } else {
          const f = (k * k) / dist;
          fx = (dx / dist) * f;
          fy = (dy / dist) * f;
        }
        const da = disp.get(a.id)!;
        const db = disp.get(b.id)!;
        da.x += fx;
        da.y += fy;
        db.x -= fx;
        db.y -= fy;
      }
    }
    // Attraction (edges) + degree-aware gravity: sparsely connected
    // nodes feel a much stronger pull to the middle, otherwise full-mesh
    // repulsion exiles them to arbitrary far corners (and the "pattern"
    // of the map changes with every backend restart).
    for (const p of pts) {
      const d = disp.get(p.id)!;
      const deg = adj.get(p.id)?.size ?? 0;
      const pull = 0.06 * (1 + 10 / (1 + deg));
      for (const nb of adj.get(p.id) ?? []) {
        const q = byId.get(nb);
        if (!q || !hasEdge(p.id, nb)) continue;
        let dx = p.x - q.x;
        let dy = p.y - q.y;
        const dist = Math.hypot(dx, dy) || 0.01;
        const f = (dist * dist) / k;
        dx = (dx / dist) * f;
        dy = (dy / dist) * f;
        d.x -= dx;
        d.y -= dy;
      }
      // Gravity keeps sparsely linked nodes near the map instead of
      // letting the mesh fling them to arbitrary corners.
      d.x += (w / 2 - p.x) * pull;
      d.y += (h / 2 - p.y) * pull;
    }
    for (const p of pts) {
      const d = disp.get(p.id)!;
      const len = Math.hypot(d.x, d.y) || 0.01;
      const capped = Math.min(len, temp);
      p.x += (d.x / len) * capped;
      p.y += (d.y / len) * capped;
      clamp(p, p.id);
    }
    temp *= cooling;
  }
  // Complete subgraphs read far better as geometric shapes than as force
  // wobble, so snap each clique onto a regular n-gon next (the final
  // de-overlap below then only touches genuinely colliding bodies).
  const lockedTo = snapCliquesToPolygons(
    pts,
    adj,
    half,
    w,
    h,
    previous,
  );
  // De-overlap pass: separate any node bodies that still touch, so the
  // final picture never stacks rounded rects on each other. Polygon
  // members hold their exact vertices: when a locked node collides,
  // only the unlocked partner moves (full step instead of half).
  for (let iter = 0; iter < 300; iter++) {
    let moved = false;
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const a = pts[i];
        const b = pts[j];
        const ah = half(a.id);
        const bh = half(b.id);
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const ox = ah.hw + bh.hw - Math.abs(dx);
        const oy = ah.hh + bh.hh - Math.abs(dy);
        if (ox > 0 && oy > 0) {
          moved = true;
          const aLock = lockedTo.get(a.id);
          const bLock = lockedTo.get(b.id);
          // Polygon members hold their exact vertices: when a locked
          // node collides, only the unlocked partner moves (full step
          // instead of half). Same-polygon pairs cannot overlap by
          // construction (the radius fits the largest member body).
          const aMoves = aLock === undefined || aLock !== bLock;
          const bMoves = bLock === undefined || aLock !== bLock;
          if (ox < oy) {
            const dir = dx >= 0 ? 1 : -1;
            if (aMoves) a.x -= dir * (bMoves ? ox / 2 + 0.5 : ox + 1);
            if (bMoves) b.x += dir * (aMoves ? ox / 2 + 0.5 : ox + 1);
          } else {
            const dir = dy >= 0 ? 1 : -1;
            if (aMoves) a.y -= dir * (bMoves ? oy / 2 + 0.5 : oy + 1);
            if (bMoves) b.y += dir * (aMoves ? oy / 2 + 0.5 : oy + 1);
          }
        }
      }
    }
    for (const p of pts) clamp(p, p.id);
    if (!moved) break;
  }
  return new Map(pts.map((p) => [p.id, { x: p.x, y: p.y }]));
}

export function groupKeyFor(device: Device): string {
  const t = device.deviceType;
  if (t === "server" || t === "desktop" || t === "mobile") return t;
  return "other";
}

export function groupLabelFor(key: string): string {
  switch (key) {
    case "server":
      return "Servers";
    case "desktop":
      return "Desktops";
    case "mobile":
      return "Mobile";
    default:
      return "Other";
  }
}

/** 4. Compound: containers per device type, grid packing inside. */
export function computeCompoundLayout(
  devices: Device[],
  _connections: Connection[],
  w = VIEW_W,
  h = VIEW_H,
): LayoutResult {
  const positions = new Map<number, XY>();
  const order = ["server", "desktop", "mobile", "other"];
  const members = new Map<string, Device[]>();
  for (const key of order) members.set(key, []);
  for (const d of devices) members.get(groupKeyFor(d))!.push(d);
  const active = order.filter((k) => members.get(k)!.length > 0);
  if (active.length === 0) return { positions };

  const gap = 16;
  const cols = active.length >= 3 ? 2 : 1;
  const rows = Math.ceil(active.length / cols);
  const boxW = (w - gap * (cols + 1)) / cols;
  const boxH = (h - 60 - gap * (rows + 1)) / rows;
  const groups: GroupBox[] = [];

  active.forEach((key, gi) => {
    const col = gi % cols;
    const row = Math.floor(gi / cols);
    const bx = gap + col * (boxW + gap);
    const by = 48 + gap + row * (boxH + gap);
    const list = members.get(key)!;
    groups.push({
      id: key,
      label: `${groupLabelFor(key)} · ${list.length}`,
      x: bx,
      y: by,
      w: boxW,
      h: boxH,
      memberIds: list.map((d) => d.id),
    });
    // Grid-pack members inside the container.
    const perRow = Math.max(1, Math.ceil(Math.sqrt(list.length)));
    list.forEach((d, i) => {
      const r = Math.floor(i / perRow);
      const c = i % perRow;
      const inRow = Math.min(perRow, list.length - r * perRow);
      const cellW = (boxW - 24) / Math.max(inRow, 1);
      const rowsNeeded = Math.ceil(list.length / perRow);
      const cellH = (boxH - 48) / Math.max(rowsNeeded, 1);
      positions.set(d.id, {
        x: bx + 12 + cellW * (c + 0.5),
        y: by + 34 + cellH * (r + 0.5),
      });
    });
  });
  return { positions, groups };
}

/** 7. Constraint grid: columns = type, rows ordered by status. */
export function computeConstraintPositions(
  devices: Device[],
  _connections: Connection[],
  w = VIEW_W,
  h = VIEW_H,
  measure?: NodeMeasurer,
): Map<number, XY> {
  const pos = new Map<number, XY>();
  const cols = ["server", "desktop", "mobile", "other"];
  const statusRank = (s: string) =>
    s === "connected" ? 0 : s === "unstable" ? 1 : 2;
  const byCol = new Map<string, Device[]>();
  for (const c of cols) byCol.set(c, []);
  for (const d of devices) byCol.get(groupKeyFor(d))!.push(d);
  const activeCols = cols.filter((c) => byCol.get(c)!.length > 0);
  const bottomPad = 24;
  activeCols.forEach((col, ci) => {
    const list = [...byCol.get(col)!].sort(
      (a, b) => statusRank(a.status) - statusRank(b.status),
    );
    const x =
      activeCols.length === 1
        ? w / 2
        : 90 + (ci / (activeCols.length - 1)) * (w - 180);
    const hs = list.map((d) => measuredHeight(d, measure));
    const gap = 20;
    if (list.length === 1) {
      const y = Math.min(
        Math.max(h / 2, HEADER_CLEAR_Y + hs[0] / 2),
        h - bottomPad - hs[0] / 2,
      );
      pos.set(list[0].id, { x, y });
      return;
    }
    // Stack by true heights with the first body kept clear of the
    // column headers; compress evenly only if the stack overflows.
    const firstCenter = Math.max(80, HEADER_CLEAR_Y + hs[0] / 2);
    let centers: number[] = [];
    let y = firstCenter;
    list.forEach((_, ri) => {
      centers.push(y);
      y += hs[ri] / 2 + gap + (hs[ri + 1] ?? 0) / 2;
    });
    const lastBottom = centers[centers.length - 1] + hs[hs.length - 1] / 2;
    if (lastBottom > h - bottomPad) {
      const lastCenter = Math.max(
        firstCenter,
        h - bottomPad - hs[hs.length - 1] / 2,
      );
      centers = list.map(
        (_, ri) =>
          firstCenter + (ri / (list.length - 1)) * (lastCenter - firstCenter),
      );
    }
    list.forEach((d, ri) => pos.set(d.id, { x, y: centers[ri] }));
  });
  return pos;
}

/** 8. Label-propagation community detection (multilevel, collapsed view). */
export function detectCommunities(
  devices: Device[],
  connections: Connection[],
): Map<number, string> {
  const adj = buildAdjacency(devices, connections);
  const label = new Map<number, number>();
  devices.forEach((d, i) => label.set(d.id, i));
  for (let iter = 0; iter < 8; iter++) {
    let changed = false;
    for (const d of devices) {
      const counts = new Map<number, number>();
      for (const nb of adj.get(d.id) ?? []) {
        const l = label.get(nb)!;
        counts.set(l, (counts.get(l) ?? 0) + 1);
      }
      if (counts.size === 0) continue;
      let best = label.get(d.id)!;
      let bestCount = -1;
      for (const [l, c] of counts) {
        if (c > bestCount || (c === bestCount && l < best)) {
          best = l;
          bestCount = c;
        }
      }
      if (best !== label.get(d.id)) {
        label.set(d.id, best);
        changed = true;
      }
    }
    if (!changed) break;
  }
  // Normalize to dense c0, c1, … ids ordered by size.
  const buckets = new Map<number, number[]>();
  for (const [id, l] of label) {
    if (!buckets.has(l)) buckets.set(l, []);
    buckets.get(l)!.push(id);
  }
  const sorted = [...buckets.values()].sort((a, b) => b.length - a.length);
  const out = new Map<number, string>();
  sorted.forEach((members, i) => {
    for (const id of members) out.set(id, `c${i}`);
  });
  return out;
}

/** 8. Community layout: supernodes in a row, members gridded when expanded. */
export function computeCommunityLayout(
  devices: Device[],
  connections: Connection[],
  expanded: Set<string>,
  w = VIEW_W,
  h = VIEW_H,
): LayoutResult {
  const communityOf = detectCommunities(devices, connections);
  const buckets = new Map<string, Device[]>();
  for (const d of devices) {
    const c = communityOf.get(d.id) ?? "c0";
    if (!buckets.has(c)) buckets.set(c, []);
    buckets.get(c)!.push(d);
  }
  const ids = [...buckets.keys()].sort();
  const positions = new Map<number, XY>();
  const groups: GroupBox[] = [];
  if (ids.length <= 1) {
    // Single community → fall back to force placement, still boxed.
    const fp = computeForcePositions(devices, connections, w, h);
    const only = ids[0] ?? "c0";
    groups.push({
      id: only,
      label: `Cluster 1 · ${devices.length}`,
      x: 24,
      y: 48,
      w: w - 48,
      h: h - 72,
      memberIds: devices.map((d) => d.id),
    });
    return { positions: fp, groups, communityOf };
  }
  // Collapsed supernodes share one row; expanded ones get a taller box.
  const gap = 16;
  const boxW = (w - gap * (ids.length + 1)) / ids.length;
  ids.forEach((cid, i) => {
    const list = buckets.get(cid)!;
    const isOpen = expanded.has(cid);
    const bx = gap + i * (boxW + gap);
    const by = 48 + gap;
    const bh = h - 48 - gap * 2;
    groups.push({
      id: cid,
      label: `Cluster ${i + 1} · ${list.length}`,
      x: bx,
      y: by,
      w: boxW,
      h: bh,
      memberIds: list.map((d) => d.id),
    });
    if (isOpen) {
      const perRow = Math.max(1, Math.ceil(Math.sqrt(list.length)));
      list.forEach((d, k) => {
        const r = Math.floor(k / perRow);
        const c = k % perRow;
        const inRow = Math.min(perRow, list.length - r * perRow);
        const cellW = (boxW - 20) / Math.max(inRow, 1);
        const rowsNeeded = Math.ceil(list.length / perRow);
        const cellH = (bh - 46) / Math.max(rowsNeeded, 1);
        positions.set(d.id, {
          x: bx + 10 + cellW * (c + 0.5),
          y: by + 32 + cellH * (r + 0.5),
        });
      });
    } else {
      // Collapsed: members share the supernode centroid.
      for (const d of list)
        positions.set(d.id, { x: bx + boxW / 2, y: by + bh / 2 });
    }
  });
  return { positions, groups, communityOf };
}

// ---------------------------------------------------------------------------
// Edge helpers
// ---------------------------------------------------------------------------

/**
 * Outward offset of edge endpoints from node-body borders. Zero: lines
 * begin (and end) exactly touching the node bodies instead of floating
 * with a gap. Arrowhead tips overshoot the vertex by one marker unit
 * (refX 8 of a 9-wide viewport); the face allocator re-projects headed
 * ends onto a contour one tip-overhang outside the outline keep-out
 * margin (see NODE_HEAD_MARGIN), so heads read as touching the border
 * while every head pixel stays clear of the node and its outline.
 */
export const BORDER_GAP = 0;

/**
 * Corner radius of the rendered node bodies (the renderer's rect
 * `rx`). The contour helpers must model the SAME rounding: an anchor
 * computed on the sharp-corner outline near a corner sits in the wedge
 * outside the rounded arc — up to (√2−1)·r ≈ 3.3 units off the visible
 * border — and the line visibly fails to touch its node.
 */
export const NODE_CORNER_RADIUS = 8;

/**
 * Distance along the ray (unit direction ux, uy) from the point
 * (ox, oy) — relative to the rect center, inside the body — to the
 * ROUNDED border, plus an outward `gap`. Rays exiting through a face's
 * flat span use the slab distance (identical to the sharp rect); rays
 * into a corner zone intersect the corner circle of radius `corner`,
 * so anchors land on the rendered (rounded) border. The default origin
 * (0, 0) is the rect center.
 */
export function roundedRectRayDistance(
  hw: number,
  hh: number,
  ux: number,
  uy: number,
  gap = 0,
  corner = NODE_CORNER_RADIUS,
  ox = 0,
  oy = 0,
): number {
  const c = Math.min(corner, hw, hh);
  // Slab exits from the inside point (ox, oy).
  const slabX = ux > 1e-9 ? (hw - ox) / ux : ux < -1e-9 ? (-hw - ox) / ux : Number.POSITIVE_INFINITY;
  const slabY = uy > 1e-9 ? (hh - oy) / uy : uy < -1e-9 ? (-hh - oy) / uy : Number.POSITIVE_INFINITY;
  const tSharp = Math.min(slabX, slabY);
  // Exit point on the sharp rect; when it lies within the flat span of
  // the face it exits through, rounding changes nothing there.
  const ex = ox + ux * tSharp;
  const ey = oy + uy * tSharp;
  if (slabX <= slabY ? Math.abs(ey) <= hh - c + 1e-9 : Math.abs(ex) <= hw - c + 1e-9) {
    return Math.max(0, tSharp) + gap;
  }
  // Corner zone: intersect the ray with the corner circle (radius c,
  // centered at the corner inset) and take the far root — the ray
  // enters the circle through its interior side and leaves through
  // the arc, which is the body's border.
  const ccx = Math.sign(ux || ox) * (hw - c);
  const ccy = Math.sign(uy || oy) * (hh - c);
  const px = ox - ccx;
  const py = oy - ccy;
  const bq = ux * px + uy * py;
  const disc = bq * bq - (px * px + py * py - c * c);
  if (disc <= 0) return Math.max(0, tSharp) + gap;
  return Math.max(0, -bq + Math.sqrt(disc)) + gap;
}

/**
 * Perimeter of the rounded-rect contour (the true border length edge
 * feet live on).
 */
export function contourPerimeter(hw: number, hh: number, corner = NODE_CORNER_RADIUS): number {
  const c = Math.min(corner, hw, hh);
  return 4 * (hw - c) + 4 * (hh - c) + 2 * Math.PI * c;
}

/**
 * Contour arc-length coordinate of a border point: s ∈ [0, P), running
 * clockwise (screen sense: top face L→R, then down the right side),
 * s = 0 at the top face's left end. Points off the contour (natural
 * trims at other radii, test fixtures) are projected radially first.
 * The dual of `contourSToXY`.
 */
export function contourXYToS(
  px: number,
  py: number,
  hw: number,
  hh: number,
  corner = NODE_CORNER_RADIUS,
): number {
  const c = Math.min(corner, hw, hh);
  // Project off-contour inputs onto the border along their ray, so the
  // face/arc classification below sees a point on the rounded contour.
  const rad = Math.hypot(px, py);
  if (rad > 1e-9) {
    const dx = Math.abs(px) - (hw - c);
    const dy = Math.abs(py) - (hh - c);
    const sdf =
      Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) +
      Math.min(Math.max(dx, dy), 0) -
      c;
    if (Math.abs(sdf) > 0.5) {
      const t = roundedRectRayDistance(hw, hh, px / rad, py / rad);
      px = (px / rad) * t;
      py = (py / rad) * t;
    }
  }
  const flatW = hw - c;
  const flatH = hh - c;
  const Ltop = 2 * flatW;
  const A = (Math.PI / 2) * c;
  const Lside = 2 * flatH;
  const ax = Math.abs(px);
  const ay = Math.abs(py);
  if (ay <= flatH + 1e-9 && ax <= hw) {
    // left or right face (the vertical flats)
    if (px >= 0) return Ltop + A + (py + flatH);
    return Ltop + A + Lside + A + Ltop + A + (flatH - py);
  }
  if (ay >= flatH && ax <= flatW + 1e-9) {
    // top or bottom face (the horizontal flats)
    if (py < 0) return px + flatW;
    return Ltop + A + Lside + A + (flatW - px);
  }
  // corner arcs: angle from the corner's circle center
  const ccx = Math.sign(px) * flatW;
  const ccy = Math.sign(py) * flatH;
  const phi = Math.atan2(py - ccy, px - ccx); // −π..π
  if (px > 0 && py < 0) return Ltop + c * (phi + Math.PI / 2);
  if (px > 0 && py > 0) return Ltop + A + Lside + c * phi;
  if (px < 0 && py > 0) return Ltop + A + Lside + A + Ltop + c * (phi - Math.PI / 2);
  // top-left: φ ∈ [−π, −π/2] → normalize to [π, 3π/2]
  const phiN = phi < -Math.PI / 2 ? phi + 2 * Math.PI : phi;
  return Ltop + A + Lside + A + Ltop + A + Lside + c * (phiN - Math.PI);
}

/**
 * Border point at contour arc-length `s` (the dual of
 * `contourXYToS`), centered coordinates.
 */
export function contourSToXY(
  s: number,
  hw: number,
  hh: number,
  corner = NODE_CORNER_RADIUS,
): { x: number; y: number } {
  const c = Math.min(corner, hw, hh);
  const flatW = hw - c;
  const flatH = hh - c;
  const P = contourPerimeter(hw, hh, c);
  let t = s % P;
  if (t < 0) t += P;
  const Ltop = 2 * flatW;
  const A = (Math.PI / 2) * c;
  const Lside = 2 * flatH;
  if (t < Ltop) return { x: -flatW + t, y: -hh };
  t -= Ltop;
  if (t < A) {
    const phi = -Math.PI / 2 + t / c;
    return { x: flatW + Math.cos(phi) * c, y: -flatH + Math.sin(phi) * c };
  }
  t -= A;
  if (t < Lside) return { x: hw, y: -flatH + t };
  t -= Lside;
  if (t < A) {
    const phi = t / c;
    return { x: flatW + Math.cos(phi) * c, y: flatH + Math.sin(phi) * c };
  }
  t -= A;
  if (t < Ltop) return { x: flatW - t, y: hh };
  t -= Ltop;
  if (t < A) {
    const phi = Math.PI / 2 + t / c;
    return { x: -flatW + Math.cos(phi) * c, y: flatH + Math.sin(phi) * c };
  }
  t -= A;
  if (t < Lside) return { x: -hw, y: flatH - t };
  t -= Lside;
  if (t < A) {
    const phi = Math.PI + t / c;
    return { x: -flatW + Math.cos(phi) * c, y: -flatH + Math.sin(phi) * c };
  }
  // numerical residue
  return { x: -flatW, y: -hh };
}

/**
 * Shorten a center-to-center edge so it starts/ends at the node-body
 * borders (plus BORDER_GAP) instead of diving underneath the opaque
 * bodies — on the rounded border the renderer draws, so corner-adjacent
 * exits still touch. `c1x…c2y` optionally give the nodes' TRUE centers
 * when (x1,y1)/(x2,y2) are lane-shifted off them: the exit is then
 * solved for the shifted ray rather than the center ray. Overlapping
 * bodies (e.g. mid-drag) collapse to a point at the midpoint rather
 * than inverting.
 */
export function trimLineToNodes(
  x1: number,
  y1: number,
  w1: number,
  h1: number,
  x2: number,
  y2: number,
  w2: number,
  h2: number,
  gap = BORDER_GAP,
  c1x = x1,
  c1y = y1,
  c2x = x2,
  c2y = y2,
): { x1: number; y1: number; x2: number; y2: number } {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy);
  if (!(len > 0)) return { x1, y1, x2, y2 };
  const ux = dx / len;
  const uy = dy / len;
  const t1 = roundedRectRayDistance(
    w1 / 2, h1 / 2, ux, uy, gap, NODE_CORNER_RADIUS,
    x1 - c1x, y1 - c1y,
  );
  const t2 = roundedRectRayDistance(
    w2 / 2, h2 / 2, -ux, -uy, gap, NODE_CORNER_RADIUS,
    x2 - c2x, y2 - c2y,
  );
  if (t1 + t2 >= len) {
    const mx = (x1 + x2) / 2;
    const my = (y1 + y2) / 2;
    return { x1: mx, y1: my, x2: mx, y2: my };
  }
  return {
    x1: x1 + ux * t1,
    y1: y1 + uy * t1,
    x2: x2 - ux * t2,
    y2: y2 - uy * t2,
  };
}

/** Manhattan (orthogonal) path between two points. */
export function orthogonalPath(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): string {
  if (Math.abs(x2 - x1) < 4) return `M ${x1} ${y1} L ${x2} ${y2}`;
  if (Math.abs(y2 - y1) < 4) return `M ${x1} ${y1} L ${x2} ${y2}`;
  const mx = (x1 + x2) / 2;
  return `M ${x1} ${y1} L ${mx} ${y1} L ${mx} ${y2} L ${x2} ${y2}`;
}

/** Bundled curve: quadratic control pulled toward canvas center. */
export function bundledPath(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  cx = VIEW_W / 2,
  cy = VIEW_H / 2,
  beta = 0.85,
): string {
  const mx = (x1 + x2) / 2;
  const my = (y1 + y2) / 2;
  const qx = mx * (1 - beta) + cx * beta;
  const qy = my * (1 - beta) + cy * beta;
  return `M ${x1} ${y1} Q ${qx} ${qy} ${x2} ${y2}`;
}

export interface AggregatedEdge {
  key: string;
  fromGroup: string;
  toGroup: string;
  count: number;
  /** Centroid-to-centroid endpoints for rendering. */
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/**
 * Edge aggregation (§2C): collapse inter-group connections into a single
 * representative edge labeled with the relationship count.
 */
export function aggregateEdges(
  connections: Connection[],
  groupOf: (deviceId: number) => string,
  centroidOf: (group: string) => XY,
): AggregatedEdge[] {
  const counts = new Map<string, { from: string; to: string; n: number }>();
  for (const c of connections) {
    const g1 = groupOf(c.fromDeviceId);
    const g2 = groupOf(c.toDeviceId);
    if (g1 === g2) continue; // intra-group edges stay individual
    const [a, b] = g1 < g2 ? [g1, g2] : [g2, g1];
    const key = `${a}→${b}`;
    const prev = counts.get(key);
    if (prev) prev.n += 1;
    else counts.set(key, { from: a, to: b, n: 1 });
  }
  return [...counts.entries()].map(([key, e]) => {
    const p1 = centroidOf(e.from);
    const p2 = centroidOf(e.to);
    return {
      key,
      fromGroup: e.from,
      toGroup: e.to,
      count: e.n,
      x1: p1.x,
      y1: p1.y,
      x2: p2.x,
      y2: p2.y,
    };
  });
}

/** Dispatch helper used by the renderer. `previous` (the last solve's
 *  positions, when one exists) is consumed by the force layout so
 *  topology changes relax incrementally instead of reshuffling. */
export function computeLayout(
  mode: LayoutMode,
  devices: Device[],
  connections: Connection[],
  expandedCommunities: Set<string>,
  w = VIEW_W,
  h = VIEW_H,
  // Worst-case body sizes (name + IP) so toggling semantic zoom detail
  // never shifts the layout itself.
  measure?: NodeMeasurer,
  previous?: Map<number, XY>,
): LayoutResult {
  switch (mode) {
    case "hierarchical":
    case "orthogonal":
      return {
        positions: computeLayeredPositions(devices, connections, w, h, measure),
      };
    case "radial":
    case "bundled":
      // Bundling uses a circular scaffold; curves do the visual work.
      return { positions: computeRadialPositions(devices, connections, w, h) };
    case "compound":
      return computeCompoundLayout(devices, connections, w, h);
    case "constraint":
      return {
        positions: computeConstraintPositions(devices, connections, w, h, measure),
      };
    case "community":
      return computeCommunityLayout(
        devices,
        connections,
        expandedCommunities,
        w,
        h,
      );
    case "force":
      return {
        positions: computeForcePositions(
          devices,
          connections,
          w,
          h,
          measure,
          previous,
        ),
      };
    case "matrix":
      return { positions: centerFallback(devices, w, h) };
  }
}

// ---------------------------------------------------------------------------
// Label deconfliction — guarantees legible text in every visualization.
//
// Rule: no label may overlap another label or any node disc. Labels are
// placed greedily in priority order; each tries the slots
// below → above → right → left and takes the first slot whose box clears
// every node disc and every already-placed label. A label with no free
// slot is hidden (the node keeps a <title> tooltip + click modal, so no
// information is lost — hidden beats overlapped). Non-default slots get
// a thin leader line from the node edge to the label anchor.
// ---------------------------------------------------------------------------

export const LABEL_FONT_SIZE = 12;
const LABEL_GAP = 9;
const LABEL_PAD = 3;

export interface LabelSpec {
  key: string;
  /** Node-disc center the label belongs to. */
  x: number;
  y: number;
  /** Node-disc radius. */
  r: number;
  text: string;
  /** Higher wins when labels compete for space. */
  priority: number;
}

export interface PlacedLabel {
  key: string;
  /** Baseline anchor point for the SVG <text>. */
  x: number;
  y: number;
  anchor: "middle" | "start" | "end";
  visible: boolean;
  /** True when the label is not in its default below-node slot. */
  leader: boolean;
  /** Point on the node-disc edge where a leader line starts. */
  edgeX: number;
  edgeY: number;
  /** Estimated label box (viewBox units), for sub-label stacking. */
  boxX: number;
  boxY: number;
  boxW: number;
  boxH: number;
}

export interface ObstacleDisc {
  x: number;
  y: number;
  r: number;
}

export interface ObstacleRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Conservative width estimate for a single-line SVG label. */
export function estimateTextWidth(text: string, fontSize = LABEL_FONT_SIZE): number {
  return text.length * fontSize * 0.6;
}

export function labelBoxHeight(fontSize = LABEL_FONT_SIZE): number {
  return fontSize * 1.35;
}

function rectsOverlap(
  a: ObstacleRect,
  b: ObstacleRect,
  pad = 0,
): boolean {
  return (
    a.x - pad < b.x + b.w + pad &&
    a.x + a.w + pad > b.x - pad &&
    a.y - pad < b.y + b.h + pad &&
    a.y + a.h + pad > b.y - pad
  );
}

function rectHitsDisc(
  rect: ObstacleRect,
  disc: ObstacleDisc,
  pad = 0,
): boolean {
  const cx = Math.max(rect.x, Math.min(disc.x, rect.x + rect.w));
  const cy = Math.max(rect.y, Math.min(disc.y, rect.y + rect.h));
  const dx = disc.x - cx;
  const dy = disc.y - cy;
  return dx * dx + dy * dy < (disc.r + pad) * (disc.r + pad);
}

/** True when a box clears every fixed rect and node disc. */
export function boxIsFree(
  box: ObstacleRect,
  rects: ObstacleRect[],
  discs: ObstacleDisc[],
  pad = 3,
): boolean {
  if (rects.some((t) => rectsOverlap(box, t, pad))) return false;
  if (discs.some((d) => rectHitsDisc(box, d, pad))) return false;
  return true;
}

export function placeLabels(
  specs: LabelSpec[],
  discs: ObstacleDisc[],
  fixedRects: ObstacleRect[] = [],
  fontSize = LABEL_FONT_SIZE,
): Map<string, PlacedLabel> {
  const out = new Map<string, PlacedLabel>();
  const taken: ObstacleRect[] = [...fixedRects];
  const ordered = [...specs].sort((a, b) => b.priority - a.priority);
  const h = labelBoxHeight(fontSize);

  for (const spec of ordered) {
    const w = estimateTextWidth(spec.text, fontSize);
    const r = spec.r;
    // Candidate slots: [anchor, baselineX(), baselineY(), boxX(), boxY()].
    const slots: Array<{
      anchor: "middle" | "start" | "end";
      leader: boolean;
      tx: number;
      ty: number;
      bx: number;
      by: number;
    }> = [
      {
        anchor: "middle",
        leader: false,
        tx: spec.x,
        ty: spec.y + r + LABEL_GAP + h * 0.82,
        bx: spec.x - w / 2,
        by: spec.y + r + LABEL_GAP,
      },
      {
        anchor: "middle",
        leader: true,
        tx: spec.x,
        ty: spec.y - r - LABEL_GAP,
        bx: spec.x - w / 2,
        by: spec.y - r - LABEL_GAP - h,
      },
      {
        anchor: "start",
        leader: true,
        tx: spec.x + r + LABEL_GAP,
        ty: spec.y + fontSize * 0.35,
        bx: spec.x + r + LABEL_GAP,
        by: spec.y - h / 2,
      },
      {
        anchor: "end",
        leader: true,
        tx: spec.x - r - LABEL_GAP,
        ty: spec.y + fontSize * 0.35,
        bx: spec.x - r - LABEL_GAP - w,
        by: spec.y - h / 2,
      },
    ];

    let placed: PlacedLabel | null = null;
    for (const s of slots) {
      const box: ObstacleRect = { x: s.bx, y: s.by, w, h };
      if (taken.some((t) => rectsOverlap(box, t, LABEL_PAD))) continue;
      if (discs.some((d) => rectHitsDisc(box, d, LABEL_PAD))) continue;
      // Leader line must start on this label's own disc edge.
      const dx = s.tx - spec.x;
      const dy = s.ty - spec.y;
      const len = Math.hypot(dx, dy) || 1;
      placed = {
        key: spec.key,
        x: s.tx,
        y: s.ty,
        anchor: s.anchor,
        visible: true,
        leader: s.leader,
        edgeX: spec.x + (dx / len) * r,
        edgeY: spec.y + (dy / len) * r,
        boxX: box.x,
        boxY: box.y,
        boxW: box.w,
        boxH: box.h,
      };
      taken.push(box);
      break;
    }
    out.set(
      spec.key,
      placed ?? {
        key: spec.key,
        x: spec.x,
        y: spec.y + r + LABEL_GAP,
        anchor: "middle",
        visible: false,
        leader: false,
        edgeX: spec.x,
        edgeY: spec.y,
        boxX: 0,
        boxY: 0,
        boxW: 0,
        boxH: 0,
      },
    );
  }
  return out;
}

/**
 * Place an edge-count badge pill near a line midpoint: spiral outward
 * over a grid until the pill clears every node disc and rect. Returns
 * placed=false when no free slot exists within range — the caller then
 * renders the line alone (its <title> keeps the count one hover away)
 * because a hidden badge beats an overlapping one.
 */
export function nudgeBadgeCenter(
  cx: number,
  cy: number,
  pillW: number,
  pillH: number,
  discs: ObstacleDisc[] = [],
  rects: ObstacleRect[] = [],
): { x: number; y: number; placed: boolean } {
  const rectAt = (x: number, y: number): ObstacleRect => ({
    x: x - pillW / 2,
    y: y - pillH / 2,
    w: pillW,
    h: pillH,
  });
  const free = (x: number, y: number): boolean => {
    const r = rectAt(x, y);
    if (discs.some((d) => rectHitsDisc(r, d, 4))) return false;
    if (rects.some((q) => rectsOverlap(r, q, 4))) return false;
    return true;
  };
  if (free(cx, cy)) return { x: cx, y: cy, placed: true };
  for (const rad of [18, 36, 54, 72, 90, 110]) {
    for (let k = 0; k < 8; k++) {
      const a = (k / 8) * 2 * Math.PI;
      const x = cx + Math.cos(a) * rad;
      const y = cy + Math.sin(a) * rad;
      if (free(x, y)) return { x, y, placed: true };
    }
  }
  return { x: cx, y: cy, placed: false };
}

// ---------------------------------------------------------------------------
// Node labels: short wrapped names rendered *inside* rounded-rectangle
// nodes (no separate caption text, so captions can never collide).
// ---------------------------------------------------------------------------

export const NODE_NAME_FONT_SIZE = 11;
export const NODE_IP_FONT_SIZE = 9;
export const NODE_NAME_LINE_H = 14;
export const NODE_IP_LINE_H = 13;
const NODE_PAD_X = 10;
const NODE_PAD_TOP = 7;
const NODE_PAD_BOTTOM = 7;

/** Lines longer than this many characters may stand alone; shorter
 *  fragments are glued to a neighbor (see wrapNodeName). */
const MIN_WRAP_LINE_LEN = 5;

/**
 * Strip the redundant tailnet domain: Tailscale names are always
 * `<host>.<tailnet…>`, so everything from the first dot on is the
 * tailnet, not the device.
 */
export function shortNodeName(name: string): string {
  const dot = name.indexOf(".");
  return dot === -1 ? name : name.slice(0, dot);
}

/**
 * Wrap a short name into lines: break after each hyphen and before
 * each upper-case letter that follows a lower-case letter or digit
 * (camelCase boundary). Acronym runs (e.g. "VMHost") stay intact.
 *
 * Readability guard: a break is skipped whenever it would leave a
 * line of five or fewer characters — stubby fragments (e.g. "east"
 * in "talos-east", "max" in "iphone-12-pro-max") stay glued to a
 * neighbor instead of dangling on their own line.
 */
export function wrapNodeName(name: string): string[] {
  const short = shortNodeName(name);
  // 1) Split into atomic fragments at every break opportunity.
  const frags: string[] = [];
  let frag = "";
  for (let i = 0; i < short.length; i++) {
    const ch = short[i];
    frag += ch;
    const next = short[i + 1];
    if (ch === "-") {
      frags.push(frag);
      frag = "";
    } else if (
      next !== undefined &&
      /[a-z0-9]/.test(ch) &&
      /[A-Z]/.test(next)
    ) {
      frags.push(frag);
      frag = "";
    }
  }
  if (frag) frags.push(frag);
  if (frags.length === 0) return [short];
  // 2) Rejoin: only break once the accumulating line exceeds
  // MIN_WRAP_LINE_LEN, so no emitted line is stubby short.
  const lines: string[] = [];
  let line = "";
  for (let i = 0; i < frags.length; i++) {
    line += frags[i];
    if (line.length > MIN_WRAP_LINE_LEN && i < frags.length - 1) {
      lines.push(line);
      line = "";
    }
  }
  if (line) lines.push(line);
  // 3) A trailing stub (the tail fragment was short) merges backwards.
  if (lines.length > 1 && lines[lines.length - 1].length <= MIN_WRAP_LINE_LEN) {
    lines[lines.length - 2] += lines.pop()!;
  }
  return lines.length > 0 ? lines : [short];
}

export interface NodeBox {
  lines: string[];
  showIp: boolean;
  w: number;
  h: number;
}

/** One-letter membership code shown inside nodes when groups are
 *  summarized without visible containers (flat layouts). */
export function groupCodeFor(deviceType: string): string {
  if (deviceType === "server") return "S";
  if (deviceType === "desktop") return "D";
  if (deviceType === "mobile") return "M";
  return "O";
}

/** Measure the rounded-rectangle body for a node's wrapped name (+IP). */
export function measureNodeBox(
  name: string,
  ipAddress: string,
  showIp: boolean,
  tag?: string,
): NodeBox {
  const lines = wrapNodeName(name);
  // Group membership tag lives on the first line, inside the node's own
  // body, so it can never collide with other text or nodes.
  if (tag) lines[0] = `[${tag}] ${lines[0]}`;
  const all = showIp ? [...lines, ipAddress] : lines;
  const w =
    Math.max(
      ...all.map((l, i) =>
        estimateTextWidth(
          l,
          i < lines.length ? NODE_NAME_FONT_SIZE : NODE_IP_FONT_SIZE,
        ),
      ),
    ) +
    NODE_PAD_X * 2;
  const h =
    NODE_PAD_TOP +
    lines.length * NODE_NAME_LINE_H +
    (showIp ? NODE_IP_LINE_H : 0) +
    NODE_PAD_BOTTOM;
  return { lines, showIp, w, h };
}

/** Baseline y of the first text line for a node box centered at cy. */
export function nodeFirstBaseline(cy: number, box: NodeBox): number {
  const textH =
    box.lines.length * NODE_NAME_LINE_H + (box.showIp ? NODE_IP_LINE_H : 0);
  return cy - textH / 2 + NODE_NAME_FONT_SIZE * 0.85;
}

// --- ACL-permitted edge specs ----------------------------------------
// With a tailnet ACL loaded, a device pair either permits everything
// (an unrestricted rule renders as the standard gray mesh line) or only
// specific traffic (`proto|ports` specs get one colored parallel line
// per distinct spec, so e.g. tcp:2222 and tcp:2223 read as two lines).

/** Categorical colors for specific ACL specs. Chosen to avoid the
 *  already-meaningful hues: gray (mesh), blue (idle permitted),
 *  green/yellow/red (status). Colors repeat beyond 6 distinct specs in
 *  one view; the legend lists the specs in view. */
export const ACL_SPEC_PALETTE = [
  "hsl(280, 70%, 58%)", // violet
  "hsl(325, 75%, 50%)", // magenta
  "hsl(25, 95%, 48%)", // orange
  "hsl(185, 80%, 40%)", // teal
  "hsl(100, 65%, 38%)", // olive
  "hsl(230, 55%, 48%)", // navy
] as const;

/** Canonical spec identity: lowercase proto + whitespace-stripped ports. */
export function aclSpecKey(
  proto: string | undefined,
  ports: string | undefined,
): string {
  const p = (proto ?? "*").trim().toLowerCase() || "*";
  const q = (ports ?? "*").trim() || "*";
  return `${p}|${q}`;
}

/** True for an ssh[] accept rule: Tailscale-authenticated login (as a
 *  tailnet user), as opposed to a bare open port that still needs a
 *  password or key outside Tailscale's auth layer. */
export function isSshSpec(proto: string | undefined): boolean {
  return (proto ?? "").trim().toLowerCase() === "ssh";
}

export interface GroupedAclSpecs<T> {
  specs: { key: string; dirs: T[] }[];
  /** True when a non-ssh rule permits all traffic (plain gray mesh). */
  unrestricted: boolean;
}

/**
 * Group a permitted pair's distinct `proto:ports` specs for parallel
 * colored lines. SSH-auth lines are always listed, even when an
 * unrestricted grant covers the pair: being able to log in via
 * Tailscale is a distinct capability from having ports open, so it
 * keeps its own line instead of being absorbed by the gray mesh edge.
 */
export function groupAclSpecs<T extends { proto?: string; ports?: string }>(
  dirs: readonly T[],
): GroupedAclSpecs<T> {
  const sshDirs = dirs.filter((d) => isSshSpec(d.proto));
  const rest = dirs.filter((d) => !isSshSpec(d.proto));
  const unrestricted = rest.some((d) => aclSpecUnrestricted(d.proto, d.ports));
  const specs = new Map<string, T[]>();
  const addGrouped = (list: readonly T[]) => {
    for (const d of list) {
      const key = aclSpecKey(d.proto, d.ports);
      const group = specs.get(key);
      if (group) group.push(d);
      else specs.set(key, [d]);
    }
  };
  if (sshDirs.length > 0) addGrouped(sshDirs);
  if (!unrestricted) addGrouped(rest);
  return {
    specs: [...specs.entries()].map(([key, ds]) => ({ key, dirs: ds })),
    unrestricted,
  };
}

/** True for rules with no port bound on a general transport (all traffic
 *  for `*`/`tcp`/`udp`) — such pairs render as the plain gray mesh edge.
 *  App/aux-layer rules (`icmp`, `sctp`…) keep their own colored line. */
const BROAD_PROTOS = new Set(["*", "tcp", "udp"]);

export function aclSpecUnrestricted(
  proto: string | undefined,
  ports: string | undefined,
): boolean {
  const p = (proto ?? "*").trim().toLowerCase() || "*";
  return BROAD_PROTOS.has(p) && (ports ?? "*").trim() === "*";
}

/** Compact human label for a canonical spec key, e.g. "tcp 2222",
 *  "22,80", "all udp", "all traffic", "ssh". */
export function aclSpecLabel(key: string): string {
  const sep = key.indexOf("|");
  const proto = sep < 0 ? "*" : key.slice(0, sep);
  const ports = sep < 0 ? "*" : key.slice(sep + 1);
  if (ports === "*") {
    if (proto === "*") return "all traffic";
    return proto === "ssh" ? "ssh" : `all ${proto}`;
  }
  return proto === "*" ? `ports ${ports}` : `${proto} ${ports}`;
}

/** Deterministic spec-key → color/index mapping, sorted by key so the
 *  same spec always lands on the same color regardless of render order. */
export function assignAclSpecColors(specKeys: string[]): {
  colors: Map<string, string>;
  indices: Map<string, number>;
  order: string[];
} {
  const order = [...new Set(specKeys)].sort();
  const colors = new Map<string, string>();
  const indices = new Map<string, number>();
  order.forEach((key, i) => {
    colors.set(key, ACL_SPEC_PALETTE[i % ACL_SPEC_PALETTE.length]);
    indices.set(key, i % ACL_SPEC_PALETTE.length);
  });
  return { colors, indices, order };
}

/** Lateral offset for the i-th of n parallel lines drawn between the
 *  same pair (symmetric around the base line). */
export function parallelEdgeOffset(
  index: number,
  count: number,
  spacing = 3.2,
): number {
  if (count <= 1) return 0;
  return (index - (count - 1) / 2) * spacing;
}

/**
 * Lateral offsets for every line of one pair: the gray/blue
 * all-traffic line (when the pair renders one) takes slot 0 of the
 * fan and each spec takes slots 1..N, so no two lines ever sit exactly
 * on the pair axis hiding underneath each other. Without an
 * all-traffic line the specs fan among themselves as before (a lone
 * spec stays centered — there is nothing to hide under).
 */
export function pairLaneOffsets(
  specCount: number,
  includeBaseLine: boolean,
): number[] {
  if (specCount === 0) return includeBaseLine ? [0] : [];
  if (!includeBaseLine) {
    return Array.from({ length: specCount }, (_, i) =>
      parallelEdgeOffset(i, specCount),
    );
  }
  return Array.from({ length: specCount + 1 }, (_, i) =>
    parallelEdgeOffset(i, specCount + 1),
  );
}

/** Shift both endpoints of the a→b axis perpendicular by `offset` so
 *  each parallel line stays parallel to the pair's center line. */
export function shiftPairPerpendicular(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  offset: number,
): { ax: number; ay: number; bx: number; by: number } {
  const dx = bx - ax;
  const dy = by - ay;
  const len = Math.hypot(dx, dy);
  if (!(len > 0) || offset === 0) {
    return { ax, ay, bx, by };
  }
  const nx = -dy / len;
  const ny = dx / len;
  return {
    ax: ax + nx * offset,
    ay: ay + ny * offset,
    bx: bx + nx * offset,
    by: by + ny * offset,
  };
}

// ---------------------------------------------------------------------------
// Edge endpoint spreading (anti-overlap at node borders)
// ---------------------------------------------------------------------------

export interface EdgeEndInput {
  /** Node body this end attaches to; ends sharing a key are spaced together. */
  nodeKey: string;
  /** Node body center — defines the end's natural angle. */
  cx: number;
  cy: number;
  /** Node body size — the spread end is re-projected onto this border. */
  w: number;
  h: number;
  /** Natural border-trimmed attachment point (a trimLineToNodes result). */
  x: number;
  y: number;
}

/**
 * Fan edge attachment points apart around each node body so that
 * several arrowheads converging on a node — or several lines leaving
 * it — never overlap. Ends keep their natural contour order: around
 * each shared node, every end sits at its natural contour position or
 * just past its predecessor's required gap (a single forward sweep,
 * exact and deterministic), with a rigid shift only if the chain
 * overruns the contour. Spacing is measured in TRUE ARC LENGTH along
 * the rounded-rect border — the circle-model this used before tiles
 * angles, which on a wide, short body (corner radii eat perimeter)
 * leaves corner-adjacent feet squeezed to ~10 units no matter what.
 * Every end is re-projected onto the node's border plus `gap`
 * (BORDER_GAP by default: touching, not floating). When a node carries
 * more ends than the contour can separate at `minSep`, the
 * requirements scale so they exactly tile the contour (equal spacing)
 * instead of churning.
 *
 * Ends whose bodies overlap mid-drag collapse to the node center —
 * they have no meaningful position and are returned untouched, as are
 * nodes with a single end (a lone edge keeps its exact path).
 */
export function spreadEdgeEnds(
  ends: readonly EdgeEndInput[],
  minSep: number,
  gap = BORDER_GAP,
): { x: number; y: number }[] {
  const out = ends.map((e) => ({ x: e.x, y: e.y }));

  const byNode = new Map<string, number[]>();
  ends.forEach((e, i) => {
    const list = byNode.get(e.nodeKey);
    if (list) list.push(i);
    else byNode.set(e.nodeKey, [i]);
  });

  for (const indices of byNode.values()) {
    if (indices.length < 2) continue;
    const box = ends[indices[0]];
    const hw = box.w / 2;
    const hh = box.h / 2;
    const c = Math.min(NODE_CORNER_RADIUS, hw, hh);
    const P = contourPerimeter(hw, hh, c);

    interface Spaced {
      i: number;
      s: number;
    }
    const items: Spaced[] = [];
    for (const i of indices) {
      const e = ends[i];
      const dx = e.x - e.cx;
      const dy = e.y - e.cy;
      const r = Math.hypot(dx, dy);
      // Collapsed ends sit at the center (r≈0): no contour position.
      if (r < 1) continue;
      items.push({ i, s: contourXYToS(dx, dy, hw, hh, c) });
    }
    if (items.length < 2) continue;
    items.sort((a, b) => a.s - b.s);

    const n = items.length;
    // Arc requirement whose CHORD is ≥ minSep on the tightest contour
    // segment (a corner arc of radius c: chord = 2c·sin(arc/2c)).
    let req =
      minSep <= 2 * c
        ? 2 * c * Math.asin(minSep / (2 * c))
        : minSep;
    if (req * n > P) {
      // More demand than the contour holds: tile it equally (order-
      // preserving) instead of churning. Scaling `req` keeps the sweep
      // and the wrap arithmetic consistent with the tiled spacing.
      req = P / n;
    }

    // Single forward sweep: each end sits at its natural contour spot
    // or just past its predecessor's required gap, whichever is further.
    for (let k = 0; k < n - 1; k++) {
      const floor = items[k].s + req;
      if (items[k + 1].s < floor) items[k + 1].s = floor;
    }
    // If the chain overran the contour, shift it rigidly back so the
    // wrap gap meets its requirement. Gaps are shift-invariant, so
    // every internal gap stays satisfied; when the (scaled) demands
    // exactly tile the contour this yields exact equal spacing.
    const overrun = items[n - 1].s + req - items[0].s - P;
    if (overrun > 0) {
      for (const it of items) it.s -= overrun;
    }

    for (const it of items) {
      const p = contourSToXY(it.s, hw, hh, c);
      // Outward gap (BORDER_GAP = 0 in practice): push radially, which
      // is the exact outward normal on corner arcs and a close
      // approximation along the flat faces.
      const r = Math.hypot(p.x, p.y) || 1;
      out[it.i] = {
        x: box.cx + p.x + (p.x / r) * gap,
        y: box.cy + p.y + (p.y / r) * gap,
      };
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// Shared-endpoint lane discipline (anti-crossing)
// ---------------------------------------------------------------------------

/**
 * Minimal line shape the lane passes need: a stable id plus both ends.
 * End positions are border-trimmed, spread attachment points; mutating
 * x/y re-lanes the line (a permutation of points at each node, so the
 * per-node minimum-separation invariant established by spreadEdgeEnds
 * is preserved exactly).
 */
export interface LaneLineInput {
  key: string;
  start: EdgeEndInput;
  end: EdgeEndInput;
  /**
   * Optional marker info: when present, swap repairs are gated on the
   * face-placement invariant (a swap that buries a head under a node
   * body is rejected, so lane repair never trades one visual noise for
   * another).
   */
  markerStart?: string;
  markerEnd?: string;
  strokeWidth?: number;
}

/**
 * True only for a proper interior crossing: segments that merely touch
 * at (or near) an endpoint never count, so fan lines legitimately
 * sharing a node are never "resolved".
 */
export function segmentsCrossProper(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): boolean {
  const orient = (
    px: number,
    py: number,
    qx: number,
    qy: number,
    rx: number,
    ry: number,
  ): number => (qx - px) * (ry - py) - (qy - py) * (rx - px);
  const EPS = 1e-9;
  const o1 = orient(ax, ay, bx, by, cx, cy);
  const o2 = orient(ax, ay, bx, by, dx, dy);
  const o3 = orient(cx, cy, dx, dy, ax, ay);
  const o4 = orient(cx, cy, dx, dy, bx, by);
  if (
    Math.abs(o1) < EPS ||
    Math.abs(o2) < EPS ||
    Math.abs(o3) < EPS ||
    Math.abs(o4) < EPS
  ) {
    return false;
  }
  return o1 > 0 !== o2 > 0 && o3 > 0 !== o4 > 0;
}

/**
 * Give every same-pair line bundle a consistent lane order at both
 * ends.
 *
 * Per-node spreading preserves local circular order, but the two ends
 * of a straight pair are mirror images: the local order at one end is
 * the reverse of the other (and atan2's branch cut can additionally
 * strand near-horizontal pairs, which the spread then misreads as
 * already separated). Preserving both local orders crosses the bundle
 * mid-canvas and stacks the arrowheads. Instead, sort the bundle by
 * signed offset from the pair axis at one end and reassign the other
 * end's points in the same order, yielding non-crossing parallel
 * lanes. Linear offsets have no branch cut, so the result is immune
 * to the straddling that defeats the angular sweep.
 */
export function reconcilePairLanes(lines: LaneLineInput[]): void {
  const byPair = new Map<string, number[]>();
  lines.forEach((l, i) => {
    const a = l.start.nodeKey;
    const b = l.end.nodeKey;
    const key = a < b ? `${a}|${b}` : `${b}|${a}`;
    const list = byPair.get(key);
    if (list) list.push(i);
    else byPair.set(key, [i]);
  });
  for (const indices of byPair.values()) {
    if (indices.length < 2) continue;
    // X end: lexicographically smaller nodeKey, so the choice is
    // independent of each line's flow orientation (one-way edges are
    // stored flipped to face their target).
    const xKey =
      lines[indices[0]].start.nodeKey < lines[indices[0]].end.nodeKey
        ? lines[indices[0]].start.nodeKey
        : lines[indices[0]].end.nodeKey;
    const xEndOf = (l: LaneLineInput): EdgeEndInput =>
      l.start.nodeKey === xKey ? l.start : l.end;
    const yEndOf = (l: LaneLineInput): EdgeEndInput =>
      l.start.nodeKey === xKey ? l.end : l.start;
    const xc = xEndOf(lines[indices[0]]).cx;
    const yc = xEndOf(lines[indices[0]]).cy;
    const xd = yEndOf(lines[indices[0]]).cx - xc;
    const yd = yEndOf(lines[indices[0]]).cy - yc;
    const offset = (e: EdgeEndInput): number =>
      xd * (e.y - yc) - yd * (e.x - xc);
    // Lines in X-lane order; Y-end points in Y-lane order; zip them so
    // the k-th line from the axis at X is also k-th at Y. Offsets are
    // measured from raw coordinates (points carry no node fields).
    const lineOrder = [...indices].sort(
      (a, b) => offset(xEndOf(lines[a])) - offset(xEndOf(lines[b])),
    );
    const yOff = (p: { x: number; y: number }): number =>
      xd * (p.y - yc) - yd * (p.x - xc);
    const yPoints = [...indices]
      .map((i) => {
        const e = yEndOf(lines[i]);
        return { x: e.x, y: e.y };
      })
      .sort((p, q) => yOff(p) - yOff(q));
    // Snapshot for the press gate: the re-lane is a permutation of the
    // bundle's own feet (chord-safe), but pairing a head with a deep
    // anchor buries it — so a re-lane that violates the face-placement
    // invariant for any of the bundle's heads reverts entirely.
    const snapshot = indices.map((li) => {
      const e = yEndOf(lines[li]);
      return { e, x: e.x, y: e.y };
    });
    lineOrder.forEach((li, k) => {
      const yEnd = yEndOf(lines[li]);
      yEnd.x = yPoints[k].x;
      yEnd.y = yPoints[k].y;
    });
    const bodies = collectBodyBoxes(lines);
    const headBuried = (li: number): boolean => {
      const l = lines[li];
      const sw = l.strokeWidth ?? 2;
      if (
        l.markerStart !== undefined &&
        endViolates(l.start, l.end, sw, true, HEAD_ALLOW, bodies) > 0
      ) {
        return true;
      }
      return (
        l.markerEnd !== undefined &&
        endViolates(l.end, l.start, sw, true, HEAD_ALLOW, bodies) > 0
      );
    };
    if (indices.some((li) => headBuried(li))) {
      for (const s of snapshot) {
        s.e.x = s.x;
        s.e.y = s.y;
      }
    }

    // The offset metric sorts by signed perpendicular distance to the
    // center line, but that mixes along-axis position into the order
    // whenever the two feet of a lane wrap the same corner (e.g. one
    // lane anchored on the top face, its sibling on the left face,
    // both near the shared corner): the sort reads "consistent" while
    // the segments still properly cross. Verify with true crossings
    // and repair: swap the crossing pair's whole feet at one end — a
    // permutation of the node's point set, so minimum separation
    // survives — keeping the swap only when it uncrosses (and, with
    // marker info present, does not bury a head under a node body).
    const pressOkSwap = (a: LaneLineInput, b: LaneLineInput): boolean => {
      if (
        a.markerStart === undefined &&
        a.markerEnd === undefined &&
        b.markerStart === undefined &&
        b.markerEnd === undefined
      ) {
        return true;
      }
      for (const l of [a, b]) {
        const sw = l.strokeWidth ?? 2;
        if (
          (l.markerStart !== undefined &&
            endViolates(l.start, l.end, sw, true, HEAD_ALLOW, bodies) > 0) ||
          (l.markerEnd !== undefined &&
            endViolates(l.end, l.start, sw, true, HEAD_ALLOW, bodies) > 0)
        ) {
          return false;
        }
      }
      return true;
    };
    const swapFeet = (a: EdgeEndInput, b: EdgeEndInput): void => {
      const tx = a.x;
      const ty = a.y;
      a.x = b.x;
      a.y = b.y;
      b.x = tx;
      b.y = ty;
    };
    const crosses = (i: number, j: number): boolean =>
      segmentsCrossProper(
        lines[i].start.x,
        lines[i].start.y,
        lines[i].end.x,
        lines[i].end.y,
        lines[j].start.x,
        lines[j].start.y,
        lines[j].end.x,
        lines[j].end.y,
      );
    const sortedIdx = [...indices].sort(
      (a, b) => (lines[a].key < lines[b].key ? -1 : 1),
    );
    for (let a = 0; a < sortedIdx.length; a++) {
      for (let b = a + 1; b < sortedIdx.length; b++) {
        const i = sortedIdx[a];
        const j = sortedIdx[b];
        if (!crosses(i, j)) continue;
        const ya = yEndOf(lines[i]);
        const yb = yEndOf(lines[j]);
        swapFeet(ya, yb);
        if (crosses(i, j) || !pressOkSwap(lines[i], lines[j])) {
          swapFeet(ya, yb);
          const xa = xEndOf(lines[i]);
          const xb = xEndOf(lines[j]);
          swapFeet(xa, xb);
          if (crosses(i, j) || !pressOkSwap(lines[i], lines[j])) {
            swapFeet(xa, xb);
          }
        }
      }
    }
  }
}

/**
 * Resolve residual interior crossings between straight lines that
 * share exactly one endpoint node (same-pair bundles are owned by
 * reconcilePairLanes). The usual cause is head-tip relaxation walking
 * a tip past its neighbor at a crowded hub; whatever the cause, the
 * fix is the same: swap the two feet at the shared node and keep the
 * swap only if that pair stops crossing. Swaps permute the node's
 * point set, so minimum separation is preserved. Bounded fixpoint
 * loop, deterministic order — best effort, never worse.
 */
export function resolveSharedCrossings(
  lines: LaneLineInput[],
  maxPasses = 8,
): void {
  const endsOf = (l: LaneLineInput): EdgeEndInput[] => [l.start, l.end];
  const crosses = (a: LaneLineInput, b: LaneLineInput): boolean =>
    segmentsCrossProper(
      a.start.x,
      a.start.y,
      a.end.x,
      a.end.y,
      b.start.x,
      b.start.y,
      b.end.x,
      b.end.y,
    );
  // A swap trades feet between two lines: the paired anchor changes and
  // with it each line's direction, so the face-placement invariant
  // (heads visible, spans leaving their bodies) can break. Reject any
  // swap that trades a crossing for a buried head. Lines without
  // marker info (tests) skip the gate.
  const bodies = collectBodyBoxes(lines);
  const pressOk = (a: LaneLineInput, b: LaneLineInput): boolean => {
    if (a.markerStart === undefined && a.markerEnd === undefined && b.markerStart === undefined && b.markerEnd === undefined) {
      return true;
    }
    for (const l of [a, b]) {
      if (l.markerStart !== undefined) {
        if (endViolates(l.start, l.end, l.strokeWidth ?? 2, true, HEAD_ALLOW, bodies) > 0) {
          return false;
        }
      }
      if (l.markerEnd !== undefined) {
        if (endViolates(l.end, l.start, l.strokeWidth ?? 2, true, HEAD_ALLOW, bodies) > 0) {
          return false;
        }
      }
    }
    return true;
  };
  for (let pass = 0; pass < maxPasses; pass++) {
    let kept = false;
    const order = lines
      .map((_, i) => i)
      .sort((a, b) => (lines[a].key < lines[b].key ? -1 : 1));
    for (let oi = 0; oi < order.length; oi++) {
      for (let oj = oi + 1; oj < order.length; oj++) {
        const i = order[oi];
        const j = order[oj];
        const a = lines[i];
        const b = lines[j];
        const shared = endsOf(a)
          .map((e) => e.nodeKey)
          .filter((k) => endsOf(b).some((e) => e.nodeKey === k));
        // Same-pair bundles are reconciled, not swapped: re-lane them
        // by offset order instead of trading feet.
        if (shared.length !== 1) continue;
        if (!crosses(a, b)) continue;
        const s = shared[0];
        const ea = endsOf(a).find((e) => e.nodeKey === s)!;
        const eb = endsOf(b).find((e) => e.nodeKey === s)!;
        const tx = ea.x;
        const ty = ea.y;
        ea.x = eb.x;
        ea.y = eb.y;
        eb.x = tx;
        eb.y = ty;
        if (crosses(a, b) || !pressOk(a, b)) {
          // Swap did not help this pair — revert.
          eb.x = ea.x;
          eb.y = ea.y;
          ea.x = tx;
          ea.y = ty;
        } else {
          kept = true;
        }
      }
    }
    if (!kept) break;
  }
}

// ---------------------------------------------------------------------------
// Face-aware anchor placement (visible arrowheads, no diving ends)
// ---------------------------------------------------------------------------

/**
 * Outward face normal(s) at a border point of a node body, in SVG's
 * y-down coordinates (top face → (0,−1), bottom → (0,1), left →
 * (−1,0), right → (1,0)). Corner points carry both normals. Points
 * slightly off the border (float drift) resolve to the nearest face.
 */
export function rectFaceNormals(
  px: number,
  py: number,
  cx: number,
  cy: number,
  hw: number,
  hh: number,
): { nx: number; ny: number }[] {
  const EX = Math.abs(Math.abs(px - cx) - hw);
  const EY = Math.abs(Math.abs(py - cy) - hh);
  const eps = 0.5;
  const out: { nx: number; ny: number }[] = [];
  if (EX <= eps) out.push({ nx: px < cx ? -1 : 1, ny: 0 });
  if (EY <= eps) out.push({ nx: 0, ny: py < cy ? -1 : 1 });
  if (out.length > 0) return out;
  // Not exactly on a face: attribute to the nearer face by relative
  // penetration, so off-border probes still get a meaningful normal.
  const rx = (Math.abs(px - cx) - hw) / hw;
  const ry = (Math.abs(py - cy) - hh) / hh;
  return ry > rx
    ? [{ nx: 0, ny: py < cy ? -1 : 1 }]
    : [{ nx: px < cx ? -1 : 1, ny: 0 }];
}

/** Border contour point at angle `theta` plus an outward `gap` offset,
 *  on the rounded-rect border the renderer actually draws. */
export function contourFootAt(
  cx: number,
  cy: number,
  hw: number,
  hh: number,
  theta: number,
  gap = 0,
): { x: number; y: number } {
  const ux = Math.cos(theta);
  const uy = Math.sin(theta);
  const t = roundedRectRayDistance(hw, hh, ux, uy, gap);
  return { x: cx + ux * t, y: cy + uy * t };
}

/** Deepest distance any triangle vertex reaches into the rect interior
 *  (0 when the triangle is fully outside). Convexity makes vertices
 *  sufficient: the extreme of probe mass inside a convex region sits
 *  at an extreme point of the probe. */
export function trianglePenetrationDepth(
  tri: HeadTriangle,
  cx: number,
  cy: number,
  hw: number,
  hh: number,
): number {
  let deepest = 0;
  for (const [px, py] of tri) {
    const dx = px - cx;
    const dy = py - cy;
    if (Math.abs(dx) < hw && Math.abs(dy) < hh) {
      deepest = Math.max(
        deepest,
        Math.min(hw - Math.abs(dx), hh - Math.abs(dy)),
      );
    }
  }
  return deepest;
}

/**
 * Face allocation anchor-mover: walks every line end — head or bare
 * foot — to the border position that keeps its rendered geometry off
 * the node body:
 *
 *  - an end carrying an arrowhead must have its whole triangle outside
 *    the body AND its painted outline (probed with the NODE_HEAD_MARGIN
 *    inflation), so at rest every head pixel is visible — never covered
 *    by a node or its outline. Head anchors sit one tip-overhang
 *    outside the keep-out margin; the sanctioned exception is a hovered
 *    node's CSS grow, which may cover a head a bit;
 *  - a bare end must leave the body immediately (never run *under*
 *    it, which happens when a tail departs a face opposite its own
 *    travel direction);
 *  - ends stay ≥ `minSep` apart (the spread's invariant), verified
 *    with true chord distance so wrap-around-corner slides can't
 *    silently violate it.
 *
 * Only ends that currently violate are re-slotted — sorted worst-first,
 * deterministically — so valid arrangements churn not at all. Each end
 * is re-projected onto the border+`gap` contour (heads one tip-overhang
 * further out — see the contour outset below), exactly like
 * spreadEdgeEnds does, so bare ends never float off their node.
 */
export interface FaceAllocLineInput {
  /** Stable id, defines deterministic order (same as LaneLineInput). */
  key: string;
  start: EdgeEndInput;
  end: EdgeEndInput;
  /** Rendered head presence at each end (`url(#…)` id or none). */
  markerStart?: string;
  markerEnd?: string;
  strokeWidth: number;
}

interface FaceSlot {
  lineI: number;
  side: "s" | "e";
  ei: EdgeEndInput;
  other: EdgeEndInput;
  /** This end carries an arrowhead (head probe vs bare-foot probe). */
  head: boolean;
  /** Marker units scale with strokeWidth. */
  strokeWidth: number;
}

/**
 * Node outline clearance for arrowheads. Nodes stroke their border rect
 * (2.5px at rest, 3px when focus-highlighted) with the stroke straddling
 * the path, so the painted outline reaches 1.5px OUTSIDE it. Head
 * triangles are probed against the body inflated by that outline plus a
 * 1px breathing gap, and must clear it entirely: at rest, every pixel
 * of every arrowhead stays visible — never covered by a node or its
 * outline. (The one sanctioned overlap is a hovered node's 1.1× CSS
 * grow, which may cover a nearby head a bit.)
 */
const NODE_OUTLINE_MAX_HALF = 1.5;
const HEAD_TIP_CLEARANCE = 1;
/** Keep-out margin beyond the node path that arrowheads must clear. */
export const NODE_HEAD_MARGIN = NODE_OUTLINE_MAX_HALF + HEAD_TIP_CLEARANCE;
/** Tolerated penetration into the inflated body: float noise only. */
const HEAD_ALLOW = 0.05;
/** Bare feet must leave the body outright, but a float-noise graze
 *  (dot ≥ 0.02 off the face normal) is fine. */
const FEET_PRESS_MIN = 0.02;
/** Contour scan resolution and reach for re-slotting a violated end.
 *  ±202°: the spiral may need to reach the face opposite the span's
 *  departure (a top-face tail whose span dives needs the bottom face),
 *  and violated ends are worst-first (rare extremes land long walks). */
const ALLOC_STEP = (2 * Math.PI) / 180;
const ALLOC_HALF_STEPS = 202; // ±202°: any face may be reached

/**
 * How deep this end's rendered geometry reaches into its own node body,
 * in SVG units: for a head, the deepest triangle vertex inside the
 * rect; for a bare foot, the depth of a point on the outgoing span
 * (0 when the span leaves the face rather than diving under it).
 *
 * `px, py` is the anchor and `bx, by` the line's other end. The head
 * triangle is built with the marker's own orientation convention:
 * its tip extends along (anchor − other) — the path arrival direction
 * — exactly as `orient="auto"`/`auto-start-reverse` render them. So a
 * single flip=false probe reproduces every rendered head geometry.
 */
function anchorPenetration(
  slot: FaceSlot,
  px: number,
  py: number,
  bx: number,
  by: number,
): number {
  const hw = slot.ei.w / 2;
  const hh = slot.ei.h / 2;
  if (slot.head) {
    const travelX = px - bx;
    const travelY = py - by;
    const len = Math.hypot(travelX, travelY);
    if (!(len > 0)) return 0;
    const tri = markerHeadTriangle(
      px,
      py,
      travelX / len,
      travelY / len,
      slot.strokeWidth,
      false,
    );
    // Probe against the outline-inflated body (see NODE_HEAD_MARGIN):
    // depth 0 means the whole triangle clears the node's painted
    // outline, not just its body.
    return trianglePenetrationDepth(
      tri,
      slot.ei.cx,
      slot.ei.cy,
      hw + NODE_HEAD_MARGIN,
      hh + NODE_HEAD_MARGIN,
    );
  }
  // Bare foot: probe the span just past the border. If the span leaves
  // along the face (dot of the span direction — toward the other end —
  // with the outward normal ≥ FEET_PRESS_MIN), convexity guarantees it
  // never runs under the body; otherwise it dives and the probe's
  // inside-depth is the violation measure.
  const ux = bx - px;
  const uy = by - py;
  const len = Math.hypot(ux, uy);
  if (!(len > 0)) return 0;
  const dx = ux / len;
  const dy = uy / len;
  const probeLen = Math.min(2 * slot.strokeWidth, len * 0.5);
  const qx = px + dx * probeLen;
  const qy = py + dy * probeLen;
  const normals = rectFaceNormals(px, py, slot.ei.cx, slot.ei.cy, hw, hh);
  let press = -Number.POSITIVE_INFINITY;
  for (const n of normals) {
    press = Math.max(press, n.nx * dx + n.ny * dy);
  }
  if (press >= FEET_PRESS_MIN) return 0;
  const qdx = qx - slot.ei.cx;
  const qdy = qy - slot.ei.cy;
  if (Math.abs(qdx) < hw && Math.abs(qdy) < hh) {
    // A sub-half-unit graze (the span nearly paralleling the border)
    // keeps the line's own stroke fully outside the interior and is
    // too small to see — not a dive.
    const depth = Math.min(hw - Math.abs(qdx), hh - Math.abs(qdy)) + 0.01;
    return depth <= 0.5 ? 0 : depth;
  }
  return 0;
}

/** Solver position of a slot's other end (its anchor may be in flux). */
const slotOtherPoint = (slot: FaceSlot): { x: number; y: number } => ({
  x: slot.other.x,
  y: slot.other.y,
});

/** A node body's probe geometry (for foreign-body head checks). */
interface BodyBox {
  key: string;
  cx: number;
  cy: number;
  hw: number;
  hh: number;
}

/** Unique node-body boxes across a line set (heads must avoid all of
 *  them, not just their own node: adjacent nodes sit 14 apart and a
 *  16-reaching head easily stabs into the neighbor). */
function collectBodyBoxes(
  lines: readonly { start: EdgeEndInput; end: EdgeEndInput }[],
): BodyBox[] {
  const m = new Map<string, BodyBox>();
  for (const l of lines) {
    for (const e of [l.start, l.end]) {
      if (!m.has(e.nodeKey)) {
        m.set(e.nodeKey, { key: e.nodeKey, cx: e.cx, cy: e.cy, hw: e.w / 2, hh: e.h / 2 });
      }
    }
  }
  return [...m.values()];
}

/**
 * Slot violation = probe penetration beyond the design allowance.
 * Heads must clear the outline-inflated body outright (float-noise
 * margin only — see NODE_HEAD_MARGIN); bare feet grant a small clearing
 * margin so "fine" is strictly negative (a single sign convention for
 * the allocator).
 */
function slotViolates(slot: FaceSlot, bodies?: BodyBox[]): number {
  const o = slotOtherPoint(slot);
  return endViolates(
    slot.ei,
    o,
    slot.strokeWidth,
    slot.head,
    slot.head ? HEAD_ALLOW : 0.01,
    bodies,
  );
}

/**
 * Allocate face-aware border anchors (see the interface doc above).
 * Only ends that currently violate are re-slotted — worst first,
 * deterministically — and each settles against every earlier placement
 * of its node (chord ≥ minSep against the bounded set), so valid
 * arrangements churn not at all and the fill stays overlap-free.
 * Mutates the line inputs' EdgeEndInput x/y in place.
 */
export function allocateAnchorFaces(
  lines: readonly FaceAllocLineInput[],
  minSep: number,
  gap = BORDER_GAP,
): void {
  if (lines.length === 0) return;
  const bodies = collectBodyBoxes(lines);
  const slotsByNode = new Map<string, FaceSlot[]>();
  lines.forEach((l, li) => {
    for (const side of ["s", "e"] as const) {
      const ei = side === "s" ? l.start : l.end;
      const other = side === "s" ? l.end : l.start;
      if (!(ei.w > 0 && ei.h > 0)) continue;
       const slot: FaceSlot = {
        lineI: li,
        side,
        ei,
        other,
        head: side === "s" ? l.markerStart !== undefined : l.markerEnd !== undefined,
        strokeWidth: l.strokeWidth,
      };
      const list = slotsByNode.get(ei.nodeKey);
      if (list) list.push(slot);
      else slotsByNode.set(ei.nodeKey, [slot]);
    }
  });

  const nodeKeys = [...slotsByNode.keys()].sort();
  for (const nodeKey of nodeKeys) {
    const slots = slotsByNode.get(nodeKey)!;
    const { cx, cy, w, h } = slots[0].ei;
    const hw = w / 2;
    const hh = h / 2;
    const violates = (slot: FaceSlot): number => {
      let v = slotViolates(slot, bodies);
      // Chord shortfall against the nearest sibling end: tip relaxation
      // walks can squeeze two heads past each other on a crowded face;
      // treat that shortfall as a violation the walk must clear.
      const self = { x: slot.ei.x, y: slot.ei.y };
      for (const sib of slots) {
        if (sib === slot) continue;
        const d = Math.hypot(sib.ei.x - self.x, sib.ei.y - self.y);
        if (d < minSep - 1e-6) v = Math.max(v, minSep - d);
      }
      return v;
    };
    let moved = true;
    for (let round = 0; round < 3 && moved; round++) {
      moved = false;
      const orders = slots
        .map((slot, i) => ({ slot, i, viol: violates(slot) }))
        .filter((v) => v.viol >= 0)
        .sort(
          (a, b) =>
            b.viol - a.viol ||
            a.i - b.i,
        );
      if (orders.length === 0) break;
      // Ends already in a valid position are settled backdrop: every
      // re-slot plans around them so the final set keeps minSep.
      const settled: { x: number; y: number }[] = [];
      for (let i = 0; i < slots.length; i++) {
        if (!orders.some((v) => v.i === i)) {
          settled.push({ x: slots[i].ei.x, y: slots[i].ei.y });
        }
      }
      for (const v of orders) {
        const slot = v.slot;
        // Collapsed ends (overlapping bodies) have no meaningful angle.
        if (Math.hypot(slot.ei.x - cx, slot.ei.y - cy) < 1) continue;
        const theta0 = Math.atan2(slot.ei.y - cy, slot.ei.x - cx);
        let found: { x: number; y: number } | null = null;
        for (let k = 0; k <= ALLOC_HALF_STEPS * 2 && !found; k++) {
          const mag = Math.ceil(k / 2);
          const sgn = k % 2 === 1 ? -1 : 1;
          const theta = theta0 + sgn * mag * ALLOC_STEP;
          const p = contourFootAt(
            cx,
            cy,
            hw,
            hh,
            theta,
            // Head anchors sit one tip-overhang outside the keep-out
            // margin, so the tip (reaching 1·sw back toward the node)
            // lands exactly on the clearance boundary and the whole
            // triangle clears body + outline. Bare feet stay on the
            // border contour, still touching the node.
            gap + (slot.head ? NODE_HEAD_MARGIN + slot.strokeWidth : 0),
          );
          const probe = { ...slot, ei: { ...slot.ei, x: p.x, y: p.y } };
          if (violates(probe) >= 0) continue;
          let blocked = false;
          for (const q of settled) {
            if (Math.hypot(q.x - p.x, q.y - p.y) < minSep) {
              blocked = true;
              break;
            }
          }
          if (blocked) continue;
          found = p;
        }
        if (found) {
          slot.ei.x = found.x;
          slot.ei.y = found.y;
          moved = true;
        }
        settled.push({ x: slot.ei.x, y: slot.ei.y });
      }
    }
  }
}

/**
 * Last-resort guarantee for arrowheads: a head whose triangle still
 * buries under its own node body — geometry with no valid on-border
 * slot — floats its anchor off the border along the first escape
 * direction that clears the probe. Radially outward first (a short
 * hover above a face reads best), then back along the line (an
 * inverted bundle pinned between overlapping bodies). Bounded retreat,
 * deterministic, and flips nothing that already clears. Bare tails are
 * never floated: a detached start reads as broken, so they keep their
 * anchored position even when their span grazes the body.
 */
export function floatHiddenHeads(
  lines: readonly FaceAllocLineInput[],
): void {
  const bodies = collectBodyBoxes(lines);
  for (const l of lines) {
    const ends: { ei: EdgeEndInput; other: EdgeEndInput; head: boolean }[] = [
      {
        ei: l.start,
        other: l.end,
        head: l.markerStart !== undefined,
      },
      {
        ei: l.end,
        other: l.start,
        head: l.markerEnd !== undefined,
      },
    ];
    for (const end of ends) {
      // Only arrowheads ever float: visibility of a head is absolute
      // (it must never hide behind the node), so a small gap is the
      // least-bad fallback. A bare tail, by contrast, must keep its
      // origin anchored — a detached line start reads as broken, while
      // a residual sub-stroke graze is effectively invisible.
      if (!end.head) continue;
      const sw = l.strokeWidth;
      const allow = HEAD_ALLOW;
      if (endViolates(end.ei, end.other, sw, end.head, allow, bodies) <= 0) continue;
      const rdx = end.ei.x - end.ei.cx;
      const rdy = end.ei.y - end.ei.cy;
      const r = Math.hypot(rdx, rdy);
      if (!(r >= 1)) continue; // collapsed end: nothing to escape along
      const rux = rdx / r;
      const ruy = rdy / r;
      const dx = end.ei.x - end.other.x;
      const dy = end.ei.y - end.other.y;
      const len = Math.hypot(dx, dy);
      if (!(len > 0)) continue;
      const eux = dx / len;
      const euy = dy / len;
      const cap = 1.5 * FULL_MARKER_REACH * sw;
      for (let d = 2; d <= cap; d += 2) {
        const trials = [
          { x: end.ei.x + rux * d, y: end.ei.y + ruy * d },
          { x: end.ei.x + eux * d, y: end.ei.y + euy * d },
        ];
        let committed = false;
        for (const t of trials) {
          const savedX = end.ei.x;
          const savedY = end.ei.y;
          end.ei.x = t.x;
          end.ei.y = t.y;
          if (endViolates(end.ei, end.other, sw, end.head, allow, bodies) <= 0) {
            committed = true;
            break;
          }
          end.ei.x = savedX;
          end.ei.y = savedY;
        }
        if (committed) break;
      }
    }
  }
}

/**
 * Positive when this end's rendered geometry still reaches deeper into
 * a node body than `allow` — the caller's design allowance for its own
 * body. Negative margins mean the end clears with slack, so callers
 * can test a single sign convention. When `bodies` is supplied, a head
 * must also clear every FOREIGN body entirely (an arrowhead stabbing
 * into an adjacent node is exactly the noise this engine exists to
 * prevent). Shared by the face allocation pass, the swap-repair gates,
 * and the float fallback.
 */
function endViolates(
  ei: EdgeEndInput,
  other: { x: number; y: number },
  strokeWidth: number,
  head: boolean,
  allow: number,
  bodies?: BodyBox[],
): number {
  const slot: FaceSlot = {
    lineI: -1,
    side: "e",
    ei,
    other: { ...other, nodeKey: "", cx: 0, cy: 0, w: 0, h: 0 },
    head,
    strokeWidth,
  };
  const depth = anchorPenetration(
    slot,
    ei.x,
    ei.y,
    other.x,
    other.y,
  );
  let v = depth - allow;
  if (head && bodies && bodies.length > 0) {
    const dx = ei.x - other.x;
    const dy = ei.y - other.y;
    const len = Math.hypot(dx, dy);
    if (len > 0) {
      const tri = markerHeadTriangle(ei.x, ei.y, dx / len, dy / len, strokeWidth, false);
      for (const b of bodies) {
        if (b.key === ei.nodeKey) continue;
        // Foreign nodes count with their outline inflated too: a head
        // grazing a neighbor's painted border is as hidden as one
        // grazing its own.
        const fd = trianglePenetrationDepth(
          tri,
          b.cx,
          b.cy,
          b.hw + NODE_HEAD_MARGIN,
          b.hh + NODE_HEAD_MARGIN,
        );
        if (fd > 0.05) v = Math.max(v, fd);
      }
    }
  }
  return v;
}


/**
 * Line length (in SVG units) one full arrowhead reaches back from its
 * vertex: the marker viewport is 9 wide with refX 8, and markerUnits
 * default to strokeWidth, so a head occupies 8 × strokeWidth of line.
 */
export const FULL_MARKER_REACH = 8;
/** Same for the 0.6× small variant (5.4-wide viewport, refX 4.8). */
export const SMALL_MARKER_REACH = 4.8;
/** Minimum bare line kept visible between the two heads of a
 *  double-headed line (covering both tips' past-vertex overhang plus a
 *  breathing gap): below this plain length the heads shrink instead. */
export const MARKER_END_PAD = 6;

/**
 * Small-variant marker id (`url(#arrowhead)` → `url(#arrowhead-sm)`),
 * matching the `<defs>` ids in the renderer. Idempotent: already-small
 * ids pass through unchanged, so double application can never produce
 * a dangling `…-sm-sm` reference with no def behind it.
 */
export function toSmallMarkerId(marker: string | undefined): string | undefined {
  if (marker === undefined) return undefined;
  return marker.endsWith("-sm)") ? marker : marker.replace(/\)$/, "-sm)");
}

/**
 * Keep the two arrowheads of a double-headed line from intersecting
 * when the spread line is shorter than both marker reaches (adjacent
 * nodes — no endpoint placement can stretch the line further).
 * Single-headed lines pass through untouched: a lone head can overhang
 * the source node slightly but never another arrowhead. Small-variant
 * ids are derived by suffixing `-sm` (matching the `<defs>` ids).
 */
export function fitMarkersToLength(
  len: number,
  strokeWidth: number,
  markerStart: string | undefined,
  markerEnd: string | undefined,
): { markerStart?: string; markerEnd?: string } {
  if (!markerStart || !markerEnd) return { markerStart, markerEnd };
  const toSmall = toSmallMarkerId;
  const full = FULL_MARKER_REACH * strokeWidth;
  const small = SMALL_MARKER_REACH * strokeWidth;
  if (len >= 2 * full + MARKER_END_PAD) return { markerStart, markerEnd };
  if (len >= 2 * small + MARKER_END_PAD) {
    return { markerStart: toSmall(markerStart), markerEnd: toSmall(markerEnd) };
  }
  // Even small heads would collide: keep the target head only.
  if (len >= full + MARKER_END_PAD) return { markerStart: undefined, markerEnd };
  return { markerStart: undefined, markerEnd: toSmall(markerEnd) };
}

// ---------------------------------------------------------------------------
// Cross-node head separation (tip-space relaxation)
// ---------------------------------------------------------------------------

export interface HeadLineInput {
  /** Stable id (draft key) for deterministic ordering. */
  key: string;
  /** Start node body + current endpoint. */
  start: EdgeEndInput;
  /** End node body + current endpoint. */
  end: EdgeEndInput;
  strokeWidth: number;
  hasStartHead: boolean;
  hasEndHead: boolean;
  /**
   * Head direction follows an orthogonal L-path (final segment) rather
   * than the straight center line. Mesh edges in orthogonal layout
   * render as L-paths whose heads point along the final axis-aligned
   * segment; modelling the straight-line direction instead would miss
   * their real (and miss fake) collisions.
   */
  lPathHeads?: boolean;
}

/** A head triangle: [tip, baseCornerA, baseCornerB]. */
export type HeadTriangle = [
  [number, number],
  [number, number],
  [number, number],
];

/**
 * Full-size marker head triangle for a line end. The tip sits 1 marker
 * unit past the vertex along the line; the base sits 8 units back with
 * ±3 units half-height (`flip` selects the start head, which points
 * back along the line). Marker units scale with strokeWidth.
 */
export function markerHeadTriangle(
  x: number,
  y: number,
  ux: number,
  uy: number,
  strokeWidth: number,
  flip: boolean,
  small = false,
): HeadTriangle {
  const reach = small ? SMALL_MARKER_REACH : FULL_MARKER_REACH;
  const over = small ? 0.6 : 1;
  const half = small ? 1.8 : 3;
  const sx = flip ? -ux : ux;
  const sy = flip ? -uy : uy;
  const tip: [number, number] = [
    x + sx * strokeWidth * over,
    y + sy * strokeWidth * over,
  ];
  const bx = x - sx * reach * strokeWidth;
  const by = y - sy * reach * strokeWidth;
  return [
    tip,
    [bx - sy * half * strokeWidth, by + sx * half * strokeWidth],
    [bx + sy * half * strokeWidth, by - sx * half * strokeWidth],
  ];
}

function segmentsCross(
  p1: [number, number],
  p2: [number, number],
  p3: [number, number],
  p4: [number, number],
): boolean {
  const d =
    (p2[0] - p1[0]) * (p4[1] - p3[1]) - (p2[1] - p1[1]) * (p4[0] - p3[0]);
  if (Math.abs(d) < 1e-9) return false;
  const t =
    ((p3[0] - p1[0]) * (p4[1] - p3[1]) - (p3[1] - p1[1]) * (p4[0] - p3[0])) / d;
  const u =
    ((p3[0] - p1[0]) * (p2[1] - p1[1]) - (p3[1] - p1[1]) * (p2[0] - p1[0])) / d;
  // Boundary counts: grouping is conservative (a mere kiss still fans
  // out), and exact touching is measure-zero in rendered geometry.
  return t >= -1e-9 && t <= 1 + 1e-9 && u >= -1e-9 && u <= 1 + 1e-9;
}

function pointInTriangle(
  p: [number, number],
  t: HeadTriangle,
): boolean {
  const [a, b, c] = t;
  const s1 = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
  const s2 = (c[0] - b[0]) * (p[1] - b[1]) - (c[1] - b[1]) * (p[0] - b[0]);
  const s3 = (a[0] - c[0]) * (p[1] - c[1]) - (a[1] - c[1]) * (p[0] - c[0]);
  return (
    (s1 >= 0 && s2 >= 0 && s3 >= 0) || (s1 <= 0 && s2 <= 0 && s3 <= 0)
  );
}

/** Head-triangle intersection, boundary included (see segmentsCross):
 *  separation treats even a mere kiss as a collision, which is safe. */
export function headTrianglesIntersect(
  a: HeadTriangle,
  b: HeadTriangle,
): boolean {
  for (const p of a) if (pointInTriangle(p, b)) return true;
  for (const p of b) if (pointInTriangle(p, a)) return true;
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      if (segmentsCross(a[i], a[(i + 1) % 3], b[j], b[(j + 1) % 3]))
        return true;
    }
  }
  return false;
}

/** Border step (SVG units) of one tip-relaxation push. Decays as
 *  TIP_PUSH_STEP/(1+round/6) so late rounds settle small residuals
 *  instead of overshooting them. */
const TIP_PUSH_STEP = 3;
/** Max relaxation rounds; early exit when no heads intersect. */
const TIP_RELAX_ROUNDS = 16;
/** Macro passes (fresh walk budgets per pass). */
const TIP_MACRO_PASSES = 12;
/** Max net drift from the original port (ping-ponging must not burn budget). */
const TIP_MAX_WALK = 18;
/** Max angular walk from the original port (keeps the facing side).
 *  π allows walking to any side when the natural side is too crowded
 *  for all the heads it carries; net-walk caps bound the detour. */
const TIP_MAX_BEND = Math.PI;
/** Minimum tip-distance gain for a push to be worth making. Small
 *  positive value: lateral separation of nearly parallel heads shows
 *  up only second-order in tip distance, so the bar must sit below
 *  that (~0.4 for a full step) or those moves never happen. Net-walk
 *  caps bound the total churn instead. */
const TIP_MIN_GAIN = 0.1;

/**
 * Push apart arrowheads of different lines whose (full-size) triangles
 * intersect — typically one source fanning out to adjacent targets,
 * where per-node port spreading cannot help because the colliding
 * heads sit on different node bodies.
 *
 * Each round rebuilds every head triangle from the current endpoints,
 * collects intersecting cross-line pairs in deterministic order, and
 * walks both tips apart along their node borders (re-projected onto
 * the border+gap contour, so ends stay valid without re-trimming).
 * Same-line head pairs are left alone — fitMarkersToLength owns those.
 * Up to three macro passes run back-to-back with fresh per-endpoint
 * budgets: a pass can stall on residual pairs after spending its budget
 * elsewhere, and re-running from the settled state then finishes the
 * job. Bounded, deterministic, and usually a no-op (early exit).
 */
export function separateHeadTips(
  lines: readonly HeadLineInput[],
  minSep = 14,
): { start: { x: number; y: number }; end: { x: number; y: number } }[] {
  interface Moved {
    cx: number;
    cy: number;
    hw: number;
    hh: number;
    x: number;
    y: number;
    ox: number;
    oy: number;
    theta0: number;
    nodeKey: string;
    ownKey: string;
  }
  const asMoved = (e: EdgeEndInput, ownKey: string): Moved => ({
    cx: e.cx,
    cy: e.cy,
    hw: e.w / 2,
    hh: e.h / 2,
    x: e.x,
    y: e.y,
    ox: e.x,
    oy: e.y,
    theta0: Math.atan2(e.y - e.cy, e.x - e.cx),
    nodeKey: e.nodeKey,
    ownKey,
  });
  const wrapAngle = (a: number): number => {
    while (a > Math.PI) a -= 2 * Math.PI;
    while (a < -Math.PI) a += 2 * Math.PI;
    return a;
  };

  // Walk endpoint m one step along its border away from point q.
  // The gain is measured at the re-projected border point (not the raw
  // tangent step, whose off-border component re-projection would erase):
  // only moves that truly grow the tip distance are applied. Net
  // displacement is capped so ping-ponging between two neighbours
  // cannot burn the budget, and walks stay on the facing side.
  // `pressGate` (built per moved head by the caller) rejects any
  // candidate that would bury that head under its own node body —
  // de-overlapping two heads must never trade one legibility defect
  // for another.
   const pushApart = (
    m: Moved,
    qx: number,
    qy: number,
    step: number,
    pressGate?: (px: number, py: number) => boolean,
  ): boolean => {
    const dx = m.x - m.cx;
    const dy = m.y - m.cy;
    const r = Math.hypot(dx, dy);
    if (!(r >= 1)) return false;
    const tx = -dy / r;
    const ty = dx / r;
    const away = (m.x - qx) * tx + (m.y - qy) * ty >= 0 ? 1 : -1;
    const before = Math.hypot(m.x - qx, m.y - qy);
    for (const sgn of [away, -away]) {
      const nx = m.x + tx * sgn * step;
      const ny = m.y + ty * sgn * step;
      const theta = Math.atan2(ny - m.cy, nx - m.cx);
      if (Math.abs(wrapAngle(theta - m.theta0)) > TIP_MAX_BEND) continue;
      const ux2 = Math.cos(theta);
      const uy2 = Math.sin(theta);
      const t = roundedRectRayDistance(m.hw, m.hh, ux2, uy2, BORDER_GAP);
      const px = m.cx + ux2 * t;
      const py = m.cy + uy2 * t;
      if (pressGate && !pressGate(px, py)) continue;
      // Chord discipline: a walked head must not crowd its node's
      // border below the spread's minimum (unless the move improves an
      // already-cramped sibling chord) — tip walks otherwise squeeze
      // crowded borders and the face allocator cannot undo a
      // globally-stuck crunch.
      if (siblingsAt(m.nodeKey, px, py, m.x, m.y, m.ownKey)) continue;
      if (Math.hypot(px - m.ox, py - m.oy) > TIP_MAX_WALK) continue;
      if (Math.hypot(px - qx, py - qy) - before < TIP_MIN_GAIN * (step / TIP_PUSH_STEP)) continue;
      m.x = px;
      m.y = py;
      return true;
    }
    return false;
  };

  const keyToIndex = new Map(lines.map((l, i) => [l.key, i]));
  // Current endpoint positions, carried across macro rounds.
  const cur = lines.map((l) => ({
    sx: l.start.x,
    sy: l.start.y,
    ex: l.end.x,
    ey: l.end.y,
  }));
  // True when a candidate position (px, py) would sit closer to some
  // sibling end of the same node than BOTH the spread's minimum and
  // the position's current chord — i.e. only moves that worsen an
  // already-cramped border (or create a new crunch) are blocked.
  // Inputs can arrive cramped (converging heads from earlier passes);
  // blocking every sub-minSep candidate would freeze them forever.
  const siblingsAt = (
    nodeKey: string,
    px: number,
    py: number,
    curX: number,
    curY: number,
    ownKey: string,
  ): boolean => {
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].key === ownKey) continue;
      if (lines[i].start.nodeKey === nodeKey) {
        const dNew = Math.hypot(cur[i].sx - px, cur[i].sy - py);
        if (dNew < Math.min(Math.hypot(cur[i].sx - curX, cur[i].sy - curY), minSep) - 1e-9) {
          return true;
        }
      }
      if (lines[i].end.nodeKey === nodeKey) {
        const dNew = Math.hypot(cur[i].ex - px, cur[i].ey - py);
        if (dNew < Math.min(Math.hypot(cur[i].ex - curX, cur[i].ey - curY), minSep) - 1e-9) {
          return true;
        }
      }
    }
    return false;
  };
  // Macro rounds: one relaxation pass usually converges, but a pass can
  // stall with residual pairs when early moves burn the net-walk
  // budget on pairs that a later pass resolves cheaply from the new
  // positions. Re-running from the settled state (fresh budgets) then
  // finishes the job; TIP_MACRO_PASSES passes bound the total work.
  for (let macro = 0; macro < TIP_MACRO_PASSES; macro++) {
    const starts: Moved[] = lines.map((l, i) =>
      asMoved({ ...l.start, x: cur[i].sx, y: cur[i].sy }, l.key),
    );
    const ends: Moved[] = lines.map((l, i) =>
      asMoved({ ...l.end, x: cur[i].ex, y: cur[i].ey }, l.key),
    );
    let converged = false;
    for (let round = 0; round < TIP_RELAX_ROUNDS; round++) {
      interface Head {
        key: string;
        tag: "s" | "e";
        tri: HeadTriangle;
      }
      const heads: Head[] = [];
      lines.forEach((l, i) => {
        const s = starts[i];
        const e = ends[i];
        const dx = e.x - s.x;
        const dy = e.y - s.y;
        const len = Math.hypot(dx, dy);
        if (!(len > 0)) return;
        // Orthogonal L-paths head along the final axis-aligned segment
        // (horizontal unless the path is near-straight), not the diagonal.
        let ux = dx / len;
        let uy = dy / len;
        if (l.lPathHeads && Math.abs(dx) >= 4 && Math.abs(dy) >= 4) {
          ux = Math.sign(dx);
          uy = 0;
        }
        if (l.hasStartHead)
          heads.push({
            key: l.key,
            tag: "s",
            tri: markerHeadTriangle(s.x, s.y, ux, uy, l.strokeWidth, true),
          });
        if (l.hasEndHead)
          heads.push({
            key: l.key,
            tag: "e",
            tri: markerHeadTriangle(e.x, e.y, ux, uy, l.strokeWidth, false),
          });
      });
      const pairs: [Head, Head][] = [];
      for (let i = 0; i < heads.length; i++) {
        for (let j = i + 1; j < heads.length; j++) {
          if (heads[i].key === heads[j].key) continue;
          if (headTrianglesIntersect(heads[i].tri, heads[j].tri))
            pairs.push([heads[i], heads[j]]);
        }
      }
      if (pairs.length === 0) {
        converged = true;
        break;
      }
      pairs.sort((a, b) =>
        a[0].key < b[0].key
          ? -1
          : a[0].key > b[0].key
            ? 1
            : a[1].key < b[1].key
              ? -1
              : a[1].key > b[1].key
                ? 1
                : a[0].tag < b[0].tag
                  ? -1
                  : a[0].tag > b[0].tag
                    ? 1
                    : a[1].tag < b[1].tag
                      ? -1
                      : a[1].tag > b[1].tag
                        ? 1
                        : 0,
      );
      const endOf = (h: Head): Moved => {
        const i = keyToIndex.get(h.key)!;
        return h.tag === "s" ? starts[i] : ends[i];
      };
      // Per-head press gate: a candidate position is accepted only when
      // the head triangle built there (tip along anchor − other end of
      // the same line, the markers' own orientation) stays outside the
      // head's node body AND its painted outline (the body probed with
      // the NODE_HEAD_MARGIN inflation).
      // Orthogonal L-path heads render along a final axis-aligned
      // segment that differs from this center-line geometry, so their
      // gate would be modelled wrong — leave them ungated.
      const gateFor = (
        h: Head,
      ): ((px: number, py: number) => boolean) | undefined => {
        const i = keyToIndex.get(h.key)!;
        const l = lines[i];
        if (l.lPathHeads) return undefined;
        const o = h.tag === "s" ? cur[i].ex : cur[i].sx;
        const oy = h.tag === "s" ? cur[i].ey : cur[i].sy;
        const sw = l.strokeWidth;
        return (px: number, py: number): boolean => {
          const dx = px - o;
          const dy = py - oy;
          const len = Math.hypot(dx, dy);
          if (!(len > 0)) return false;
          const tri = markerHeadTriangle(px, py, dx / len, dy / len, sw, false);
          const moved = endOf(h);
          return (
            trianglePenetrationDepth(
              tri,
              moved.cx,
              moved.cy,
              moved.hw + NODE_HEAD_MARGIN,
              moved.hh + NODE_HEAD_MARGIN,
            ) <= HEAD_ALLOW
          );
        };
      };
      const step = TIP_PUSH_STEP / (1 + round / 6);
      for (const [ha, hb] of pairs) {
        const ma = endOf(ha);
        const mb = endOf(hb);
        pushApart(ma, mb.x, mb.y, step, gateFor(ha));
        pushApart(mb, ma.x, ma.y, step, gateFor(hb));
      }  }
    // Write the macro's settled positions back; a following macro (if
    // needed) re-runs grouping and walking from here with fresh
    // per-endpoint budgets.
    for (let i = 0; i < lines.length; i++) {
      cur[i].sx = starts[i].x;
      cur[i].sy = starts[i].y;
      cur[i].ex = ends[i].x;
      cur[i].ey = ends[i].y;
    }
    if (converged) break;
  }

  return lines.map((_, i) => ({
    start: { x: cur[i].sx, y: cur[i].sy },
    end: { x: cur[i].ex, y: cur[i].ey },
  }));
}
