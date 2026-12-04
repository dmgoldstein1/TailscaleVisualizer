/**
 * Canonical data contracts for the constrained topology layout engine
 * (Stages A–H).
 */

export type ViewKind = "network" | "tag";

export type ComponentStatusKind =
  | "VALID"
  | "VALID_WITH_CROSSINGS"
  | "PENDING"
  | "NO_FEASIBLE_LAYOUT_FOUND"
  | "ERROR";

export interface Point2D {
  x: number;
  y: number;
}

export interface Rect2D {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SelfLoopBadgeSpec {
  color: string;
  dashed: boolean;
  title?: string;
}

export interface LayoutInputNode {
  /** Stable identifier (device.tailscaleId or canonical tag name). */
  id: string;
  /** Numeric device/synthetic ID for app callbacks. */
  numericId: number;
  /** Primary display line (full name, never truncated). */
  label: string;
  /** Optional secondary subtitle line (e.g. IP address or member count). */
  sublabel?: string;
  status: "connected" | "disconnected" | "unstable";
  isCoordinator?: boolean;
  /** In-box self-access indicator (Tag Topology). */
  selfLoopBadge?: SelfLoopBadgeSpec | null;
  /** Optional persisted soft-anchor position in world coordinates (center). */
  persistedAnchor?: Point2D | null;
}

export interface LayoutInputEdge {
  /** Stable edge id. */
  id: string;
  /** Stable source node id. */
  sourceId: string;
  /** Stable target node id. */
  targetId: string;
  /** Whether the edge is directed (arrowhead at target). */
  directed: boolean;
  /** Edge visual category. */
  kind: "mesh" | "acl" | "generic";
  /** Optional edge label (shown when labels toggle is on). */
  label?: string | null;
  /** Stroke color. */
  color: string;
  /** Nominal stroke width in world px. */
  strokeWidth: number;
  /** Dashed stroke flag. */
  dashed: boolean;
  /** Optional SVG/maxGraph dash pattern string (e.g. "4 2.5", "7 3 2 3"). */
  dashPattern?: string;
  /** Optional canonical ACL spec key (e.g. "tcp|443", "ssh|*", "*|*"). */
  specKey?: string;
  /** All canonical ACL spec keys represented by this edge (when bundled). */
  bundleSpecKeys?: string[];
  /** Number of merged rules represented by this edge (when bundled, >= 2). */
  bundleRuleCount?: number;
  /** Optional hover tooltip describing this permitted rule or mesh session. */
  tooltip?: string;
  /** Arrowhead width & length in world px (0 if undirected). */
  arrowWidth?: number;
  arrowLength?: number;
  /** Hover/selected stroke width multiplier for D6 validation. */
  hoverStrokeWidth?: number;
}

export interface LayoutInputGraph {
  view: ViewKind;
  nodes: LayoutInputNode[];
  edges: LayoutInputEdge[];
  /** Deterministic content hash of nodes + edges. */
  graphRevision: string;
  /** Deterministic content hash of persisted anchors. */
  anchorRevision: string;
  /** Seeded PRNG seed. */
  seed: number;
  /** Optional known exact crossing number (for fixtures). */
  knownCrossingNumber?: number | null;
  /** Best previously recorded crossing count for this input (H1-X test 5). */
  bestKnownCrossings?: number | null;
}

/** Simple undirected edge between two node IDs with multiplicity weight. */
export interface SimpleEdge {
  u: string;
  v: string;
  /** Number of parallel multi-edges represented by this simple edge. */
  weight: number;
  /** IDs of original LayoutInputEdges collapsed into this simple edge. */
  edgeIds: string[];
}

export interface BiconnectedBlock {
  id: string;
  componentId: string;
  nodeIds: string[];
  simpleEdges: SimpleEdge[];
  isPlanar: boolean;
  isBipartite: boolean;
  /** Euler or known exact lower bound on simple crossings (0 if planar). */
  crossingLowerBound: number;
  /** Whether crossingLowerBound is an exact known crossing number for a canonical graph. */
  exactKnownBound: boolean;
  /** Kuratowski K5 or K3,3 subgraph witness edges when non-planar. */
  kuratowskiWitness: Array<[string, string]>;
  /** Combinatorial planar embedding: clockwise cyclic neighbor order per vertex (if planar). */
  embedding?: Map<string, string[]>;
}

export interface ComponentAnalysis {
  id: string;
  nodeIds: string[];
  edgeIds: string[];
  blocks: BiconnectedBlock[];
  bridges: SimpleEdge[];
  articulationPoints: string[];
  isPlanar: boolean;
  crossingLowerBound: number;
  exactKnownBound: boolean;
  /** Map from original edgeId -> blockId (or null for self-loops/bridges). */
  edgeToBlock: Map<string, string | null>;
}

export interface GraphAnalysis {
  components: ComponentAnalysis[];
  nodeToComponent: Map<string, string>;
  edgeToComponent: Map<string, string>;
  edgeToBlock: Map<string, string | null>;
  isPlanar: boolean;
  totalCrossingLowerBound: number;
  nonPlanarBlockCount: number;
}

export type Side = "N" | "S" | "E" | "W";

export interface PortAssignment {
  edgeId: string;
  nodeId: string;
  end: "source" | "target";
  /** World coordinates on the node boundary. */
  point: Point2D;
  /** Normalized [0, 1] coordinates on the node bounding box (for maxGraph exitX/exitY). */
  normX: number;
  normY: number;
  side: Side;
  /** Outward unit normal vector at the port. */
  outwardNormal: Point2D;
  /** Painted half-width at endpoint (arrowWidth/2 if arrowhead here, else strokeWidth/2). */
  paintedHalfWidth: number;
}

export interface PlacedNode {
  id: string;
  numericId: number;
  /** Top-left corner and size in world coordinates. */
  x: number;
  y: number;
  width: number;
  height: number;
  /** Center in world coordinates. */
  cx: number;
  cy: number;
  label: string;
  sublabel?: string;
  status: "connected" | "disconnected" | "unstable";
  isCoordinator?: boolean;
  selfLoopBadge?: SelfLoopBadgeSpec | null;
  persistedAnchor: Point2D | null;
  anchorDisplacement: number;
  ports: PortAssignment[];
}

export type RouteGeometryKind = "straight" | "curved" | "polyline";

export interface EdgeLabelPlacement {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  /** Optional maxGraph relative coordinate [-1, 1] along the edge polyline. */
  relativePos?: number;
  /** Optional world-space offset from the anchor point on the edge. */
  offsetX?: number;
  offsetY?: number;
}

export interface RoutedEdge {
  id: string;
  sourceId: string;
  targetId: string;
  directed: boolean;
  kind: "mesh" | "acl" | "generic";
  color: string;
  strokeWidth: number;
  dashed: boolean;
  dashPattern?: string;
  specKey?: string;
  /** All canonical ACL spec keys represented by this edge (when bundled). */
  bundleSpecKeys?: string[];
  /** Number of merged rules represented by this edge (when bundled, >= 2). */
  bundleRuleCount?: number;
  /** Original display label (used by smooth & orthogonal label placers). */
  label?: string | null;
  tooltip?: string;
  arrowWidth: number;
  arrowLength: number;
  routeKind: RouteGeometryKind;
  /** Exact start port point on source boundary. */
  sourcePort: PortAssignment;
  /** Exact end port point on target boundary. */
  targetPort: PortAssignment;
  /**
   * Interior waypoints in world coordinates.
   * - straight: []
   * - curved: maxGraph midpoint-quadratic control points (rendered with `curved: true`)
   * - polyline: interior polyline bend vertices
   */
  waypoints: Point2D[];
  /** Optional placed label rectangle (when labels are enabled and present). */
  labelPlacement?: EdgeLabelPlacement | null;
}

export interface CrossingAvoidabilityTests {
  sameNonPlanarBlock: boolean;
  nonAdjacent: boolean;
  single: boolean;
  localReroute: "pass" | "fail" | "skipped";
  bestKnown: "pass" | "fail";
}

export interface CrossingRecord {
  id: string;
  edgeIds: [string, string];
  componentId: string;
  blockId: string | null;
  point: Point2D;
  /** Acute crossing angle in degrees (0..90). */
  angleDeg: number;
  /** Exemption disc radius r_x in world units. */
  discRadius: number;
  avoidabilityTests: CrossingAvoidabilityTests;
  avoidable: boolean;
  avoidableReasons: string[];
}

export type ValidationRuleId =
  | "H0"
  | "H1"
  | "H1-X"
  | "H2"
  | "H3"
  | "H4"
  | "H5";

export interface ValidationViolation {
  rule: ValidationRuleId;
  code: string;
  message: string;
  objectIds: string[];
  location?: Point2D;
  observed?: number;
  required?: number;
}

export interface ComponentStatus {
  id: string;
  status: ComponentStatusKind;
  planar: boolean;
  crossings: number;
  lowerBound: number;
  certifiedMinimal: boolean;
  kuratowskiWitness: Array<[string, string]>;
  nodeCount: number;
  edgeCount: number;
}

export interface EleganceMetrics {
  crossingCount: number;
  minCrossingAngleDeg: number | null;
  meanCrossingAngleDeg: number | null;
  totalTurningRad: number;
  unnecessaryTurningCount: number;
  maxDetourRatio: number;
  meanDetourRatio: number;
  minAngularResolutionRatio: number;
  crowdingFraction: number;
  boundingArea: number;
  aspectRatio: number;
  totalEdgeLength: number;
  meanAnchorDisplacement: number;
  maxAnchorDisplacement: number;
}

export interface ValidationReport {
  valid: boolean;
  diagramStatus: ComponentStatusKind;
  components: ComponentStatus[];
  crossings: CrossingRecord[];
  violations: ValidationViolation[];
  minEdgeGapWorld: number;
  minEdgeNodeGapWorld: number;
  minNodeNodeGapWorld: number;
  minPortSepWorld: number;
  /** Analytic zoom_min for DPR=1 and DPR=2 (world-scaling strokes). */
  analyticZoomMinDpr1: number;
  analyticZoomMinDpr2: number;
  elegance: EleganceMetrics;
}

export interface OrthogonalMetrics {
  nonOrthoSegs: number;
  selfIntersections: number;
  hairpins: number;
  collinearOverlaps: number;
  nodePenetrations: number;
  microSegsUnder8px: number;
  clippedTargetStubs: number;
  totalCrossings: number;
  adjacentNodeCrossings: number;
  samePairCrossings: number;
  crossingsWithin14pxOfPort: number;
  totalBends: number;
  maxBends: number;
  meanDetourRatio: number;
  maxDetourRatio: number;
  minParallelGapWorld: number;
  tightParallelPairsUnder7px: number;
  minEdgeNodeGapWorld: number;
  minPortSepWorld: number;
  labelNodeOverlaps: number;
  labelLabelOverlaps: number;
}

export interface LayoutResult {
  engineVersion: string;
  graphRevision: string;
  anchorRevision: string;
  seed: number;
  view: ViewKind;
  routingMode?: "smooth" | "orthogonal";
  nodes: PlacedNode[];
  edges: RoutedEdge[];
  analysis: GraphAnalysis;
  validation: ValidationReport;
  orthogonalMetrics?: OrthogonalMetrics;
  bounds: Rect2D;
  computeTimeMs: number;
}

/**
 * Pure rendered-scene input for the independent vector validator.
 * Can be constructed from a LayoutResult OR extracted directly from Chrome's DOM.
 */
export interface ValidationScene {
  nodes: PlacedNode[];
  edges: RoutedEdge[];
  crossings?: CrossingRecord[];
  /** Scale factor applied when validating rendered CSS px (1.0 in world space). */
  zoom?: number;
  /** Device pixel ratio for AA allowance. */
  dpr?: number;
  /** Optional stroke-width override per edge id (for hover/selection state D6). */
  strokeWidthOverrides?: Map<string, number>;
}
