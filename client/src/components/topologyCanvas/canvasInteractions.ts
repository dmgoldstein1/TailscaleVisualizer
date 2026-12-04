import { Graph, InternalEvent } from "@maxgraph/core";
import {
  computeAnchorRevision,
  loadPersistedAnchors,
  savePersistedAnchor,
  type LayoutInputGraph,
  type LayoutResult,
  type Point2D,
  type ViewKind,
} from "@/lib/layoutEngine";
import { applyUserNodeMoveAsync, putCachedScene } from "@/lib/layoutEngine/layoutWorkerClient";
import type { Device } from "@shared/schema";
import { NODE_FONT_FAMILY, type EdgeRoutingMode } from "./canvasPreferences";
import { loadViewWaypoints, saveViewWaypoints } from "./waypointPersistence";

const MIN_ZOOM = 0.05;
const MAX_ZOOM = 6.0;

interface PreviewState {
  active: boolean;
  ratio: number;
  tx: number;
  ty: number;
  baseScale: number;
  baseTx: number;
  baseTy: number;
}

export interface CanvasInteractionsParams {
  container: HTMLElement;
  viewKind: ViewKind;
  graphRef: { current: Graph | null };
  cellTooltipsRef: { current: Map<string, string> };
  hoveredCellIdRef: { current: string | null };
  dragHaloFilterRef: { current: { excludeNodeIds?: Set<string> | null; hidden?: boolean } };
  inputGraphRef: { current: LayoutInputGraph };
  committedResultRef: { current: LayoutResult | null };
  displayedSceneRef: { current: LayoutResult | null };
  preRoutedOrthoRef: { current: LayoutResult | null };
  deviceMapRef: { current: Map<number, Device> };
  onDeviceClickRef: { current: (device: Device) => void };
  pushUndoSnapshotRef: { current: (result: LayoutResult | null, label: string) => void };
  applyHighlightStateRef: { current: () => void };
  flushPreviewTransformRef: { current: (() => void) | null };
  solveSeqRef: { current: number };
  lastSolvedKeyRef: { current: string | null };
  redraftSeqRef: { current: number };
  showEdgeLabelsRef: { current: boolean };
  routingModeRef: { current: EdgeRoutingMode };
  computeSolveKey: (
    graph: LayoutInputGraph,
    anchorRev: string,
    seq: number,
    labels: boolean,
    mode: EdgeRoutingMode,
  ) => string;
  setCurrentZoom: (zoom: number) => void;
  setStatusMessage: (msg: string | null) => void;
  setStorageWarning: (msg: string | null) => void;
  setCommittedResult: (res: LayoutResult | null) => void;
  publishDiagnostics: (graph: Graph, res: LayoutResult) => void;
  renderResultToGraph: (
    graph: Graph,
    res: LayoutResult,
    reframe: boolean,
    preRoutedOrtho?: LayoutResult | null,
  ) => void;
}

function configureGraphAndPlugins(
  graph: Graph,
  container: HTMLElement,
  cellTooltipsRef: { current: Map<string, string> },
): void {
  InternalEvent.disableContextMenu(container);
  graph.setPanning(false);
  graph.setConnectable(false);
  graph.setCellsEditable(false);
  graph.setCellsResizable(false);
  graph.setAllowDanglingEdges(false);
  graph.setDropEnabled(false);
  graph.setSplitEnabled(false);
  graph.setTooltips(true);

  const tooltipHandler = graph.getPlugin("TooltipHandler") as
    | { getTooltipForCell?: (cell: { getId?: () => string | null }) => string | null; setDelay?: (d: number) => void }
    | undefined;
  if (tooltipHandler) {
    tooltipHandler.setDelay?.(220);
    tooltipHandler.getTooltipForCell = (cell) => {
      const cid = cell.getId?.();
      return cid ? (cellTooltipsRef.current.get(cid) ?? null) : null;
    };
  }

  const selectionHandler = graph.getPlugin("SelectionHandler") as
    | { allowLivePreview?: boolean; maxLivePreview?: number; previewColor?: string }
    | undefined;
  if (selectionHandler) {
    selectionHandler.allowLivePreview = true;
    selectionHandler.maxLivePreview = 1000;
    selectionHandler.previewColor = "#60a5fa";
  }
}

function syncCrossingHalosTransform(container: HTMLElement, graph: Graph): void {
  const haloLayer = container.querySelector<SVGGElement>('g[data-layout-kind="crossing-halos"]');
  if (!haloLayer) return;
  const baseTx = Number(haloLayer.getAttribute("data-halo-tx"));
  const baseTy = Number(haloLayer.getAttribute("data-halo-ty"));
  const baseScale = Number(haloLayer.getAttribute("data-halo-scale"));
  if (!Number.isFinite(baseTx) || !Number.isFinite(baseTy) || !Number.isFinite(baseScale) || baseScale <= 0) {
    return;
  }
  const view = graph.getView();
  const curScale = view.scale || 1;
  const curTr = (view.translate as unknown as { x: number; y: number } | null | undefined) ?? { x: 0, y: 0 };
  if (Math.abs(curScale - baseScale) < 1e-6) {
    const shiftX = (curTr.x - baseTx) * baseScale;
    const shiftY = (curTr.y - baseTy) * baseScale;
    haloLayer.setAttribute("transform", `translate(${(0.5 + shiftX).toFixed(2)},${(0.5 + shiftY).toFixed(2)})`);
  } else {
    const ratio = curScale / baseScale;
    const txCss = 0.5 + (curTr.x - baseTx) * curScale;
    const tyCss = 0.5 + (curTr.y - baseTy) * curScale;
    haloLayer.setAttribute(
      "transform",
      `translate(${txCss.toFixed(2)},${tyCss.toFixed(2)}) scale(${ratio.toFixed(6)})`,
    );
  }
}

function createPreviewController(
  container: HTMLElement,
  graph: Graph,
  params: CanvasInteractionsParams,
) {
  let previewState: PreviewState | null = null;
  let previewRafId = 0;
  let zoomCommitTimer: ReturnType<typeof setTimeout> | null = null;

  const applyPreviewCssNow = () => {
    previewRafId = 0;
    if (!previewState?.active) return;
    const svgRoot = container.querySelector<SVGSVGElement>("svg");
    if (!svgRoot) return;
    svgRoot.style.overflow = "visible";
    svgRoot.style.transformOrigin = "0 0";
    svgRoot.style.willChange = "transform";
    const { ratio, tx, ty } = previewState;
    svgRoot.style.transform =
      Math.abs(ratio - 1) < 1e-6
        ? `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0)`
        : `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${ratio.toFixed(6)})`;
  };

  const schedulePreviewPaint = () => {
    if (!previewRafId) previewRafId = requestAnimationFrame(applyPreviewCssNow);
  };

  const ensurePreviewStarted = () => {
    if (previewState?.active) return previewState;
    const view = graph.getView();
    const tr = (view.translate as unknown as { x: number; y: number } | null | undefined) ?? { x: 0, y: 0 };
    previewState = {
      active: true,
      ratio: 1,
      tx: 0,
      ty: 0,
      baseScale: view.scale || 1,
      baseTx: tr.x,
      baseTy: tr.y,
    };
    return previewState;
  };

  const commitPreviewTransform = (publishAfter = true): boolean => {
    if (zoomCommitTimer !== null) {
      clearTimeout(zoomCommitTimer);
      zoomCommitTimer = null;
    }
    if (previewRafId) {
      cancelAnimationFrame(previewRafId);
      previewRafId = 0;
    }
    const st = previewState;
    previewState = null;
    const svgRoot = container.querySelector<SVGSVGElement>("svg");
    if (svgRoot) {
      svgRoot.style.transform = "";
      svgRoot.style.willChange = "";
      svgRoot.style.transformOrigin = "";
    }
    if (!st?.active) return false;
    const moved = Math.abs(st.ratio - 1) > 1e-5 || Math.abs(st.tx) > 0.25 || Math.abs(st.ty) > 0.25;
    if (!moved) return false;

    const view = graph.getView();
    const s1 = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, st.baseScale * st.ratio));
    const tx1 = st.baseTx + st.tx / s1;
    const ty1 = st.baseTy + st.ty / s1;
    if (Math.abs(s1 - st.baseScale) < 1e-6) {
      view.setTranslate(tx1, ty1);
    } else {
      view.scaleAndTranslate(s1, tx1, ty1);
      params.setCurrentZoom(s1);
    }
    if (publishAfter) {
      const cur = params.displayedSceneRef.current ?? params.committedResultRef.current;
      if (cur) params.publishDiagnostics(graph, cur);
    }
    return true;
  };

  const applyZoomAt = (factor: number, localX: number, localY: number) => {
    if (!Number.isFinite(factor) || factor <= 0) return;
    const st = ensurePreviewStarted();
    const curScale = st.baseScale * st.ratio;
    const nextScale = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, curScale * factor));
    if (Math.abs(nextScale - curScale) < 1e-6) return;
    const actualFactor = nextScale / curScale;
    st.tx = st.tx * actualFactor + localX * (1 - actualFactor);
    st.ty = st.ty * actualFactor + localY * (1 - actualFactor);
    st.ratio *= actualFactor;
    schedulePreviewPaint();
    if (zoomCommitTimer !== null) clearTimeout(zoomCommitTimer);
    zoomCommitTimer = setTimeout(() => commitPreviewTransform(true), 120);
  };

  const dispose = () => {
    if (zoomCommitTimer !== null) clearTimeout(zoomCommitTimer);
    if (previewRafId) cancelAnimationFrame(previewRafId);
  };

  return { ensurePreviewStarted, schedulePreviewPaint, commitPreviewTransform, applyZoomAt, dispose };
}

function handleMovedEdgesRelease(
  graph: Graph,
  curRes: LayoutResult,
  movedEdges: Set<string>,
  params: CanvasInteractionsParams,
  restoreHalos: () => void,
): void {
  const store = loadViewWaypoints(params.viewKind);
  let touched = false;
  for (const eid of movedEdges) {
    const pts = graph.getDataModel().getCell(`edge-${eid}`)?.getGeometry()?.points;
    if (!pts || pts.length === 0) continue;
    const clean = pts
      .filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.y))
      .map((p) => ({ x: p.x, y: p.y }));
    if (clean.length > 0) {
      store[eid] = clean;
      touched = true;
    }
  }
  if (!touched) {
    restoreHalos();
    return;
  }
  params.pushUndoSnapshotRef.current(curRes, "edge waypoint edit");
  saveViewWaypoints(params.viewKind, store);
  params.setStatusMessage("Saved custom edge waypoints.");
  params.dragHaloFilterRef.current = {};
  params.publishDiagnostics(graph, params.displayedSceneRef.current ?? curRes);
}

function handleMovedNodeRelease(
  graph: Graph,
  curRes: LayoutResult,
  movedNode: string,
  params: CanvasInteractionsParams,
  restoreHalos: () => void,
  clearHaloHiddenFlag: () => void,
): void {
  const geo = graph.getDataModel().getCell(`node-${movedNode}`)?.getGeometry();
  const prevNode = curRes.nodes.find((n) => n.id === movedNode);
  if (!geo || !prevNode) {
    restoreHalos();
    return;
  }
  const dropCenter: Point2D = { x: geo.x + geo.width * 0.5, y: geo.y + geo.height * 0.5 };
  if (Math.hypot(dropCenter.x - prevNode.cx, dropCenter.y - prevNode.cy) < 3) {
    restoreHalos();
    return;
  }

  params.pushUndoSnapshotRef.current(curRes, `move ${prevNode.label}`);
  const presentIds = new Set(params.inputGraphRef.current.nodes.map((n) => n.id));
  const saveRes = savePersistedAnchor(params.viewKind, movedNode, dropCenter, presentIds);
  if (saveRes.degraded && saveRes.warning) params.setStorageWarning(saveRes.warning);

  const updatedAnchorRev = computeAnchorRevision(loadPersistedAnchors(params.viewKind).anchors);
  const activeMode = params.routingModeRef.current;
  const activeLabels = params.showEdgeLabelsRef.current;
  const solverLabels = activeMode === "orthogonal" ? false : activeLabels;
  const nextSolveKey = params.computeSolveKey(
    params.inputGraphRef.current, updatedAnchorRev, params.redraftSeqRef.current, solverLabels, activeMode,
  );
  params.lastSolvedKeyRef.current = nextSolveKey;
  const seq = ++params.solveSeqRef.current;

  void applyUserNodeMoveAsync({
    input: params.inputGraphRef.current,
    currentResult: curRes,
    movedNodeId: movedNode,
    dropCenter,
    showEdgeLabels: solverLabels,
    routingMode: activeMode,
    orthoShowEdgeLabels: activeLabels,
    orthoLabelFontSize: 9.5,
    viewportWidth: params.container.clientWidth || 1170,
    viewportHeight: params.container.clientHeight || 860,
    fontFamily: NODE_FONT_FAMILY,
  }).then(({ solved, routed }) => {
    if (params.solveSeqRef.current !== seq) return;
    const liveGraph = params.graphRef.current;
    if (!liveGraph) return;
    putCachedScene(nextSolveKey, solved, routed, routed ? `${activeLabels ? 1 : 0}` : undefined);
    params.preRoutedOrthoRef.current = routed;
    params.setStatusMessage(null);
    clearHaloHiddenFlag();
    params.dragHaloFilterRef.current = {};
    params.setCommittedResult(solved);
    params.renderResultToGraph(liveGraph, solved, false, routed);
  });
}

function isEdgeHandleElement(el: Element | null): boolean {
  if (!el) return false;
  if (el.tagName === "image") return true;
  if (!(el instanceof SVGElement)) return false;
  const styleCursor = el.style.cursor;
  const cur = styleCursor.length > 0 ? styleCursor : (el.getAttribute("cursor") ?? "");
  return cur === "pointer" || cur === "move";
}

function attachZoomGestureListeners(
  container: HTMLElement,
  preview: ReturnType<typeof createPreviewController>,
  onMultiTouch: () => void,
  clearPan: () => void,
): () => void {
  const onWheel = (e: WheelEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const rect = container.getBoundingClientRect();
    const unitScale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
    const dy = e.deltaY * unitScale;
    if (Math.abs(dy) < 1e-4) return;
    const sensitivity = e.ctrlKey ? 0.012 : 0.0022;
    const factor = Math.max(0.65, Math.min(1.55, Math.exp(-dy * sensitivity)));
    preview.applyZoomAt(factor, e.clientX - rect.left, e.clientY - rect.top);
  };

  let pinch: { dist: number; cx: number; cy: number } | null = null;
  const localPt = (t: Touch): Point2D => {
    const r = container.getBoundingClientRect();
    return { x: t.clientX - r.left, y: t.clientY - r.top };
  };
  const onTouchStart = (e: TouchEvent) => {
    if (e.touches.length !== 2) return;
    e.preventDefault();
    clearPan();
    onMultiTouch();
    const a = localPt(e.touches[0]);
    const b = localPt(e.touches[1]);
    pinch = { dist: Math.hypot(b.x - a.x, b.y - a.y) || 1, cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 };
    preview.ensurePreviewStarted();
  };
  const onTouchMove = (e: TouchEvent) => {
    if (e.touches.length !== 2) return;
    e.preventDefault();
    onMultiTouch();
    const a = localPt(e.touches[0]);
    const b = localPt(e.touches[1]);
    const d = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    const cx = (a.x + b.x) / 2;
    const cy = (a.y + b.y) / 2;
    if (!pinch) {
      pinch = { dist: d, cx, cy };
      return;
    }
    const st = preview.ensurePreviewStarted();
    const curScale = st.baseScale * st.ratio;
    const nextScale = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, curScale * (d / pinch.dist)));
    const actualFactor = nextScale / curScale;
    st.tx = (st.tx - pinch.cx) * actualFactor + cx;
    st.ty = (st.ty - pinch.cy) * actualFactor + cy;
    st.ratio *= actualFactor;
    preview.schedulePreviewPaint();
    pinch = { dist: d, cx, cy };
  };
  const onTouchEnd = (e: TouchEvent) => {
    if (e.touches.length < 2) {
      pinch = null;
      preview.commitPreviewTransform(true);
    }
  };

  let lastGestureScale = 1;
  const onGestureStart = (e: Event) => {
    e.preventDefault();
    lastGestureScale = 1;
  };
  const onGestureChange = (e: Event) => {
    e.preventDefault();
    const ge = e as unknown as { scale?: number; clientX?: number; clientY?: number };
    const scale = typeof ge.scale === "number" && ge.scale > 0 ? ge.scale : 1;
    const factor = scale / lastGestureScale;
    lastGestureScale = scale;
    const rect = container.getBoundingClientRect();
    const lx = typeof ge.clientX === "number" ? ge.clientX - rect.left : rect.width * 0.5;
    const ly = typeof ge.clientY === "number" ? ge.clientY - rect.top : rect.height * 0.5;
    preview.applyZoomAt(factor, lx, ly);
  };
  const onGestureEnd = (e: Event) => {
    e.preventDefault();
    lastGestureScale = 1;
    preview.commitPreviewTransform(true);
  };

  container.addEventListener("wheel", onWheel, { passive: false });
  container.addEventListener("touchstart", onTouchStart, { passive: false });
  container.addEventListener("touchmove", onTouchMove, { passive: false });
  container.addEventListener("touchend", onTouchEnd);
  container.addEventListener("touchcancel", onTouchEnd);
  container.addEventListener("gesturestart", onGestureStart, { passive: false } as AddEventListenerOptions);
  container.addEventListener("gesturechange", onGestureChange, { passive: false } as AddEventListenerOptions);
  container.addEventListener("gestureend", onGestureEnd, { passive: false } as AddEventListenerOptions);

  return () => {
    container.removeEventListener("wheel", onWheel);
    container.removeEventListener("touchstart", onTouchStart);
    container.removeEventListener("touchmove", onTouchMove);
    container.removeEventListener("touchend", onTouchEnd);
    container.removeEventListener("touchcancel", onTouchEnd);
    container.removeEventListener("gesturestart", onGestureStart);
    container.removeEventListener("gesturechange", onGestureChange);
    container.removeEventListener("gestureend", onGestureEnd);
  };
}

export function initializeConstrainedGraphCanvas(params: CanvasInteractionsParams): () => void {
  const { container } = params;
  const graph = new Graph(container);
  configureGraphAndPlugins(graph, container, params.cellTooltipsRef);
  params.graphRef.current = graph;
  container.style.cursor = "grab";

  const preview = createPreviewController(container, graph, params);
  params.flushPreviewTransformRef.current = () => preview.commitPreviewTransform(true);

  let resizeTimer: ReturnType<typeof setTimeout> | null = null;
  const ro =
    typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(() => {
          if (resizeTimer !== null) clearTimeout(resizeTimer);
          resizeTimer = setTimeout(() => {
            resizeTimer = null;
            preview.commitPreviewTransform(false);
            graph.refresh();
            const cur = params.displayedSceneRef.current ?? params.committedResultRef.current;
            if (cur) params.publishDiagnostics(graph, cur);
          }, 80);
        })
      : null;
  ro?.observe(container);

  let lastMultiTouchAt = 0;
  let lastPanEndedAt = 0;
  let lastDragEndedAt = 0;
  const clickHandler = (_s: unknown, evt: { getProperty: (k: string) => unknown }) => {
    if (Date.now() - lastMultiTouchAt < 450) return;
    if (Date.now() - lastPanEndedAt < 200) return;
    if (Date.now() - lastDragEndedAt < 300) return;
    const cell = evt.getProperty("cell") as { id?: unknown } | null;
    if (cell && typeof cell.id === "string" && cell.id.startsWith("node-")) {
      const stableId = cell.id.slice("node-".length);
      const pNode = params.committedResultRef.current?.nodes.find((n) => n.id === stableId);
      const dev = pNode ? params.deviceMapRef.current.get(pNode.numericId) : undefined;
      if (dev) params.onDeviceClickRef.current(dev);
    }
  };
  graph.addListener(InternalEvent.CLICK, clickHandler as never);

  const syncHalos = () => {
    syncCrossingHalosTransform(container, graph);
  };
  const graphView = graph.getView();
  graphView.addListener(InternalEvent.TRANSLATE, syncHalos);
  graphView.addListener(InternalEvent.SCALE, syncHalos);
  graphView.addListener(InternalEvent.SCALE_AND_TRANSLATE, syncHalos);

  let pointerDown = false;
  let pointerDownX = 0;
  let pointerDownY = 0;
  let pointerDownHitId = "";
  let halosHiddenForDrag = false;
  let draggedNodeId: string | null = null;
  let draggedEdgeIds = new Set<string>();
  let panState: { pointerId: number; startX: number; startY: number; moved: boolean } | null = null;
  let spaceHeld = false;
  let hoverRafId = 0;
  let pendingHoverTarget: Element | null = null;

  const hideCrossingHalosForDrag = () => {
    if (halosHiddenForDrag) return;
    const movingNodeIds = new Set<string>();
    if (pointerDownHitId.startsWith("node-")) movingNodeIds.add(pointerDownHitId.slice("node-".length));
    for (const sel of graph.getSelectionCells() as ({ getId?: () => string | null })[]) {
      const sid = sel.getId?.() ?? "";
      if (sid.startsWith("node-")) movingNodeIds.add(sid.slice("node-".length));
    }
    params.dragHaloFilterRef.current =
      movingNodeIds.size > 0 && !pointerDownHitId.startsWith("edge-")
        ? { excludeNodeIds: movingNodeIds }
        : { hidden: true };
    halosHiddenForDrag = true;
    params.applyHighlightStateRef.current();
  };

  const restoreCrossingHalosAfterDrag = () => {
    if (!halosHiddenForDrag) return;
    halosHiddenForDrag = false;
    params.dragHaloFilterRef.current = {};
    params.applyHighlightStateRef.current();
  };

  const flushHover = () => {
    hoverRafId = 0;
    if (panState !== null || pointerDown) return;
    const obj = pendingHoverTarget?.closest("[data-layout-obj]")?.getAttribute("data-layout-obj") ?? null;
    if (params.hoveredCellIdRef.current === obj) return;
    params.hoveredCellIdRef.current = obj;
    params.applyHighlightStateRef.current();
  };
  const onMouseMove = (e: MouseEvent) => {
    if (panState !== null || pointerDown) return;
    pendingHoverTarget = e.target as Element | null;
    if (!hoverRafId) hoverRafId = requestAnimationFrame(flushHover);
  };
  const onMouseLeave = () => {
    pendingHoverTarget = null;
    if (hoverRafId) {
      cancelAnimationFrame(hoverRafId);
      hoverRafId = 0;
    }
    if (params.hoveredCellIdRef.current !== null) {
      params.hoveredCellIdRef.current = null;
      params.applyHighlightStateRef.current();
    }
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.code === "Space" && !e.repeat) {
      const targetTagName = (e.target as HTMLElement | null)?.tagName;
      if (targetTagName !== "INPUT" && targetTagName !== "TEXTAREA") spaceHeld = true;
    } else if (e.key === "Escape") {
      restoreCrossingHalosAfterDrag();
    }
  };
  const onKeyUp = (e: KeyboardEvent) => {
    if (e.code === "Space") spaceHeld = false;
  };

  const modelListener = (_s: unknown, evt: { getProperty: (k: string) => unknown }) => {
    if (!pointerDown || panState) return;
    const changes: unknown = evt.getProperty("changes");
    if (!Array.isArray(changes)) return;
    for (const c of changes) {
      if (!c || typeof c !== "object" || !("geometry" in (c as Record<string, unknown>))) continue;
      const cid = (c as { cell?: { getId?: () => string | null } }).cell?.getId?.();
      if (!cid) continue;
      if (cid.startsWith("node-")) {
        draggedNodeId = cid.slice("node-".length);
        lastDragEndedAt = Date.now();
      } else if (cid.startsWith("edge-")) {
        draggedEdgeIds.add(cid.slice("edge-".length));
        lastDragEndedAt = Date.now();
      }
    }
  };
  const model = graph.getDataModel();
  (model as unknown as { addListener?: (e: string, h: (...a: never[]) => void) => void }).addListener?.(
    InternalEvent.CHANGE,
    modelListener as never,
  );

  const onPointerDown = (e: PointerEvent) => {
    if (e.pointerType === "touch" && !e.isPrimary) return;
    preview.commitPreviewTransform(true);
    const rect = container.getBoundingClientRect();
    const hitCell = graph.getCellAt(e.clientX - rect.left, e.clientY - rect.top) as {
      getId?: () => string | null;
    } | null;
    const hitId = hitCell?.getId?.() ?? "";
    const isInteractiveCell = hitId.startsWith("node-") || hitId.startsWith("edge-");
    const shouldPan =
      e.button === 1 ||
      e.button === 2 ||
      spaceHeld ||
      (e.button === 0 && !isInteractiveCell && !isEdgeHandleElement(e.target as Element | null));

    if (shouldPan) {
      preview.ensurePreviewStarted();
      panState = { pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, moved: false };
      container.style.cursor = "grabbing";
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    pointerDown = true;
    pointerDownX = e.clientX;
    pointerDownY = e.clientY;
    pointerDownHitId = hitId;
    halosHiddenForDrag = false;
    params.dragHaloFilterRef.current = {};
    draggedNodeId = null;
    draggedEdgeIds = new Set();
  };

  const onPointerMove = (e: PointerEvent) => {
    if (pointerDown && !panState) {
      const moveDist = Math.hypot(e.clientX - pointerDownX, e.clientY - pointerDownY);
      if (moveDist > 2) hideCrossingHalosForDrag();
      if (moveDist > 4) lastDragEndedAt = Date.now();
      return;
    }
    if (!panState || e.pointerId !== panState.pointerId) return;
    const dx = e.clientX - panState.startX;
    const dy = e.clientY - panState.startY;
    if (Math.hypot(dx, dy) > 2) panState.moved = true;
    const st = preview.ensurePreviewStarted();
    st.tx = dx;
    st.ty = dy;
    preview.schedulePreviewPaint();
    e.preventDefault();
  };

  const onPointerUp = (e: PointerEvent) => {
    if (panState && e.pointerId === panState.pointerId) {
      const didMove = panState.moved;
      panState = null;
      container.style.cursor = "grab";
      if (didMove || preview.commitPreviewTransform(true)) lastPanEndedAt = Date.now();
      return;
    }
    if (!pointerDown) return;
    pointerDown = false;
    if (e.type === "pointercancel") {
      restoreCrossingHalosAfterDrag();
      return;
    }
    const movedNode = draggedNodeId;
    const movedEdges = new Set(draggedEdgeIds);
    setTimeout(() => {
      const g = params.graphRef.current;
      const curRes = params.committedResultRef.current;
      if (!g || !curRes) {
        restoreCrossingHalosAfterDrag();
        return;
      }
      if (movedEdges.size > 0 && !movedNode) {
        halosHiddenForDrag = false;
        handleMovedEdgesRelease(g, curRes, movedEdges, params, restoreCrossingHalosAfterDrag);
        return;
      }
      if (movedNode) {
        handleMovedNodeRelease(g, curRes, movedNode, params, restoreCrossingHalosAfterDrag, () => {
          halosHiddenForDrag = false;
        });
        return;
      }
      restoreCrossingHalosAfterDrag();
    }, 45);
  };

  container.addEventListener("mousemove", onMouseMove);
  container.addEventListener("mouseleave", onMouseLeave);
  window.addEventListener("keydown", onKeyDown);
  window.addEventListener("keyup", onKeyUp);
  container.addEventListener("pointerdown", onPointerDown, true);
  window.addEventListener("pointermove", onPointerMove, { passive: false });
  window.addEventListener("pointerup", onPointerUp);
  window.addEventListener("pointercancel", onPointerUp);
  const disposeZoom = attachZoomGestureListeners(
    container, preview, () => { lastMultiTouchAt = Date.now(); }, () => { panState = null; },
  );

  return () => {
    params.flushPreviewTransformRef.current = null;
    preview.dispose();
    if (resizeTimer !== null) clearTimeout(resizeTimer);
    if (hoverRafId) cancelAnimationFrame(hoverRafId);
    container.removeEventListener("mousemove", onMouseMove);
    container.removeEventListener("mouseleave", onMouseLeave);
    window.removeEventListener("keydown", onKeyDown);
    window.removeEventListener("keyup", onKeyUp);
    container.removeEventListener("pointerdown", onPointerDown, true);
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerup", onPointerUp);
    window.removeEventListener("pointercancel", onPointerUp);
    disposeZoom();
    graphView.removeListener(syncHalos);
    ro?.disconnect();
    graph.destroy();
    params.graphRef.current = null;
  };
}
