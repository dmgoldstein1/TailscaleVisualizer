#!/usr/bin/env node
/**
 * Unit tests for face-aware endpoint placement
 * (client/src/lib/graphLayouts.ts).
 *
 * Guards two rendering invariants that straight-line layouts must
 * satisfy in every view the server produces:
 *
 *  1. Every arrowhead is visible: the marker triangle may tuck ≤1
 *     stroke unit of tip past the border (design: the head reads as
 *     touching the node), but its mass must never sink behind the
 *     opaque node body. Regression seen live: a crowded hub moved a
 *     line's anchor onto a face the line didn't press into, burying
 *     the whole head behind the node.
 *  2. No bare end dives under its own node body, and same-pair
 *     opposite-direction bundles never cross each other.
 *
 * Run with: npx tsx scripts/verify-head-visibility.mjs
 */
import {
  spreadEdgeEnds,
  reconcilePairLanes,
  resolveSharedCrossings,
  allocateAnchorFaces,
  floatHiddenHeads,
  separateHeadTips,
  trimLineToNodes,
  contourFootAt,
  markerHeadTriangle,
  segmentsCrossProper,
  BORDER_GAP,
  type EdgeEndInput,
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

/** Full marker head depth allowed past the border (tip tuck ≤ ~1 sw). */
const TIP_ALLOWANTW = 1.1;

function headDepth(
  anchorX: number,
  anchorY: number,
  otherX: number,
  otherY: number,
  sw: number,
  box: { w: number; h: number; cx: number; cy: number },
): number {
  // Build the arrowhead triangle exactly as rendered (tip along
  // anchor − other, reaching 1 stroke past; base 8 stroke units back
  // with ±3 lateral), then measure its deepest vertex inside the node
  // body. Assertions here stay independent of repaired code paths.
  const dx = anchorX - otherX;
  const dy = anchorY - otherY;
  const len = Math.hypot(dx, dy);
  if (!(len > 0)) return 0;
  const reach = 8;
  const over = 1;
  const halfH = 3;
  const sx = dx / len;
  const sy = dy / len;
  const tip: [number, number] = [
    anchorX + sx * sw * over,
    anchorY + sy * sw * over,
  ];
  const bx = anchorX - sx * reach * sw;
  const by = anchorY - sy * reach * sw;
  const tri: [number, number][] = [
    tip,
    [bx - sy * halfH * sw, by + sx * halfH * sw],
    [bx + sy * halfH * sw, by - sx * halfH * sw],
  ];
  const hw = box.w / 2;
  const hh = box.h / 2;
  let deepest = 0;
  for (const [px, py] of tri) {
    const ddx = px - box.cx;
    const ddy = py - box.cy;
    if (Math.abs(ddx) < hw && Math.abs(ddy) < hh) {
      deepest = Math.max(deepest, Math.min(hw - Math.abs(ddx), hh - Math.abs(ddy)));
    }
  }
  return deepest;
}

interface NodeSetup {
  key: string;
  cx: number;
  cy: number;
  w: number;
  h: number;
}
interface LineSetup {
  key: string;
  from: NodeSetup; // line's start node
  to: NodeSetup;   // line's end node (marker at this end)
  sw: number;
  startHead?: boolean;
}

interface Draft {
  key: string;
  start: EdgeEndInput;
  end: EdgeEndInput;
  markerStart?: string;
  markerEnd?: string;
  strokeWidth: number;
}

/** Build trimmed, spread drafts exactly like the render pipeline. */
function buildPipeline(lines: LineSetup[], minSep: number): Draft[] {
  const drafts: Draft[] = lines.map((l) => {
    const t = trimLineToNodes(
      l.from.cx, l.from.cy, l.from.w, l.from.h,
      l.to.cx, l.to.cy, l.to.w, l.to.h,
    );
    return {
      key: l.key,
      start: {
        nodeKey: l.from.key,
        cx: l.from.cx, cy: l.from.cy, w: l.from.w, h: l.from.h,
        x: t.x1, y: t.y1,
      },
      end: {
        nodeKey: l.to.key,
        cx: l.to.cx, cy: l.to.cy, w: l.to.w, h: l.to.h,
        x: t.x2, y: t.y2,
      },
      markerStart: l.startHead ? "url(#arrowhead)" : undefined,
      markerEnd: "url(#arrowhead)",
      strokeWidth: l.sw,
    };
  });
  const spreadInto = (pts: { x: number; y: number }[]) => {
    for (let i = 0; i < drafts.length; i++) {
      drafts[i].start.x = pts[2 * i].x;
      drafts[i].start.y = pts[2 * i].y;
      drafts[i].end.x = pts[2 * i + 1].x;
      drafts[i].end.y = pts[2 * i + 1].y;
    }
  };
  spreadInto(spreadEdgeEnds(drafts.flatMap((d) => [d.start, d.end]), minSep));
  reconcilePairLanes(drafts);
  resolveSharedCrossings(drafts);
  const relaxed = separateHeadTips(
    drafts.map((d) => ({
      key: d.key,
      start: d.start,
      end: d.end,
      strokeWidth: d.strokeWidth,
      hasStartHead: d.markerStart !== undefined,
      hasEndHead: d.markerEnd !== undefined,
    })),
  );
  for (let i = 0; i < drafts.length; i++) {
    drafts[i].start.x = relaxed[i].start.x;
    drafts[i].start.y = relaxed[i].start.y;
    drafts[i].end.x = relaxed[i].end.x;
    drafts[i].end.y = relaxed[i].end.y;
  }
  reconcilePairLanes(drafts);
  resolveSharedCrossings(drafts);
  // Allocation runs after the lane work: a metric re-lane can pair a
  // head with a buried anchor without owning the press invariant.
  allocateAnchorFaces(drafts, minSep);
  floatHiddenHeads(drafts);
  return drafts;
}

const boxOf = (n: NodeSetup) => ({ cx: n.cx, cy: n.cy, w: n.w, h: n.h });

function endIsVisible(draft: Draft, side: "s" | "e", setup: LineSetup): boolean {
  const box = boxOf(side === "s" ? setup.from : setup.to);
  const otherX = side === "s" ? draft.end.x : draft.start.x;
  const otherY = side === "s" ? draft.end.y : draft.start.y;
  const ax = side === "s" ? draft.start.x : draft.end.x;
  const ay = side === "s" ? draft.start.y : draft.end.y;
  const hasHead = side === "s" ? draft.markerStart !== undefined : draft.markerEnd !== undefined;
  if (!hasHead) {
    // Bare foot: the first 2 snake units of the span must be outside.
    const dx = otherX - ax;
    const dy = otherY - ay;
    const len = Math.hypot(dx, dy);
    if (!(len > 0)) return true;
    const qx = ax + (dx / len) * Math.min(2 * draft.strokeWidth, len * 0.5);
    const qy = ay + (dy / len) * Math.min(2 * draft.strokeWidth, len * 0.5);
    const hw = box.w / 2;
    const hh = box.h / 2;
    const qdx = qx - box.cx;
    const qdy = qy - box.cy;
    return !(Math.abs(qdx) < hw && Math.abs(qdy) < hh);
  }
  return (
    headDepth(ax, ay, otherX, otherY, draft.strokeWidth, box) <=
    TIP_ALLOWANTW * draft.strokeWidth
  );
}

function assertAllHeadedVisible(drafts: Draft[], setups: LineSetup[], label: string) {
  let hidden = 0;
  const byKey = new Map(setups.map((l) => [l.key, l]));
  for (const d of drafts) {
    const s = byKey.get(d.key)!;
    for (const side of ["s", "e"] as const) {
      if (endIsVisible(d, side, s)) continue;
      hidden += 1;
      console.log(
        `   hidden: ${d.key} side ${side} at ${
          side === "s" ? `${d.start.x.toFixed(1)},${d.start.y.toFixed(1)}` : `${d.end.x.toFixed(1)},${d.end.y.toFixed(1)}`
        }`,
      );
    }
  }
  ok(hidden, 0, `${label}: every head visible, no diving end`);
}

// --- 1. The live two-node opposite-direction bundle -------------------
// Exact geometry captured from the running app: tag:limit-test and
// tag:my-hardware with a mesh line one way and an ssh line the other.
// Before the fix both anchors crowd toward my-hardware's top-left
// corner, the lines cross, and the grey arrowhead hides behind the
// node's top face.
{
  const limit: NodeSetup = { key: "limit", cx: -46.51, cy: 177.95, w: 112.4, h: 41 };
  const myhw: NodeSetup = { key: "myhw", cx: 116.85, cy: 152.52, w: 72.8, h: 55 };
  const lines: LineSetup[] = [
    { key: "mesh", from: limit, to: myhw, sw: 2 },
    { key: "ssh", from: myhw, to: limit, sw: 2 },
  ];
  const drafts = buildPipeline(lines, 14);
  assertAllHeadedVisible(drafts, lines, "live pair bundle");
  const properlyCross =
    segmentsCrossProper(
      drafts[0].start.x, drafts[0].start.y, drafts[0].end.x, drafts[0].end.y,
      drafts[1].start.x, drafts[1].start.y, drafts[1].end.x, drafts[1].end.y,
    );
  ok(properlyCross, false, "live pair bundle: lines do not cross");
}

// --- 2. Crowded hub with arrivals from all sides ----------------------
// my-hardware carries lines to/from six neighbors; several heads plus
// bare feet compete for the border. The face-aware pass must give every
// arrival a press-into slot without stacking feet.
{
  const hub: NodeSetup = { key: "hub", cx: 400, cy: 300, w: 90, h: 60 };
  const far = (k: string, cx: number, cy: number, w = 120, h = 50): NodeSetup => ({
    key: k, cx, cy, w, h,
  });
  const lines: LineSetup[] = [
    { key: "in-west", from: far("w", 80, 320), to: hub, sw: 2 },
    { key: "in-north", from: far("n", 380, 40), to: hub, sw: 2 },
    { key: "in-north2", from: far("n2", 300, 20), to: hub, sw: 2 },
    { key: "in-north3", from: far("n3", 460, 30), to: hub, sw: 2 },
    { key: "out-east1", from: hub, to: far("e1", 700, 280), sw: 2 },
    { key: "out-east2", from: hub, to: far("e2", 720, 330), sw: 2 },
    { key: "out-south1", from: hub, to: far("s1", 420, 560), sw: 2 },
    { key: "out-south2", from: hub, to: far("s2", 360, 560), sw: 2 },
  ];
  const drafts = buildPipeline(lines, 14);
  assertAllHeadedVisible(drafts, lines, "crowded hub");
  // No pair of lines between the same two nodes crosses.
  let bundleCrossings = 0;
  for (let i = 0; i < drafts.length; i++) {
    for (let j = i + 1; j < drafts.length; j++) {
      const a = drafts[i];
      const b = drafts[j];
      const shared = [a.start.nodeKey, a.end.nodeKey].filter(
        (k) => k === b.start.nodeKey || k === b.end.nodeKey,
      );
      if (shared.length !== 2) continue;
      if (
        segmentsCrossProper(
          a.start.x, a.start.y, a.end.x, a.end.y,
          b.start.x, b.start.y, b.end.x, b.end.y,
        )
      ) {
        bundleCrossings += 1;
      }
    }
  }
  ok(bundleCrossings, 0, "crowded hub: no same-pair crossing");
}

// --- 3. A diving tail gets re-slotted ---------------------------------
// A single headless line whose natural foot would make its span dive
// under the node body (source below, foot on the top face) must leave.
{
  const node: NodeSetup = { key: "n", cx: 300, cy: 200, w: 100, h: 60 };
  const anchor: NodeSetup = { key: "a", cx: 320, cy: 260.5, w: 120, h: 40 };
  const lines: LineSetup[] = [
    { key: "dive", from: node, to: anchor, sw: 2, startHead: true },
  ];
  const drafts = buildPipeline(lines, 14);
  const d = drafts[0];
  // Direct probe: the span's near point must be outside.
  const box = boxOf(node);
  const dx = d.end.x - d.start.x;
  const dy = d.end.y - d.start.y;
  const len = Math.hypot(dx, dy);
  const qx = d.start.x + (dx / len) * 4;
  const qy = d.start.y + (dy / len) * 4;
  const hw = box.w / 2;
  const hh = box.h / 2;
  const diving = Math.abs(qx - box.cx) < hw && Math.abs(qy - box.cy) < hh;
  ok(diving, false, "diving tail: span leaves the body");
  assertAllHeadedVisible(drafts, lines, "diving tail");
}

// --- 4. Overlapping bodies collapse without churn ---------------------
{
  const a: NodeSetup = { key: "a", cx: 300, cy: 200, w: 100, h: 60 };
  const b: NodeSetup = { key: "a2", cx: 300, cy: 200, w: 100, h: 60 };
  const lines: LineSetup[] = [{ key: "same", from: a, to: b, sw: 2 }];
  const drafts = buildPipeline(lines, 14);
  ok(
    Number.isFinite(drafts[0].start.x) && Number.isFinite(drafts[0].end.x),
    true,
    "collapsed bodies: finite geometry",
  );
}

// --- 5. allocateAnchorFaces churn not (valid arrangements untouched) ---
{
  const hub: NodeSetup = { key: "h", cx: 200, cy: 200, w: 90, h: 60 };
  const east: NodeSetup = { key: "e", cx: 420, cy: 200, w: 90, h: 50 };
  const west: NodeSetup = { key: "w", cx: -20, cy: 200, w: 90, h: 50 };
  const drafts = buildPipeline(
    [
      { key: "go-east", from: hub, to: east, sw: 2 },
      { key: "go-west", from: east, to: hub, sw: 2 },
      { key: "come-west", from: west, to: hub, sw: 2 },
    ],
    14,
  );
  const before = JSON.stringify(drafts.map((d) => ({ s: { x: d.start.x, y: d.start.y }, e: { x: d.end.x, y: d.end.y } })));
  allocateAnchorFaces(drafts, 14);
  const after = JSON.stringify(drafts.map((d) => ({ s: { x: d.start.x, y: d.start.y }, e: { x: d.end.x, y: d.end.y } })));
  ok(after, before, "already-valid ends: allocation churns nothing");
}

// --- 6. Wrong-face end is re-slotted to a face it presses into --------
{
  // Node A anchored on B's top face while the line arrives from
  // below-left: a plain trim would park the anchor along the center ray
  // at the wrong face when A sits to the upper-left of B ... simulate a
  // hub that allocated its foot straight up (top face) while the other
  // node is directly below: the head would read pointing away from the
  // node. Build such a draft by hand and give it to the allocator.
  const node: NodeSetup = { key: "n", cx: 300, cy: 200, w: 100, h: 60 };
  const other: NodeSetup = { key: "o", cx: 300, cy: 380, w: 100, h: 40 };
  const draft: Draft = {
    key: "misface",
    start: {
      nodeKey: "o", cx: other.cx, cy: other.cy, w: other.w, h: other.h,
      x: other.cx, y: other.cy - other.h / 2,
    },
    end: {
      nodeKey: "n", cx: node.cx, cy: node.cy, w: node.w, h: node.h,
      x: node.cx + 10, y: node.cy - node.h / 2,   // top-face foot
    },
    markerEnd: "url(#arrowhead)",
    strokeWidth: 2,
  };
  const drafts = [draft];
  allocateAnchorFaces(drafts, 14, BORDER_GAP);
  // The end's triangle must not sink deeper than the tip allowance.
  const box = boxOf(node);
  const depth = headDepth(
    drafts[0].end.x, drafts[0].end.y,
    drafts[0].start.x, drafts[0].start.y,
    drafts[0].strokeWidth,
    box,
  );
  ok(depth <= TIP_ALLOWANTW * drafts[0].strokeWidth, true, `misface end gets a press-into face (depth ${depth.toFixed(2)})`);
}

// --- 7. A bare tail never floats; a diving tail re-slots while touching ---
// Regression: the bare-foot probe once measured the span direction
// backwards, so every legitimately-departing tail read as a diver and
// the float fallback detached line starts from their origin nodes.
{
  const node: NodeSetup = { key: "n", cx: 300, cy: 200, w: 100, h: 60 };
  const other: NodeSetup = { key: "o", cx: 300, cy: 380, w: 100, h: 40 };
  const draft: Draft = {
    key: "tail-dive",
    start: {
      nodeKey: "n", cx: node.cx, cy: node.cy, w: node.w, h: node.h,
      x: node.cx + 10, y: node.cy - node.h / 2,   // top-face tail, span dives
    },
    end: {
      nodeKey: "o", cx: other.cx, cy: other.cy, w: other.w, h: other.h,
      x: other.cx, y: other.cy - other.h / 2,
    },
    markerEnd: "url(#arrowhead)",
    strokeWidth: 2,
  };
  const drafts = [draft];
  allocateAnchorFaces(drafts, 14, BORDER_GAP);
  floatHiddenHeads(drafts);
  const s = drafts[0].start;
  // Touching: the tail anchor sits on the node's (rounded) border —
  // corner-arc anchors included, so use the rounded-rect SDF.
  const sdfTouch = (px: number, py: number): number => {
    const hw = node.w / 2, hh = node.h / 2, c = 8;
    const dx = Math.abs(px - node.cx) - (hw - c);
    const dy = Math.abs(py - node.cy) - (hh - c);
    return (
      Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) +
      Math.min(Math.max(dx, dy), 0) -
      c
    );
  };
  ok(Math.abs(sdfTouch(s.x, s.y)) <= 0.6, true, `diving tail stays anchored (${s.x.toFixed(1)},${s.y.toFixed(1)})`);
  // And the span now leaves the body: the near point is outside.
  const box = boxOf(node);
  const dx = drafts[0].end.x - s.x;
  const dy = drafts[0].end.y - s.y;
  const len = Math.hypot(dx, dy);
  const qx = s.x + (dx / len) * 4;
  const qy = s.y + (dy / len) * 4;
  const hw = box.w / 2;
  const hh = box.h / 2;
  const diving = Math.abs(qx - box.cx) < hw && Math.abs(qy - box.cy) < hh;
  ok(diving, false, "diving tail: span leaves the body after re-slot");
}

// --- 8. Legitimate tails are never flagged as divers --------------------
// The probe regression also flipped legit tails into violations, so a
// clean single-tail line must pass through the pipeline untouched.
{
  const from: NodeSetup = { key: "f", cx: 200, cy: 180, w: 90, h: 50 };
  const to: NodeSetup = { key: "t", cx: 460, cy: 300, w: 110, h: 50 };
  const drafts = buildPipeline(
    [{ key: "clean", from, to, sw: 2 }],
    14,
  );
  const s = drafts[0].start;
  const sdfTouch = (px: number, py: number): number => {
    const hw = from.w / 2, hh = from.h / 2, c = 8;
    const dx = Math.abs(px - from.cx) - (hw - c);
    const dy = Math.abs(py - from.cy) - (hh - c);
    return (
      Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) +
      Math.min(Math.max(dx, dy), 0) -
      c
    );
  };
  ok(Math.abs(sdfTouch(s.x, s.y)) <= 0.6, true, `clean tail touches its origin (${s.x.toFixed(1)},${s.y.toFixed(1)})`);
}

// --- 9. Corner-touch: anchors near rounded corners touch the border ----
// Nodes render with rounded corners (rx 8); contour math that models a
// sharp rect parks corner-adjacent anchors in the wedge outside the
// rounded arc, and the line visibly fails to touch its node. The
// signed-distance function of the rounded rect must read ~0 at every
// trimmed anchor.
{
  // Standard rounded-rect SDF (border ⟺ 0, negative inside).
  const dist = (px: number, py: number): number => {
    const hw = 50, hh = 30, c = 8;
    const dx = Math.abs(px) - (hw - c);
    const dy = Math.abs(py) - (hh - c);
    const qx = Math.max(dx, 0);
    const qy = Math.max(dy, 0);
    return Math.hypot(qx, qy) + Math.min(Math.max(dx, dy), 0) - c;
  };
  // contourFootAt along corner-ish angles must sit on the rounded border.
  for (const deg of [15, 25, 35, 55, 65, 155, 335]) {
    const t = (deg * Math.PI) / 180;
    const p = contourFootAt(0, 0, 50, 30, t, 0);
    ok(Math.abs(dist(p.x, p.y)) <= 1e-6, true, `contour foot θ=${deg}° on rounded border (d=${dist(p.x, p.y).toFixed(3)})`);
  }
  // A center-to-center trim through a corner direction too.
  const a: NodeSetup = { key: "a", cx: 0, cy: 0, w: 100, h: 60 };
  const b: NodeSetup = { key: "b", cx: 400, cy: 180, w: 100, h: 60 };
  const e = trimLineToNodes(a.cx, a.cy, a.w, a.h, b.cx, b.cy, b.w, b.h);
  ok(Math.abs(dist(e.x1, e.y1)) <= 1e-6, true, `trim start touches rounded border (d=${dist(e.x1, e.y1).toFixed(3)})`);
  ok(Math.abs(dist(e.x2 - b.cx, e.y2 - b.cy)) <= 1e-6, true, `trim end touches rounded border (d=${dist(e.x2 - b.cx, e.y2 - b.cy).toFixed(3)})`);
}

if (fails > 0) {
  console.log(`${fails} FAILURE(S)`);
  process.exit(1);
}
console.log("ALL HEAD VISIBILITY TESTS PASS");
