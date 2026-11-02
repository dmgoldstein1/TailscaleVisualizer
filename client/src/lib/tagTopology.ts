import type { AclLink, Connection, Device, TagLink } from "@shared/schema";
import {
  aclSpecLabel,
  aclSpecUnrestricted,
  groupAclSpecs,
  isSshSpec,
} from "./graphLayouts";
import { UNTAGGED } from "./nodeFilters";

/**
 * Tag-level aggregation for the Tag Topology visualization.
 *
 * The tag graph follows the same rules as the Network Topology chart,
 * as if there were one node per tag: every distinct device tag (plus
 * the `(untagged)` pseudo-tag for devices carrying no tags) becomes a
 * single synthetic node, mesh sessions collapse to tag↔tag edges, and
 * ACL-permitted device pairs collapse to tag→tag permitted edges with
 * their original `via`/`ports`/`proto` qualifiers preserved.
 *
 * Devices carrying several tags contribute their relationships to each
 * of their tags (cartesian expansion), so a multi-tagged device acts
 * as a bridge between its tags — exactly what "one node per tag" means
 * for overlapping membership.
 */

/** Synthetic device ids start here (real ids are small serial ints). */
export const TAG_NODE_ID_BASE = 900_000;
export const TAG_CONN_ID_BASE = 910_000;

/** Stable synthetic Tailscale id for a tag node. */
export function tagSyntheticTailscaleId(tag: string): string {
  return `tag-node:${tag}`;
}

/** Every tag a device belongs to (untagged devices → the pseudo-tag). */
export function tagsOfDevice(d: Device): string[] {
  const tags = d.tags ?? [];
  return tags.length > 0 ? [...tags] : [UNTAGGED];
}

/** Lowercased tag → display form, preferring the device-reported spelling
 *  on conflict so node labels match what devices actually carry.
 *  `extraTags` covers tags known from elsewhere (e.g. rule-level links)
 *  that neither devices nor the policy list name.
 */
export function canonicalTagForms(
  devices: Device[],
  definedTags: string[] = [],
  extraTags: string[] = [],
): Map<string, string> {
  const canon = new Map<string, string>();
  for (const d of devices) {
    for (const t of tagsOfDevice(d)) {
      const key = t.toLowerCase();
      if (!canon.has(key)) canon.set(key, t);
    }
  }
  for (const t of [...definedTags, ...extraTags]) {
    const tag = t.trim();
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (!canon.has(key)) canon.set(key, tag);
  }
  return canon;
}

/** Sorted distinct tags across devices, plus policy-defined tags that
 *  no device currently carries (so unused tags still get a node).
 *  Merged case-insensitively; the device-reported form wins on conflict.
 */
export function distinctTagNodes(
  devices: Device[],
  definedTags: string[] = [],
): string[] {
  return [...canonicalTagForms(devices, definedTags).values()].sort((a, b) =>
    a.localeCompare(b),
  );
}

function pickStatus(members: Device[]): Device["status"] {
  if (members.some((m) => m.status === "connected")) return "connected";
  if (members.some((m) => m.status === "unstable")) return "unstable";
  return "disconnected";
}

function modeOf(values: string[], fallback: string): string {
  const counts = new Map<string, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  let best = fallback;
  let bestN = -1;
  for (const [v, n] of counts) {
    if (n > bestN) {
      bestN = n;
      best = v;
    }
  }
  return best;
}

function latestLastSeen(members: Device[]): Date {
  let best = new Date(0);
  for (const m of members) {
    const t = m.lastSeen instanceof Date ? m.lastSeen : new Date(m.lastSeen);
    if (!Number.isNaN(t.getTime()) && t > best) best = t;
  }
  return best;
}

export interface TagTopologyData {
  /** One synthetic node per tag, in sorted tag order. */
  tagDevices: Device[];
  /** One collapsed mesh edge per unordered tag pair (active wins). */
  tagConnections: Connection[];
  /** Collapsed permitted edges, directed, qualifiers preserved. */
  tagAclLinks: AclLink[];
  /** Tag → member devices (input order). */
  tagMembers: Map<string, Device[]>;
  /** Tag → intra-tag self-access (members reaching members). */
  tagLoopbacks: Map<string, TagLoopback>;
}

/**
 * Self-access of one tag: whether distinct members of the tag may
 * reach each other, broken down the same way pair edges are —
 * an all-traffic grant, plus one entry per distinct `proto|ports`
 * spec (Tailscale SSH always keeps its own entry).
 */
export interface TagLoopbackLoop {
  /** Canonical `proto|ports` spec key, or null for the all-traffic grant. */
  specKey: string | null;
  /** Human-readable tooltip naming the permitting rules. */
  title: string;
}

export interface TagLoopback {
  tag: string;
  /** Rendered loops (empty → no self-access display for this tag). */
  loops: TagLoopbackLoop[];
  /** A mesh session exists between two distinct members (any status). */
  intraMesh: boolean;
  /** Such a session is currently active. */
  intraMeshActive: boolean;
}

/** Human-readable self-access summary, e.g. "Self-access: members of
 *  tag:web can reach each other on all traffic via acls[2]". */
function describeTagLoopback(
  tag: string,
  dirs: Pick<AclLink, "via" | "ports" | "proto" | "detail">[],
  opts: { allTraffic: boolean; specLabel?: string },
): string {
  const label = tag === UNTAGGED ? "untagged devices" : tag;
  const scope = opts.allTraffic
    ? "on all traffic"
    : opts.specLabel
      ? `(${opts.specLabel})`
      : "";
  const parts = dirs.slice(0, 2).map((d) => {
    const proto = d.proto && d.proto !== "*" ? `${d.proto} ` : "";
    const ports = d.ports && d.ports !== "*" ? `ports ${d.ports}` : null;
    const qualifier = [proto + (ports ?? ""), d.detail]
      .filter(Boolean)
      .join(" ")
      .trim();
    const suffix = qualifier ? ` (${qualifier})` : "";
    return `via ${d.via}${suffix}`;
  });
  const more = dirs.length > 2 ? ` (+${dirs.length - 2} more)` : "";
  const viaText = parts.length > 0 ? ` ${parts.join("; ")}${more}` : "";
  return `Self-access: members of ${label} can reach each other${scope ? ` ${scope}` : ""}${viaText}`;
}

/**
 * Collapse a device-level topology to tag level. All inputs are
 * expected to be already filtered (sidebar facets + search), so the
 * tag graph reflects exactly what the Network Topology chart shows —
 * except policy-defined tags, which always get a node even when no
 * device in the view carries them.
 * `hasAclData` reports whether a tailnet policy was loaded: without
 * one, loopback display falls back to observed intra-tag mesh only.
 * `serverTagLinks` (rule-resolved tag pairs, empty tags included)
 * supplements the device aggregation below: the union covers both
 * relationships naming empty tags and multi-tagged devices'
 * relationships attributed to each of their tags.
 */
export function buildTagTopology(
  devices: Device[],
  connections: Connection[],
  aclLinks: AclLink[],
  hasAclData = false,
  definedTags: string[] = [],
  serverTagLinks?: TagLink[] | null,
): TagTopologyData {
  const extraTags =
    serverTagLinks?.flatMap((l) => [l.fromTag, l.toTag]) ?? [];
  const canon = canonicalTagForms(devices, definedTags, extraTags);
  const tags = [...canon.values()].sort((a, b) => a.localeCompare(b));
  // Device-reported spellings can differ in case from the canonical
  // display form — always resolve through the map so member lookups,
  // edge endpoints, and synthetic ids agree on one key per tag.
  const displayOf = (t: string): string =>
    canon.get(t.trim().toLowerCase()) ?? t.trim();
  const tagIndex = new Map(tags.map((t, i) => [t, i] as const));
  const tagId = (tag: string) => TAG_NODE_ID_BASE + (tagIndex.get(tag) ?? 0);

  const members = new Map<string, Device[]>();
  for (const t of tags) members.set(t, []);
  for (const d of devices) {
    for (const t of tagsOfDevice(d)) members.get(displayOf(t))!.push(d);
  }

  const tagDevices: Device[] = tags.map((tag, i) => {
    const list = members.get(tag)!;
    const oss = [...new Set(list.map((m) => m.os).filter(Boolean))].slice(0, 3);
    return {
      id: TAG_NODE_ID_BASE + i,
      name: tag,
      hostname: tag,
      tailscaleId: tagSyntheticTailscaleId(tag),
      ipAddress: `${list.length} device${list.length === 1 ? "" : "s"}`,
      deviceType: modeOf(
        list.map((m) => m.deviceType),
        "server",
      ),
      os: oss.length > 0 ? oss.join(", ") : "—",
      status: list.length > 0 ? pickStatus(list) : "disconnected",
      lastSeen: latestLastSeen(list),
      tags: tag === UNTAGGED ? [] : [tag],
      isCoordinator: false,
      x: 0,
      y: 0,
    } satisfies Device;
  });

  const deviceById = new Map(devices.map((d) => [d.id, d] as const));
  const deviceByTailscaleId = new Map(
    devices.map((d) => [d.tailscaleId, d] as const),
  );

  // --- Mesh sessions → tag↔tag (undirected, active wins) ---
  // Distinct members of one tag sharing a session are also recorded
  // as intra-tag mesh (the loopback display's solid-vs-dashed input).
  const connByPair = new Map<string, { a: string; b: string; active: boolean }>();
  const intraMesh = new Set<string>();
  const intraMeshActive = new Set<string>();
  for (const c of connections) {
    if (c.fromDeviceId === c.toDeviceId) continue; // self-pairs carry no relationship info
    const from = deviceById.get(c.fromDeviceId);
    const to = deviceById.get(c.toDeviceId);
    if (!from || !to) continue;
    const fromTags = tagsOfDevice(from).map(displayOf);
    const toTagSet = new Set(tagsOfDevice(to).map(displayOf));
    for (const t of fromTags) {
      if (toTagSet.has(t)) {
        intraMesh.add(t);
        if (c.status === "active") intraMeshActive.add(t);
      }
    }
    for (const ft of fromTags) {
      for (const tt of toTagSet) {
        if (ft === tt) continue; // intra-tag: a self-loop with no line to draw
        const [a, b] = ft < tt ? [ft, tt] : [tt, ft];
        const key = `${a}>${b}`;
        const prev = connByPair.get(key);
        connByPair.set(key, {
          a,
          b,
          active: (prev?.active ?? false) || c.status === "active",
        });
      }
    }
  }
  const tagConnections: Connection[] = [...connByPair.values()].map(
    (e, i) => ({
      id: TAG_CONN_ID_BASE + i,
      fromDeviceId: tagId(e.a),
      toDeviceId: tagId(e.b),
      status: e.active ? "active" : "inactive",
      lastUpdated: new Date(),
    }),
  );

  // --- Tag-level permitted pairs (directed, qualifiers preserved) ---
  // One entry per rule-level tag→tag grant, from two provenances:
  // server rule-resolved tagLinks name empty tags directly (device
  // expansion drops those pairs), while aggregating device-level
  // links attributes each multi-tagged device's relationships to all
  // of its tags. Unioned and deduped on the rule key, so nothing real
  // is lost either way.
  interface TagPair {
    fromTag: string;
    toTag: string;
    via: string;
    ports: string;
    proto: string;
    detail?: string;
  }
  const pairs: TagPair[] = [];
  if (serverTagLinks != null) {
    for (const l of serverTagLinks) {
      pairs.push({
        fromTag: displayOf(l.fromTag),
        toTag: displayOf(l.toTag),
        via: l.via,
        ports: l.ports,
        proto: l.proto,
        ...(l.detail === undefined ? {} : { detail: l.detail }),
      });
    }
  }
  {
    const seenAcl = new Set<string>();
    for (const link of aclLinks) {
      const from = deviceByTailscaleId.get(link.fromTailscaleId);
      const to = deviceByTailscaleId.get(link.toTailscaleId);
      if (!from || !to) continue;
      for (const ft of tagsOfDevice(from).map(displayOf)) {
        for (const tt of tagsOfDevice(to).map(displayOf)) {
          const key = `${ft}>${tt}>${link.via}>${link.ports}>${link.proto}>${link.detail ?? ""}`;
          if (seenAcl.has(key)) continue;
          seenAcl.add(key);
          pairs.push({
            fromTag: ft,
            toTag: tt,
            via: link.via,
            ports: link.ports,
            proto: link.proto,
            ...(link.detail === undefined ? {} : { detail: link.detail }),
          });
        }
      }
    }
  }
  // Belt-and-braces dedupe on the rule key (each source is already
  // deduped; this covers mixed provenance).
  const seenPairs = new Set<string>();
  const uniqPairs = pairs.filter((p) => {
    const key = `${p.fromTag}>${p.toTag}>${p.via}>${p.ports}>${p.proto}>${p.detail ?? ""}`;
    if (seenPairs.has(key)) return false;
    seenPairs.add(key);
    return true;
  });

  const tagAclLinks: AclLink[] = [];
  const intraDirs = new Map<string, TagPair[]>();
  for (const p of uniqPairs) {
    if (p.fromTag === p.toTag) {
      // Intra-tag: feeds the loopback display only when the tag has
      // members — an empty tag's "self-access" is vacuous.
      if ((members.get(p.fromTag) ?? []).length === 0) continue;
      const list = intraDirs.get(p.fromTag);
      if (list) list.push(p);
      else intraDirs.set(p.fromTag, [p]);
      continue;
    }
    tagAclLinks.push({
      fromTailscaleId: tagSyntheticTailscaleId(p.fromTag),
      toTailscaleId: tagSyntheticTailscaleId(p.toTag),
      via: p.via,
      ports: p.ports,
      proto: p.proto,
      ...(p.detail === undefined ? {} : { detail: p.detail }),
    });
  }

  // --- Intra-tag self-access → per-tag loop descriptors ---
  // Grouped exactly like pair edges (groupAclSpecs): an all-traffic
  // grant yields the gray/blue loop, each remaining distinct
  // `proto|ports` spec yields one colored loop, and Tailscale SSH
  // always keeps its own loop even under an all-traffic grant.
  const tagLoopbacks = new Map<string, TagLoopback>();
  for (const tag of tags) {
    const dirs = intraDirs.get(tag) ?? [];
    const mesh = intraMesh.has(tag);
    const meshActive = intraMeshActive.has(tag);
    const loops: TagLoopbackLoop[] = [];
    if (hasAclData) {
      const { specs, unrestricted } = groupAclSpecs(dirs);
      if (unrestricted) {
        const grantDirs = dirs.filter(
          (d) => !isSshSpec(d.proto) && aclSpecUnrestricted(d.proto, d.ports),
        );
        loops.push({
          specKey: null,
          title: describeTagLoopback(tag, grantDirs, { allTraffic: true }),
        });
      }
      for (const spec of specs) {
        loops.push({
          specKey: spec.key,
          title: describeTagLoopback(tag, spec.dirs, {
            allTraffic: false,
            specLabel: aclSpecLabel(spec.key),
          }),
        });
      }
    } else if (mesh) {
      // No policy loaded: the only honest statement is observed mesh.
      loops.push({
        specKey: null,
        title: `Live mesh between members of ${tag === UNTAGGED ? "untagged devices" : tag} (no ACL policy loaded — permissions unknown)`,
      });
    }
    tagLoopbacks.set(tag, { tag, loops, intraMesh: mesh, intraMeshActive: meshActive });
  }

  return { tagDevices, tagConnections, tagAclLinks, tagMembers: members, tagLoopbacks };
}
