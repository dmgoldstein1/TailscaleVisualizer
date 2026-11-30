/**
 * Orthogonal Routing Verification & Metrics Suite.
 *
 * Runs solveLayout + applyOrthogonalRouting (which invokes validateOrthogonalScene)
 * across all 22 deterministic fixtures + live Tag & Network Topology snapshots.
 */

import { solveLayout } from "../../client/src/lib/layoutEngine/solver";
import { applyOrthogonalRouting } from "../../client/src/lib/layoutEngine/orthogonalRouter";
import { buildAllFixtures, loadLiveSnapshotFixtures } from "./fixtures";

const all = [...buildAllFixtures(), ...loadLiveSnapshotFixtures()];

console.log(
  "Fixture".padEnd(24),
  "Status".padEnd(24),
  "X".padStart(5),
  "SameP".padStart(5),
  "NearP".padStart(5),
  "MinNG".padStart(6),
  "MinEG".padStart(6),
  "Stubs".padStart(5),
  "Det".padStart(5),
  "Viols".padStart(5),
);
console.log("-".repeat(104));

let hardErrors = 0;

for (const fx of all) {
  const smooth = solveLayout(fx.graph, { showEdgeLabels: false, routingMode: "orthogonal" });
  const ortho = applyOrthogonalRouting(smooth, { showEdgeLabels: false });
  const orthoLabeled = applyOrthogonalRouting(smooth, { showEdgeLabels: true });
  const m = ortho.orthogonalMetrics;
  const ml = orthoLabeled.orthogonalMetrics;
  const v = ortho.validation;

  const minNG = m && Number.isFinite(m.minEdgeNodeGapWorld) ? m.minEdgeNodeGapWorld.toFixed(1) : "∞";
  const minEG = m && Number.isFinite(m.minParallelGapWorld) ? m.minParallelGapWorld.toFixed(1) : "∞";
  const maxDet = m ? m.maxDetourRatio.toFixed(2) : "1.00";

  console.log(
    fx.name.padEnd(24),
    v.diagramStatus.padEnd(24),
    String(m?.totalCrossings ?? 0).padStart(5),
    String(m?.samePairCrossings ?? 0).padStart(5),
    String(m?.crossingsWithin14pxOfPort ?? 0).padStart(5),
    minNG.padStart(6),
    minEG.padStart(6),
    String(m?.clippedTargetStubs ?? 0).padStart(5),
    maxDet.padStart(5),
    String(v.violations.length).padStart(5),
  );

  if (
    (m &&
      (m.nonOrthoSegs > 0 ||
        m.selfIntersections > 0 ||
        m.hairpins > 0 ||
        m.collinearOverlaps > 0 ||
        m.nodePenetrations > 0 ||
        m.samePairCrossings > 0)) ||
    (ml && (ml.labelNodeOverlaps > 0 || ml.labelLabelOverlaps > 0 || ml.totalCrossings !== m?.totalCrossings))
  ) {
    hardErrors++;
    console.log(
      `  HARD FAIL: nonOrtho=${m?.nonOrthoSegs} selfX=${m?.selfIntersections} hairpins=${m?.hairpins} collinear=${m?.collinearOverlaps} nodePen=${m?.nodePenetrations} samePair=${m?.samePairCrossings} lblNode=${ml?.labelNodeOverlaps} lblLbl=${ml?.labelLabelOverlaps} lblXDrift=${(ml?.totalCrossings ?? 0) - (m?.totalCrossings ?? 0)}`,
    );
  }
}

console.log(`\nHard invariant failures: ${hardErrors}/${all.length}`);
if (hardErrors > 0) process.exit(1);
