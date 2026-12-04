// --- ACL-permitted edge specs ----------------------------------------
// With a tailnet ACL loaded, a device pair either permits everything
// (an unrestricted rule renders as the standard gray mesh line) or only
// specific traffic (`proto|ports` specs get one colored parallel line
// per distinct spec, so e.g. tcp:2222 and tcp:2223 read as two lines).

/** Categorical colors for specific ACL specs. Chosen to avoid the
 *  already-meaningful hues: gray (mesh), blue (idle permitted),
 *  green/yellow/red (status). Colors repeat beyond 6 distinct specs in
 *  one view; the legend lists the specs in view. */
export const ACL_SPEC_PALETTE = [
  "hsl(280, 70%, 58%)", // violet
  "hsl(325, 75%, 50%)", // magenta
  "hsl(25, 95%, 48%)", // orange
  "hsl(185, 80%, 40%)", // teal
  "hsl(100, 65%, 38%)", // olive
  "hsl(230, 55%, 48%)", // navy
] as const;

/** Canonical spec identity: lowercase proto + whitespace-stripped ports. */
export function aclSpecKey(
  proto: string | undefined,
  ports: string | undefined,
): string {
  const p = (proto ?? "*").trim().toLowerCase() || "*";
  const q = (ports ?? "*").trim() || "*";
  return `${p}|${q}`;
}

/** True for an ssh[] accept rule: Tailscale-authenticated login (as a
 *  tailnet user), as opposed to a bare open port that still needs a
 *  password or key outside Tailscale's auth layer. */
export function isSshSpec(proto: string | undefined): boolean {
  return (proto ?? "").trim().toLowerCase() === "ssh";
}

export interface GroupedAclSpecs<T> {
  specs: { key: string; dirs: T[] }[];
  /** True when a non-ssh rule permits all traffic (plain gray mesh). */
  unrestricted: boolean;
}

/**
 * Group a permitted pair's distinct `proto:ports` specs for parallel
 * colored lines. SSH-auth lines are always listed, even when an
 * unrestricted grant covers the pair: being able to log in via
 * Tailscale is a distinct capability from having ports open, so it
 * keeps its own line instead of being absorbed by the gray mesh edge.
 */
export function groupAclSpecs<T extends { proto?: string; ports?: string }>(
  dirs: readonly T[],
): GroupedAclSpecs<T> {
  const sshDirs = dirs.filter((d) => isSshSpec(d.proto));
  const rest = dirs.filter((d) => !isSshSpec(d.proto));
  const unrestricted = rest.some((d) => aclSpecUnrestricted(d.proto, d.ports));
  const specs = new Map<string, T[]>();
  const addGrouped = (list: readonly T[]) => {
    for (const d of list) {
      const key = aclSpecKey(d.proto, d.ports);
      const group = specs.get(key);
      if (group) group.push(d);
      else specs.set(key, [d]);
    }
  };
  if (sshDirs.length > 0) addGrouped(sshDirs);
  if (!unrestricted) addGrouped(rest);
  return {
    specs: [...specs.entries()].map(([key, ds]) => ({ key, dirs: ds })),
    unrestricted,
  };
}

/** True for rules with no port bound on a general transport (all traffic
 *  for `*`/`tcp`/`udp`) — such pairs render as the plain gray mesh edge.
 *  App/aux-layer rules (`icmp`, `sctp`…) keep their own colored line. */
const BROAD_PROTOS = new Set(["*", "tcp", "udp"]);

export function aclSpecUnrestricted(
  proto: string | undefined,
  ports: string | undefined,
): boolean {
  const p = (proto ?? "*").trim().toLowerCase() || "*";
  return BROAD_PROTOS.has(p) && (ports ?? "*").trim() === "*";
}

/** Compact human label for a canonical spec key, e.g. "tcp 2222",
 *  "22,80", "all udp", "all traffic", "ssh". */
export function aclSpecLabel(key: string): string {
  const sep = key.indexOf("|");
  const proto = sep < 0 ? "*" : key.slice(0, sep);
  const ports = sep < 0 ? "*" : key.slice(sep + 1);
  if (ports === "*") {
    if (proto === "*") return "all traffic";
    return proto === "ssh" ? "ssh" : `all ${proto}`;
  }
  return proto === "*" ? `ports ${ports}` : `${proto} ${ports}`;
}

/** Deterministic spec-key → color/index mapping, sorted by key so the
 *  same spec always lands on the same color regardless of render order. */
export function assignAclSpecColors(specKeys: string[]): {
  colors: Map<string, string>;
  indices: Map<string, number>;
  order: string[];
} {
  const order = [...new Set(specKeys)].sort();
  const colors = new Map<string, string>();
  const indices = new Map<string, number>();
  order.forEach((key, i) => {
    colors.set(key, ACL_SPEC_PALETTE[i % ACL_SPEC_PALETTE.length]);
    indices.set(key, i % ACL_SPEC_PALETTE.length);
  });
  return { colors, indices, order };
}

/** Lateral offset for the i-th of n parallel lines drawn between the
 *  same pair (symmetric around the base line). */
export function parallelEdgeOffset(
  index: number,
  count: number,
  spacing = 3.2,
): number {
  if (count <= 1) return 0;
  return (index - (count - 1) / 2) * spacing;
}

/**
 * Lateral offsets for every line of one pair: the gray/blue
 * all-traffic line (when the pair renders one) takes slot 0 of the
 * fan and each spec takes slots 1..N, so no two lines ever sit exactly
 * on the pair axis hiding underneath each other. Without an
 * all-traffic line the specs fan among themselves as before (a lone
 * spec stays centered — there is nothing to hide under).
 */
export function pairLaneOffsets(
  specCount: number,
  includeBaseLine: boolean,
): number[] {
  if (specCount === 0) return includeBaseLine ? [0] : [];
  if (!includeBaseLine) {
    return Array.from({ length: specCount }, (_, i) =>
      parallelEdgeOffset(i, specCount),
    );
  }
  return Array.from({ length: specCount + 1 }, (_, i) =>
    parallelEdgeOffset(i, specCount + 1),
  );
}

/** Shift both endpoints of the a→b axis perpendicular by `offset` so
 *  each parallel line stays parallel to the pair's center line. */
export function shiftPairPerpendicular(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  offset: number,
): { ax: number; ay: number; bx: number; by: number } {
  const dx = bx - ax;
  const dy = by - ay;
  const len = Math.hypot(dx, dy);
  if (!(len > 0) || offset === 0) {
    return { ax, ay, bx, by };
  }
  const nx = -dy / len;
  const ny = dx / len;
  return {
    ax: ax + nx * offset,
    ay: ay + ny * offset,
    bx: bx + nx * offset,
    by: by + ny * offset,
  };
}
