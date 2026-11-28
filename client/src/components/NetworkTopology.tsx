import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ZoomIn, ZoomOut, Maximize2, RotateCcw, Download, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  VIEW_W,
  VIEW_H,
  LAYOUTS,
  computeLayout,
  type LayoutMode,
} from "@/lib/graphLayouts";
import { shortDeviceName } from "@/lib/networkUtils";
import {
  exportModelToDrawioXml,
  extractMxGraphModel,
  loadEdgeWaypoints,
  saveEdgeWaypoints,
  clearEdgeWaypoints,
  type EdgeWaypoint,
} from "@/lib/drawioFile";
import type { Device, Connection, AclLink } from "@shared/schema";

import "@maxgraph/core/css/common.css";
import {
  AbstractCanvas2D,
  Graph,
  InternalEvent,
  ModelXmlSerializer,
  Point,
  RectangleShape,
  ShapeRegistry,
} from "@maxgraph/core";

/**
 * Per-node self-access loop descriptor (Tag Topology intra-tag
 * permissions). Preserved from the SVG renderer so TagTopology keeps
 * compiling; rendered here as a self-edge on the tag node.
 */
export interface NodeLoopLine {
  /** Canonical `proto|ports` spec key, or null for the all-traffic loop. */
  specKey: string | null;
  title: string | null;
  /** True when two members share a mesh session (solid vs dashed). */
  inMesh: boolean;
  /** True when that session is active (brighter vs darker gray). */
  inMeshActive: boolean;
}

interface NetworkTopologyProps {
  devices: Device[];
  connections: Connection[];
  /** Directed permitted pairs from the tailnet ACL policy (empty if none). */
  aclLinks: AclLink[];
  /** Human-readable ACL caveats for the empty-state note. */
  aclWarnings: string[];
  /** ISO timestamp of the last successful ACL fetch, or null. */
  aclUpdatedAt: string | null;
  onDeviceClick: (device: Device) => void;
  /**
   * localStorage key for the Layout A/B presets. Views that embed this
   * graph with a different node identity (e.g. Tag Topology) pass their
   * own key so saved cameras never cross-apply between views.
   */
  presetStorageKey?: string;
  /**
   * Self-access loops per node id (Tag Topology intra-tag
   * permissions). Rendered as a circular arrow INSIDE the node box;
   * absent/empty in the device graph.
   */
  nodeLoops?: Map<number, NodeLoopLine[]>;
  /**
   * Pack degree-0 nodes (no mesh edges — e.g. unused tags) into a
   * compact corner grid. Tag Topology sets this; the device graph
   * leaves every node in the arrangement.
   */
  packIsolatedNodes?: boolean;
}

const NODE_W = 150;
const NODE_H = 52;
/** Minimum gap kept between node boxes by the post-layout de-collision. */
const NODE_GAP = 28;

/**
 * Node shape for self-referencing nodes: the regular rounded rectangle
 * plus a small circular arrow drawn INSIDE it (self-access rule), instead
 * of a self-edge loop routed outside the node.
 *
 * Reads two extra style keys set by the canvas:
 *   - `selfLoopColor`: stroke/fill of the ring and arrowhead
 *   - `selfLoopDashed`: dashed ring for permitted-but-idle rules
 */
class SelfLoopRectangleShape extends RectangleShape {
  paintBackground(
    c: AbstractCanvas2D,
    x: number,
    y: number,
    w: number,
    h: number,
  ): void {
    super.paintBackground(c, x, y, w, h);
    const st = (this.style ?? {}) as {
      selfLoopColor?: string;
      selfLoopDashed?: boolean;
    };
    const color = st.selfLoopColor ?? "#2563eb";
    const r = 6.5; // ring radius, fits inside the 52px-tall box
    const cx = x + w - r - 10; // top-right inside corner
    const cy = y + r + 9;
    c.save();
    c.setStrokeColor(color);
    c.setFillColor(color);
    c.setStrokeWidth(1.5);
    c.setDashed(st.selfLoopDashed === true);
    c.begin();
    c.ellipse(cx - r, cy - r, r * 2, r * 2);
    c.stroke();
    c.setDashed(false);
    // Arrowhead at the top of the ring, pointing clockwise (rightwards).
    c.begin();
    c.moveTo(cx + 4.5, cy - r);
    c.lineTo(cx - 2.5, cy - r - 3.6);
    c.lineTo(cx - 2.5, cy - r + 3.6);
    c.close();
    c.fill();
    c.restore();
  }
}

// Register once at module scope so `shape: "selfLoopRectangle"` resolves.
ShapeRegistry.add("selfLoopRectangle", SelfLoopRectangleShape as never);
/** Perpendicular spacing between parallel same-pair lanes (model units). */
const LANE_GAP = 16;
/** Screen-px tolerance for two edge runs counting as the "same pixels". */
const OVERLAP_TOL_PX = 3;
/** Length trimmed from each segment end so shared ports don't false-positive. */
const OVERLAP_TRIM_PX = 10;
/** Minimum coincident run length that counts as overlap (vs. touching). */
const OVERLAP_MIN_RUN_PX = 6;

interface ScreenPt {
  x: number;
  y: number;
}

/** Rendered polyline of an edge in screen pixels (null when unavailable). */
function edgeScreenPoints(graph: Graph, cell: unknown): ScreenPt[] | null {
  try {
    const state = graph.getView().getState(cell as never) as {
      absolutePoints?: ({ x: number; y: number } | null)[] | null;
    } | null;
    if (!state || !state.absolutePoints) return null;
    const pts: ScreenPt[] = [];
    for (const p of state.absolutePoints) {
      if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) {
        pts.push({ x: p.x, y: p.y });
      }
    }
    return pts.length >= 2 ? pts : null;
  } catch {
    return null;
  }
}

function intervalOverlap(a0: number, a1: number, b0: number, b1: number): number {
  const lo = Math.max(Math.min(a0, a1), Math.min(b0, b1));
  const hi = Math.min(Math.max(a0, a1), Math.max(b0, b1));
  return Math.max(0, hi - lo);
}

function trimmedRange(p: number, q: number, trim: number): [number, number] | null {
  const lo = Math.min(p, q) + trim;
  const hi = Math.max(p, q) - trim;
  return hi > lo ? [lo, hi] : null;
}

/**
 * True when two axis-aligned runs occupy the same pixels. Crossings
 * (perpendicular runs) are allowed and return false; only coincident runs
 * count, so this is the "same pixels" test, not a crossing test.
 */
function runsOverlap(
  ax1: number,
  ay1: number,
  ax2: number,
  ay2: number,
  bx1: number,
  by1: number,
  bx2: number,
  by2: number,
): boolean {
  const aLen = Math.hypot(ax2 - ax1, ay2 - ay1);
  const bLen = Math.hypot(bx2 - bx1, by2 - by1);
  if (aLen < OVERLAP_MIN_RUN_PX || bLen < OVERLAP_MIN_RUN_PX) return false;
  const aH = Math.abs(ay2 - ay1) <= OVERLAP_TOL_PX;
  const aV = Math.abs(ax2 - ax1) <= OVERLAP_TOL_PX;
  const bH = Math.abs(by2 - by1) <= OVERLAP_TOL_PX;
  const bV = Math.abs(bx2 - bx1) <= OVERLAP_TOL_PX;
  if (aH && bH) {
    if (Math.abs(ay1 - by1) > OVERLAP_TOL_PX) return false;
    const a = trimmedRange(ax1, ax2, OVERLAP_TRIM_PX);
    const b = trimmedRange(bx1, bx2, OVERLAP_TRIM_PX);
    if (!a || !b) return false;
    return intervalOverlap(a[0], a[1], b[0], b[1]) > OVERLAP_MIN_RUN_PX;
  }
  if (aV && bV) {
    if (Math.abs(ax1 - bx1) > OVERLAP_TOL_PX) return false;
    const a = trimmedRange(ay1, ay2, OVERLAP_TRIM_PX);
    const b = trimmedRange(by1, by2, OVERLAP_TRIM_PX);
    if (!a || !b) return false;
    return intervalOverlap(a[0], a[1], b[0], b[1]) > OVERLAP_MIN_RUN_PX;
  }
  return false;
}

function polylinesSharePixels(p: ScreenPt[], q: ScreenPt[]): boolean {
  for (let i = 0; i + 1 < p.length; i++) {
    for (let j = 0; j + 1 < q.length; j++) {
      if (
        runsOverlap(
          p[i].x, p[i].y, p[i + 1].x, p[i + 1].y,
          q[j].x, q[j].y, q[j + 1].x, q[j + 1].y,
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Ids of every edge sharing pixels with another edge (crossings excluded).
 * Measured in MODEL space (identity view transform) so the verdict never
 * depends on the current zoom: thresholds stay in layout units, and a
 * zoomed-out view can't manufacture or mask coincident runs. The caller's
 * transform is restored afterwards.
 */
function findOverlappingEdges(graph: Graph): Set<string> {
  const bad = new Set<string>();
  const view = graph.getView();
  const prevScale = view.scale || 1;
  const prevT = view.translate as unknown as { x: number; y: number } | null;
  const prevTx = prevT?.x ?? 0;
  const prevTy = prevT?.y ?? 0;
  try {
    view.setScale(1);
    view.setTranslate(0, 0);
    view.validate();
    const edges = graph.getChildEdges(graph.getDefaultParent());
    const polys = new Map<string, ScreenPt[]>();
    for (const e of edges) {
      const id = e.getId();
      if (!id) continue;
      const pts = edgeScreenPoints(graph, e);
      if (pts) polys.set(id, pts);
    }
    const ids = [...polys.keys()];
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        if (polylinesSharePixels(polys.get(ids[i])!, polys.get(ids[j])!)) {
          bad.add(ids[i]);
          bad.add(ids[j]);
        }
      }
    }
  } catch {
    // View not ready — report no violations.
  } finally {
    try {
      view.setScale(prevScale || 1);
      view.setTranslate(prevTx, prevTy);
      view.validate();
    } catch {
      // Leave the view as-is; the next frame will normalize it.
    }
  }
  return bad;
}

/**
 * Draft repair: the auto-layout must not leave edges sharing pixels.
 *
 * For every edge involved in a coincident run, switch it to explicit
 * segment routing (geometry becomes exactly our polyline — no router
 * re-routing) and try a series of parallel offsets for its interior
 * waypoints, keeping the first candidate whose coincidence set is empty.
 * Bounded and deterministic; runs once per rebuild, after insertion.
 * Human edit-time overlaps are handled separately (red warning, allowed).
 */
function repairDraftOverlaps(graph: Graph): number {
  const model = graph.getDataModel();
  const view = graph.getView();
  const parent = graph.getDefaultParent();
  const prevScale = view.scale || 1;
  const prevT = view.translate as unknown as { x: number; y: number } | null;
  const prevTx = prevT?.x ?? 0;
  const prevTy = prevT?.y ?? 0;
  const polys = new Map<string, ScreenPt[]>();
  /** Refresh the rendered polyline map (cheap: one pass over edges). */
  const collect = () => {
    polys.clear();
    try {
      view.validate();
    } catch {
      return;
    }
    for (const e of graph.getChildEdges(parent)) {
      const id = e.getId();
      if (!id) continue;
      const pts = edgeScreenPoints(graph, e);
      if (pts) polys.set(id, pts);
    }
  };
  const badFromPolys = (): Set<string> => {
    const ids = [...polys.keys()];
    const bad = new Set<string>();
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        if (polylinesSharePixels(polys.get(ids[i])!, polys.get(ids[j])!)) {
          bad.add(ids[i]);
          bad.add(ids[j]);
        }
      }
    }
    return bad;
  };
  try {
    view.setScale(1);
    view.setTranslate(0, 0);
  } catch {
    return 0;
  }
  let fixed = 0;
  try {
    collect();
    // Two passes: repairs can free lanes for edges that had none before.
    for (let pass = 0; pass < 2; pass++) {
      const bad = badFromPolys();
      if (bad.size === 0) break;
      const offenders = graph
        .getChildEdges(parent)
        .map((e) => e.getId())
        .filter((id): id is string => !!id && bad.has(id));
      let progressed = 0;
      for (const id of offenders) {
        const cell = model.getCell(id);
        if (!cell) continue;
        const geo0 = cell.getGeometry()?.clone();
        if (!geo0) continue;
        const current = polys.get(id);
        if (!current || current.length < 2) continue;
        const style0 = { ...((cell.getStyle() ?? {}) as Record<string, unknown>) };
        const srcG = cell.getTerminal(true)?.getGeometry?.();
        const tgtG = cell.getTerminal(false)?.getGeometry?.();
        const ax = (srcG?.x ?? 0) + ((srcG as { width?: number } | null)?.width ?? 0) / 2;
        const ay = (srcG?.y ?? 0) + ((srcG as { height?: number } | null)?.height ?? 0) / 2;
        const bx = (tgtG?.x ?? 0) + ((tgtG as { width?: number } | null)?.width ?? 0) / 2;
        const by = (tgtG?.y ?? 0) + ((tgtG as { height?: number } | null)?.height ?? 0) / 2;
        const dl = Math.hypot(bx - ax, by - ay) || 1;
        const perpX = -(by - ay) / dl;
        const perpY = (bx - ax) / dl;
        const interior = current.slice(1, -1).map((p) => ({ x: p.x, y: p.y }));
        const base =
          interior.length > 0
            ? interior
            : [{ x: (ax + bx) / 2, y: (ay + by) / 2 }];
        // Others are fixed for this edge's candidate search.
        const others = [...polys.entries()].filter(([otherId]) => otherId !== id);
        let accepted = false;
        try {
          model.setStyle(cell, { ...style0, edgeStyle: "segmentEdgeStyle" } as never);
        } catch {
          continue;
        }
        for (let lane = 0; lane <= 6 && !accepted; lane++) {
          const off = lane === 0 ? 0 : (lane % 2 ? 1 : -1) * Math.ceil(lane / 2) * 12;
          const geo = geo0.clone();
          geo.points = base.map(
            (p) => new Point(p.x + perpX * off, p.y + perpY * off),
          );
          try {
            model.setGeometry(cell, geo);
            view.validate();
          } catch {
            break;
          }
          const pts = edgeScreenPoints(graph, cell);
          if (!pts) continue;
          if (!others.some(([, other]) => polylinesSharePixels(pts, other))) {
            polys.set(id, pts);
            accepted = true;
            fixed++;
            progressed++;
          }
        }
        if (!accepted) {
          // Keep the original geometry; later passes may still fit it.
          try {
            model.setGeometry(cell, geo0);
            view.validate();
          } catch {
            // Nothing further to do for this edge.
          }
          polys.set(id, current);
        }
      }
      if (progressed === 0) break;
    }
  } finally {
    try {
      view.setScale(prevScale || 1);
      view.setTranslate(prevTx, prevTy);
      view.validate();
    } catch {
      // The caller reframes immediately after this.
    }
  }
  return fixed;
}



/**
 * Frame a set of vertex boxes in the container: scale to fit (never above
 * 1:1) and center the content, keeping at least `pad` px of margin. Used
 * for the initial frame and the Fit button so the draft doesn't hug the
 * top-left corner of a wide container.
 */
function frameBoxes(
  graph: Graph,
  container: HTMLDivElement,
  boxes: Iterable<{ x: number; y: number }>,
): void {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const pos of boxes) {
    minX = Math.min(minX, pos.x);
    minY = Math.min(minY, pos.y);
    maxX = Math.max(maxX, pos.x + NODE_W);
    maxY = Math.max(maxY, pos.y + NODE_H);
  }
  const bw = maxX - minX;
  const bh = maxY - minY;
  if (!(bw > 0 && bh > 0)) return;
  const pad = 32; // room for orthogonal edge overshoot past node boxes
  const s = Math.max(
    0.1,
    Math.min(
      1,
      (container.clientWidth - pad * 2) / bw,
      (container.clientHeight - pad * 2) / bh,
    ),
  );
  const xoff = Math.max(pad, (container.clientWidth - bw * s) / 2);
  const yoff = Math.max(pad, (container.clientHeight - bh * s) / 2);
  const view = graph.getView();
  view.setScale(s);
  view.setTranslate(xoff / s - minX, yoff / s - minY);
}

/**
 * Push overlapping node boxes apart (axis-separated, smaller overlap first),
 * preserving the draft's relative arrangement. computeLayout optimizes for
 * center points, not 150px-wide maxGraph vertices, so without this the
 * first draft renders as a stack of overlapping cards.
 */
function decollide(
  positions: Map<number, { x: number; y: number }>,
): Map<number, { x: number; y: number }> {
  const pts = [...positions.entries()].map(([id, p]) => ({ id, x: p.x, y: p.y }));
  const bw = NODE_W + NODE_GAP;
  const bh = NODE_H + NODE_GAP;
  for (let iter = 0; iter < 100; iter++) {
    let moved = false;
    for (let i = 0; i < pts.length; i++) {
      for (let j = i + 1; j < pts.length; j++) {
        const a = pts[i];
        const b = pts[j];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const ox = bw - Math.abs(dx);
        const oy = bh - Math.abs(dy);
        if (ox > 0 && oy > 0) {
          moved = true;
          if (ox < oy) {
            const s = ((dx >= 0 ? 1 : -1) * ox) / 2;
            a.x -= s;
            b.x += s;
          } else {
            const s = ((dy >= 0 ? 1 : -1) * oy) / 2;
            a.y -= s;
            b.y += s;
          }
        }
      }
    }
    if (!moved) break;
  }
  return new Map(pts.map((p) => [p.id, { x: p.x, y: p.y }]));
}

function statusFill(status: string): string {
  if (status === "connected") return "#dcfce7";
  if (status === "unstable") return "#fef9c3";
  return "#f1f5f9";
}

function statusStroke(device: Device): string {
  if (device.isCoordinator) return "#2563eb";
  if (device.status === "connected") return "#16a34a";
  if (device.status === "unstable") return "#ca8a04";
  return "#94a3b8";
}

/**
 * NetworkTopology rendered with maxGraph (the diagram library that powers
 * draw.io) instead of hand-rolled SVG.
 *
 * The existing layout algorithms (lib/graphLayouts computeLayout) produce
 * the "first draft" vertex positions; the user then moves nodes and edits
 * edge waypoints directly in the canvas. Positions persist to the server
 * (PATCH /api/devices/:id {x,y}) for real devices and the whole diagram
 * exports/imports as .drawio XML via ModelXmlSerializer.
 */
export function NetworkTopology({
  devices,
  connections,
  aclLinks,
  aclWarnings,
  aclUpdatedAt,
  onDeviceClick,
  presetStorageKey,
  nodeLoops,
  packIsolatedNodes,
}: NetworkTopologyProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const graphRef = useRef<Graph | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const positionsRef = useRef(new Map<number, { x: number; y: number }>());
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [layoutMode, setLayoutMode] = useState<LayoutMode>(() => {
    // Per-view persisted layout (device vs tag topology keep separate drafts).
    try {
      const saved = presetStorageKey
        ? localStorage.getItem(`maxgraph-layout-${presetStorageKey}`)
        : null;
      if (saved && LAYOUTS.some((l) => l.id === saved)) return saved as LayoutMode;
    } catch {
      // Private browsing etc. — fall through to the default.
    }
    return "force";
  });
  const setLayoutModePersisted = useCallback(
    (mode: LayoutMode) => {
      setLayoutMode(mode);
      try {
        if (presetStorageKey) localStorage.setItem(`maxgraph-layout-${presetStorageKey}`, mode);
      } catch {
        // Non-fatal.
      }
    },
    [presetStorageKey],
  );
  /**
   * Switching the first-draft algorithm must visibly re-layout: saved
   * (user-arranged or auto-saved) positions otherwise pin every node and
   * the selector would appear to do nothing until Redraft is pressed.
   */
  const handleLayoutChange = useCallback(
    (mode: LayoutMode) => {
      positionsRef.current.clear();
      clearEdgeWaypoints();
      setEdgeNote(null);
      setLayoutModePersisted(mode);
    },
    [setLayoutModePersisted],
  );
  const [draft, setDraft] = useState(0);
  const onDeviceClickRef = useRef(onDeviceClick);
  onDeviceClickRef.current = onDeviceClick;

  const deviceById = useMemo(() => new Map(devices.map((d) => [d.id, d])), [devices]);

  // Whether edge rule labels (proto:ports) are shown. Default off: with a
  // dense ACL policy the labels stack into unreadable spaghetti; hover the
  // edge or toggle this on to identify individual rules.
  const [showEdgeLabels, setShowEdgeLabels] = useState(false);
  // Last .drawio import failure, shown inline under the toolbar.
  const [importError, setImportError] = useState<string | null>(null);
  // Transient note for rejected line moves (overlap guard reverts).
  const [edgeNote, setEdgeNote] = useState<string | null>(null);

  // Overlap-guard state. While the pointer is down, edge/vertex geometry
  // edits are scanned for coincident runs; overlapping edges blink red, and
  // releasing the pointer with a violation reverts the move. Crossings
  // (perpendicular runs) are always allowed — only shared runs are refused.
  // Only violations involving the dragged cells count: pre-existing shared
  // runs elsewhere on the canvas never block a click or an unrelated move.
  const isPointerDownRef = useRef(false);
  const draggedIdsRef = useRef<Set<string>>(new Set());
  const violationRef = useRef<Set<string>>(new Set());
  const origStyleRef = useRef(new Map<string, object>());
  const scanQueuedRef = useRef(false);
  const lastScanAtRef = useRef(0);

  /** Restore original styles (clears the red overlap marking). */
  const clearViolationStyles = useCallback(() => {
    const graph = graphRef.current;
    const model = graph?.getDataModel();
    if (model) {
      for (const [id, style] of origStyleRef.current) {
        const cell = model.getCell(id);
        if (cell) {
          try {
            model.setStyle(cell, style as never);
          } catch {
            // Cell gone (rebuild raced the drop) — nothing to restore.
          }
        }
      }
    }
    origStyleRef.current.clear();
    violationRef.current = new Set();
  }, []);

  /**
   * Paint every edge that shares pixels with another edge steady red.
   * This is a persistent warning, not a rejection: human edits are always
   * allowed, and the red marks lines the human should separate. The
   * marking clears as soon as a re-scan finds no coincident runs.
   */
  const applyViolation = useCallback((ids: Set<string>) => {
    const graph = graphRef.current;
    const model = graph?.getDataModel();
    if (model) {
      for (const [id, style] of origStyleRef.current) {
        if (!ids.has(id)) {
          const cell = model.getCell(id);
          if (cell) {
            try {
              model.setStyle(cell, style as never);
            } catch {
              // Gone — drop the saved style.
            }
          }
          origStyleRef.current.delete(id);
        }
      }
      for (const id of ids) {
        if (origStyleRef.current.has(id)) continue;
        const cell = model.getCell(id);
        if (!cell) continue;
        try {
          const cur = (cell.getStyle() ?? {}) as Record<string, unknown>;
          origStyleRef.current.set(id, { ...cur });
        } catch {
          // Unreadable style — skip marking this edge.
        }
      }
      for (const id of ids) {
        const cell = model.getCell(id);
        const orig = origStyleRef.current.get(id) as
          | Record<string, unknown>
          | undefined;
        if (!cell || !orig) continue;
        try {
          model.setStyle(
            cell,
            {
              ...orig,
              strokeColor: "#ef4444",
              strokeWidth:
                typeof orig.strokeWidth === "number"
                  ? orig.strokeWidth + 1
                  : orig.strokeWidth,
            } as never,
          );
        } catch {
          // Cell gone — cleared on the next apply.
        }
      }
    }
    violationRef.current = new Set(ids);
  }, []);

  /**
   * Overlaps that involve the current gesture: the dragged edges
   * themselves plus every edge incident to a dragged vertex. Draft
   * residue elsewhere is never blamed on the human's change.
   */
  const computeDragRelated = useCallback((bad: Set<string>): Set<string> => {
    const graph = graphRef.current;
    const rel = new Set<string>();
    if (!graph || bad.size === 0 || draggedIdsRef.current.size === 0) {
      return rel;
    }
    const model = graph.getDataModel();
    const draggedVertices = new Set(
      [...draggedIdsRef.current].filter((id) => id.startsWith("device-")),
    );
    for (const eid of bad) {
      if (draggedIdsRef.current.has(eid)) {
        rel.add(eid);
        continue;
      }
      const cell = model.getCell(eid);
      if (!cell) continue;
      for (const end of [cell.getTerminal(true), cell.getTerminal(false)]) {
        const tid = end?.getId?.() ?? null;
        if (tid && draggedVertices.has(tid)) {
          rel.add(eid);
          break;
        }
      }
    }
    return rel;
  }, []);

  /** One overlap scan, coalesced to animation frames while dragging and
   *  throttled so dense graphs aren't re-checked on every mousemove.
   *  The drop check always runs a final exhaustive scan. */
  const scheduleOverlapScan = useCallback(() => {
    if (scanQueuedRef.current || !isPointerDownRef.current) return;
    if (Date.now() - lastScanAtRef.current < 150) return;
    scanQueuedRef.current = true;
    requestAnimationFrame(() => {
      scanQueuedRef.current = false;
      if (!isPointerDownRef.current) return;
      const graph = graphRef.current;
      if (!graph) return;
      lastScanAtRef.current = Date.now();
      // The view lags the model by a paint: validate first so the scan
      // sees the dragged geometry, not the previous frame's.
      try {
        graph.getView().validate();
      } catch {
        // Fall through to the scan on possibly-stale state.
      }
      applyViolation(computeDragRelated(findOverlappingEdges(graph)));
    });
  }, [applyViolation, computeDragRelated]);

  // Live device map for graph event handlers registered once.
  const deviceMapRef = useRef(deviceById);
  deviceMapRef.current = deviceById;

  // First-draft positions from the existing visualization algorithms.
  // Recomputed when the layout mode changes, the draft is regenerated, or
  // genuinely new devices arrive. User moves are preserved in
  // positionsRef so live status polls don't snap nodes back.
  const draftPositions = useMemo(() => {
    if (devices.length === 0) return new Map<number, { x: number; y: number }>();
    try {
      const result = computeLayout(
        layoutMode === "matrix" ? "force" : layoutMode,
        devices,
        connections,
        new Set<string>(),
        VIEW_W,
        VIEW_H,
      );
      return decollide(result.positions);
    } catch {
      return new Map<number, { x: number; y: number }>();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layoutMode, draft, connections.length === 0, devices.length]);

  const layoutOptions = useMemo(() => LAYOUTS.filter((l) => l.id !== "matrix"), []);

  const persistPosition = useCallback(
    (id: number, x: number, y: number) => {
      positionsRef.current.set(id, { x, y });
      if (saveTimer.current) clearTimeout(saveTimer.current);
      saveTimer.current = setTimeout(() => {
        // Synthetic tag nodes (TagTopology) have no server row — skip them.
        // Real devices have small positive ids; failures are swallowed.
        fetch(`/api/devices/${id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            x: Math.max(0, Math.min(10000, Math.round(x))),
            y: Math.max(0, Math.min(10000, Math.round(y))),
          }),
        }).catch(() => {});
      }, 800);
    },
    [],
  );

  // Create the graph once.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    InternalEvent.disableContextMenu(container);
    const graph = new Graph(container);
    // maxGraph reads the container size at construction; keep it in sync
    // when the tab area resizes (window resize, sidebar collapse, tab
    // switches) so no dead band appears around the canvas.
    const resizeObserver =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            graph.refresh();
          })
        : null;
    resizeObserver?.observe(container);
    graph.setPanning(true);
    graph.setConnectable(false);
    graph.setCellsEditable(false);
    graph.setCellsResizable(false);
    graph.setAllowDanglingEdges(false);
    graphRef.current = graph;

    // Timestamp of the last multi-touch gesture. A pinch must not be
    // interpreted as a tap on the node under the fingers.
    let lastMultiTouchAt = 0;
    const clickHandler = (_sender: unknown, evt: { getProperty: (k: string) => unknown }) => {
      if (Date.now() - lastMultiTouchAt < 450) return;
      const cell = evt.getProperty("cell") as { id?: unknown } | null;
      if (cell && typeof cell.id === "string" && cell.id.startsWith("device-")) {
        const id = Number(cell.id.slice("device-".length));
        const device = deviceMapRef.current.get(id);
        if (device && Number.isFinite(id)) onDeviceClickRef.current(device);
      }
    };
    graph.addListener(InternalEvent.CLICK, clickHandler as never);

    // Persist user moves (vertex geometry changes) without spamming the API.
    // Also schedules an overlap scan while the pointer is down so a line
    // dragged onto another line's pixels blinks red (style-only changes
    // from the blink itself are ignored — only geometry changes scan).
    const modelListener = (_sender: unknown, evt: { getProperty: (k: string) => unknown }) => {
      let geometryChanged = false;
      try {
        const changes = evt.getProperty("changes") as unknown;
        if (Array.isArray(changes)) {
          for (const c of changes) {
            if (
              c !== null &&
              typeof c === "object" &&
              "geometry" in (c as Record<string, unknown>)
            ) {
              geometryChanged = true;
              const cid = (c as { cell?: { getId?: () => string | null } }).cell?.getId?.();
              if (cid) draggedIdsRef.current.add(cid);
            }
          }
        }
      } catch {
        geometryChanged = true;
      }
      if (geometryChanged) {
        const model = graph.getDataModel();
        // While a violation is blinking, don't persist the transient
        // (about-to-be-reverted) positions — the revert restores both the
        // model and positionsRef to the pre-drag arrangement.
        const clean = violationRef.current.size === 0;
        for (const [, device] of deviceMapRef.current.entries()) {
          const cell = model.getCell(`device-${device.id}`);
          const geo = (cell as unknown as { geometry?: { x?: number; y?: number } } | null)?.geometry;
          if (geo && typeof geo.x === "number" && typeof geo.y === "number") {
            const prev = positionsRef.current.get(device.id);
            if (!prev || Math.abs(prev.x - geo.x) > 0.5 || Math.abs(prev.y - geo.y) > 0.5) {
              if (clean) persistPosition(device.id, geo.x, geo.y);
              else positionsRef.current.set(device.id, { x: geo.x, y: geo.y });
            }
          }
        }
        scheduleOverlapScan();
      }
    };
    const model = graph.getDataModel();
    (model as unknown as { addListener: (e: string, h: (...a: never[]) => void) => void }).addListener?.(
      InternalEvent.CHANGE,
      modelListener as never,
    );

    const onPointerDown = () => {
      isPointerDownRef.current = true;
      draggedIdsRef.current = new Set();
      lastScanAtRef.current = 0;
      setEdgeNote(null);
    };
    /**
     * Runs one beat AFTER the pointer is released: maxGraph commits the
     * drag in its own mouseup handler, so evaluating immediately would
     * inspect pre-drag geometry.
     *
     * Policy: humans may always move lines, even onto other lines. Any
     * coincident runs are painted steady red as a warning to separate
     * them; nothing is reverted. Clearing the overlap clears the red.
     */
    const evaluateDrop = () => {
      const g = graphRef.current;
      if (!g) {
        clearViolationStyles();
        return;
      }
      try {
        g.getView().validate();
      } catch {
        // Fall through to the scan on possibly-stale state.
      }
      const bad = findOverlappingEdges(g);
      // With edits: blame only the lines this gesture disturbed, but keep
      // any earlier warning that is still real. Without edits (plain
      // click): simply re-validate existing warnings.
      const mark =
        draggedIdsRef.current.size > 0
          ? computeDragRelated(bad)
          : new Set([...violationRef.current].filter((id) => bad.has(id)));
      applyViolation(mark);
      setEdgeNote(
        mark.size > 0
          ? "Lines highlighted in red share pixels with another line — move them apart to clear the warning. Crossings are fine."
          : null,
      );
      // Persist user-arranged waypoints so line routing survives
      // rebuilds and reloads. Only the edges actually dragged in this
      // gesture are stored — draft lanes stay ephemeral so future
      // layout improvements apply to untouched edges.
      try {
        const store: Record<string, EdgeWaypoint[]> = loadEdgeWaypoints();
        let touched = false;
        for (const id of draggedIdsRef.current) {
          const cell = g.getDataModel().getCell(id);
          const pts = cell?.getGeometry()?.points;
          if (pts && pts.length > 0) {
            const clean = pts
              .filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.y))
              .map((p) => ({ x: p.x, y: p.y }));
            if (clean.length > 0) {
              store[id] = clean;
              touched = true;
            }
          }
        }
        if (touched) saveEdgeWaypoints(store);
      } catch {
        // Waypoints simply don't persist.
      }
    };
    const onPointerUp = () => {
      if (!isPointerDownRef.current) return;
      isPointerDownRef.current = false;
      // maxGraph commits the drag in its own mouseup handler — defer one
      // beat so evaluateDrop inspects post-drag geometry, not stale state.
      setTimeout(evaluateDrop, 40);
    };
    container.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("pointerup", onPointerUp);

    // ---------------------------------------------------------------------
    // Multitouch: pinch to zoom + two-finger drag to pan, in-canvas only.
    // The container declares `touch-action: none` (see the JSX) so the
    // browser never zooms or scrolls the page here. Single touches fall
    // through untouched, so node drags and taps keep working as before.
    // ---------------------------------------------------------------------
    let pinch: { dist: number; cx: number; cy: number } | null = null;
    const localPoint = (t: Touch): { x: number; y: number } => {
      const r = container.getBoundingClientRect();
      return { x: t.clientX - r.left, y: t.clientY - r.top };
    };
    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 2) return;
      // Two fingers: take over from the browser immediately.
      e.preventDefault();
      lastMultiTouchAt = Date.now();
      const a = localPoint(e.touches[0]);
      const b = localPoint(e.touches[1]);
      pinch = {
        dist: Math.hypot(b.x - a.x, b.y - a.y) || 1,
        cx: (a.x + b.x) / 2,
        cy: (a.y + b.y) / 2,
      };
    };
    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length !== 2) return;
      e.preventDefault();
      lastMultiTouchAt = Date.now();
      const a = localPoint(e.touches[0]);
      const b = localPoint(e.touches[1]);
      const dist = Math.hypot(b.x - a.x, b.y - a.y) || 1;
      const cx = (a.x + b.x) / 2;
      const cy = (a.y + b.y) / 2;
      if (!pinch) {
        pinch = { dist, cx, cy };
        return;
      }
      const view = graph.getView();
      const s0 = view.scale || 1;
      const t0 = view.translate as unknown as { x: number; y: number } | null;
      const tx0 = t0?.x ?? 0;
      const ty0 = t0?.y ?? 0;
      // Scale by the finger-spread ratio, clamped to the same range as
      // the toolbar zoom buttons.
      const s1 = Math.min(4, Math.max(0.1, s0 * (dist / pinch!.dist)));
      // Keep the model point under the OLD midpoint anchored under the NEW
      // midpoint: pinching zooms about the fingers, and moving both fingers
      // together pans (the midpoint delta becomes the translate delta).
      const mx = (pinch!.cx - tx0) / s0;
      const my = (pinch!.cy - ty0) / s0;
      view.setScale(s1);
      view.setTranslate(cx - mx * s1, cy - my * s1);
      try {
        view.validate();
      } catch {
        // Next paint will settle.
      }
      pinch = { dist, cx, cy };
    };
    const onTouchEnd = (e: TouchEvent) => {
      if (e.touches.length < 2) pinch = null;
    };
    // Safari fires proprietary gesture events for page zoom — block them
    // inside the canvas as well.
    const stopGesture = (e: Event) => e.preventDefault();
    container.addEventListener("touchstart", onTouchStart, { passive: false });
    container.addEventListener("touchmove", onTouchMove, { passive: false });
    container.addEventListener("touchend", onTouchEnd);
    container.addEventListener("touchcancel", onTouchEnd);
    container.addEventListener("gesturestart", stopGesture as EventListener);
    container.addEventListener("gesturechange", stopGesture as EventListener);
    container.addEventListener("gestureend", stopGesture as EventListener);

    return () => {
      if (saveTimer.current) clearTimeout(saveTimer.current);
      container.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("pointerup", onPointerUp);
      container.removeEventListener("touchstart", onTouchStart);
      container.removeEventListener("touchmove", onTouchMove);
      container.removeEventListener("touchend", onTouchEnd);
      container.removeEventListener("touchcancel", onTouchEnd);
      container.removeEventListener("gesturestart", stopGesture as EventListener);
      container.removeEventListener("gesturechange", stopGesture as EventListener);
      container.removeEventListener("gestureend", stopGesture as EventListener);
      clearViolationStyles();
      resizeObserver?.disconnect();
      graph.destroy();
      graphRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep a live ref of devices for event handlers.
  useEffect(() => {
    deviceMapRef.current = deviceById;
  }, [deviceById]);

  // Rebuild cells when data, layout draft, loops or labels change.
  // Preserves user-arranged positions across live refreshes. Skips no-op
  // rebuilds (same content signature) so an imported .drawio file isn't
  // wiped by the next background poll — only real data changes rebuild.
  const builtSigRef = useRef<string | null>(null);
  useEffect(() => {
    const graph = graphRef.current;
    if (!graph) return;
    const sig = [
      devices.length,
      connections.length,
      aclLinks.length,
      draft,
      layoutMode,
      showEdgeLabels,
      devices.map((d) => `${d.id}:${d.status}:${d.name}`).join(","),
    ].join("|");
    if (
      builtSigRef.current === sig &&
      graph.getChildVertices(graph.getDefaultParent()).length > 0
    ) {
      return;
    }
    builtSigRef.current = sig;
    const parent = graph.getDefaultParent();
    // Drop stale red markings from the previous cell set before rebuilding.
    clearViolationStyles();
    // User-arranged waypoints win over draft lanes (loaded once per rebuild;
    // validated on load so corrupt entries can't break the build).
    const savedWaypoints = loadEdgeWaypoints();
    graph.batchUpdate(() => {
      graph.removeCells(graph.getChildVertices(parent));
      graph.removeCells(graph.getChildEdges(parent));

      const placed = new Map<number, unknown>();
      const vertexCells: unknown[] = [];

      // First pass: resolve a position for every node. Saved (user-arranged)
      // positions win; everything else falls back to the draft, the server
      // row, or a scatter grid. Isolated tag nodes are packed into a corner
      // grid *here* so the de-collision below separates them from the
      // draft-placed nodes too (packing after de-collision re-overlaps).
      const finalPos = new Map<number, { x: number; y: number }>();
      let usedDraft = false;
      devices.forEach((device, i) => {
        const saved = positionsRef.current.get(device.id);
        if (saved) {
          finalPos.set(device.id, { x: saved.x, y: saved.y });
          return;
        }
        usedDraft = true;
        const draftPos = draftPositions.get(device.id);
        if (draftPos) {
          finalPos.set(device.id, {
            x: draftPos.x - NODE_W / 2,
            y: draftPos.y - NODE_H / 2,
          });
        } else if (
          typeof device.x === "number" &&
          typeof device.y === "number" &&
          (device.x > 0 || device.y > 0)
        ) {
          finalPos.set(device.id, { x: device.x, y: device.y });
        } else {
          const cols = Math.max(1, Math.ceil(Math.sqrt(devices.length)));
          finalPos.set(device.id, {
            x: 40 + (i % cols) * (NODE_W + 40),
            y: 40 + Math.floor(i / cols) * (NODE_H + 40),
          });
        }
        if (packIsolatedNodes) {
          const degree = connections.some(
            (c) => c.fromDeviceId === device.id || c.toDeviceId === device.id,
          )
            ? 1
            : 0;
          if (degree === 0) {
            finalPos.set(device.id, {
              x: 40 + (i % 6) * (NODE_W + 16),
              y: VIEW_H - 40 - NODE_H - Math.floor(i / 6) * (NODE_H + 16),
            });
          }
        }
      });
      // Separate any boxes that still overlap (draft + packing combined).
      // Skipped when every node already has a user-arranged position so
      // live refreshes never fight the user's layout.
      const arranged = usedDraft
        ? decollide(
            new Map(
              [...finalPos.entries()].map(([id, p]) => [id, { x: p.x, y: p.y }]),
            ),
          )
        : finalPos;
      for (const [id, p] of arranged) positionsRef.current.set(id, p);

      devices.forEach((device) => {
        const pos = arranged.get(device.id) ?? { x: 40, y: 40 };
        const x = Math.round(pos.x);
        const y = Math.round(pos.y);
        const short = shortDeviceName(device.name);
        // Long tag names (tag:blue-green-deploy-dev-cluster) overflow the
        // fixed node box — truncate with an ellipsis. The full name stays
        // available in the tag-members dialog and the .drawio export.
        const rawName =
          short.length > 26 ? short.slice(0, 25) + "…" : short;
        const label = `${rawName}\n${device.ipAddress}`;
        // Self-access rule: draw a circular arrow INSIDE the node box
        // (custom shape) instead of routing a self-edge loop outside it.
        const loop = nodeLoops?.get(device.id)?.[0];
        const loopStyle = loop
          ? {
              shape: "selfLoopRectangle",
              selfLoopColor: loop.inMesh ? "#64748b" : "#2563eb",
              selfLoopDashed: loop.inMesh && !loop.inMeshActive,
              // Keep the two-line label clear of the ring in the corner.
              spacingRight: 20,
            }
          : { shape: "rectangle" };
        const v = graph.insertVertex({
          id: `device-${device.id}`,
          value: label,
          position: [Math.round(x), Math.round(y)],
          size: [NODE_W, NODE_H],
          style: {
            ...loopStyle,
            rounded: true,
            fillColor: statusFill(device.status),
            strokeColor: statusStroke(device),
            strokeWidth: device.isCoordinator ? 2.5 : 1.5,
            fontColor: "#0f172a",
            fontSize: 11,
            whiteSpace: "wrap",
            opacity: device.status === "disconnected" ? 60 : 100,
          } as never,
        });
        placed.set(device.id, v);
        vertexCells.push(v);
      });

      interface LaneSpec {
        id: string;
        from: number;
        to: number;
        label: string | null;
        dashed: boolean;
        color: string;
        width: number;
      }
      // Collect every edge first so same-pair edges can be fanned into
      // parallel lanes: without this, all edges between one pair take the
      // identical route and occupy the same pixels.
      const specs: LaneSpec[] = [];
      connections.forEach((c, i) => {
        specs.push({
          id: `mesh-${c.id ?? i}`,
          from: c.fromDeviceId,
          to: c.toDeviceId,
          label: null,
          dashed: c.status !== "active",
          color: c.status === "active" ? "#64748b" : "#94a3b8",
          width: 2,
        });
      });

      const byId = new Map(devices.map((d) => [d.tailscaleId, d.id]));
      // Stable ids (pair + rule) so user-arranged waypoints reattach after
      // policy reorderings instead of following a positional index.
      const slugRule = (s: string): string =>
        s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "rule";
      const usedEdgeIds = new Set<string>(specs.map((s) => s.id));
      aclLinks.forEach((l) => {
        const from = byId.get(l.fromTailscaleId);
        const to = byId.get(l.toTailscaleId);
        if (from === undefined || to === undefined) return;
        if (from === to) return; // self-access handled below via nodeLoops
        const base = `acl-${from}-${to}-${slugRule(l.via)}`;
        let id = base;
        for (let n = 2; usedEdgeIds.has(id); n++) id = `${base}-${n}`;
        usedEdgeIds.add(id);
        specs.push({
          id,
          from,
          to,
          label: showEdgeLabels ? `${l.proto}:${l.ports}` : null,
          dashed: true,
          color: "#2563eb",
          width: 1.5,
        });
      });

      // Lane assignment: edges sharing an unordered pair get midpoints
      // offset perpendicular to the pair axis, and edges leaving (or
      // entering) the same node face get distinct fixed ports, so
      // parallel lines never share pixels. Endpoints necessarily converge
      // at the node ports, which the overlap check trims away.
      // Lane assignment: each edge gets exit/entry stub waypoints offset
      // along the node-face tangent (so same-face siblings never share the
      // first/last run) plus, for same-pair bundles, a midpoint offset
      // perpendicular to the pair axis. Endpoints necessarily converge at
      // the node ports, which the overlap check trims away.
      const laneOf = new Map<string, { x: number; y: number }[]>();
      {
        const groups = new Map<string, LaneSpec[]>();
        for (const s of specs) {
          const key = s.from < s.to ? `${s.from}-${s.to}` : `${s.to}-${s.from}`;
          const g = groups.get(key);
          if (g) g.push(s);
          else groups.set(key, [s]);
        }
        const centerOf = (id: number): { x: number; y: number } => {
          const p = arranged.get(id);
          return p ? { x: p.x + NODE_W / 2, y: p.y + NODE_H / 2 } : { x: 0, y: 0 };
        };
        type Face = "E" | "W" | "N" | "S";
        const faceOf = (from: { x: number; y: number }, to: { x: number; y: number }): Face => {
          const dx = to.x - from.x;
          const dy = to.y - from.y;
          if (Math.abs(dx) >= Math.abs(dy)) return dx >= 0 ? "E" : "W";
          return dy >= 0 ? "S" : "N";
        };
        // Pair-lane midpoints first (they steer the exit/entry faces).
        const midOf = new Map<string, { x: number; y: number }>();
        for (const g of groups.values()) {
          if (g.length < 2) continue;
          g.forEach((s, idx) => {
            const a = centerOf(s.from);
            const b = centerOf(s.to);
            const dx = b.x - a.x;
            const dy = b.y - a.y;
            const len = Math.hypot(dx, dy) || 1;
            const off = (idx - (g.length - 1) / 2) * LANE_GAP;
            midOf.set(s.id, {
              x: (a.x + b.x) / 2 + (-dy / len) * off,
              y: (a.y + b.y) / 2 + (dx / len) * off,
            });
          });
        }
        // Exit/entry stubs: one waypoint per edge pushed out along the
        // exit/entry face normal, offset along the face tangent so
        // same-face siblings start on parallel, separated runs. Stub
        // lengths adapt to the node spacing — a fixed 100px stub between
        // adjacent nodes pushes the waypoint past the far node and makes
        // the orthogonal router wrap a giant rectangle around the graph.
        const SLOT = 12; // lateral spacing between same-face siblings
        const MAX_LATERAL = 28; // cap: big fan-outs must not swing wide
        const byOut = new Map<string, LaneSpec[]>();
        const byIn = new Map<string, LaneSpec[]>();
        const faceOfSpec = new Map<string, { exit: Face; entry: Face }>();
        const distOf = new Map<string, number>();
        for (const s of specs) {
          const ca = centerOf(s.from);
          const cb = centerOf(s.to);
          distOf.set(s.id, Math.hypot(cb.x - ca.x, cb.y - ca.y));
          const mid = midOf.get(s.id);
          const exit = faceOf(ca, mid ?? cb);
          const entry = faceOf(cb, mid ?? ca);
          faceOfSpec.set(s.id, { exit, entry });
          const ko = `out|${s.from}|${exit}`;
          const go = byOut.get(ko);
          if (go) go.push(s);
          else byOut.set(ko, [s]);
          const ki = `in|${s.to}|${entry}`;
          const gi = byIn.get(ki);
          if (gi) gi.push(s);
          else byIn.set(ki, [s]);
        }
        /** Stub distance: hugs the node, never past the midpoint of short links. */
        const stubBase = (id: string): number =>
          Math.max(22, Math.min(90, (distOf.get(id) ?? 200) * 0.35));
        const outSlot = new Map<string, { off: number; len: number }>();
        for (const list of byOut.values()) {
          list.forEach((s, idx) => {
            const n = list.length;
            outSlot.set(s.id, {
              off: Math.max(
                -MAX_LATERAL,
                Math.min(MAX_LATERAL, (idx - (n - 1) / 2) * SLOT),
              ),
              len: stubBase(s.id) + idx * 10,
            });
          });
        }
        const inSlot = new Map<string, { off: number; len: number }>();
        for (const list of byIn.values()) {
          list.forEach((s, idx) => {
            const n = list.length;
            inSlot.set(s.id, {
              off: Math.max(
                -MAX_LATERAL,
                Math.min(MAX_LATERAL, (idx - (n - 1) / 2) * SLOT),
              ),
              len: stubBase(s.id) + idx * 10,
            });
          });
        }
        const faceDir: Record<Face, { x: number; y: number }> = {
          E: { x: 1, y: 0 },
          W: { x: -1, y: 0 },
          N: { x: 0, y: -1 },
          S: { x: 0, y: 1 },
        };
        for (const s of specs) {
          const a = centerOf(s.from);
          const b = centerOf(s.to);
          const faces = faceOfSpec.get(s.id);
          if (!faces) continue;
          const sd = faceDir[faces.exit];
          const td = faceDir[faces.entry];
          const sTan = { x: -sd.y, y: sd.x };
          const tTan = { x: -td.y, y: td.x };
          const sSt = outSlot.get(s.id) ?? { off: 0, len: stubBase(s.id) };
          const tSt = inSlot.get(s.id) ?? { off: 0, len: stubBase(s.id) };
          const pts = [
            {
              x: a.x + sd.x * sSt.len + sTan.x * sSt.off,
              y: a.y + sd.y * sSt.len + sTan.y * sSt.off,
            },
          ];
          const mid = midOf.get(s.id);
          if (mid) pts.push(mid);
          pts.push({
            x: b.x + td.x * tSt.len + tTan.x * tSt.off,
            y: b.y + td.y * tSt.len + tTan.y * tSt.off,
          });
          laneOf.set(s.id, pts);
        }
      }
      // User-arranged waypoints (loaded above) win over the draft lanes.
      const edgeFor = (spec: LaneSpec) => {
        const s = placed.get(spec.from);
        const t = placed.get(spec.to);
        if (!s || !t) return;
        const v = graph.insertEdge({
          id: spec.id,
          value: spec.label ?? "",
          source: s as never,
          target: t as never,
          style: {
            edgeStyle: "orthogonalEdgeStyle",
            rounded: true,
            strokeColor: spec.color,
            strokeWidth: spec.width,
            dashed: spec.dashed,
            endArrow: "classic",
            fontColor: "#475569",
            fontSize: 9,
          },
        });
        const saved = savedWaypoints[spec.id];
        const pts =
          saved && saved.length > 0
            ? saved
            : (laneOf.get(spec.id) ?? null);
        if (pts) {
          try {
            const geo = v.getGeometry();
            if (geo) {
              geo.points = pts.map((p) => new Point(p.x, p.y));
              graph.getDataModel().setGeometry(v, geo);
            }
          } catch {
            // Keep the auto-routed edge.
          }
        }
      };

      for (const spec of specs) edgeFor(spec);

      // Vertices were inserted before edges (edges need terminals), which
      // paints edges on top of nodes and lets them swallow node clicks.
      // Bring all vertices to the front so nodes stay clickable.
      if (vertexCells.length > 0) {
        graph.orderCells(false, vertexCells as never[]);
      }
    });

      // Auto-layout invariant: the draft must not leave lines sharing
      // pixels. Repair runs after the batch commits and before framing.
      repairDraftOverlaps(graph);

      // Reframe only for a new node set or a fresh draft, so live polls
      // and label toggles never yank the user's zoom/pan. Bounds are
      // computed from our own vertex boxes (not the view, which hasn't
      // validated immediately after batchUpdate and reports 0x0).
      const frameKey = `${devices.length}:${draft}:${layoutMode}`;
      if (frameKeyRef.current !== frameKey) {
        frameKeyRef.current = frameKey;
        const container = containerRef.current;
        if (container) frameBoxes(graph, container, positionsRef.current.values());
      }
  }, [devices, connections, aclLinks, draftPositions, nodeLoops, packIsolatedNodes, showEdgeLabels]);

  const zoomIn = () => graphRef.current?.zoomIn();
  const zoomOut = () => graphRef.current?.zoomOut();
  /**
   * Frame the whole diagram in the container from our own vertex boxes
   * (see the rebuild effect for why the view bounds can't be trusted).
   * Centers content; caps at 1:1 so small diagrams aren't blown up.
   */
  const fit = useCallback(() => {
    const graph = graphRef.current;
    const container = containerRef.current;
    if (!graph || !container || positionsRef.current.size === 0) return;
    frameBoxes(graph, container, positionsRef.current.values());
  }, []);
  // Reframe only when the node set or the draft itself changes — never on
  // live status polls — so auto-fit never yanks the user's zoom/pan.
  const frameKeyRef = useRef<string | null>(null);
  const regenerate = () => {
    positionsRef.current.clear();
    clearEdgeWaypoints();
    setEdgeNote(null);
    setDraft((d) => d + 1);
  };

  const exportDrawio = useCallback(() => {
    const graph = graphRef.current;
    if (!graph) return;
    try {
      // Genuine mxfile format — opens directly in diagrams.net / draw.io.
      const xml = exportModelToDrawioXml(graph);
      const blob = new Blob([xml], { type: "application/xml" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `tailscale-topology-${new Date().toISOString().slice(0, 10)}.drawio`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      console.error("Draw.io export failed:", e);
    }
  }, []);

  const importDrawio = useCallback((file: File) => {
    const graph = graphRef.current;
    if (!graph) return;
    setImportError(null);
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const xml = String(reader.result ?? "");
        // Accepts full .drawio mxfiles as well as bare mxGraphModels.
        new ModelXmlSerializer(graph.getDataModel()).import(
          extractMxGraphModel(xml),
        );
        // Sync imported vertex positions into the move-preservation map.
        const model = graph.getDataModel();
        for (const [, device] of deviceMapRef.current.entries()) {
          const cell = model.getCell(`device-${device.id}`);
          const geo = (cell as unknown as { geometry?: { x?: number; y?: number } } | null)?.geometry;
          if (geo && typeof geo.x === "number" && typeof geo.y === "number") {
            positionsRef.current.set(device.id, { x: geo.x, y: geo.y });
          }
        }
      } catch (e) {
        const message = e instanceof Error ? e.message : "Import failed";
        console.error("Draw.io import failed:", e);
        setImportError(`Import failed: ${message}`);
      }
    };
    reader.readAsText(file);
  }, []);

  if (devices.length === 0) {
    return (
      <div className="w-full h-full flex items-center justify-center text-sm text-muted-foreground">
        No devices to display — no devices match the current filters.
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3 h-full">
      <div className="flex flex-wrap items-center gap-2">
        <Select value={layoutMode} onValueChange={(v) => handleLayoutChange(v as LayoutMode)}>
          <SelectTrigger className="w-56">
            <SelectValue placeholder="First-draft layout" />
          </SelectTrigger>
          <SelectContent>
            {layoutOptions.map((l) => (
              <SelectItem key={l.id} value={l.id} title={l.description}>
                {l.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button variant="outline" size="sm" onClick={regenerate} title="Re-run the layout algorithm for a fresh first draft (clears your arrangement)">
          <RotateCcw className="h-4 w-4 mr-1" /> Redraft
        </Button>
        <Button variant="outline" size="sm" onClick={zoomIn} title="Zoom in">
          <ZoomIn className="h-4 w-4" />
        </Button>
        <Button variant="outline" size="sm" onClick={zoomOut} title="Zoom out">
          <ZoomOut className="h-4 w-4" />
        </Button>
        <Button variant="outline" size="sm" onClick={fit} title="Fit diagram to view">
          <Maximize2 className="h-4 w-4" />
        </Button>
        <Button variant="outline" size="sm" onClick={exportDrawio} title="Download as .drawio XML (opens in draw.io / diagrams.net)">
          <Download className="h-4 w-4 mr-1" /> .drawio
        </Button>
        <Button variant="outline" size="sm" onClick={() => fileRef.current?.click()} title="Import a .drawio file">
          <Upload className="h-4 w-4 mr-1" /> Import
        </Button>
        <Button
          variant={showEdgeLabels ? "default" : "outline"}
          size="sm"
          onClick={() => setShowEdgeLabels((v) => !v)}
          title="Toggle per-edge rule labels (proto:ports). Off by default to avoid label clutter."
        >
          Labels
        </Button>
        <input
          ref={fileRef}
          type="file"
          accept=".drawio,.xml"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) importDrawio(f);
            e.target.value = "";
          }}
        />
        <span className="text-xs text-muted-foreground ml-1">
          maxGraph (draw.io engine) · drag nodes · drag edge waypoints · pinch to zoom · two-finger drag to pan · coincident runs turn red
        </span>
      </div>
      {importError && (
        <p role="alert" className="text-xs text-error-red">
          {importError}
        </p>
      )}
      {edgeNote && (
        <p role="status" className="text-xs text-warning-yellow">
          {edgeNote}
        </p>
      )}

      <Card className="flex-1 min-h-0 overflow-hidden flex flex-col">
        <div
          ref={containerRef}
          className="w-full flex-1 min-h-[420px] overflow-hidden bg-background touch-none"
          // Multitouch gestures (pinch zoom, two-finger pan) are handled by
          // the canvas; `touch-none` stops the browser from zooming or
          // scrolling the page instead.
          style={{ touchAction: "none" }}
        />
      </Card>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span className="flex items-center gap-1">
          <span className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: "#dcfce7", border: "1px solid #16a34a" }} /> Connected
        </span>
        <span className="flex items-center gap-1">
          <span className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: "#fef9c3", border: "1px solid #ca8a04" }} /> Unstable
        </span>
        <span className="flex items-center gap-1">
          <span className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: "#f1f5f9", border: "1px solid #94a3b8" }} /> Offline
        </span>
        <span className="flex items-center gap-1">
          <span className="inline-block h-6 w-8 border-t-2 border-[#64748b]" /> Mesh session
        </span>
        <span className="flex items-center gap-1">
          <span className="inline-block h-6 w-8 border-t-2 border-dashed border-[#2563eb]" /> ACL-permitted
        </span>
        {aclUpdatedAt && (
          <span>Policy {new Date(aclUpdatedAt).toLocaleString()}</span>
        )}
        {aclWarnings.length > 0 && (
          <span className="text-warning-yellow">{aclWarnings.length} policy warning{aclWarnings.length === 1 ? "" : "s"}</span>
        )}
      </div>
    </div>
  );
}
