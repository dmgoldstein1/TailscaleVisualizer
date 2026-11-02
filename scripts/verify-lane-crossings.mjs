#!/usr/bin/env node
/**
 * Unit tests for shared-endpoint lane discipline
 * (client/src/lib/graphLayouts.ts).
 *
 * Guards the fix for needlessly crossing lines that share one or both
 * endpoints — the dominant source of visual noise at crowded hubs:
 *
 * - reconcilePairLanes: per-node spreading preserves local circular
 *   order, but the two ends of a straight pair are mirror images (and
 *   atan2's branch cut can strand near-horizontal pairs, which the
 *   spread then misreads as already separated). Preserving both local
 *   orders crosses the bundle mid-canvas. Reconciliation re-lanes the
 *   bundle by signed offset instead, which has no branch cut.
 * - resolveSharedCrossings: residual fan crossings (typically a
 *   head-tip walk leapfrogging a neighbor at a crowded hub) are fixed
 *   by swapping the shared feet, kept only when the pair uncrosses.
 *   Swaps permute each node's point set, so minimum separation from
 *   spreadEdgeEnds is preserved exactly.
 *
 * Run with: npx tsx scripts/verify-lane-crossings.mjs
 */
import {
  spreadEdgeEnds,
  reconcilePairLanes,
  resolveSharedCrossings,
  segmentsCrossProper,
  pairLaneOffsets,
  toSmallMarkerId,
  markerHeadTriangle,
} from "../client/src/lib/graphLayouts.ts";

let fails = 0;
function ok(actual, expected, label) {
  if (actual === expected) {
    console.log(`✅ ${label}`);
  } else {
    fails += 1;
    console.log(`❌ ${label}: got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);
  }
}

const cross = (a, b) =>
  segmentsCrossProper(
    a.start.x, a.start.y, a.end.x, a.end.y,
    b.start.x, b.start.y, b.end.x, b.end.y,
  );

// Two 100×50 nodes, A at origin, B 300px east.
const end = (nodeKey, cx, cy, x, y) => ({ nodeKey, cx, cy, w: 100, h: 50, x, y });
const line = (key, s, e) => ({ key, start: s, end: e });

// --- 1. Hand-built inverted same-pair bundle is uncrossed ------------
{
  const drafts = [
    line("l1", end("nA", 0, 0, 49, -8), end("nB", 300, 0, 251, 8)),
    line("l2", end("nA", 0, 0, 49, 8), end("nB", 300, 0, 251, -8)),
  ];
  ok(cross(drafts[0], drafts[1]), true, "inverted bundle crosses before reconcile");
  reconcilePairLanes(drafts);
  ok(cross(drafts[0], drafts[1]), false, "inverted bundle uncrossed after reconcile");
  // Upper-at-A line is upper-at-B again (negative offsets both ends).
  const offA = (e) => (300 - 0) * (e.y - 0) - (0 - 0) * (e.x - 0);
  ok(offA(drafts[0].start) < offA(drafts[1].start), true, "A-end lane order restored");
}

// --- 2. Flipped flow orientation reconciles too ----------------------
// One-way edges store start/end flipped (head at target); the lane
// choice must not depend on stored orientation.
{
  const drafts = [
    line("l1", end("nA", 0, 0, 49, -8), end("nB", 300, 0, 251, 8)),
    line("l2", end("nB", 300, 0, 251, -8), end("nA", 0, 0, 49, 8)),
  ];
  ok(cross(drafts[0], drafts[1]), true, "flipped bundle crosses before reconcile");
  reconcilePairLanes(drafts);
  ok(cross(drafts[0], drafts[1]), false, "flipped bundle uncrossed after reconcile");
}

// --- 3. Clean parallels are a no-op -----------------------------------
{
  const mk = (y1, y2) => [
    { nodeKey: "n1", cx: 0, cy: 0, w: 100, h: 50, x: 50, y: y1 },
    { nodeKey: "n2", cx: 300, cy: 0, w: 100, h: 50, x: 250, y: y2 },
  ];
  const ends = [...mk(-2, -2), ...mk(2, 2)];
  const out = spreadEdgeEnds(ends, 14);
  const drafts = [
    line("g", end("n1", 0, 0, out[0].x, out[0].y), end("n2", 300, 0, out[1].x, out[1].y)),
    line("s", end("n1", 0, 0, out[2].x, out[2].y), end("n2", 300, 0, out[3].x, out[3].y)),
  ];
  const before = JSON.stringify(drafts.map((d) => [d.start, d.end]));
  reconcilePairLanes(drafts);
  resolveSharedCrossings(drafts);
  ok(cross(drafts[0], drafts[1]), false, "spread parallels stay uncrossed");
  ok(JSON.stringify(drafts.map((d) => [d.start, d.end])), before, "clean lanes untouched");
}

// --- 4. Inverted fan is swapped straight ------------------------------
{
  const drafts = [
    line("f1", end("nA", 0, 0, 50, 10), end("nB1", 300, -100, 300, -100)),
    line("f2", end("nA", 0, 0, 50, -10), end("nB2", 300, 100, 300, 100)),
  ];
  ok(cross(drafts[0], drafts[1]), true, "inverted fan crosses before resolve");
  resolveSharedCrossings(drafts);
  ok(cross(drafts[0], drafts[1]), false, "inverted fan uncrossed after resolve");
}

// --- 5. Clean fan is a no-op -------------------------------------------
{
  const drafts = [
    line("f1", end("nA", 0, 0, 50, -10), end("nB1", 300, -100, 300, -100)),
    line("f2", end("nA", 0, 0, 50, 10), end("nB2", 300, 100, 300, 100)),
  ];
  const before = JSON.stringify(drafts.map((d) => [d.start, d.end]));
  resolveSharedCrossings(drafts);
  ok(cross(drafts[0], drafts[1]), false, "clean fan stays uncrossed");
  ok(JSON.stringify(drafts.map((d) => [d.start, d.end])), before, "clean fan untouched");
}

// --- 6. Unrelated crossings are out of scope ---------------------------
{
  const drafts = [
    line("u1", end("nA", 0, 0, 0, 0), end("nB", 300, 0, 300, 0)),
    line("u2", end("nC", 150, -100, 150, -100), end("nD", 150, 100, 150, 100)),
  ];
  const before = JSON.stringify(drafts.map((d) => [d.start, d.end]));
  resolveSharedCrossings(drafts);
  ok(cross(drafts[0], drafts[1]), true, "unrelated crossing left alone");
  ok(JSON.stringify(drafts.map((d) => [d.start, d.end])), before, "unrelated lines untouched");
}

// --- 7. Touching at a shared endpoint never counts ----------------------
{
  const drafts = [
    line("t1", end("nA", 0, 0, 50, 0), end("nB1", 300, -100, 300, -100)),
    line("t2", end("nA", 0, 0, 50, 0.0000001), end("nB2", 300, 100, 300, 100)),
  ];
  const before = JSON.stringify(drafts.map((d) => [d.start, d.end]));
  resolveSharedCrossings(drafts);
  ok(JSON.stringify(drafts.map((d) => [d.start, d.end])), before, "shared feet never trigger a swap");
}

// --- 8. Gray/blue line fans with specs, never underneath -------------
{
  // Unrestricted pair with a single ssh spec (gray + ssh): slots must
  // differ or the gray arrowhead hides under the colored line.
  const lanes = pairLaneOffsets(1, true);
  ok(lanes.length, 2, "gray + 1 spec yields 2 lanes");
  ok(new Set(lanes).size, 2, "gray and single spec lanes differ");
  ok(lanes[0] < lanes[1], true, "gray takes the lower slot, spec the upper");
  // Specific-only pairs fan specs among themselves; a lone spec stays
  // centered (nothing to hide under).
  ok(JSON.stringify(pairLaneOffsets(1, false)), "[0]", "lone spec stays centered");
  ok(JSON.stringify(pairLaneOffsets(3, false)), "[-3.2,0,3.2]", "3 specs fan symmetrically");
  const grouped = pairLaneOffsets(3, true);
  ok(grouped.length, 4, "gray + 3 specs yields 4 lanes");
  ok(new Set(grouped).size, 4, "all 4 lanes distinct");
  ok(
    [...grouped].sort((a, b) => a - b).join(","),
    grouped.join(","),
    "lanes ordered across the fan",
  );
}

// --- 9. Small marker ids are idempotent -----------------------------------
// A head already shrunk to the 0.6x variant must not gain a second
// `-sm` suffix (no such marker def exists - the head would vanish).
{
  ok(toSmallMarkerId("url(#arrowhead)"), "url(#arrowhead-sm)", "full head gets the small variant");
  ok(toSmallMarkerId("url(#arrowhead-acl-start)"), "url(#arrowhead-acl-start-sm)", "start head variant renames correctly");
  ok(toSmallMarkerId("url(#arrowhead-sm)"), "url(#arrowhead-sm)", "small head id is stable");
  ok(toSmallMarkerId("url(#arrowhead-acl-start-sm)"), "url(#arrowhead-acl-start-sm)", "small start id is stable");
  ok(toSmallMarkerId(undefined), undefined, "missing marker stays missing");
}

// --- 10. Overlay triangles match the marker heads they cover ---------------
// The on-top overlay polygons reuse the exact marker-head geometry
// (same function, same small-variant flag), so they coincide with -
// rather than duplicate - the heads beneath them.
{
  const end = (nodeKey, cx, x, y) => ({ nodeKey, cx, cy: 0, w: 100, h: 50, x, y });
  const segs = [
    { s: end("nA", 0, 50, 0), e: end("nB", 300, 250, 3.2), sw: 2 },
    { s: end("nA", 0, 50, -40), e: end("nB", 300, 250, -12), sw: 1.5 },
  ];
  for (const [i, sg] of segs.entries()) {
    const dx = sg.e.x - sg.s.x, dy = sg.e.y - sg.s.y;
    const len = Math.hypot(dx, dy);
    const ux = dx / len, uy = dy / len;
    const full = markerHeadTriangle(sg.e.x, sg.e.y, ux, uy, sg.sw, false, false);
    const small = markerHeadTriangle(sg.e.x, sg.e.y, ux, uy, sg.sw, false, true);
    const reach = (t) => Math.hypot(t[0][0] - sg.e.x, t[0][1] - sg.e.y);
    ok(reach(small) < reach(full), true, `overlay small head is smaller (#${i})`);
    ok(JSON.stringify(full[1]) !== JSON.stringify(small[1]), true, `overlay variants differ in shape (#${i})`);
  }
}

if (fails > 0) {
  console.log(`${fails} FAILURE(S)`);
  process.exit(1);
}
console.log("ALL LANE CROSSING TESTS PASS");
