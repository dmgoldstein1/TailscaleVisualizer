#!/usr/bin/env node
/**
 * Unit tests for layout position stability (client/src/lib/graphLayouts.ts).
 * Guards the fix for: a device flipping online/offline must never move
 * nodes, and genuine topology changes must relax from the previous
 * arrangement instead of teleporting to the circular seed.
 * Run with: npx tsx scripts/verify-layout-stability.mjs
 */
import { computeForcePositions } from "../client/src/lib/graphLayouts.ts";

let fails = 0;
function ok(actual, expected, label) {
  if (actual === expected) {
    console.log(`✅ ${label}`);
  } else {
    fails += 1;
    console.log(`❌ ${label}: got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);
  }
}

// Synthetic tailnet: 8 devices, clique-ish mesh (what the server builds
// from currently-connected devices), node 8 isolated until we add it.
const make = (n) => {
  const devices = [];
  for (let i = 1; i <= n; i++) {
    devices.push({
      id: i,
      tailscaleId: `90000000000${i}`,
      name: `node-${i}.example.ts.net`,
      ipAddress: `100.64.0.${i}`,
    });
  }
  return devices;
};
const mesh = (ids) =>
  ids.flatMap((a, i) =>
    ids.slice(i + 1).map((b) => ({
      id: `${a}-${b}`,
      fromDeviceId: a,
      toDeviceId: b,
      status: "active",
    })),
  );

const dev8 = make(8);
const dev7 = dev8.slice(0, 7);
const mesh7 = mesh([1, 2, 3, 4, 5, 6, 7]);
const mesh8 = mesh([1, 2, 3, 4, 5, 6, 7, 8]);

const maxDelta = (a, b) => {
  let m = 0;
  for (const [id, p] of a) {
    const q = b.get(id);
    if (!q) return Infinity;
    m = Math.max(m, Math.hypot(p.x - q.x, p.y - q.y));
  }
  return m;
};

// 1) Determinism is independent of the payload order.
{
  const shuffled = [...make(7)].sort(() => 0.42 - Math.random());
  const a = computeForcePositions(dev7, mesh7);
  const b = computeForcePositions(shuffled, mesh7);
  ok(maxDelta(a, b) < 1e-9, true, "device payload order never changes the layout");
}

// 2) Re-solving with identical inputs must not move anything (this is
//    what lets a status-only poll keep every node exactly in place).
{
  const p1 = computeForcePositions(dev8, mesh8);
  const p2 = computeForcePositions(dev8, mesh8, undefined, undefined, undefined, p1);
  ok(maxDelta(p1, p2) < 0.02, true, `re-solve from previous is stable (maxΔ ${maxDelta(p1, p2).toFixed(4)}px)`);
}

// 3) Drift halts: successive incremental solves converge, never crawl.
{
  const p1 = computeForcePositions(dev8, mesh8);
  const p2 = computeForcePositions(dev8, mesh8, undefined, undefined, undefined, p1);
  const p3 = computeForcePositions(dev8, mesh8, undefined, undefined, undefined, p2);
  ok(maxDelta(p2, p3) < 0.02, true, `drift halts between incremental solves (maxΔ ${maxDelta(p2, p3).toFixed(4)}px)`);
}

// 4) Genuinely new topology relaxes from the previous arrangement rather
//    than teleporting to the circular seed: seeding with a far-away
//    arrangement must change the outcome vs. a fresh solve (proving the
//    previous map is honored), and every node stays in-bounds.
{
  const fresh = computeForcePositions(dev8, mesh8);
  const far = new Map([...fresh].map(([id, p]) => [id, { x: p.x + 180, y: p.y + 120 }]));
  const seeded = computeForcePositions(dev8, mesh8, undefined, undefined, undefined, far);
  ok(maxDelta(fresh, seeded) > 1, true, "previous positions are consumed as the solve seed");

  let inBounds = true;
  const W = 800;
  const H = 600;
  for (const [, p] of seeded) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) inBounds = false;
    if (p.x < 0 || p.x > W || p.y < 0 || p.y > H) inBounds = false;
  }
  ok(inBounds, true, "incrementally seeded solve stays finite and clamped");
}

// 5) The de-overlap guarantee still holds for incrementally seeded solves
//    (node bodies never intersect).
{
  const prev = computeForcePositions(dev7, mesh7);
  const grown = computeForcePositions(dev8, mesh8, undefined, undefined, undefined, prev);
  let clear = true;
  for (let i = 1; i <= 8 && clear; i++) {
    for (let j = i + 1; j <= 8; j++) {
      const a = grown.get(i);
      const b = grown.get(j);
      // No measurer => half-size 40 per axis; bodies must separate on at
      // least one axis by the full 80px span (2px tolerance).
      if (Math.abs(a.x - b.x) < 78 && Math.abs(a.y - b.y) < 78) {
        clear = false;
        break;
      }
    }
  }
  ok(clear, true, "incremental solve still de-overlaps every node body");
}

console.log(
  fails === 0
    ? "\nAll layout stability tests passed."
    : `\n${fails} test(s) FAILED.`,
);
process.exit(fails === 0 ? 0 : 1);
