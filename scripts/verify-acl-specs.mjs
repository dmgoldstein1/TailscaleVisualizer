#!/usr/bin/env node
/**
 * Unit tests for the ACL-specific-edge helpers (client/src/lib/graphLayouts.ts).
 * Run with: npx tsx scripts/verify-acl-specs.mjs
 */
import {
  ACL_SPEC_PALETTE,
  aclSpecKey,
  aclSpecUnrestricted,
  aclSpecLabel,
  assignAclSpecColors,
  parallelEdgeOffset,
  shiftPairPerpendicular,
} from "../client/src/lib/graphLayouts.ts";

let fails = 0;
/** Check actual equals expected (deepStrictEqual for objects). */
function eq(actual, expected, label) {
  const same =
    typeof expected === "object" && expected !== null
      ? JSON.stringify(actual) === JSON.stringify(expected)
      : actual === expected;
  if (same) {
    console.log(`✅ ${label}`);
  } else {
    fails += 1;
    console.log(`❌ ${label}: got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);
  }
}

// --- aclSpecKey: canonical proto|ports identity -----------------------
eq(aclSpecKey("tcp", "2222"), "tcp|2222", "specKey tcp 2222");
eq(aclSpecKey(" TCP ", " 22,80 "), "tcp|22,80", "specKey trims whitespace + lowercases proto");
eq(aclSpecKey(undefined, undefined), "*|*", "specKey defaults to wildcard");
eq(aclSpecKey("", ""), "*|*", "specKey empty strings are wildcard");
eq(aclSpecKey("udp", ""), "udp|*", "specKey empty ports -> wildcard ports");

// --- aclSpecUnrestricted: general-transport "*" rules render as gray ---
eq(aclSpecUnrestricted("tcp", "*"), true, "tcp:* is unrestricted");
eq(aclSpecUnrestricted("*", "*"), true, "*:* is unrestricted");
eq(aclSpecUnrestricted("udp", "*"), true, "udp:* is unrestricted");
eq(aclSpecUnrestricted("tcp", "2222"), false, "tcp port rule is specific");
eq(aclSpecUnrestricted("ssh", "*"), false, "ssh:* is specific, not all traffic");
eq(aclSpecUnrestricted("icmp", "*"), false, "icmp:* is specific");

// --- aclSpecLabel ------------------------------------------------------
eq(aclSpecLabel("*|*"), "all traffic", "label all traffic");
eq(aclSpecLabel("tcp|*"), "all tcp", "label all tcp");
eq(aclSpecLabel("*|22,80"), "ports 22,80", "label any-proto ports");
eq(aclSpecLabel("tcp|2222"), "tcp 2222", "label tcp 2222");
eq(aclSpecLabel("ssh|*"), "ssh", "label ssh");
eq(aclSpecLabel("ssh|22"), "ssh 22", "label ssh 22");

// --- assignAclSpecColors: deterministic, sorted, cycles the palette ---
{
  const keys = ["tcp|443", "udp|53", "tcp|2222"];
  const a = assignAclSpecColors(keys);
  const b = assignAclSpecColors([...keys].reverse());
  eq(a.order, ["tcp|2222", "tcp|443", "udp|53"], "spec order sorted lexicographically");
  eq(
    [...a.colors.values()],
    [...b.colors.values()],
    "color assignment independent of input order",
  );
  eq(a.colors.get("tcp|2222"), ACL_SPEC_PALETTE[0], "first spec gets palette[0]");
  eq(a.colors.get("tcp|443"), ACL_SPEC_PALETTE[1], "second spec gets palette[1]");
  const many = ["a|1", "a|2", "a|3", "a|4", "a|5", "a|6", "a|7"];
  const c = assignAclSpecColors(many);
  eq(
    c.colors.get("a|7"),
    c.colors.get("a|1"),
    "palette cycles beyond 6 specs",
  );
  eq(many.length === c.order.length, true, "all unique specs retained");
}

// --- parallelEdgeOffset: symmetric fan around the center line ---------
eq(parallelEdgeOffset(0, 1), 0, "single line has no offset");
eq(parallelEdgeOffset(0, 2), -1.6, "first of two offsets left");
eq(parallelEdgeOffset(1, 2), 1.6, "second of two offsets right");
eq(parallelEdgeOffset(1, 3, 3), 0, "middle of three stays centered");
eq(parallelEdgeOffset(0, 3, 10), -10, "custom spacing respected");

// --- shiftPairPerpendicular: parallel displacement of both ends -------
eq(
  shiftPairPerpendicular(0, 0, 10, 0, 5),
  { ax: 0, ay: 5, bx: 10, by: 5 },
  "horizontal axis shifts up/down perpendicular",
);
eq(
  shiftPairPerpendicular(0, 0, 0, 0, 7),
  { ax: 0, ay: 0, bx: 0, by: 0 },
  "zero-length axis returns unchanged",
);
eq(
  shiftPairPerpendicular(1, 2, 7, 10, 0),
  { ax: 1, ay: 2, bx: 7, by: 10 },
  "zero offset is a no-op",
);
{
  const s = shiftPairPerpendicular(0, 0, 3, 4, 10);
  const stillParallel =
    Math.abs((s.bx - s.ax) - 3) < 1e-9 && Math.abs((s.by - s.ay) - 4) < 1e-9;
  eq(stillParallel, true, "shifted segment stays parallel (length preserved)");
  const dist =
    Math.abs(Math.hypot(s.ax - 0, s.ay - 0) - 10) < 1e-9 &&
    Math.abs(Math.hypot(s.bx - 3, s.by - 4) - 10) < 1e-9;
  eq(dist, true, "every point displaced exactly `offset` from its origin");
}

// --- palette sanity: no collisions with meaningful status hues --------
{
  const forbidden = [
    "hsl(240", // gray mesh
    "hsl(217, 91%, 60%)", // blue permitted-idle
    "hsl(158", // green connected
    "hsl(43", // yellow unstable
    "hsl(0", // red error
  ];
  const bad = ACL_SPEC_PALETTE.filter((c) =>
    forbidden.some((f) => c.startsWith(f)),
  );
  eq(bad.length, 0, "palette avoids gray/blue/green/yellow/red");
  eq(new Set(ACL_SPEC_PALETTE).size, ACL_SPEC_PALETTE.length, "palette colors all distinct");
}

console.log(
  fails === 0
    ? "\nAll ACL spec-edge helper tests passed."
    : `\n${fails} test(s) FAILED.`,
);
process.exit(fails === 0 ? 0 : 1);
