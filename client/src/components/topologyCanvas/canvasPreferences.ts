export const NODE_FONT_FAMILY = "Inter, system-ui, sans-serif";

export type EdgeRoutingMode = "smooth" | "orthogonal";
export const ROUTING_MODE_KEY = "tailscale-viz:edge-routing-mode";
export const ROUTING_MODE_EVENT = "tailscale-viz:edge-routing-mode-change";

export type EdgeGroupingMode = "expanded" | "bundled";
export const GROUPING_MODE_KEY = "tailscale-viz:edge-grouping-mode";
export const GROUPING_MODE_EVENT = "tailscale-viz:edge-grouping-mode-change";
export const BUNDLED_MULTI_RULE_COLOR = "#94a3b8";

export const CROSSING_GAPS_KEY = "tailscale-viz:crossing-gaps";
export const CROSSING_GAPS_EVENT = "tailscale-viz:crossing-gaps-change";

export function loadRoutingMode(): EdgeRoutingMode {
  try {
    return localStorage.getItem(ROUTING_MODE_KEY) === "orthogonal"
      ? "orthogonal"
      : "smooth";
  } catch {
    return "smooth";
  }
}

export function persistRoutingMode(mode: EdgeRoutingMode): void {
  try {
    localStorage.setItem(ROUTING_MODE_KEY, mode);
  } catch {
    // Non-fatal: the mode still applies for this session.
  }
}

export function loadGroupingMode(): EdgeGroupingMode {
  try {
    return localStorage.getItem(GROUPING_MODE_KEY) === "bundled"
      ? "bundled"
      : "expanded";
  } catch {
    return "expanded";
  }
}

export function persistGroupingMode(mode: EdgeGroupingMode): void {
  try {
    localStorage.setItem(GROUPING_MODE_KEY, mode);
  } catch {
    // Non-fatal: the mode still applies for this session.
  }
}

export function loadCrossingGaps(): boolean {
  try {
    return localStorage.getItem(CROSSING_GAPS_KEY) !== "0";
  } catch {
    return true;
  }
}

export function persistCrossingGaps(enabled: boolean): void {
  try {
    localStorage.setItem(CROSSING_GAPS_KEY, enabled ? "1" : "0");
  } catch {
    // Non-fatal: the setting still applies for this session.
  }
}
