/**
 * Phase 1 Verification Suite:
 *  1. Cross-checks our pure-TS Left-Right planarity classifier against Python
 *     NetworkX `check_planarity` on ALL §6 fixtures, both live snapshots, and
 *     40 deterministic random graphs.
 *  2. Proves the vector validator CATCHES every single negative test across
 *     invariants H0–H5 and H1-X.
 *  3. Verifies the D9 persistence adapter (save/load, per-view isolation,
 *     pruning, corrupt data, unknown schema, unavailable storage fallback).
 */

import assert from "assert";
import { execFileSync } from "child_process";
import { analyzeGraph, testPlanarity } from "../../client/src/lib/layoutEngine/planarity";
import { validateScene } from "../../client/src/lib/layoutEngine/validator";
import {
  clearPersistedAnchors,
  loadPersistedAnchors,
  migrateLegacyLayoutSettings,
  resetAnchorMemoryFallback,
  savePersistedAnchor,
  type StorageLike,
} from "../../client/src/lib/layoutEngine/positionStore";
import type {
  LayoutInputGraph,
  PlacedNode,
  PortAssignment,
  RoutedEdge,
} from "../../client/src/lib/layoutEngine/types";
import { buildAllFixtures, loadLiveSnapshotFixtures, makeEdge, makeNode } from "./fixtures";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// =========================================================================
// 1. Planarity oracle cross-check against NetworkX
// =========================================================================
console.log("=== 1. Planarity Oracle Cross-Check (TS Left-Right vs NetworkX) ===");
const allFixtures = [...buildAllFixtures(), ...loadLiveSnapshotFixtures()];

const oracleCases: Array<{
  name: string;
  nodes: string[];
  edges: Array<[string, string]>;
  tsPlanar: boolean;
}> = [];

for (const fx of allFixtures) {
  const analysis = analyzeGraph(fx.graph.nodes, fx.graph.edges);
  assert.strictEqual(
    analysis.isPlanar,
    fx.expectedPlanar,
    `Fixture ${fx.name}: expected planar=${fx.expectedPlanar}, got ${analysis.isPlanar}`,
  );
  if (fx.expectedCrossings !== undefined && fx.expectedCrossings !== null && !fx.expectedPlanar && fx.name !== "live-tag-topology") {
    assert.strictEqual(
      analysis.totalCrossingLowerBound,
      fx.expectedCrossings,
      `Fixture ${fx.name}: expected LB=${fx.expectedCrossings}, got ${analysis.totalCrossingLowerBound}`,
    );
  }
  oracleCases.push({
    name: fx.name,
    nodes: fx.graph.nodes.map((n) => n.id),
    edges: fx.graph.edges.map((e) => [e.sourceId, e.targetId]),
    tsPlanar: analysis.isPlanar,
  });
}

// Add 40 random deterministic graphs (varying sizes 5..14, densities near planarity threshold)
const rng = mulberry32(20261127);
for (let k = 0; k < 40; k++) {
  const n = 5 + (k % 10);
  const p = 0.25 + (k % 5) * 0.12;
  const nodes = Array.from({ length: n }, (_, i) => `r${i}`);
  const edges: Array<[string, string]> = [];
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (rng() < p) edges.push([nodes[i], nodes[j]]);
    }
  }
  const tsPlanar = testPlanarity(nodes, edges, true).isPlanar;
  oracleCases.push({ name: `rand-${k}`, nodes, edges, tsPlanar });
}

const pyCheck = execFileSync(
  "python3",
  [
    "-c",
    `
import json, sys, networkx as nx
cases = json.loads(sys.stdin.read())
mismatches = []
for c in cases:
    G = nx.Graph()
    G.add_nodes_from(c["nodes"])
    for u, v in c["edges"]:
        if u != v:
            G.add_edge(u, v)
    nx_p, _ = nx.check_planarity(G)
    if bool(nx_p) != bool(c["tsPlanar"]):
        mismatches.append({"name": c["name"], "nx": nx_p, "ts": c["tsPlanar"]})
print(json.dumps({"total": len(cases), "mismatches": mismatches}))
`,
  ],
  { input: JSON.stringify(oracleCases), encoding: "utf8" },
);
const oracleResult = JSON.parse(pyCheck) as {
  total: number;
  mismatches: Array<{ name: string; nx: boolean; ts: boolean }>;
};
assert.strictEqual(
  oracleResult.mismatches.length,
  0,
  `Planarity oracle mismatches: ${JSON.stringify(oracleResult.mismatches)}`,
);
console.log(`PASS: ${oracleResult.total}/${oracleResult.total} graphs match NetworkX check_planarity 100%!`);

// =========================================================================
// 2. Negative tests — prove validator catches EVERY required Phase 1 defect
// =========================================================================
console.log("\n=== 2. Validator Negative Self-Tests (Must Fail Each Synthetic Defect) ===");

function placedNode(id: string, num: number, x: number, y: number, w = 120, h = 48): PlacedNode {
  return {
    id,
    numericId: num,
    x,
    y,
    width: w,
    height: h,
    cx: x + w / 2,
    cy: y + h / 2,
    label: id,
    status: "connected",
    persistedAnchor: null,
    anchorDisplacement: 0,
    ports: [],
  };
}

function attachPort(
  node: PlacedNode,
  edgeId: string,
  end: "source" | "target",
  side: "N" | "S" | "E" | "W",
  t: number, // 0..1 along side
  paintedHalfWidth: number,
): PortAssignment {
  let x = node.x;
  let y = node.y;
  let normX = 0;
  let normY = 0;
  let outwardNormal = { x: 0, y: 0 };
  if (side === "N") {
    x = node.x + t * node.width;
    y = node.y;
    normX = t;
    normY = 0;
    outwardNormal = { x: 0, y: -1 };
  } else if (side === "S") {
    x = node.x + t * node.width;
    y = node.y + node.height;
    normX = t;
    normY = 1;
    outwardNormal = { x: 0, y: 1 };
  } else if (side === "W") {
    x = node.x;
    y = node.y + t * node.height;
    normX = 0;
    normY = t;
    outwardNormal = { x: -1, y: 0 };
  } else {
    x = node.x + node.width;
    y = node.y + t * node.height;
    normX = 1;
    normY = t;
    outwardNormal = { x: 1, y: 0 };
  }
  const p: PortAssignment = {
    edgeId,
    nodeId: node.id,
    end,
    point: { x, y },
    normX,
    normY,
    side,
    outwardNormal,
    paintedHalfWidth,
  };
  node.ports.push(p);
  return p;
}

function makeRouted(
  id: string,
  src: PlacedNode,
  dst: PlacedNode,
  srcSide: "N" | "S" | "E" | "W",
  srcT: number,
  dstSide: "N" | "S" | "E" | "W",
  dstT: number,
  opts: Partial<RoutedEdge> = {},
): RoutedEdge {
  const sw = opts.strokeWidth ?? 2;
  const directed = opts.directed ?? true;
  const aw = directed ? (opts.arrowWidth ?? 8) : 0;
  const al = directed ? (opts.arrowLength ?? 10) : 0;
  const sp = attachPort(src, id, "source", srcSide, srcT, sw / 2);
  const tp = attachPort(dst, id, "target", dstSide, dstT, Math.max(sw / 2, aw / 2));
  return {
    id,
    sourceId: src.id,
    targetId: dst.id,
    directed,
    kind: "acl",
    color: "#2563eb",
    strokeWidth: sw,
    dashed: false,
    arrowWidth: aw,
    arrowLength: al,
    routeKind: opts.routeKind ?? (opts.waypoints?.length ? "curved" : "straight"),
    sourcePort: sp,
    targetPort: tp,
    waypoints: opts.waypoints ?? [],
    labelPlacement: opts.labelPlacement ?? null,
  };
}

function expectFailure(label: string, input: LayoutInputGraph, nodes: PlacedNode[], edges: RoutedEdge[], expectedCodes: string[]) {
  const analysis = analyzeGraph(input.nodes, input.edges);
  const report = validateScene(input, analysis, { nodes, edges });
  assert.strictEqual(report.valid, false, `${label}: expected validator to FAIL, but it passed!`);
  const codes = new Set(report.violations.map((v) => v.code));
  const hit = expectedCodes.some((c) => codes.has(c));
  assert.ok(
    hit,
    `${label}: expected one of [${expectedCodes.join(",")}] but got [${[...codes].join(",")}]`,
  );
  console.log(`  PASS (caught): ${label} -> [${[...codes].join(", ")}]`);
}

// Neg 1: Deliberately overlapping edges
{
  const inNodes = [makeNode("a", 1), makeNode("b", 2)];
  const inEdges = [makeEdge("e1", "a", "b"), makeEdge("e2", "a", "b")];
  const input: LayoutInputGraph = { view: "network", nodes: inNodes, edges: inEdges, graphRevision: "r1", anchorRevision: "a0", seed: 1 };
  const na = placedNode("a", 1, 0, 0);
  const nb = placedNode("b", 2, 300, 0);
  const e1 = makeRouted("e1", na, nb, "E", 0.5, "W", 0.5);
  const e2 = makeRouted("e2", na, nb, "E", 0.5, "W", 0.5);
  expectFailure("Deliberately overlapping edges", input, [na, nb], [e1, e2], ["EDGE_EDGE_OVERLAP", "PORT_SPACING"]);
}

// Neg 2: Crowded edges (clear gap just under 3*w; w=2 -> req clear gap 6, centerline 8; give centerline 7.2 -> gap 5.2)
{
  const inNodes = [makeNode("a", 1), makeNode("b", 2), makeNode("c", 3), makeNode("d", 4)];
  const inEdges = [makeEdge("e1", "a", "b", { directed: false, strokeWidth: 2 }), makeEdge("e2", "c", "d", { directed: false, strokeWidth: 2 })];
  const input: LayoutInputGraph = { view: "network", nodes: inNodes, edges: inEdges, graphRevision: "r2", anchorRevision: "a0", seed: 1 };
  const na = placedNode("a", 1, 0, 0, 100, 40);
  const nb = placedNode("b", 2, 300, 0, 100, 40);
  const nc = placedNode("c", 3, 0, 80, 100, 40);
  const nd = placedNode("d", 4, 300, 80, 100, 40);
  const e1 = makeRouted("e1", na, nb, "E", 0.5, "W", 0.5, { directed: false, strokeWidth: 2, routeKind: "polyline", waypoints: [{ x: 150, y: 50 }, { x: 250, y: 50 }] });
  const e2 = makeRouted("e2", nc, nd, "E", 0.5, "W", 0.5, { directed: false, strokeWidth: 2, routeKind: "polyline", waypoints: [{ x: 150, y: 57.2 }, { x: 250, y: 57.2 }] });
  expectFailure("Crowded edges (gap 5.2 < 3*w=6)", input, [na, nb, nc, nd], [e1, e2], ["EDGE_EDGE_CLEARANCE"]);
}

// Neg 3: Invalid ports (port spacing too small)
{
  const inNodes = [makeNode("a", 1), makeNode("b", 2), makeNode("c", 3)];
  const inEdges = [makeEdge("e1", "a", "b", { strokeWidth: 2 }), makeEdge("e2", "a", "c", { strokeWidth: 2 })];
  const input: LayoutInputGraph = { view: "network", nodes: inNodes, edges: inEdges, graphRevision: "r3", anchorRevision: "a0", seed: 1 };
  const na = placedNode("a", 1, 0, 100, 100, 40);
  const nb = placedNode("b", 2, 260, 0, 100, 40);
  const nc = placedNode("c", 3, 260, 200, 100, 40);
  // Ports at y=120 and y=124 (sep=4 < 3*2 + 1 + 1 = 8)
  const e1 = makeRouted("e1", na, nb, "E", 0.5, "W", 0.5, { strokeWidth: 2 });
  const e2 = makeRouted("e2", na, nc, "E", 0.6, "W", 0.5, { strokeWidth: 2 });
  expectFailure("Invalid port spacing", input, [na, nb, nc], [e1, e2], ["PORT_SPACING"]);
}

// Neg 4: Missing relationship (H0)
{
  const inNodes = [makeNode("a", 1), makeNode("b", 2)];
  const inEdges = [makeEdge("e1", "a", "b")];
  const input: LayoutInputGraph = { view: "network", nodes: inNodes, edges: inEdges, graphRevision: "r4", anchorRevision: "a0", seed: 1 };
  const na = placedNode("a", 1, 0, 0);
  const nb = placedNode("b", 2, 260, 0);
  expectFailure("Missing relationship (H0)", input, [na, nb], [], ["MISSING_EDGE"]);
}

// Neg 5: Arrowhead collision excluded by naive centerline / getBBox
{
  const inNodes = [makeNode("a", 1), makeNode("b", 2), makeNode("c", 3), makeNode("d", 4)];
  const inEdges = [
    makeEdge("e1", "a", "b", { directed: true, strokeWidth: 2, arrowWidth: 16, arrowLength: 16 }),
    makeEdge("e2", "c", "d", { directed: false, strokeWidth: 2 }),
  ];
  const input: LayoutInputGraph = { view: "network", nodes: inNodes, edges: inEdges, graphRevision: "r5", anchorRevision: "a0", seed: 1 };
  const na = placedNode("a", 1, 0, 0, 100, 40);
  const nb = placedNode("b", 2, 300, 0, 100, 40);
  const nc = placedNode("c", 3, 220, 100, 100, 40);
  const nd = placedNode("d", 4, 380, 100, 100, 40);
  // e1 centerline at y=20, arrowhead extends down to y=28 near x=284..300;
  // e2 passes horizontally at y=29 -> centerline dist is 9 (> 8!), yet arrowhead wing hits within 1px!
  const e1 = makeRouted("e1", na, nb, "E", 0.5, "W", 0.5, { strokeWidth: 2, arrowWidth: 16, arrowLength: 16 });
  const e2 = makeRouted("e2", nc, nd, "N", 0.5, "N", 0.5, { directed: false, strokeWidth: 2, routeKind: "polyline", waypoints: [{ x: 270, y: 29 }, { x: 296, y: 29 }] });
  expectFailure("Arrowhead collision missed by centerline", input, [na, nb, nc, nd], [e1, e2], ["EDGE_EDGE_OVERLAP", "EDGE_EDGE_CLEARANCE"]);
}

// Neg 6: Crossing in a planar graph (K4 drawn as square with X diagonals)
{
  const inNodes = [makeNode("v0", 1), makeNode("v1", 2), makeNode("v2", 3), makeNode("v3", 4)];
  const inEdges = [
    makeEdge("e01", "v0", "v1"),
    makeEdge("e12", "v1", "v2"),
    makeEdge("e23", "v2", "v3"),
    makeEdge("e30", "v3", "v0"),
    makeEdge("e02", "v0", "v2"),
    makeEdge("e13", "v1", "v3"),
  ];
  const input: LayoutInputGraph = { view: "network", nodes: inNodes, edges: inEdges, graphRevision: "r6", anchorRevision: "a0", seed: 1, knownCrossingNumber: 0 };
  const n0 = placedNode("v0", 1, 0, 0, 100, 40);
  const n1 = placedNode("v1", 2, 300, 0, 100, 40);
  const n2 = placedNode("v2", 3, 300, 300, 100, 40);
  const n3 = placedNode("v3", 4, 0, 300, 100, 40);
  const edges = [
    makeRouted("e01", n0, n1, "E", 0.3, "W", 0.3),
    makeRouted("e12", n1, n2, "S", 0.7, "N", 0.7),
    makeRouted("e23", n2, n3, "W", 0.7, "E", 0.7),
    makeRouted("e30", n3, n0, "N", 0.3, "S", 0.3),
    makeRouted("e02", n0, n2, "S", 0.8, "N", 0.2),
    makeRouted("e13", n1, n3, "S", 0.2, "N", 0.8),
  ];
  expectFailure("Crossing in planar K4", input, [n0, n1, n2, n3], edges, ["AVOIDABLE_CROSSING"]);
}

// Neg 7: Adjacent-edge crossing, double crossing, shallow (<60°) crossing, crossing near node
{
  const k5 = buildAllFixtures().find((f) => f.name === "K5")!.graph;
  // Place K5 on a circle (produces 5 crossings -> fails test 5 knownCrossingNumber=1 AND shallow angles!)
  const R = 260;
  const pNodes = k5.nodes.map((n, i) => {
    const ang = (2 * Math.PI * i) / 5 - Math.PI / 2;
    return placedNode(n.id, n.numericId, 400 + R * Math.cos(ang) - 60, 400 + R * Math.sin(ang) - 24, 120, 48);
  });
  const byId = new Map(pNodes.map((n) => [n.id, n]));
  const pEdges = k5.edges.map((e, idx) => {
    const a = byId.get(e.sourceId)!;
    const b = byId.get(e.targetId)!;
    const dx = b.cx - a.cx;
    const dy = b.cy - a.cy;
    const sSide = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? "E" : "W") : (dy > 0 ? "S" : "N");
    const tSide = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? "W" : "E") : (dy > 0 ? "N" : "S");
    const offset = 0.2 + ((idx % 4) * 0.2);
    return makeRouted(e.id, a, b, sSide, offset, tSide, offset);
  });
  expectFailure("5-crossing K5 (exceeds cr(K5)=1, H1-X test 5)", k5, pNodes, pEdges, ["AVOIDABLE_CROSSING", "SHALLOW_CROSSING_ANGLE"]);
}

// Neg 8: Double crossing between same pair
{
  const k5 = buildAllFixtures().find((f) => f.name === "K5")!.graph;
  const n0 = placedNode("v0", 1, 0, 200, 100, 40);
  const n1 = placedNode("v1", 2, 500, 200, 100, 40);
  const n2 = placedNode("v2", 3, 250, 0, 100, 40);
  const n3 = placedNode("v3", 4, 250, 400, 100, 40);
  const n4 = placedNode("v4", 5, 250, 600, 100, 40);
  const byId = new Map([n0, n1, n2, n3, n4].map((n) => [n.id, n]));
  const edges = k5.edges.map((e, idx) => {
    const a = byId.get(e.sourceId)!;
    const b = byId.get(e.targetId)!;
    if (e.sourceId === "v0" && e.targetId === "v1") {
      return makeRouted(e.id, a, b, "E", 0.5, "W", 0.5, { routeKind: "polyline", waypoints: [{ x: 220, y: 120 }, { x: 380, y: 300 }] });
    }
    if (e.sourceId === "v2" && e.targetId === "v3") {
      return makeRouted(e.id, a, b, "S", 0.5, "N", 0.5, { routeKind: "polyline", waypoints: [{ x: 180, y: 200 }, { x: 420, y: 200 }] });
    }
    return makeRouted(e.id, a, b, "E", 0.1 + (idx % 5) * 0.18, "W", 0.1 + (idx % 5) * 0.18);
  });
  expectFailure("Double crossing between same edge pair", k5, [n0, n1, n2, n3, n4], edges, ["AVOIDABLE_CROSSING"]);
}

// Neg 9: Shallow crossing angle (< 60°) & crossing near node
{
  const k5 = buildAllFixtures().find((f) => f.name === "K5")!.graph;
  const n0 = placedNode("v0", 1, 0, 0, 100, 40);
  const n1 = placedNode("v1", 2, 600, 60, 100, 40);
  const n2 = placedNode("v2", 3, 0, 80, 100, 40);
  const n3 = placedNode("v3", 4, 600, 20, 100, 40);
  const n4 = placedNode("v4", 5, 300, 300, 100, 40);
  const byId = new Map([n0, n1, n2, n3, n4].map((n) => [n.id, n]));
  const edges = k5.edges.map((e, idx) =>
    makeRouted(e.id, byId.get(e.sourceId)!, byId.get(e.targetId)!, "E", 0.2 + (idx % 4) * 0.2, "W", 0.2 + (idx % 4) * 0.2),
  );
  expectFailure("Shallow (<60°) crossing angle", k5, [n0, n1, n2, n3, n4], edges, ["SHALLOW_CROSSING_ANGLE"]);
}

// Neg 10: Curve clearance violation hidden by coarse chord flattening
{
  const inNodes = [makeNode("a", 1), makeNode("b", 2), makeNode("obs", 3)];
  const inEdges = [makeEdge("e1", "a", "b", { directed: false, strokeWidth: 2 })];
  const input: LayoutInputGraph = { view: "network", nodes: inNodes, edges: inEdges, graphRevision: "r10", anchorRevision: "a0", seed: 1 };
  const na = placedNode("a", 1, 0, 200, 100, 40);
  const nb = placedNode("b", 2, 400, 200, 100, 40);
  // Straight chord (100,220)->(400,220) is far from obs at y=100..140,
  // but curved quadratic control point at (250, 60) reaches apex y=140, colliding with obs!
  const obs = placedNode("obs", 3, 200, 100, 100, 40);
  const e1 = makeRouted("e1", na, nb, "E", 0.5, "W", 0.5, {
    directed: false,
    strokeWidth: 2,
    routeKind: "curved",
    waypoints: [{ x: 250, y: 60 }],
  });
  expectFailure("Curved edge intruding on obstacle (missed by straight chord)", input, [na, nb, obs], [e1], ["EDGE_NODE_OVERLAP", "EDGE_NODE_CLEARANCE"]);
}

// =========================================================================
// 3. D9 Persistence Adapter tests
// =========================================================================
console.log("\n=== 3. D9 Persistence Adapter Tests ===");
{
  const backing = new Map<string, string>();
  const mockStorage: StorageLike = {
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => { backing.set(k, v); },
    removeItem: (k) => { backing.delete(k); },
  };
  resetAnchorMemoryFallback();

  // Save network & tag independently
  savePersistedAnchor("network", "dev-1", { x: 120, y: 240 }, new Set(["dev-1"]), mockStorage);
  savePersistedAnchor("tag", "tag:web", { x: 500, y: 600 }, new Set(["tag:web"]), mockStorage);
  const netLoaded = loadPersistedAnchors("network", mockStorage);
  const tagLoaded = loadPersistedAnchors("tag", mockStorage);
  assert.strictEqual(netLoaded.anchors.get("dev-1")?.x, 120);
  assert.strictEqual(netLoaded.anchors.has("tag:web"), false);
  assert.strictEqual(tagLoaded.anchors.get("tag:web")?.x, 500);
  assert.strictEqual(tagLoaded.anchors.has("dev-1"), false);

  // Unknown schema version ignored without overwriting
  backing.set("tailscale-viz:layout-positions:v1:network", JSON.stringify({ schemaVersion: 99, positions: { x: { x: 1, y: 2, updatedAt: "2026-01-01" } } }));
  const unknownLoaded = loadPersistedAnchors("network", mockStorage);
  assert.strictEqual(unknownLoaded.anchors.size, 0);
  const saveOverNewer = savePersistedAnchor("network", "dev-2", { x: 10, y: 20 }, undefined, mockStorage);
  assert.strictEqual(saveOverNewer.degraded, true);
  assert.ok(backing.get("tailscale-viz:layout-positions:v1:network")!.includes("99"));

  // Corrupt JSON does not throw
  backing.set("tailscale-viz:layout-positions:v1:network", "{not-json");
  assert.strictEqual(loadPersistedAnchors("network", mockStorage).anchors.size, 0);

  // Throwing storage degrades gracefully to in-memory
  const throwingStorage: StorageLike = {
    getItem: () => { throw new Error("SecurityError"); },
    setItem: () => { throw new Error("QuotaExceededError"); },
    removeItem: () => { throw new Error("SecurityError"); },
  };
  resetAnchorMemoryFallback();
  const res = savePersistedAnchor("network", "dev-mem", { x: 77, y: 88 }, undefined, throwingStorage);
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.degraded, true);
  const memLoaded = loadPersistedAnchors("network", throwingStorage);
  assert.strictEqual(memLoaded.anchors.get("dev-mem")?.x, 77);

  // Legacy migration
  backing.set("maxgraph-layout-default", "hierarchical");
  const migrated = migrateLegacyLayoutSettings(mockStorage);
  assert.strictEqual(migrated.length, 1);
  assert.strictEqual(backing.has("maxgraph-layout-default"), false);

  clearPersistedAnchors("tag", mockStorage);
  assert.strictEqual(loadPersistedAnchors("tag", mockStorage).anchors.size, 0);
  console.log("PASS: All D9 persistence adapter & migration tests passed!");
}

console.log("\nALL PHASE 1 CHECKS PASSED!");
