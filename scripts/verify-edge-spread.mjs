#!/usr/bin/env node
/**
 * Unit tests for edge-endpoint spreading (client/src/lib/graphLayouts.ts).
 * Guards the fix for: several arrowheads converging on a node — or
 * several lines leaving it — must never overlap. Ends sharing a node
 * border are fanned apart to at least EDGE_END_MIN_SEP chord distance,
 * keep their angular order, and stay exactly on the border+gap contour.
 * Also covers fitMarkersToLength: the two heads of a double-headed
 * line shorter than both marker reaches must never intersect.
 * Run with: npx tsx scripts/verify-edge-spread.mjs
 */
import {
  spreadEdgeEnds,
  fitMarkersToLength,
  markerHeadTriangle,
  headTrianglesIntersect,
  separateHeadTips,
  groupAclSpecs,
  contourXYToS,
  contourPerimeter,
  BORDER_GAP,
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
function okNear(actual, expected, tol, label) {
  if (Math.abs(actual - expected) <= tol) {
    console.log(`✅ ${label}`);
  } else {
    fails += 1;
    console.log(`❌ ${label}: got ${actual}, want ${expected} ± ${tol}`);
  }
}

const MIN_SEP = 12;
// Hub node at the origin, 100×60 body.
const hub = (x, y) => ({ nodeKey: "hub", cx: 0, cy: 0, w: 100, h: 60, x, y });
const ang = (p) => Math.atan2(p.y, p.x);
// HeadLineInput endpoints stripped to plain points.
const plainOf = (l) => ({
  start: { x: l.start.x, y: l.start.y },
  end: { x: l.end.x, y: l.end.y },
});
// True when any two heads of DIFFERENT lines intersect (same-line
// pairs belong to fitMarkersToLength, not to tip relaxation).
function crossPairsIntersect(outs, metas) {
  const tris = [];
  outs.forEach((o, i) => {
    const m = metas[i];
    const dx = o.end.x - o.start.x;
    const dy = o.end.y - o.start.y;
    const len = Math.hypot(dx, dy);
    if (!(len > 0)) return;
    const ux = dx / len;
    const uy = dy / len;
    if (m.hasStartHead)
      tris.push({
        key: i,
        t: markerHeadTriangle(o.start.x, o.start.y, ux, uy, m.strokeWidth, true),
      });
    if (m.hasEndHead)
      tris.push({
        key: i,
        t: markerHeadTriangle(o.end.x, o.end.y, ux, uy, m.strokeWidth, false),
      });
  });
  for (let a = 0; a < tris.length; a++) {
    for (let b = a + 1; b < tris.length; b++) {
      if (tris[a].key === tris[b].key) continue;
      if (headTrianglesIntersect(tris[a].t, tris[b].t)) return true;
    }
  }
  return false;
}

// 1) A lone end on a node keeps its exact attachment point.
{
  const lone = [hub(50, 0)];
  const out = spreadEdgeEnds(lone, MIN_SEP);
  ok(out.length, 1, "single end: one result");
  ok(out[0].x, 50, "single end: x untouched");
  ok(out[0].y, 0, "single end: y untouched");
}

// 2) Empty input stays empty.
{
  ok(spreadEdgeEnds([], MIN_SEP).length, 0, "empty input: empty output");
}

// 3) Three identical converging ends fan out to >= minSep chord, and
//    every output sits exactly on the border+gap contour.
{
  const ends = [hub(50, 0), hub(50, 0), hub(50, 0)];
  const out = spreadEdgeEnds(ends, MIN_SEP);
  let minChord = Infinity;
  for (let i = 0; i < out.length; i++) {
    for (let j = i + 1; j < out.length; j++) {
      minChord = Math.min(
        minChord,
        Math.hypot(out[i].x - out[j].x, out[i].y - out[j].y),
      );
    }
  }
  ok(minChord >= MIN_SEP - 1e-6, true, "converging trio: chord >= minSep");
  let onBorder = true;
  // Border check via the rounded-rect SDF (nodes render with rx 8 —
  // the contour model must match the rendered border, corners included).
  for (const p of out) {
    const c = 8;
    const dx = Math.abs(p.x) - (50 - c);
    const dy = Math.abs(p.y) - (30 - c);
    const d =
      Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) +
      Math.min(Math.max(dx, dy), 0) -
      c - BORDER_GAP;
    if (Math.abs(d) > 1e-6) onBorder = false;
  }
  ok(onBorder, true, "converging trio: all ends on border+gap");
  const thetas = out.map(ang).sort((a, b) => a - b);
  ok(thetas[1] - thetas[0] > 0.01, true, "converging trio: distinct angles");
}

// 4) Order preservation: near-collinear ends keep their cyclic order
//    and satisfy every consecutive requirement.
{
  const r = 100;
  const mk = (deg) => {
    const t = (deg * Math.PI) / 180;
    return hub(r * Math.cos(t), r * Math.sin(t));
  };
  const ends = [mk(0), mk(5), mk(10), mk(180)];
  const out = spreadEdgeEnds(ends, MIN_SEP);
  const need = 2 * Math.asin(MIN_SEP / (2 * r));
  const thetas = out.map(ang).sort((a, b) => a - b);
  let gapsOk = true;
  for (let k = 0; k < thetas.length; k++) {
    const a = thetas[k];
    const b = thetas[(k + 1) % thetas.length] + (k === thetas.length - 1 ? 2 * Math.PI : 0);
    if (b - a < need - 1e-9) gapsOk = false;
  }
  ok(gapsOk, true, "near-collinear ends: every gap >= required arc");
  // The far end (180°) must still be the last one, not wrapped around.
  // (atan2 of a left-pointing foot yields −π for a −0.0 y residue, so
  // normalize to [0, 2π) before the max.)
  const norm = (a) => (a < 0 ? a + 2 * Math.PI : a);
  okNear(Math.max(...out.map((p) => norm(ang(p)))), Math.PI, 0.05, "far end: stays on its side");
}

// 5) Over-subscribed hub (60 identical ends, requirements exceed the
//    contour): equal tiling in ARC LENGTH instead of churning.
{
  const ends = [];
  for (let i = 0; i < 60; i++) ends.push(hub(50, 0));
  const out = spreadEdgeEnds(ends, MIN_SEP);
  // gaps measured in contour arc length (the tiling domain)
  const sOf = (p) => contourXYToS(p.x, p.y, 50, 30);
  const ss = out.map(sOf).sort((a, b) => a - b);
  let minGap = Infinity;
  let maxGap = 0;
  for (let k = 0; k < ss.length; k++) {
    const a = ss[k];
    const b = ss[(k + 1) % ss.length] + (k === ss.length - 1 ? contourPerimeter(50, 30) : 0);
    minGap = Math.min(minGap, b - a);
    maxGap = Math.max(maxGap, b - a);
  }
  const tile = contourPerimeter(50, 30) / 60;
  ok(minGap > tile - 0.01, true, "oversubscribed hub: min gap near tile");
  ok(maxGap < tile + 0.01, true, "oversubscribed hub: max gap near tile");
  ok(out.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y)), true, "oversubscribed hub: all finite");
}

// 6) Collapsed ends (overlapping bodies, r < 1) stay at the center
//    while the other ends still spread around them.
{
  const ends = [hub(0, 0), hub(50, 0), hub(50, 0)];
  const out = spreadEdgeEnds(ends, MIN_SEP);
  ok(out[0].x, 0, "collapsed end: x untouched");
  ok(out[0].y, 0, "collapsed end: y untouched");
  const chord = Math.hypot(out[1].x - out[2].x, out[1].y - out[2].y);
  ok(chord >= MIN_SEP - 1e-6, true, "collapsed peer: other ends still separate");
}

// 7) Ends on different nodes never interact.
{
  const other = { nodeKey: "far", cx: 500, cy: 0, w: 100, h: 60, x: 450, y: 0 };
  const out = spreadEdgeEnds([hub(50, 0), other], MIN_SEP);
  ok(out[0].x, 50, "foreign node: hub end untouched");
  ok(out[1].x, 450, "foreign node: far end untouched");
}

// 8) Deterministic: the same input always yields the same output.
{
  const ends = [];
  for (let i = 0; i < 25; i++) ends.push(hub(50, 0));
  const a = spreadEdgeEnds(ends, MIN_SEP);
  const b = spreadEdgeEnds(ends, MIN_SEP);
  ok(JSON.stringify(a) === JSON.stringify(b), true, "spread is deterministic");
}

// 9) fitMarkersToLength: single-headed lines pass through untouched,
//    however short.
{
  const out = fitMarkersToLength(5, 2, undefined, "url(#arrowhead-acl)");
  ok(out.markerStart, undefined, "single head: no start marker added");
  ok(out.markerEnd, "url(#arrowhead-acl)", "single head: end marker kept");
}

// 10) Long double-headed line: both full heads kept.
{
  const out = fitMarkersToLength(
    39, 2, "url(#arrowhead-acl-start)", "url(#arrowhead-acl)",
  );
  ok(out.markerStart, "url(#arrowhead-acl-start)", "long line: full start kept");
  ok(out.markerEnd, "url(#arrowhead-acl)", "long line: full end kept");
}

// 11) The reported case (32.8 units at strokeWidth 2): both heads shrink
//     instead of intersecting.
{
  const out = fitMarkersToLength(
    32.8, 2, "url(#arrowhead-spec-4-s)", "url(#arrowhead-spec-4)",
  );
  ok(out.markerStart, "url(#arrowhead-spec-4-s-sm)", "short line: small start");
  ok(out.markerEnd, "url(#arrowhead-spec-4-sm)", "short line: small end");
}

// 12) Shorter still: source head dropped, full target head kept.
{
  const out = fitMarkersToLength(
    22, 2, "url(#arrowhead-acl-start)", "url(#arrowhead-acl)",
  );
  ok(out.markerStart, undefined, "tiny line: start dropped");
  ok(out.markerEnd, "url(#arrowhead-acl)", "tiny line: full end kept");
}

// 13) Absurdly short: source head dropped, small target head kept.
{
  const out = fitMarkersToLength(
    10, 2, "url(#arrowhead-acl-start)", "url(#arrowhead-acl)",
  );
  ok(out.markerStart, undefined, "stub line: start dropped");
  ok(out.markerEnd, "url(#arrowhead-acl-sm)", "stub line: small end kept");
}

// 14) Thresholds scale with strokeWidth (1.5-width idle lines).
{
  const full = fitMarkersToLength(
    30, 1.5, "url(#arrowhead-acl-start)", "url(#arrowhead-acl)",
  );
  ok(full.markerStart, "url(#arrowhead-acl-start)", "sw=1.5 long: full start kept");
  const small = fitMarkersToLength(
    29.9, 1.5, "url(#arrowhead-acl-start)", "url(#arrowhead-acl)",
  );
  ok(small.markerStart, "url(#arrowhead-acl-start-sm)", "sw=1.5 short: small start");
}

// 15) separateHeadTips: distant lines pass through byte-identical.
{
  const mk = (key, y) => ({
    key,
    start: { nodeKey: "n1", cx: -100, cy: y, w: 60, h: 40, x: -65, y },
    end: { nodeKey: "n2", cx: 100, cy: y, w: 60, h: 40, x: 65, y },
    strokeWidth: 2,
    hasStartHead: false,
    hasEndHead: true,
  });
  const ins = [mk("a", 0), mk("b", 100)];
  const out = separateHeadTips(ins);
  const plain = (l) => ({
    start: { x: l.start.x, y: l.start.y },
    end: { x: l.end.x, y: l.end.y },
  });
  ok(JSON.stringify(out) === JSON.stringify(ins.map(plain)), true, "distant lines: untouched");
}

// 16) Head triangles: identical parallel heads intersect; heads 16
//     apart laterally do not.
{
  const h1 = markerHeadTriangle(0, 0, 1, 0, 2, false);
  const h2 = markerHeadTriangle(0, 12, 1, 0, 2, false);
  ok(headTrianglesIntersect(h1, h2), true, "parallel heads 12 apart: intersect");
  const h3 = markerHeadTriangle(0, 16, 1, 0, 2, false);
  ok(headTrianglesIntersect(h1, h3), false, "parallel heads 16 apart: clear");
  ok(headTrianglesIntersect(h1, h1), true, "identical heads: intersect");
}

// 17) separateHeadTips: parallel fan-out heads (same source, tips 12
//     apart) are walked apart until clear, with small movements.
{
  const mk = (key, y) => ({
    key,
    start: { nodeKey: "n1", cx: -100, cy: 0, w: 60, h: 40, x: -70, y: 0 },
    end: { nodeKey: "n2", cx: 100, cy: 0, w: 60, h: 40, x: 70, y },
    strokeWidth: 2,
    hasStartHead: false,
    hasEndHead: true,
  });
  const ins = [mk("a", -6), mk("b", 6)];
  const metas = ins.map((l) => ({
    strokeWidth: l.strokeWidth,
    hasStartHead: l.hasStartHead,
    hasEndHead: l.hasEndHead,
  }));
  ok(
    crossPairsIntersect(ins.map(plainOf), metas),
    true,
    "parallel fan: test setup collides",
  );
  const out = separateHeadTips(ins);
  ok(crossPairsIntersect(out, metas), false, "parallel fan: cleared");
  // Outputs stay on the target border and move only slightly.
  for (let i = 0; i < out.length; i++) {
    ok(Math.abs(out[i].end.x - 70) < 0.01 + 12, true, `parallel fan: end ${i} near border`);
    const moved = Math.hypot(
      out[i].end.x - ins[i].end.x,
      out[i].end.y - ins[i].end.y,
    );
    ok(moved > 0.5 && moved < 20, true, `parallel fan: end ${i} moved ${moved.toFixed(1)} (small, nonzero)`);
  }
}

// 18) separateHeadTips: converging (non-parallel) heads separate too.
{
  const mk = (key, sx, sy, ex, ey) => ({
    key,
    start: { nodeKey: "n1", cx: -100, cy: 0, w: 120, h: 120, x: sx, y: sy },
    end: { nodeKey: "n2", cx: 100, cy: 0, w: 120, h: 120, x: ex, y: ey },
    strokeWidth: 2,
    hasStartHead: false,
    hasEndHead: true,
  });
  const ins = [mk("a", -40, -10, 40, -2), mk("b", -40, 10, 40, 2)];
  const metas = ins.map((l) => ({
    strokeWidth: l.strokeWidth,
    hasStartHead: l.hasStartHead,
    hasEndHead: l.hasEndHead,
  }));
  ok(
    crossPairsIntersect(ins.map(plainOf), metas),
    true,
    "converging pair: test setup collides",
  );
  const out = separateHeadTips(ins);
  ok(crossPairsIntersect(out, metas), false, "converging pair: cleared");
}

// 19b) separateHeadTips models orthogonal L-path heads along their
//      final axis-aligned segment, not the straight-line diagonal.
{
  const mk = (key, sx, sy, ex, ey) => ({
    key,
    start: { nodeKey: "n1", cx: 0, cy: 0, w: 400, h: 400, x: sx, y: sy },
    end: { nodeKey: "n2", cx: 300, cy: 6, w: 200, h: 200, x: ex, y: ey },
    strokeWidth: 2,
    hasStartHead: false,
    hasEndHead: true,
    lPathHeads: true,
  });
  // Steep diagonal lines whose L-path heads both point east and
  // collide laterally at their adjacent tips (ends on the west border).
  const ins = [mk("a", 70, 100, 200, 0), mk("b", 70, -88, 200, 12)];
  const metas = ins.map((l) => ({
    strokeWidth: l.strokeWidth,
    hasStartHead: l.hasStartHead,
    hasEndHead: l.hasEndHead,
    lPathHeads: l.lPathHeads,
  }));
  const lHeads = (outs) => {
    const tris = [];
    outs.forEach((o, i) => {
      const dx = o.end.x - o.start.x;
      const dy = o.end.y - o.start.y;
      let ux = dx;
      let uy = dy;
      const len = Math.hypot(ux, uy);
      if (!(len > 0)) return;
      if (metas[i].lPathHeads && Math.abs(dx) >= 4 && Math.abs(dy) >= 4) {
        ux = Math.sign(dx);
        uy = 0;
      } else {
        ux /= len;
        uy /= len;
      }
      tris.push({
        key: i,
        t: markerHeadTriangle(o.end.x, o.end.y, ux, uy, metas[i].strokeWidth, false),
      });
    });
    return tris;
  };
  const lCross = (outs) => {
    const tris = lHeads(outs);
    for (let a = 0; a < tris.length; a++) {
      for (let b = a + 1; b < tris.length; b++) {
        if (tris[a].key !== tris[b].key && headTrianglesIntersect(tris[a].t, tris[b].t))
          return true;
      }
    }
    return false;
  };
  ok(lCross(ins.map(plainOf)), true, "L-path pair: test setup collides");
  const out = separateHeadTips(ins);
  ok(lCross(out), false, "L-path pair: cleared");
}

// 19) separateHeadTips: same-line heads are left alone (fitMarkers).
{
  const ins = [
    {
      key: "stub",
      start: { nodeKey: "n1", cx: -100, cy: 0, w: 60, h: 40, x: -65, y: 0 },
      end: { nodeKey: "n1", cx: -100, cy: 0, w: 60, h: 40, x: -55, y: 0 },
      strokeWidth: 2,
      hasStartHead: true,
      hasEndHead: true,
    },
  ];
  const out = separateHeadTips(ins);
  ok(
    JSON.stringify(out) === JSON.stringify(ins.map(plainOf)),
    true,
    "same-line heads: untouched",
  );
}

// 20) separateHeadTips is deterministic.
{
  const mk = (key, y) => ({
    key,
    start: { nodeKey: "n1", cx: -100, cy: 0, w: 60, h: 40, x: -65, y: 0 },
    end: { nodeKey: "n2", cx: 100, cy: 0, w: 60, h: 40, x: 65, y },
    strokeWidth: 2,
    hasStartHead: true,
    hasEndHead: true,
  });
  const ins = [mk("a", -6), mk("b", 0), mk("c", 6)];
  const a = separateHeadTips(ins);
  const b = separateHeadTips(ins);
  ok(JSON.stringify(a) === JSON.stringify(b), true, "tip relaxation is deterministic");
}

// groupAclSpecs: ssh-auth lines are always listed, even when an
// unrestricted grant covers the pair; other specs collapse.
{
  const ssh = (from, to, extra = {}) => ({
    from, to, via: "ssh[0]", proto: "ssh", ports: "*", ...extra,
  });
  const tcp = (from, to, ports) => ({
    from, to, via: "grants[1]", proto: "tcp", ports,
  });
  const all = (from, to) => ({ from, to, via: "grants[0]", proto: "*", ports: "*" });

  // Specific-only pair: ssh + tcp specs both listed, not unrestricted.
  let r = groupAclSpecs([ssh(1, 2), tcp(1, 2, "443")]);
  ok(r.unrestricted, false, "ssh+tcp443 pair is not unrestricted");
  ok(
    JSON.stringify(r.specs.map((s) => s.key).sort()),
    JSON.stringify(["ssh|*", "tcp|443"].sort()),
    "specific-only pair lists ssh and tcp specs",
  );

  // Unrestricted grant absorbs tcp specs but NOT ssh.
  r = groupAclSpecs([all(1, 2), ssh(1, 2), tcp(1, 2, "443")]);
  ok(r.unrestricted, true, "grants[0] pair is unrestricted");
  ok(
    JSON.stringify(r.specs.map((s) => s.key)),
    JSON.stringify(["ssh|*"]),
    "unrestricted pair keeps only the ssh-auth line",
  );

  // Unrestricted pair with no ssh: no specs at all (plain gray mesh).
  r = groupAclSpecs([all(1, 2), tcp(1, 2, "22")]);
  ok(r.unrestricted, true, "unrestricted without ssh");
  ok(r.specs.length, 0, "unrestricted pair without ssh lists no specs");
}

console.log(
  fails === 0
    ? "\nAll edge-spread tests passed."
    : `\n${fails} test(s) FAILED.`,
);
process.exit(fails === 0 ? 0 : 1);
