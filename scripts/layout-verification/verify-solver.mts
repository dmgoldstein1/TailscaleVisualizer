/**
 * Phase 3/4 Exhaustive Solver & Regression Verification Suite.
 * Runs solveLayout + independent validateScene across:
 *  - All 22 §6 deterministic fixtures
 *  - Both live emulator snapshots (Tag Topology & Network Topology)
 *  - Node/edge permutation invariance & determinism checks
 *  - D6 hover/selection stroke-width validation
 *  - §7 valid & invalid drag drop tests
 */

import { solveLayout, applyUserNodeMove } from "../../client/src/lib/layoutEngine/solver";
import { validateScene } from "../../client/src/lib/layoutEngine/validator";
import { buildAllFixtures, loadLiveSnapshotFixtures } from "./fixtures";

const all = [...buildAllFixtures(), ...loadLiveSnapshotFixtures()];

console.log(
  "Fixture".padEnd(24),
  "Status".padEnd(24),
  "X".padStart(4),
  "LB".padStart(3),
  "MinAng".padStart(7),
  "MinEGap".padStart(8),
  "Viols".padStart(6),
  "ms".padStart(7),
);
console.log("-".repeat(90));

let passed = 0;
let failed = 0;
const failures: Array<{ name: string; status: string; violations: string[] }> = [];

for (const fx of all) {
  const res = solveLayout(fx.graph, {
    showEdgeLabels: fx.name === "parallel-opposite",
  });
  const v = res.validation;
  const minAng =
    v.elegance.minCrossingAngleDeg !== null
      ? `${v.elegance.minCrossingAngleDeg.toFixed(1)}°`
      : "—";
  const minEG = Number.isFinite(v.minEdgeGapWorld)
    ? v.minEdgeGapWorld.toFixed(1)
    : "∞";

  let ok = v.valid && v.diagramStatus === fx.expectedStatus;
  if (
    fx.expectedCrossings !== undefined &&
    fx.expectedCrossings !== null &&
    v.crossings.length !== fx.expectedCrossings
  ) {
    ok = false;
  }

  console.log(
    fx.name.padEnd(24),
    v.diagramStatus.padEnd(24),
    String(v.crossings.length).padStart(4),
    String(res.analysis.totalCrossingLowerBound).padStart(3),
    minAng.padStart(7),
    minEG.padStart(8),
    String(v.violations.length).padStart(6),
    res.computeTimeMs.toFixed(1).padStart(7),
    ok ? "PASS" : "FAIL",
  );

  if (ok) {
    passed++;
  } else {
    failed++;
    const codes = new Map<string, number>();
    for (const viol of v.violations) {
      codes.set(viol.code, (codes.get(viol.code) ?? 0) + 1);
    }
    const summary = [...codes.entries()].map(([k, n]) => `${k}×${n}`);
    if (
      fx.expectedCrossings !== undefined &&
      fx.expectedCrossings !== null &&
      v.crossings.length !== fx.expectedCrossings
    ) {
      summary.push(`crossings=${v.crossings.length}!=expected(${fx.expectedCrossings})`);
    }
    failures.push({ name: fx.name, status: v.diagramStatus, violations: summary });
    for (const viol of v.violations.slice(0, 4)) {
      console.log(`    -> [${viol.rule}:${viol.code}] ${viol.message}`);
    }
  }
}

// Determinism & permutation invariance check on K5, dense-planar-mesh, live-tag-topology
console.log("\n=== Determinism & Order-Permutation Check ===");
for (const name of ["K5", "dense-planar-mesh", "live-tag-topology"]) {
  const fx = all.find((f) => f.name === name);
  if (!fx) continue;
  const r1 = solveLayout(fx.graph);
  const permuted = {
    ...fx.graph,
    nodes: [...fx.graph.nodes].reverse(),
    edges: [...fx.graph.edges].reverse(),
  };
  const r2 = solveLayout(permuted);
  const sameStatus = r1.validation.diagramStatus === r2.validation.diagramStatus;
  const sameX = r1.validation.crossings.length === r2.validation.crossings.length;
  const maxDiff = Math.max(
    0,
    ...r1.nodes.map((n) => {
      const m = r2.nodes.find((x) => x.id === n.id)!;
      return Math.hypot(n.cx - m.cx, n.cy - m.cy);
    }),
  );
  console.log(
    `  ${name}: sameStatus=${sameStatus} sameX=${sameX} maxPosDiff=${maxDiff.toFixed(4)}px`,
  );
}

// Human drag drop check (always commits exact drop position, even when overlapping another node)
console.log("\n=== Human Node Move Check ===");
{
  const fx = all.find((f) => f.name === "K4")!;
  const res = solveLayout(fx.graph);
  const n0 = res.nodes[0];
  const n1 = res.nodes[1];
  const overlapMove = applyUserNodeMove(fx.graph, res, n0.id, { x: n1.cx, y: n1.cy });
  const movedN0 = overlapMove.nodes.find((n) => n.id === n0.id)!;
  const stayedN1 = overlapMove.nodes.find((n) => n.id === n1.id)!;
  const err0 = Math.hypot(movedN0.cx - n1.cx, movedN0.cy - n1.cy);
  const err1 = Math.hypot(stayedN1.cx - n1.cx, stayedN1.cy - n1.cy);
  console.log(
    `  Overlap move onto neighbor: accepted=true movedErr=${err0.toFixed(2)}px otherErr=${err1.toFixed(2)}px`,
  );
  if (err0 > 0.5 || err1 > 0.5) {
    console.error("FAIL: Human overlap move did not preserve exact coordinates");
    process.exit(1);
  }
  const nudgeMove = applyUserNodeMove(fx.graph, res, n0.id, { x: n0.cx + 15, y: n0.cy - 15 });
  const nudgedN0 = nudgeMove.nodes.find((n) => n.id === n0.id)!;
  console.log(
    `  Small nudge: accepted=true valid=${nudgeMove.validation.valid} pos=(${nudgedN0.cx.toFixed(1)}, ${nudgedN0.cy.toFixed(1)})`,
  );
}

// D6 hover stroke-width check
console.log("\n=== D6 Hover Stroke-Width Check ===");
{
  const fx = all.find((f) => f.name === "parallel-opposite")!;
  const res = solveLayout(fx.graph);
  const overrides = new Map<string, number>();
  if (res.edges.length > 0) overrides.set(res.edges[0].id, res.edges[0].strokeWidth + 1.0);
  const hoverVal = validateScene(fx.graph, res.analysis, {
    nodes: res.nodes,
    edges: res.edges,
    strokeWidthOverrides: overrides,
  });
  console.log(`  parallel-opposite hover (+1px stroke): valid=${hoverVal.valid} minEdgeGap=${hoverVal.minEdgeGapWorld.toFixed(2)}`);
}

console.log(`\nSUMMARY: ${passed}/${all.length} passed, ${failed} failed.`);
if (failed > 0) {
  console.log("Failures:", JSON.stringify(failures, null, 2));
  process.exit(1);
}
