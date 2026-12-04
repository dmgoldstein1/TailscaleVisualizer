import type {
  ComponentStatus,
  ComponentStatusKind,
  CrossingRecord,
  GraphAnalysis,
  PlacedNode,
  Rect2D,
  RoutedEdge,
  ValidationViolation,
} from "./types";

export interface ValidatorOptions {
  /** Minimum acute crossing angle in degrees (default 60). */
  minCrossingAngleDeg?: number;
  /** Anti-aliasing allowance per side in world units (default 0.5 for runtime). */
  aaAllowanceWorld?: number;
  /** Curve flattening error bound in world units (default 0.08). */
  flatErrorBound?: number;
  /** Whether to run the local-reroute H1-X test 4 (default true). */
  runLocalRerouteCheck?: boolean;
  /** Minimum port separation multiplier (default 3). */
  strokeGapMultiplier?: number;
}

export const DEFAULT_MIN_CROSSING_ANGLE = 60;
export const DEFAULT_AA_ALLOWANCE_WORLD = 0.5;
export const DEFAULT_GAP_MULT = 3;

export function crossingDiscRadius(
  wA: number,
  wB: number,
  angleDeg: number,
  aaAllowanceWorld = DEFAULT_AA_ALLOWANCE_WORLD,
): number {
  const theta = Math.max(5, Math.min(90, angleDeg)) * (Math.PI / 180);
  const sinT = Math.sin(theta);
  return (DEFAULT_GAP_MULT * Math.max(wA, wB) + (wA + wB) * 0.5) / sinT + aaAllowanceWorld;
}

export function nodeRect(n: PlacedNode): Rect2D {
  return { x: n.x, y: n.y, width: n.width, height: n.height };
}

export function effectiveStrokeWidth(
  e: RoutedEdge,
  overrides?: Map<string, number>,
): number {
  return overrides?.get(e.id) ?? e.strokeWidth;
}

export function computeAnchorDisplacementStats(nodes: PlacedNode[]): {
  meanAnchorDisplacement: number;
  maxAnchorDisplacement: number;
} {
  const anchored = nodes.filter((n) => n.persistedAnchor !== null);
  if (anchored.length === 0) {
    return { meanAnchorDisplacement: 0, maxAnchorDisplacement: 0 };
  }
  const sum = anchored.reduce((s, n) => s + n.anchorDisplacement, 0);
  return {
    meanAnchorDisplacement: sum / anchored.length,
    maxAnchorDisplacement: Math.max(...anchored.map((n) => n.anchorDisplacement)),
  };
}

export function deriveComponentStatusKind(
  violationCount: number,
  crossingCount: number,
): ComponentStatusKind {
  if (violationCount > 0) return "NO_FEASIBLE_LAYOUT_FOUND";
  return crossingCount > 0 ? "VALID_WITH_CROSSINGS" : "VALID";
}

export function buildComponentStatusSummary(
  comp: GraphAnalysis["components"][number],
  compCrossings: CrossingRecord[],
  violationCount: number,
  exactLowerBoundCheck: boolean,
): ComponentStatus {
  const status = deriveComponentStatusKind(violationCount, compCrossings.length);
  return {
    id: comp.id,
    status,
    planar: comp.isPlanar,
    crossings: compCrossings.length,
    lowerBound: comp.crossingLowerBound,
    certifiedMinimal: exactLowerBoundCheck
      ? compCrossings.length === comp.crossingLowerBound
      : comp.isPlanar
        ? compCrossings.length === 0
        : compCrossings.length === comp.crossingLowerBound,
    kuratowskiWitness: comp.blocks.flatMap((b) => b.kuratowskiWitness),
    nodeCount: comp.nodeIds.length,
    edgeCount: comp.edgeIds.length,
  };
}

export function deriveDiagramStatus(
  violations: ValidationViolation[],
  componentStatuses: ComponentStatus[],
  crossingCount?: number,
): ComponentStatusKind {
  if (
    violations.length > 0 ||
    componentStatuses.some((c) => c.status === "NO_FEASIBLE_LAYOUT_FOUND")
  ) {
    return "NO_FEASIBLE_LAYOUT_FOUND";
  }
  if (
    (crossingCount !== undefined && crossingCount > 0) ||
    componentStatuses.some((c) => c.status === "VALID_WITH_CROSSINGS")
  ) {
    return "VALID_WITH_CROSSINGS";
  }
  return "VALID";
}
