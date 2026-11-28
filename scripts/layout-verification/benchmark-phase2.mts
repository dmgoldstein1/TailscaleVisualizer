/**
 * Planarization & Embedding Benchmark: evaluate weighted planarization + Tutte
 * embedding across all deterministic fixtures and live emulator snapshots.
 */

import { analyzeGraph } from "../../client/src/lib/layoutEngine/planarity";
import {
  countStraightCrossings,
  planarizeBlock,
  tutteEmbedPlanar,
} from "../../client/src/lib/layoutEngine/planarizer";
import { buildAllFixtures, loadLiveSnapshotFixtures } from "./fixtures";

const all = [...buildAllFixtures(), ...loadLiveSnapshotFixtures()];

console.log(
  "Fixture".padEnd(24),
  "N".padStart(3),
  "E".padStart(4),
  "Planar".padStart(7),
  "LB".padStart(4),
  "SimpleX".padStart(8),
  "WeightedX".padStart(10),
  "TutteX".padStart(7),
  "ms".padStart(6),
);
console.log("-".repeat(82));

for (const fx of all) {
  const t0 = performance.now();
  const analysis = analyzeGraph(fx.graph.nodes, fx.graph.edges);
  let simpleX = 0;
  let weightedX = 0;
  let tutteX = 0;
  for (const comp of analysis.components) {
    for (const blk of comp.blocks) {
      if (blk.isPlanar && blk.embedding) {
        const embPos = tutteEmbedPlanar(
          blk.nodeIds,
          blk.simpleEdges.map((e) => [e.u, e.v]),
          blk.embedding,
        );
        tutteX += countStraightCrossings(
          embPos,
          blk.simpleEdges.map((e) => [e.u, e.v]),
        );
      } else if (!blk.isPlanar) {
        if (blk.simpleEdges.length <= 30) {
          const p = planarizeBlock(
            blk.nodeIds,
            blk.simpleEdges,
            blk.crossingLowerBound,
            24,
          );
          if (p) {
            simpleX += p.simpleCrossings;
            weightedX += p.weightedCrossings;
            const embPos = tutteEmbedPlanar(
              [...p.realVertices, ...p.dummyVertices],
              p.planarEdges,
              p.embedding,
              320,
              new Set(p.dummyVertices),
            );
            tutteX += countStraightCrossings(embPos, p.planarEdges);
          } else {
            simpleX = -1;
          }
        } else {
          simpleX = -99; // dense block (handled by dense ring/stress strategy)
        }
      }
    }
  }
  const dt = performance.now() - t0;
  console.log(
    fx.name.padEnd(24),
    String(fx.graph.nodes.length).padStart(3),
    String(fx.graph.edges.length).padStart(4),
    String(analysis.isPlanar).padStart(7),
    String(analysis.totalCrossingLowerBound).padStart(4),
    String(simpleX).padStart(8),
    String(weightedX).padStart(10),
    String(tutteX).padStart(7),
    dt.toFixed(1).padStart(6),
  );
}
