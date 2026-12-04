/**
 * Complete deterministic regression fixture library (§6 of plan).
 * Every fixture has stable IDs, deterministic seed, and expected status/bounds.
 */

import fs from "fs";
import path from "path";
import type {
  ComponentStatusKind,
  LayoutInputEdge,
  LayoutInputGraph,
  LayoutInputNode,
  ViewKind,
} from "../../client/src/lib/layoutEngine/types";

export interface FixtureSpec {
  name: string;
  description: string;
  expectedStatus: ComponentStatusKind;
  expectedPlanar: boolean;
  expectedCrossings?: number | null; // exact crossing count for known graphs
  expectedMaxCrossings?: number | null;
  graph: LayoutInputGraph;
}

function hashGraph(nodes: LayoutInputNode[], edges: LayoutInputEdge[]): string {
  let h = 2166136261;
  const parts = [
    ...nodes.map((n) => `N:${n.id}`).sort(),
    ...edges.map((e) => `E:${e.id}:${e.sourceId}->${e.targetId}:${e.directed ? 1 : 0}`).sort(),
  ];
  for (const s of parts) {
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
  }
  return `rev-${(h >>> 0).toString(16).padStart(8, "0")}`;
}

export function makeNode(
  id: string,
  numericId: number,
  label = id,
  opts: Partial<LayoutInputNode> = {},
): LayoutInputNode {
  return {
    id,
    numericId,
    label,
    sublabel: opts.sublabel ?? `100.64.0.${numericId}`,
    status: opts.status ?? "connected",
    isCoordinator: opts.isCoordinator ?? false,
    selfLoopBadge: opts.selfLoopBadge ?? null,
    persistedAnchor: opts.persistedAnchor ?? null,
  };
}

export function makeEdge(
  id: string,
  sourceId: string,
  targetId: string,
  opts: Partial<LayoutInputEdge> = {},
): LayoutInputEdge {
  return {
    id,
    sourceId,
    targetId,
    directed: opts.directed ?? true,
    kind: opts.kind ?? "acl",
    label: opts.label ?? null,
    color: opts.color ?? "#2563eb",
    strokeWidth: opts.strokeWidth ?? 1.5,
    dashed: opts.dashed ?? false,
    arrowWidth: opts.directed === false ? 0 : (opts.arrowWidth ?? 8),
    arrowLength: opts.directed === false ? 0 : (opts.arrowLength ?? 10),
  };
}

function buildGraph(
  view: ViewKind,
  nodes: LayoutInputNode[],
  edges: LayoutInputEdge[],
  knownCrossingNumber: number | null = null,
): LayoutInputGraph {
  return {
    view,
    nodes,
    edges,
    graphRevision: hashGraph(nodes, edges),
    anchorRevision: "anc-00000000-0",
    seed: 42,
    knownCrossingNumber,
    bestKnownCrossings: knownCrossingNumber,
  };
}

function clique(n: number, prefix = "v"): { nodes: LayoutInputNode[]; edges: LayoutInputEdge[] } {
  const nodes = Array.from({ length: n }, (_, i) => makeNode(`${prefix}${i}`, i + 1));
  const edges: LayoutInputEdge[] = [];
  let ei = 0;
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      edges.push(makeEdge(`e-${ei++}`, `${prefix}${i}`, `${prefix}${j}`));
    }
  }
  return { nodes, edges };
}

function completeBipartite(
  a: number,
  b: number,
): { nodes: LayoutInputNode[]; edges: LayoutInputEdge[] } {
  const nodes: LayoutInputNode[] = [];
  for (let i = 0; i < a; i++) nodes.push(makeNode(`a${i}`, i + 1));
  for (let j = 0; j < b; j++) nodes.push(makeNode(`b${j}`, a + j + 1));
  const edges: LayoutInputEdge[] = [];
  let ei = 0;
  for (let i = 0; i < a; i++) {
    for (let j = 0; j < b; j++) {
      edges.push(makeEdge(`e-${ei++}`, `a${i}`, `b${j}`));
    }
  }
  return { nodes, edges };
}

function petersen(): { nodes: LayoutInputNode[]; edges: LayoutInputEdge[] } {
  const nodes: LayoutInputNode[] = [];
  for (let i = 0; i < 5; i++) nodes.push(makeNode(`o${i}`, i + 1));
  for (let i = 0; i < 5; i++) nodes.push(makeNode(`i${i}`, i + 6));
  const edges: LayoutInputEdge[] = [];
  let ei = 0;
  for (let i = 0; i < 5; i++) {
    edges.push(makeEdge(`e-${ei++}`, `o${i}`, `o${(i + 1) % 5}`));
    edges.push(makeEdge(`e-${ei++}`, `o${i}`, `i${i}`));
    edges.push(makeEdge(`e-${ei++}`, `i${i}`, `i${(i + 2) % 5}`));
  }
  return { nodes, edges };
}

export function buildAllFixtures(): FixtureSpec[] {
  const list: FixtureSpec[] = [];

  // 1. Empty graph
  list.push({
    name: "empty",
    description: "Empty graph",
    expectedStatus: "VALID",
    expectedPlanar: true,
    expectedCrossings: 0,
    graph: buildGraph("network", [], [], 0),
  });

  // 2. Single node
  list.push({
    name: "single-node",
    description: "Single isolated node",
    expectedStatus: "VALID",
    expectedPlanar: true,
    expectedCrossings: 0,
    graph: buildGraph("network", [makeNode("solo", 1)], [], 0),
  });

  // 3. Isolated nodes
  list.push({
    name: "isolated-nodes",
    description: "Six isolated nodes",
    expectedStatus: "VALID",
    expectedPlanar: true,
    expectedCrossings: 0,
    graph: buildGraph(
      "tag",
      Array.from({ length: 6 }, (_, i) => makeNode(`tag:iso-${i}`, i + 1)),
      [],
      0,
    ),
  });

  // 4. Single edge
  list.push({
    name: "single-edge",
    description: "Two nodes, one edge",
    expectedStatus: "VALID",
    expectedPlanar: true,
    expectedCrossings: 0,
    graph: buildGraph(
      "network",
      [makeNode("a", 1), makeNode("b", 2)],
      [makeEdge("e0", "a", "b")],
      0,
    ),
  });

  // 5. Triangle
  list.push({
    name: "triangle",
    description: "3-cycle (K3)",
    expectedStatus: "VALID",
    expectedPlanar: true,
    expectedCrossings: 0,
    graph: buildGraph("network", ...Object.values(clique(3)) as [LayoutInputNode[], LayoutInputEdge[]], 0),
  });

  // 6. Path & Cycle
  list.push({
    name: "cycle-6",
    description: "6-node cycle",
    expectedStatus: "VALID",
    expectedPlanar: true,
    expectedCrossings: 0,
    graph: buildGraph(
      "network",
      Array.from({ length: 6 }, (_, i) => makeNode(`c${i}`, i + 1)),
      Array.from({ length: 6 }, (_, i) => makeEdge(`e${i}`, `c${i}`, `c${(i + 1) % 6}`)),
      0,
    ),
  });

  // 7. K4 (planar)
  {
    const g = clique(4);
    list.push({
      name: "K4",
      description: "K4 planar embedding (0 crossings)",
      expectedStatus: "VALID",
      expectedPlanar: true,
      expectedCrossings: 0,
      graph: buildGraph("network", g.nodes, g.edges, 0),
    });
  }

  // 8. K5 - e (planar near-miss)
  {
    const g = clique(5);
    g.edges.pop();
    list.push({
      name: "K5-minus-e",
      description: "Planar near-miss K5 - e (0 crossings)",
      expectedStatus: "VALID",
      expectedPlanar: true,
      expectedCrossings: 0,
      graph: buildGraph("network", g.nodes, g.edges, 0),
    });
  }

  // 9. K3,3 - e (planar near-miss)
  {
    const g = completeBipartite(3, 3);
    g.edges.pop();
    list.push({
      name: "K33-minus-e",
      description: "Planar near-miss K3,3 - e (0 crossings)",
      expectedStatus: "VALID",
      expectedPlanar: true,
      expectedCrossings: 0,
      graph: buildGraph("network", g.nodes, g.edges, 0),
    });
  }

  // 10. K5 (cr = 1)
  {
    const g = clique(5);
    list.push({
      name: "K5",
      description: "Minimal non-planar K5 (cr = 1)",
      expectedStatus: "VALID_WITH_CROSSINGS",
      expectedPlanar: false,
      expectedCrossings: 1,
      graph: buildGraph("network", g.nodes, g.edges, 1),
    });
  }

  // 11. K3,3 (cr = 1)
  {
    const g = completeBipartite(3, 3);
    list.push({
      name: "K33",
      description: "Minimal non-planar K3,3 (cr = 1)",
      expectedStatus: "VALID_WITH_CROSSINGS",
      expectedPlanar: false,
      expectedCrossings: 1,
      graph: buildGraph("network", g.nodes, g.edges, 1),
    });
  }

  // 12. K6 (cr = 3)
  {
    const g = clique(6);
    list.push({
      name: "K6",
      description: "K6 (cr = 3)",
      expectedStatus: "VALID_WITH_CROSSINGS",
      expectedPlanar: false,
      expectedCrossings: 3,
      graph: buildGraph("network", g.nodes, g.edges, 3),
    });
  }

  // 13. K3,4 (cr = 2)
  {
    const g = completeBipartite(3, 4);
    list.push({
      name: "K34",
      description: "K3,4 (cr = 2)",
      expectedStatus: "VALID_WITH_CROSSINGS",
      expectedPlanar: false,
      expectedCrossings: 2,
      graph: buildGraph("network", g.nodes, g.edges, 2),
    });
  }

  // 14. Petersen graph (cr = 2)
  {
    const g = petersen();
    list.push({
      name: "Petersen",
      description: "Petersen graph (cr = 2)",
      expectedStatus: "VALID_WITH_CROSSINGS",
      expectedPlanar: false,
      expectedCrossings: 2,
      graph: buildGraph("network", g.nodes, g.edges, 2),
    });
  }

  // 15. Planar component + K5 component
  {
    const k4 = clique(4, "p");
    const k5 = clique(5, "np");
    k5.nodes.forEach((n, i) => (n.numericId = 10 + i));
    k5.edges.forEach((e, i) => (e.id = `np-e-${i}`));
    list.push({
      name: "planar-plus-K5",
      description: "Disjoint K4 (planar) + K5 (cr=1)",
      expectedStatus: "VALID_WITH_CROSSINGS",
      expectedPlanar: false,
      expectedCrossings: 1,
      graph: buildGraph("network", [...k4.nodes, ...k5.nodes], [...k4.edges, ...k5.edges], 1),
    });
  }

  // 16. Non-planar block attached via a bridge to a planar block
  {
    const k4 = clique(4, "p");
    const k5 = clique(5, "np");
    k5.nodes.forEach((n, i) => (n.numericId = 10 + i));
    k5.edges.forEach((e, i) => (e.id = `np-e-${i}`));
    const bridge = makeEdge("bridge-0", "p0", "np0");
    list.push({
      name: "bridge-planar-to-K5",
      description: "K4 attached via bridge to K5 (crossing confined to K5)",
      expectedStatus: "VALID_WITH_CROSSINGS",
      expectedPlanar: false,
      expectedCrossings: 1,
      graph: buildGraph(
        "network",
        [...k4.nodes, ...k5.nodes],
        [...k4.edges, ...k5.edges, bridge],
        1,
      ),
    });
  }

  // 17. High-degree star (degree 10)
  {
    const nodes = [makeNode("hub", 1, "central-coordinator", { isCoordinator: true })];
    const edges: LayoutInputEdge[] = [];
    for (let i = 0; i < 10; i++) {
      nodes.push(makeNode(`spoke-${i}`, i + 2, `worker-node-${i}`));
      edges.push(makeEdge(`star-${i}`, "hub", `spoke-${i}`));
    }
    list.push({
      name: "high-degree-star",
      description: "10-spoke star testing dynamic node sizing & port spacing",
      expectedStatus: "VALID",
      expectedPlanar: true,
      expectedCrossings: 0,
      graph: buildGraph("network", nodes, edges, 0),
    });
  }

  // 18. Parallel edges & opposite directions
  {
    const nodes = [makeNode("alpha", 1), makeNode("beta", 2), makeNode("gamma", 3)];
    const edges = [
      makeEdge("mesh-ab", "alpha", "beta", { directed: false, kind: "mesh", color: "#64748b", strokeWidth: 2 }),
      makeEdge("acl-ab-1", "alpha", "beta", { dashed: true, label: "tcp:443" }),
      makeEdge("acl-ab-2", "alpha", "beta", { dashed: true, label: "tcp:22" }),
      makeEdge("acl-ba-1", "beta", "alpha", { dashed: true, label: "tcp:8080" }),
      makeEdge("acl-bc", "beta", "gamma", { dashed: true, label: "tcp:5432" }),
      makeEdge("acl-ca", "gamma", "alpha", { dashed: true, label: "udp:53" }),
    ];
    list.push({
      name: "parallel-opposite",
      description: "Parallel + opposite-direction edges with labels",
      expectedStatus: "VALID",
      expectedPlanar: true,
      expectedCrossings: 0,
      graph: buildGraph("network", nodes, edges, 0),
    });
  }

  // 19. Self-loops (in-box badges on Tag Topology)
  {
    const nodes = [
      makeNode("tag:my-hardware", 1, "tag:my-hardware", {
        sublabel: "3 devices",
        selfLoopBadge: { color: "#64748b", dashed: false },
      }),
      makeNode("tag:dads-infra-upstream", 2, "tag:dads-infra-upstream", {
        sublabel: "2 devices",
        selfLoopBadge: { color: "#2563eb", dashed: true },
      }),
      makeNode("tag:esxi-credential-broker", 3, "tag:esxi-credential-broker", {
        sublabel: "1 device",
      }),
    ];
    const edges = [
      makeEdge("e-1", "tag:my-hardware", "tag:esxi-credential-broker", { color: "#7c3aed" }),
      makeEdge("e-2", "tag:my-hardware", "tag:dads-infra-upstream"),
      makeEdge("e-3", "tag:dads-infra-upstream", "tag:esxi-credential-broker"),
    ];
    list.push({
      name: "self-loop-in-box",
      description: "Historical defect #4: in-box self-loop badges with triangle",
      expectedStatus: "VALID",
      expectedPlanar: true,
      expectedCrossings: 0,
      graph: buildGraph("tag", nodes, edges, 0),
    });
  }

  // 20. Dense planar mesh (3x3 grid with diagonals inside cells)
  {
    const nodes: LayoutInputNode[] = [];
    const edges: LayoutInputEdge[] = [];
    let ei = 0;
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        nodes.push(makeNode(`g-${r}-${c}`, r * 3 + c + 1));
      }
    }
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        if (c + 1 < 3) edges.push(makeEdge(`e-${ei++}`, `g-${r}-${c}`, `g-${r}-${c + 1}`));
        if (r + 1 < 3) edges.push(makeEdge(`e-${ei++}`, `g-${r}-${c}`, `g-${r + 1}-${c}`));
        if (r + 1 < 3 && c + 1 < 3) {
          edges.push(makeEdge(`e-${ei++}`, `g-${r}-${c}`, `g-${r + 1}-${c + 1}`));
        }
      }
    }
    list.push({
      name: "dense-planar-mesh",
      description: "3x3 triangulated planar grid (9 nodes, 16 edges, planar)",
      expectedStatus: "VALID",
      expectedPlanar: true,
      expectedCrossings: 0,
      graph: buildGraph("network", nodes, edges, 0),
    });
  }

  // 21. Long / Unicode hostnames & tag names
  {
    const nodes = [
      makeNode("u1", 1, "tag:blue-green-deploy-dev-cluster-us-east-1"),
      makeNode("u2", 2, "東京-reverse-proxy-日本語-node-01"),
      makeNode("u3", 3, "münchen-über-gateway-äöü-ß"),
      makeNode("u4", 4, "opencode-infiniscal-hardener-production"),
    ];
    const edges = [
      makeEdge("ue-1", "u1", "u2"),
      makeEdge("ue-2", "u2", "u3"),
      makeEdge("ue-3", "u3", "u4"),
      makeEdge("ue-4", "u4", "u1"),
      makeEdge("ue-5", "u1", "u3"),
    ];
    list.push({
      name: "long-unicode-labels",
      description: "Long & Unicode hostnames testing dynamic font-aware sizing",
      expectedStatus: "VALID",
      expectedPlanar: true,
      expectedCrossings: 0,
      graph: buildGraph("tag", nodes, edges, 0),
    });
  }

  // 22. Multi-cluster disconnected planar components
  {
    const c1 = clique(4, "ca");
    const c2 = clique(3, "cb");
    c2.nodes.forEach((n, i) => (n.numericId = 10 + i));
    c2.edges.forEach((e, i) => (e.id = `cb-e-${i}`));
    const c3Nodes = [makeNode("cc0", 20), makeNode("cc1", 21)];
    const c3Edges = [makeEdge("cc-e-0", "cc0", "cc1")];
    list.push({
      name: "multi-cluster-planar",
      description: "Three disconnected planar clusters + 2 isolated nodes",
      expectedStatus: "VALID",
      expectedPlanar: true,
      expectedCrossings: 0,
      graph: buildGraph(
        "network",
        [...c1.nodes, ...c2.nodes, ...c3Nodes, makeNode("isoA", 30), makeNode("isoB", 31)],
        [...c1.edges, ...c2.edges, ...c3Edges],
        0,
      ),
    });
  }

  return list;
}

/** Load the real live emulator snapshots (if present). */
export function loadLiveSnapshotFixtures(): FixtureSpec[] {
  const candidateDirs = [
    path.resolve(import.meta.dirname, "../../.layout-verification/snapshots"),
    path.resolve(
      import.meta.dirname,
      "../../PlanningArtifacts/layout-overhaul/snapshots",
    ),
  ];
  const snapDir = candidateDirs.find(
    (dir) =>
      fs.existsSync(path.join(dir, "live-topology.json")) &&
      fs.existsSync(path.join(dir, "live-acl.json")),
  );
  if (!snapDir) return [];

  const topoPath = path.join(snapDir, "live-topology.json");
  const aclPath = path.join(snapDir, "live-acl.json");

  const topo = JSON.parse(fs.readFileSync(topoPath, "utf8")) as {
    devices: Array<{
      id: number;
      name: string;
      tailscaleId: string;
      ipAddress: string;
      status: "connected" | "disconnected" | "unstable";
      tags: string[];
      isCoordinator: boolean;
    }>;
    connections: Array<{
      id: number;
      fromDeviceId: number;
      toDeviceId: number;
      status: string;
    }>;
  };
  const acl = JSON.parse(fs.readFileSync(aclPath, "utf8")) as {
    links: Array<{
      fromTailscaleId: string;
      toTailscaleId: string;
      via: string;
      ports: string;
      proto: string;
    }>;
    definedTags: string[];
    tagLinks: Array<{
      fromTag: string;
      toTag: string;
      via: string;
      ports: string;
      proto: string;
    }>;
  };

  // Build Tag Topology snapshot
  const tagSet = new Set<string>(acl.definedTags ?? []);
  const devById = new Map(topo.devices.map((d) => [d.id, d]));
  const devByTs = new Map(topo.devices.map((d) => [d.tailscaleId, d]));
  const tagMembers = new Map<string, typeof topo.devices>();
  for (const t of tagSet) tagMembers.set(t, []);
  for (const d of topo.devices) {
    const dTags = d.tags?.length ? d.tags : ["(untagged)"];
    for (const t of dTags) {
      tagSet.add(t);
      if (!tagMembers.has(t)) tagMembers.set(t, []);
      tagMembers.get(t)!.push(d);
    }
  }
  for (const tl of acl.tagLinks ?? []) {
    tagSet.add(tl.fromTag);
    tagSet.add(tl.toTag);
  }
  const sortedTags = [...tagSet].sort((a, b) => a.localeCompare(b));
  const tagSelfLoop = new Set<string>();
  for (const tl of acl.tagLinks ?? []) {
    if (tl.fromTag === tl.toTag) tagSelfLoop.add(tl.fromTag);
  }
  const tagNodes: LayoutInputNode[] = sortedTags.map((t, i) => {
    const members = tagMembers.get(t) ?? [];
    const status = members.some((m) => m.status === "connected")
      ? "connected"
      : members.some((m) => m.status === "unstable")
        ? "unstable"
        : "disconnected";
    return makeNode(t, 900_000 + i, t, {
      sublabel: `${members.length} device${members.length === 1 ? "" : "s"}`,
      status,
      selfLoopBadge: tagSelfLoop.has(t)
        ? { color: "#2563eb", dashed: false }
        : null,
    });
  });

  const tagEdges: LayoutInputEdge[] = [];
  const meshTagSeen = new Set<string>();
  for (const c of topo.connections) {
    const da = devById.get(c.fromDeviceId);
    const db = devById.get(c.toDeviceId);
    if (!da || !db) continue;
    for (const ta of da.tags?.length ? da.tags : ["(untagged)"]) {
      for (const tb of db.tags?.length ? db.tags : ["(untagged)"]) {
        if (ta === tb) continue;
        const k = ta < tb ? `${ta}|${tb}` : `${tb}|${ta}`;
        if (meshTagSeen.has(k)) continue;
        meshTagSeen.add(k);
        tagEdges.push(
          makeEdge(`tmesh-${k}`, ta < tb ? ta : tb, ta < tb ? tb : ta, {
            directed: false,
            kind: "mesh",
            color: "#64748b",
            strokeWidth: 2,
          }),
        );
      }
    }
  }
  let tIdx = 0;
  for (const tl of acl.tagLinks ?? []) {
    if (tl.fromTag === tl.toTag) continue;
    tagEdges.push(
      makeEdge(`tacl-${tIdx++}`, tl.fromTag, tl.toTag, {
        directed: true,
        kind: "acl",
        dashed: true,
        color: "#2563eb",
        strokeWidth: 1.5,
        label: `${tl.proto}:${tl.ports}`,
      }),
    );
  }

  // Build Network Topology snapshot
  const netNodes: LayoutInputNode[] = topo.devices.map((d) =>
    makeNode(d.tailscaleId, d.id, d.name.split(".")[0], {
      sublabel: d.ipAddress,
      status: d.status,
      isCoordinator: d.isCoordinator,
    }),
  );
  const netEdges: LayoutInputEdge[] = [];
  for (const c of topo.connections) {
    const da = devById.get(c.fromDeviceId);
    const db = devById.get(c.toDeviceId);
    if (!da || !db || da.tailscaleId === db.tailscaleId) continue;
    netEdges.push(
      makeEdge(`mesh-${c.id}`, da.tailscaleId, db.tailscaleId, {
        directed: false,
        kind: "mesh",
        color: c.status === "active" ? "#64748b" : "#94a3b8",
        dashed: c.status !== "active",
        strokeWidth: 2,
      }),
    );
  }
  let nIdx = 0;
  for (const l of acl.links) {
    if (!devByTs.has(l.fromTailscaleId) || !devByTs.has(l.toTailscaleId)) continue;
    if (l.fromTailscaleId === l.toTailscaleId) continue;
    netEdges.push(
      makeEdge(`acl-${nIdx++}`, l.fromTailscaleId, l.toTailscaleId, {
        directed: true,
        kind: "acl",
        dashed: true,
        color: "#2563eb",
        strokeWidth: 1.5,
        label: `${l.proto}:${l.ports}`,
      }),
    );
  }

  return [
    {
      name: "live-tag-topology",
      description: "Live emulator Tag Topology (15 tags, K5 block cr=1)",
      expectedStatus: "VALID_WITH_CROSSINGS",
      expectedPlanar: false,
      expectedCrossings: 1, // achievable via weighted planarization!
      graph: buildGraph("tag", tagNodes, tagEdges, null),
    },
    {
      name: "live-network-topology",
      description: "Live emulator Network Topology (15 devices, 184 edges)",
      expectedStatus: "VALID_WITH_CROSSINGS",
      expectedPlanar: false,
      expectedCrossings: null,
      graph: buildGraph("network", netNodes, netEdges, null),
    },
  ];
}
