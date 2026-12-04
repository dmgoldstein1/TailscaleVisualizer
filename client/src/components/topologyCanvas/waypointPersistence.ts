import type { EdgeWaypoint } from "@/lib/drawioFile";
import type { ViewKind } from "@/lib/layoutEngine";
import type { Device } from "@shared/schema";

export function nodeFill(): string {
  return "#f1f5f9";
}

export function nodeStroke(): string {
  return "#64748b";
}

function waypointKey(viewKind: ViewKind): string {
  return `tailscale-viz:edge-waypoints:${viewKind}`;
}

function legacyV2WaypointKey(viewKind: ViewKind): string {
  return `tailscale-viz:edge-waypoints:v2:${viewKind}`;
}

function readRawWaypointJson(viewKind: ViewKind): string | null {
  let raw = localStorage.getItem(waypointKey(viewKind));
  if (raw !== null) return raw;
  const legacyRaw = localStorage.getItem(legacyV2WaypointKey(viewKind));
  if (legacyRaw === null) return null;
  raw = legacyRaw;
  try {
    localStorage.setItem(waypointKey(viewKind), legacyRaw);
    localStorage.removeItem(legacyV2WaypointKey(viewKind));
  } catch {
    // Non-fatal
  }
  return raw;
}

function parseWaypointMap(raw: string): Record<string, EdgeWaypoint[]> {
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  const out: Record<string, EdgeWaypoint[]> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (!Array.isArray(v)) continue;
    const pts = v.filter(
      (p): p is EdgeWaypoint =>
        !!p &&
        typeof (p as EdgeWaypoint).x === "number" &&
        typeof (p as EdgeWaypoint).y === "number" &&
        Number.isFinite((p as EdgeWaypoint).x) &&
        Number.isFinite((p as EdgeWaypoint).y),
    );
    if (pts.length > 0) out[k] = pts;
  }
  return out;
}

export function loadViewWaypoints(viewKind: ViewKind): Record<string, EdgeWaypoint[]> {
  try {
    const raw = readRawWaypointJson(viewKind);
    return raw ? parseWaypointMap(raw) : {};
  } catch {
    return {};
  }
}

export function saveViewWaypoints(
  viewKind: ViewKind,
  map: Record<string, EdgeWaypoint[]>,
): void {
  try {
    localStorage.setItem(waypointKey(viewKind), JSON.stringify(map));
  } catch {
    // Non-fatal
  }
}

export function clearViewWaypoints(viewKind: ViewKind): void {
  try {
    localStorage.removeItem(waypointKey(viewKind));
    localStorage.removeItem(legacyV2WaypointKey(viewKind));
  } catch {
    // Non-fatal
  }
}

export function stableNodeIdFor(device: Device): string {
  return device.tailscaleId || `dev-${device.id}`;
}
