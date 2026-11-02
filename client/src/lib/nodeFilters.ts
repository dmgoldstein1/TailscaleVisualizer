import type { AclLink, Connection, Device } from "@shared/schema";

/**
 * Which nodes belong in the topology graph. Every dimension ANDs:
 * a node is shown only if it passes each one.
 */
export interface TopologyNodeFilters {
  /** Individually removed node ids (the per-node list checkboxes). */
  hiddenIds: number[];
  showConnected: boolean;
  /** `disconnected` status, labeled "Offline" in the UI. */
  showDisconnected: boolean;
  showUnstable: boolean;
  showDesktop: boolean;
  showMobile: boolean;
  showServer: boolean;
  /** Excluded tags; nodes carrying any of these are removed. */
  hiddenTags: string[];
  connection: TopologyConnectionFilter;
}

export type TopologyConnectionFilter =
  | { kind: "all" }
  | { kind: "ssh" }
  | { kind: "port"; proto: "tcp" | "udp"; port: string };

export function defaultNodeFilters(): TopologyNodeFilters {
  return {
    hiddenIds: [],
    showConnected: true,
    showDisconnected: true,
    showUnstable: true,
    showDesktop: true,
    showMobile: true,
    showServer: true,
    hiddenTags: [],
    connection: { kind: "all" },
  };
}

/**
 * Parse a port-number field. Empty or out-of-range input yields null
 * (callers treat null as "no constraint" so half-typed input never
 * blanks the graph).
 */
export function parsePortNumber(port: string): number | null {
  if (port.trim() === "") return null;
  const n = Number(port);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

/** Pseudo-tag for nodes that carry no tags at all. */
export const UNTAGGED = "(untagged)";

/** Sorted distinct tags across all devices. */
export function distinctTags(devices: Device[]): string[] {
  const set = new Set<string>();
  for (const d of devices) {
    for (const t of d.tags ?? []) set.add(t);
  }
  return [...set].sort((a, b) => a.localeCompare(b));
}

/**
 * Does a policy `ports` spec (e.g. `"*"`, `"443"`, `"80,443"`, `"1-21"`)
 * cover a concrete port number?
 */
export function portSpecCovers(spec: string, port: number): boolean {
  const s = (spec ?? "*").trim();
  if (s === "" || s === "*") return true;
  for (const part of s.split(",")) {
    const token = part.trim();
    if (!token) continue;
    if (token === "*") return true;
    const dash = token.indexOf("-");
    if (dash >= 0) {
      const lo = Number(token.slice(0, dash));
      const hi = Number(token.slice(dash + 1));
      if (
        Number.isInteger(lo) &&
        Number.isInteger(hi) &&
        port >= lo &&
        port <= hi
      )
        return true;
    } else if (Number(token) === port) {
      return true;
    }
  }
  return false;
}

function linkProto(link: AclLink): string {
  return (link.proto ?? "*").trim().toLowerCase();
}

/**
 * Tailscale ids touching an SSH-permitted link. Both endpoints count:
 * the server accepting logins and the client allowed to initiate, so
 * the SSH edges themselves stay drawable in the graph.
 */
export function sshNodeIds(links: AclLink[]): Set<string> {
  const ids = new Set<string>();
  for (const l of links) {
    if (linkProto(l) !== "ssh") continue;
    ids.add(l.fromTailscaleId);
    ids.add(l.toTailscaleId);
  }
  return ids;
}

/**
 * Tailscale ids touching a link that permits `proto`/`port`. A `*`
 * protocol or `*`/covering port spec matches (unrestricted grants
 * permit every port); `ssh`-auth lines are login capability, not
 * network ports, so they never match.
 */
export function portNodeIds(
  links: AclLink[],
  proto: "tcp" | "udp",
  port: number,
): Set<string> {
  const ids = new Set<string>();
  for (const l of links) {
    const lp = linkProto(l);
    if (lp === "ssh") continue;
    if (lp !== proto && lp !== "*") continue;
    if (!portSpecCovers(l.ports, port)) continue;
    ids.add(l.fromTailscaleId);
    ids.add(l.toTailscaleId);
  }
  return ids;
}

/**
 * Nodes passing every filter dimension, in input order. An empty or
 * invalid port entry disables the port constraint (pass-through) so a
 * half-typed filter never blanks the graph.
 */
export function applyNodeFilters(
  devices: Device[],
  links: AclLink[],
  f: TopologyNodeFilters,
): Device[] {
  const hiddenIds = new Set(f.hiddenIds);
  const hiddenTags = new Set(f.hiddenTags);

  let touch: Set<string> | null = null;
  if (f.connection.kind === "ssh") {
    touch = sshNodeIds(links);
  } else if (f.connection.kind === "port") {
    const port = parsePortNumber(f.connection.port);
    touch =
      port !== null ? portNodeIds(links, f.connection.proto, port) : null;
  }

  return devices.filter((d) => {
    if (hiddenIds.has(d.id)) return false;
    if (d.status === "connected" && !f.showConnected) return false;
    if (d.status === "unstable" && !f.showUnstable) return false;
    if (d.status !== "connected" && d.status !== "unstable" && !f.showDisconnected)
      return false;
    if (d.deviceType === "desktop" && !f.showDesktop) return false;
    if (d.deviceType === "mobile" && !f.showMobile) return false;
    if (d.deviceType === "server" && !f.showServer) return false;
    const tags = d.tags ?? [];
    if (tags.length === 0 && hiddenTags.has(UNTAGGED)) return false;
    if (tags.some((t) => hiddenTags.has(t))) return false;
    if (touch !== null && !touch.has(d.tailscaleId)) return false;
    return true;
  });
}

/** Keep only connections whose endpoints both survive filtering. */
export function filterConnections(
  connections: Connection[],
  visibleIds: Set<number>,
): Connection[] {
  return connections.filter(
    (c) => visibleIds.has(c.fromDeviceId) && visibleIds.has(c.toDeviceId),
  );
}
