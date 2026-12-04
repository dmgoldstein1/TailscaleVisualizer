/**
 * Tailnet ACL policy → directed device-to-device "permitted" edges.
 *
 * Data flow: `GET /tailnet/{tailnet}/acl` returns the policy file
 * (HuJSON, or JSON with `Accept: application/json`). `acls[]` rules are
 * `{action: "accept", src, dst}` (deny-by-default, so stated pairs are
 * the permitted directed edges); newer `grants[]` rules are
 * `{src, dst, ip|caps}` with implied accept. This module expands both
 * into concrete device pairs using group/host/tag/user/IP selector
 * resolution against the device list.
 *
 * Honest-failure contract: selectors that cannot be resolved from API
 * data (role-based autogroups like `autogroup:admin`, viewer-relative
 * `autogroup:self`, posture conditions) are recorded in `warnings`
 * instead of being guessed at. Non-device destinations (e.g.
 * `autogroup:internet`, caps-only grants) are skipped silently.
 */
import type { TailscaleDevice } from "./tailscale";
import type { AclLink, TagLink } from "@shared/schema";

/** `ssh` section entries: who may open an SSH session where, and as which local users. */
export interface SshRule {
  action?: string;
  src?: string[];
  dst?: string[];
  users?: string[];
}

export interface AclRule {
  action?: string;
  src?: string[];
  dst?: string[];
  /** Legacy JSON rendering uses `users`/`ports` instead of `src`/`dst`. */
  users?: string[];
  ports?: string[];
  proto?: string;
}

export interface GrantRule {
  src?: string[];
  dst?: string[];
  /** Network destinations, e.g. ["*:*"] or ["tcp:443"]. Absent for caps-only grants. */
  ip?: string[];
  caps?: unknown;
}

export interface AclPolicyFile {
  acls?: AclRule[];
  grants?: GrantRule[];
  ssh?: SshRule[];
  groups?: Record<string, string[]>;
  hosts?: Record<string, string | string[]>;
  tagOwners?: Record<string, string[]>;
}

export interface AclExpansion {
  links: AclLink[];
  warnings: string[];
  /**
   * The same permitted pairs resolved to tags instead of devices, so
   * relationships naming tags with no current devices survive (device
   * expansion drops those). Deterministic order (sorted by rule key).
   */
  tagLinks: TagLink[];
}

/**
 * Tags declared by the tailnet policy (`tagOwners`), whether or not any
 * device currently carries them. Normalized the same way device tags
 * are matched (trimmed, lowercased), sorted, deduplicated. Only
 * `tag:`-prefixed keys count — anything else is policy noise, not a tag
 * a device could carry.
 */
export function definedPolicyTags(
  policy: AclPolicyFile | null | undefined,
): string[] {
  const owners = policy?.tagOwners ?? {};
  const out = new Set<string>();
  for (const key of Object.keys(owners)) {
    const tag = key.trim().toLowerCase();
    if (tag.startsWith("tag:") && tag.length > 4) out.add(tag);
  }
  return [...out].sort();
}

interface DeviceLite {
  id: string;
  user: string;
  tags: string[];
  ips: string[];
  hostname: string;
  name: string;
  isExternal: boolean;
}

const MAX_WARNINGS = 12;

function normalizeIp(ip: string): string {
  const slash = ip.indexOf("/");
  return (slash === -1 ? ip : ip.slice(0, slash)).trim().toLowerCase();
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d+$/.test(p)) return null;
    const v = Number(p);
    if (!Number.isInteger(v) || v < 0 || v > 255) return null;
    n = n * 256 + v;
  }
  return n >>> 0;
}

function ipInCidr(ip: string, cidr: string): boolean {
  const slash = cidr.lastIndexOf("/");
  if (slash === -1) return normalizeIp(ip) === cidr.trim().toLowerCase();
  const base = ipv4ToInt(cidr.slice(0, slash).trim());
  const bits = Number(cidr.slice(slash + 1).trim());
  const addr = ipv4ToInt(normalizeIp(ip));
  if (base === null || addr === null || !Number.isInteger(bits) || bits < 0 || bits > 32) {
    return false;
  }
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (addr & mask) === (base & mask);
}

/** Split a `host:ports` dst entry. Bare hosts (incl. IPv6) yield ports "*". */
function splitHostPorts(entry: string): { host: string; ports: string } {
  // IPv6 literals contain "::" — never treat their tail as a port list.
  if (entry.includes("::")) return { host: entry, ports: "*" };
  const m = entry.match(/^(.*):([\d,*\s-]+)$/);
  if (m) {
    const ports = m[2].replace(/\s/g, "");
    if (ports) return { host: m[1], ports };
  }
  return { host: entry, ports: "*" };
}

export function expandAclToLinks(
  policy: AclPolicyFile | null | undefined,
  devices: TailscaleDevice[],
): AclExpansion {
  const warnings: string[] = [];
  const warn = (msg: string) => {
    if (warnings.length < MAX_WARNINGS) warnings.push(msg);
    else if (warnings.length === MAX_WARNINGS) {
      warnings.push("…and more rules with unresolvable selectors (truncated).");
    }
  };

  const safeTrimLower = (v: string | undefined): string =>
    (v ?? "").trim().toLowerCase();

  const lite: DeviceLite[] = devices.map((d) => ({
    id: d.id,
    user: safeTrimLower(d.user),
    tags: (d.tags ?? []).map((t) => t.trim().toLowerCase()),
    ips: (d.addresses ?? []).map(normalizeIp).filter(Boolean),
    hostname: safeTrimLower(d.hostname),
    name: safeTrimLower(d.name),
    isExternal: Boolean(d.isExternal),
  }));
  const byUser = new Map<string, DeviceLite[]>();
  const byTag = new Map<string, DeviceLite[]>();
  for (const d of lite) {
    if (d.user) {
      const userList = byUser.get(d.user) ?? [];
      userList.push(d);
      byUser.set(d.user, userList);
    }
    for (const t of d.tags) {
      const tagList = byTag.get(t) ?? [];
      tagList.push(d);
      byTag.set(t, tagList);
    }
  }
  const groups: Partial<Record<string, string[]>> = policy?.groups ?? {};
  const hosts: Partial<Record<string, string | string[]>> = policy?.hosts ?? {};
  // Tags declared in tagOwners (lowercased): a rule naming one is
  // resolvable even when no device currently carries it — it expands
  // to zero links, honestly, instead of an "unresolvable" warning.
  const declaredTags = new Set(
    Object.keys(policy?.tagOwners ?? {}).map((k) => k.trim().toLowerCase()),
  );
  // Every tag carried by a device. Broad selectors (`*`,
  // `autogroup:member`) resolve to this set: they describe current
  // membership, so (unlike a literal `tag:` selector) they never name
  // an empty tag on their own.
  const carriedTags = new Set<string>(byTag.keys());

  const hostToDevices = (host: string): { ids: Set<string>; unknown: boolean } => {
    const h = host.trim().toLowerCase();
    if (!h || h === "*") {
      return { ids: new Set(lite.map((d) => d.id)), unknown: false };
    }
    // autogroup selectors
    if (h === "autogroup:member") {
      return { ids: new Set(lite.map((d) => d.id)), unknown: false };
    }
    if (h === "autogroup:shared") {
      return {
        ids: new Set(lite.filter((d) => d.isExternal).map((d) => d.id)),
        unknown: false,
      };
    }
    if (h === "tag:internet" || h === "autogroup:internet") {
      // Exit-node/internet path, not a tailnet device: nothing to link.
      return { ids: new Set<string>(), unknown: false };
    }
    if (h.startsWith("autogroup:")) {
      // Roles (admin/owner/…), viewer-relative self, subnets, exit
      // nodes: not resolvable to concrete devices from API data.
      return { ids: new Set<string>(), unknown: true };
    }
    if (h.startsWith("ipset:")) {
      return { ids: new Set<string>(), unknown: true };
    }
    // user email
    if (h.includes("@") && !h.startsWith("tag:") && !h.startsWith("group:")) {
      const found = byUser.get(h) ?? [];
      return { ids: new Set(found.map((d) => d.id)), unknown: found.length === 0 };
    }
    // group:name
    if (h.startsWith("group:")) {
      const members = groups[h] ?? groups[h.slice("group:".length)];
      if (!members) return { ids: new Set<string>(), unknown: true };
      const ids = new Set<string>();
      for (const u of members) {
        for (const d of byUser.get(u.trim().toLowerCase()) ?? []) ids.add(d.id);
      }
      return { ids, unknown: false };
    }
    // tag:name
    if (h.startsWith("tag:")) {
      const found = byTag.get(h) ?? [];
      if (found.length > 0) {
        return { ids: new Set(found.map((d) => d.id)), unknown: false };
      }
      // Declared in the policy but carried by no device: known-empty.
      return { ids: new Set<string>(), unknown: !declaredTags.has(h) };
    }
    // hosts alias (single IP/CIDR or a list of them)
    const aliasedRaw =
      hosts[h] ??
      hosts[Object.keys(hosts).find((k) => k.toLowerCase() === h) ?? ""];
    const aliasedList =
      aliasedRaw === undefined
        ? []
        : Array.isArray(aliasedRaw)
          ? aliasedRaw
          : [aliasedRaw];
    if (aliasedList.length > 0) {
      const ids = new Set<string>();
      for (const a of aliasedList) {
        for (const d of lite) {
          if (d.ips.some((ip) => ipInCidr(ip, a)) || d.ips.includes(normalizeIp(a))) {
            ids.add(d.id);
          }
        }
      }
      return { ids, unknown: ids.size === 0 };
    }
    // CIDR range
    if (h.includes("/")) {
      if (h.includes(":")) return { ids: new Set<string>(), unknown: true }; // IPv6: unsupported
      const ids = new Set<string>();
      for (const d of lite) {
        if (d.ips.some((ip) => ipInCidr(ip, h))) ids.add(d.id);
      }
      return { ids, unknown: false };
    }
    // bare IP / hostname / device name
    const ids = new Set<string>();
    for (const d of lite) {
      if (
        d.ips.includes(h) ||
        d.hostname === h ||
        d.name === h ||
        d.name === h.split(".")[0]
      ) {
        ids.add(d.id);
      }
    }
    return { ids, unknown: ids.size === 0 };
  };

  const grantNets = (grant: GrantRule): { proto: string; ports: string }[] => {
    const out: { proto: string; ports: string }[] = [];
    for (const e of grant.ip ?? []) {
      const raw = String(e).trim();
      if (!raw) continue;
      if (!raw.includes(":")) {
        // Bare `"*"` means all protocols and ports; a bare protocol
        // name (e.g. `"tcp"`) means all of its ports. Dropping these
        // would silently lose whole grants (grants with `ip: ["*"]`
        // are unrestricted, not caps-only).
        if (raw === "*") out.push({ ports: "*", proto: "*" });
        else if (/^[A-Za-z*]+$/.test(raw))
          out.push({ ports: "*", proto: raw.toLowerCase() });
        else out.push({ ports: raw.replace(/\s/g, "") || "*", proto: "*" });
        continue;
      }
      const m = raw.match(/^(.*):([^:]*)$/);
      if (!m) continue;
      const ports = m[2].replace(/\s/g, "") || "*";
      const proto = (m[1].trim() || "*").toLowerCase();
      out.push({ ports, proto });
    }
    return out;
  };

  const links: AclLink[] = [];
  const seen = new Set<string>();
  const addLink = (
    from: string,
    to: string,
    via: string,
    ports: string,
    proto = "*",
    detail?: string,
  ) => {
    if (from === to) return; // self-pairs carry no relationship info
    const key = `${from}>${to}>${via}>${ports}>${proto}`;
    if (seen.has(key)) return;
    seen.add(key);
    links.push({
      fromTailscaleId: from,
      toTailscaleId: to,
      via,
      ports,
      proto,
      ...(detail === undefined ? {} : { detail }),
    });
  };

  // Devices' tags by device id (lowercased, matching byTag keys).
  const tagsById = new Map<string, string[]>();
  for (const d of lite) tagsById.set(d.id, d.tags);
  const tagsOfIds = (ids: Set<string>): Set<string> => {
    const out = new Set<string>();
    for (const id of ids) {
      for (const t of tagsById.get(id) ?? []) out.add(t);
    }
    return out;
  };

  /**
   * Resolve one rule selector to the tags it denotes. Literal `tag:`
   * selectors name their tag directly — even when no device carries it
   * (declared or carried tags only; typos resolve to nothing). Every
   * other selector resolves through the devices it matches, exactly
   * like device expansion; broad selectors (`*`, `autogroup:member`)
   * cover every tag with member devices. Emits no warnings: the device
   * path owns those.
   */
  const tagsOfSelector = (sel: string): Set<string> => {
    const h = sel.trim().toLowerCase();
    if (h.startsWith("tag:")) {
      return byTag.has(h) || declaredTags.has(h) ? new Set([h]) : new Set();
    }
    if (h === "*" || h === "autogroup:member") return new Set(carriedTags);
    if (h === "autogroup:shared") {
      return tagsOfIds(
        new Set(lite.filter((d) => d.isExternal).map((d) => d.id)),
      );
    }
    if (h === "tag:internet" || h === "autogroup:internet") {
      return new Set();
    }
    return tagsOfIds(hostToDevices(sel).ids);
  };

  const tagLinks: TagLink[] = [];
  const seenTag = new Set<string>();
  const addTagLink = (
    fromTag: string,
    toTag: string,
    via: string,
    ports: string,
    proto = "*",
    detail?: string,
  ) => {
    const key = `${fromTag}>${toTag}>${via}>${ports}>${proto}>${detail ?? ""}`;
    if (seenTag.has(key)) return;
    seenTag.add(key);
    tagLinks.push({
      fromTag,
      toTag,
      via,
      ports,
      proto,
      ...(detail === undefined ? {} : { detail }),
    });
  };

  const acls = policy?.acls ?? [];
  acls.forEach((rule, i) => {
    if ((rule.action ?? "accept").toLowerCase() !== "accept") return;
    const srcs = rule.src ?? rule.users ?? [];
    // Legacy JSON form puts ports at rule level applying to every dst.
    const rulePorts = (rule.ports ?? []).join(",");
    // Legacy JSON form has no `dst` key at all — its ports apply to every
    // destination, i.e. an implicit `*:*`.
    const dsts = rule.dst ?? (rule.ports ? ["*:*"] : []);
    const proto = (rule.proto ?? "*").trim().toLowerCase() || "*";
    const srcIds = new Set<string>();
    let srcUnknown = false;
    for (const s of srcs) {
      const r = hostToDevices(s);
      for (const id of r.ids) srcIds.add(id);
      if (r.unknown) srcUnknown = true;
    }
    if (srcUnknown) {
      warn(`acls[${i}]: cannot expand some sources (e.g. role-based autogroups); matching links may be missing.`);
    }
    // Tag-level pairs for the tag topology: resolved from the rule's
    // selectors, so relationships naming tags with no current devices
    // survive (device expansion below drops those). Runs before the
    // device-membership early return and emits no warnings.
    {
      const srcTags = new Set<string>();
      for (const s of srcs) {
        for (const t of tagsOfSelector(s)) srcTags.add(t);
      }
      for (const d of dsts) {
        const { host, ports } = splitHostPorts(d);
        const p = rulePorts || ports;
        const dstTags = tagsOfSelector(host);
        for (const fromTag of srcTags) {
          for (const toTag of dstTags) {
            addTagLink(fromTag, toTag, `acls[${i}]`, p || "*", proto);
          }
        }
      }
    }
    if (srcIds.size === 0) return;
    for (const d of dsts) {
      const { host, ports } = splitHostPorts(d);
      const r = hostToDevices(host);
      if (r.unknown) {
        warn(`acls[${i}]: cannot expand destination "${host}"; matching links may be missing.`);
      }
      const p = rulePorts || ports;
      for (const from of srcIds) {
        for (const to of r.ids) addLink(from, to, `acls[${i}]`, p || "*", proto);
      }
    }
  });

  const grants = policy?.grants ?? [];
  grants.forEach((grant, i) => {
    const nets = grantNets(grant);
    if (nets.length === 0) return; // caps-only grant: no network layer, no edge
    const srcIds = new Set<string>();
    let srcUnknown = false;
    for (const s of grant.src ?? []) {
      const r = hostToDevices(s);
      for (const id of r.ids) srcIds.add(id);
      if (r.unknown) srcUnknown = true;
    }
    if (srcUnknown) {
      warn(`grants[${i}]: cannot expand some sources; matching links may be missing.`);
    }
    // Tag-level pairs for the tag topology: resolved from the rule's
    // selectors, so relationships naming tags with no current devices
    // survive (device expansion below drops those). Runs before the
    // device-membership early return and emits no warnings.
    {
      const srcTags = new Set<string>();
      for (const s of grant.src ?? []) {
        for (const t of tagsOfSelector(s)) srcTags.add(t);
      }
      for (const d of grant.dst ?? []) {
        const { host } = splitHostPorts(d);
        const dstTags = tagsOfSelector(host);
        for (const fromTag of srcTags) {
          for (const toTag of dstTags) {
            for (const net of nets) {
              addTagLink(fromTag, toTag, `grants[${i}]`, net.ports, net.proto);
            }
          }
        }
      }
    }
    if (srcIds.size === 0) return;
    for (const d of grant.dst ?? []) {
      const { host } = splitHostPorts(d);
      const r = hostToDevices(host);
      if (r.unknown) {
        warn(`grants[${i}]: cannot expand destination "${host}"; matching links may be missing.`);
      }
      for (const from of srcIds) {
        for (const to of r.ids) {
          for (const net of nets) {
            addLink(from, to, `grants[${i}]`, net.ports, net.proto);
          }
        }
      }
    }
  });

  // `ssh` section: who may open an SSH session where, and as which local
  // users. This answers "can Tailscale authenticate SSH A -> B (+as whom)".
  const ssh = policy?.ssh ?? [];
  ssh.forEach((rule, i) => {
    if ((rule.action ?? "accept").toLowerCase() !== "accept") return;
    const srcIds = new Set<string>();
    let srcUnknown = false;
    for (const s of rule.src ?? []) {
      const r = hostToDevices(s);
      for (const id of r.ids) srcIds.add(id);
      if (r.unknown) srcUnknown = true;
    }
    if (srcUnknown) {
      warn(`ssh[${i}]: cannot expand some sources; matching links may be missing.`);
    }
    if (srcIds.size === 0) return;
    const asUsers = [...new Set((rule.users ?? []).map((u) => String(u).trim()).filter(Boolean))];
    // Tag-level pairs for the tag topology: resolved from the rule's
    // selectors, so relationships naming tags with no current devices
    // survive. The device-membership early return above only means no
    // *device* carries the source — the tag edge is still real, so it
    // is emitted unconditionally and warns nothing.
    {
      const srcTags = new Set<string>();
      for (const s of rule.src ?? []) {
        for (const t of tagsOfSelector(s)) srcTags.add(t);
      }
      const sshDetail =
        asUsers.length > 0 ? `as ${asUsers.join(", ")}` : undefined;
      for (const d of rule.dst ?? []) {
        const { host } = splitHostPorts(d);
        const dstTags = tagsOfSelector(host);
        for (const fromTag of srcTags) {
          for (const toTag of dstTags) {
            addTagLink(fromTag, toTag, `ssh[${i}]`, "*", "ssh", sshDetail);
          }
        }
      }
    }
    for (const d of rule.dst ?? []) {
      const { host } = splitHostPorts(d);
      const r = hostToDevices(host);
      if (r.unknown) {
        warn(`ssh[${i}]: cannot expand destination "${host}"; matching links may be missing.`);
      }
      for (const from of srcIds) {
        for (const to of r.ids) {
          addLink(
            from,
            to,
            `ssh[${i}]`,
            "*",
            "ssh",
            asUsers.length > 0 ? `as ${asUsers.join(", ")}` : undefined,
          );
        }
      }
    }
  });

  // Deterministic order: rule order is stable, but device iteration is
  // not — sort so the same policy always yields the same list.
  tagLinks.sort((a, b) =>
    a.fromTag < b.fromTag
      ? -1
      : a.fromTag > b.fromTag
        ? 1
        : a.toTag < b.toTag
          ? -1
          : a.toTag > b.toTag
            ? 1
            : a.via < b.via
              ? -1
              : a.via > b.via
                ? 1
                : 0,
  );

  return { links, warnings, tagLinks };
}
