/**
 * Visual encoding & legend builder for tailnet ACL permitted connections
 * (protocol + numbered ports / port ranges + Tailscale SSH + unrestricted).
 *
 * Biased strongly toward SOLID lines with distinct high-contrast colors.
 * Only if a view has more distinct specs than available palette colors (so a
 * color must repeat) does it vary stroke weight and dash pattern to keep every
 * spec visually unique.
 */

import { aclSpecKey, isSshSpec } from "./graphLayouts";

export interface AclSpecVisual {
  /** Canonical key `${proto}|${ports}` (lowercased, trimmed). */
  specKey: string;
  /** Human-readable label, e.g. "All traffic", "Tailscale SSH", "TCP 443", "All UDP". */
  label: string;
  /** Stroke & arrowhead color (hex). */
  color: string;
  /** Stroke width in world px (varies only on overflow tiers). */
  strokeWidth: number;
  /** False (solid line) for all non-repeated colors; true only on dashed overflow tiers. */
  dashed: boolean;
  /** Optional SVG/maxGraph dashPattern string (only set when `dashed` is true). */
  dashPattern?: string;
  /** Category for legend ordering. */
  category: "all" | "ssh" | "ports" | "protocol";
  /** Number of rendered edges in the current view carrying this spec. */
  count: number;
}

/**
 * High-contrast 14-color categorical palette for specific port/protocol rules
 * (in addition to dedicated blue for All traffic and purple for Tailscale SSH,
 * yielding 16 distinct colors before any color ever repeats).
 * Ordered via farthest-point CIE-Lab sampling against `#3b82f6` and `#a855f7`
 * with strong luminance contrast on both dark (`#070d19`) and light (`#ffffff`)
 * canvases (every pair among the first 7 active specs achieves CIE76 ΔE >= 47.6).
 */
export const SPECIFIC_ACL_PALETTE = [
  "#84cc16", // chartreuse lime
  "#ef4444", // vivid red
  "#14b8a6", // deep teal
  "#f59e0b", // amber-gold
  "#ec4899", // hot magenta
  "#15803d", // forest green
  "#0ea5e9", // sky blue
  "#b45309", // burnt ochre
  "#22c55e", // bright green
  "#fb7185", // coral rose
  "#facc15", // yellow
  "#d946ef", // fuchsia
  "#06b6d4", // cyan
  "#818cf8", // indigo (overflow)
] as const;

export const UNRESTRICTED_ACL_COLOR = "#3b82f6";
export const SSH_ACL_COLOR = "#a855f7";

/**
 * Overflow style tiers used ONLY when a view contains more distinct specific
 * specs than `SPECIFIC_ACL_PALETTE.length` and must repeat a color:
 *  - Tier 0: solid standard (1.75px)
 *  - Tier 1: dashed standard (1.75px, "4 2.5")
 *  - Tier 2: solid bold (3.0px)
 *  - Tier 3: dash-dot medium (2.0px, "5 2 1.2 2")
 *  - Tier 4: dotted medium (2.25px, "1.5 2")
 */
const STYLE_TIERS: ReadonlyArray<{
  strokeWidth: number;
  dashed: boolean;
  dashPattern?: string;
}> = [
  { strokeWidth: 1.75, dashed: false },
  { strokeWidth: 1.75, dashed: true, dashPattern: "4 2.5" },
  { strokeWidth: 3.0, dashed: false },
  { strokeWidth: 2.0, dashed: true, dashPattern: "5 2 1.2 2" },
  { strokeWidth: 2.25, dashed: true, dashPattern: "1.5 2" },
];

/** True only when a rule grants unrestricted all-protocol, all-port access (`*|*`). */
export function isAllTrafficSpec(proto: string | undefined, ports: string | undefined): boolean {
  const p = (proto ?? "*").trim().toLowerCase() || "*";
  const q = (ports ?? "*").trim() || "*";
  return p === "*" && q === "*";
}

/** Parse canonical spec key into normalized `{ proto, ports }`. */
export function parseAclSpecKey(specKey: string): { proto: string; ports: string } {
  const sep = specKey.indexOf("|");
  const proto = (sep < 0 ? "*" : specKey.slice(0, sep)).trim().toLowerCase() || "*";
  const ports = (sep < 0 ? "*" : specKey.slice(sep + 1)).trim() || "*";
  return { proto, ports };
}

/** Concise human-readable label for a canonical `proto|ports` spec key. */
export function formatAclSpecLabel(specKey: string): string {
  const { proto, ports } = parseAclSpecKey(specKey);
  if (isSshSpec(proto)) {
    return ports === "*" ? "Tailscale SSH" : `Tailscale SSH (${ports})`;
  }
  if (ports === "*") {
    if (proto === "*") return "All traffic";
    return `All ${proto.toUpperCase()}`;
  }
  if (proto === "*") {
    return `Ports ${ports}`;
  }
  return `${proto.toUpperCase()} ${ports}`;
}

function firstPortNumber(ports: string): number {
  const m = ports.match(/\d+/);
  return m ? Number.parseInt(m[0], 10) : Number.MAX_SAFE_INTEGER;
}

function specSortCompare(a: string, b: string): number {
  const pa = parseAclSpecKey(a);
  const pb = parseAclSpecKey(b);
  const rank = (p: { proto: string; ports: string }): number => {
    if (p.proto === "*" && p.ports === "*") return 0; // All traffic
    if (isSshSpec(p.proto)) return 1; // Tailscale SSH
    if (p.ports !== "*") return 2; // Numbered ports / port ranges
    return 3; // Protocol-wide (All ICMP, All SCTP, All UDP, ...)
  };
  const ra = rank(pa);
  const rb = rank(pb);
  if (ra !== rb) return ra - rb;
  if (ra === 2) {
    const pc = pa.proto.localeCompare(pb.proto);
    if (pc !== 0) return pc;
    const na = firstPortNumber(pa.ports);
    const nb = firstPortNumber(pb.ports);
    if (na !== nb) return na - nb;
    return pa.ports.localeCompare(pb.ports);
  }
  return a.localeCompare(b);
}

/**
 * Assign deterministic visual styles to every distinct ACL spec present in the
 * current topology view, preferring solid lines until palette colors repeat.
 *
 * When `globalSpecKeys` is provided (the union of all specs across the full
 * tailnet policy / all views), palette slots are assigned consistently against
 * the global union so a given protocol/port always keeps the exact same color
 * across Network Topology and Tag Topology, while `legend` still contains only
 * specs active in the current view.
 */
export function buildAclSpecVisuals(
  specKeys: Iterable<string>,
  globalSpecKeys?: Iterable<string>,
): {
  byKey: Map<string, AclSpecVisual>;
  legend: AclSpecVisual[];
} {
  const counts = new Map<string, number>();
  for (const raw of specKeys) {
    const { proto, ports } = parseAclSpecKey(raw);
    const key = aclSpecKey(proto, ports);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const allKeySet = new Set<string>(counts.keys());
  if (globalSpecKeys) {
    for (const raw of globalSpecKeys) {
      const { proto, ports } = parseAclSpecKey(raw);
      allKeySet.add(aclSpecKey(proto, ports));
    }
  }

  const orderedKeys = [...allKeySet].sort(specSortCompare);
  const byKey = new Map<string, AclSpecVisual>();
  const legend: AclSpecVisual[] = [];

  let specificIdx = 0;
  for (const key of orderedKeys) {
    const { proto, ports } = parseAclSpecKey(key);
    const count = counts.get(key) ?? 0;
    let visual: AclSpecVisual;

    if (proto === "*" && ports === "*") {
      visual = {
        specKey: key,
        label: formatAclSpecLabel(key),
        color: UNRESTRICTED_ACL_COLOR,
        strokeWidth: 1.75,
        dashed: false,
        category: "all",
        count,
      };
    } else if (isSshSpec(proto)) {
      visual = {
        specKey: key,
        label: formatAclSpecLabel(key),
        color: SSH_ACL_COLOR,
        strokeWidth: 1.75,
        dashed: false,
        category: "ssh",
        count,
      };
    } else {
      const paletteIdx = specificIdx % SPECIFIC_ACL_PALETTE.length;
      const tierIdx = Math.floor(specificIdx / SPECIFIC_ACL_PALETTE.length);
      const tier = STYLE_TIERS[tierIdx % STYLE_TIERS.length];
      const isPortRule = ports !== "*";
      // Give protocol-wide rules (e.g. All ICMP, All SCTP, All UDP) a distinct
      // dashed stroke so they stand apart from numbered-port rules by both hue
      // and pattern (improves legibility and colorblind accessibility).
      const isDashed = !isPortRule ? true : tier.dashed;
      const dashPattern = !isPortRule ? (tier.dashPattern ?? "6 3") : tier.dashPattern;
      visual = {
        specKey: key,
        label: formatAclSpecLabel(key),
        color: SPECIFIC_ACL_PALETTE[paletteIdx],
        strokeWidth: tier.strokeWidth,
        dashed: isDashed,
        ...(dashPattern ? { dashPattern } : {}),
        category: isPortRule ? "ports" : "protocol",
        count,
      };
      specificIdx++;
    }

    byKey.set(key, visual);
    if (count > 0) {
      legend.push(visual);
    }
  }

  return { byKey, legend };
}
