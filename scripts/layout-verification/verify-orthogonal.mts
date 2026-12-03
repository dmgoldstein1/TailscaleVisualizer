/**
 * Orthogonal Routing Verification & Metrics Suite.
 *
 * Runs solveLayout + applyOrthogonalRouting (which invokes validateOrthogonalScene)
 * across all 22 deterministic fixtures + live Tag & Network Topology snapshots.
 */

import { solveLayout } from "../../client/src/lib/layoutEngine/solver";
import { applyOrthogonalRouting } from "../../client/src/lib/layoutEngine/orthogonalRouter";
import {
  SPECIFIC_ACL_PALETTE,
  UNRESTRICTED_ACL_COLOR,
  SSH_ACL_COLOR,
  buildAclSpecVisuals,
} from "../../client/src/lib/aclSpecStyles";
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

// Verify categorical palette CIE76 perceptual separation & protocol-wide dash styling
const hexToLab = (hex: string): [number, number, number] => {
  const s = hex.slice(1);
  const f = (v: number) => {
    const n = v / 255;
    return n > 0.04045 ? Math.pow((n + 0.055) / 1.055, 2.4) : n / 12.92;
  };
  const R = f(parseInt(s.slice(0, 2), 16));
  const G = f(parseInt(s.slice(2, 4), 16));
  const B = f(parseInt(s.slice(4, 6), 16));
  const t = (v: number) => (v > 0.008856 ? Math.cbrt(v) : 7.787 * v + 16 / 116);
  const fx = t((R * 0.4124 + G * 0.3576 + B * 0.1805) / 0.95047);
  const fy = t((R * 0.2126 + G * 0.7152 + B * 0.0722) / 1.0);
  const fz = t((R * 0.0193 + G * 0.1192 + B * 0.9505) / 1.08883);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
};
const topColors = [UNRESTRICTED_ACL_COLOR, SSH_ACL_COLOR, ...SPECIFIC_ACL_PALETTE.slice(0, 5)];
let minTopDeltaE = Infinity;
for (let i = 0; i < topColors.length; i++) {
  for (let j = i + 1; j < topColors.length; j++) {
    const [l1, a1, b1] = hexToLab(topColors[i]);
    const [l2, a2, b2] = hexToLab(topColors[j]);
    const de = Math.hypot(l1 - l2, a1 - a2, b1 - b2);
    if (de < minTopDeltaE) minTopDeltaE = de;
  }
}
const sampleVisuals = buildAclSpecVisuals(["*|*", "ssh|*", "tcp|443", "icmp|*", "udp|*", "sctp|*"]);
const protoAllDashed = ["icmp|*", "udp|*", "sctp|*"].every(
  (k) => sampleVisuals.byKey.get(k)?.dashed === true && Boolean(sampleVisuals.byKey.get(k)?.dashPattern),
);
console.log(
  `\nPalette top-7 min CIE76 ΔE: ${minTopDeltaE.toFixed(1)} (req >= 45) | Protocol-wide dashed: ${protoAllDashed}`,
);
if (minTopDeltaE < 45 || !protoAllDashed) {
  hardErrors++;
}

console.log(`Hard invariant failures: ${hardErrors}/${all.length}`);
if (hardErrors > 0) process.exit(1);
