import { Graph, Point } from "@maxgraph/core";
import {
  ENGINE_VERSION,
  applyOrthogonalRouting,
  createBrowserTextMeasurer,
  reapplyOrthogonalEdgeLabels,
  type LayoutResult,
  type Point2D,
  type ViewKind,
} from "@/lib/layoutEngine";
import type { EdgeWaypoint } from "@/lib/drawioFile";
import { NODE_FONT_FAMILY, type EdgeRoutingMode } from "./canvasPreferences";
import {
  renderBatchedCrossingHalos,
  resolveCrossingsForScene,
  type CachedResolvedCrossing,
} from "./crossingHalos";
import { computeNodeLabelAndLoop } from "./nodeLabelLayout";
import { loadViewWaypoints, nodeFill, nodeStroke } from "./waypointPersistence";

export interface HighlightIndexRefs {
  nodeElByIdRef: { current: Map<string, SVGElement> };
  edgeElByIdRef: { current: Map<string, SVGElement> };
  incidentEdgesByNodeRef: { current: Map<string, string[]> };
  edgeEndpointsByIdRef: { current: Map<string, [string, string]> };
  edgesBySpecRef: { current: Map<string, string[]> };
  highlightedElsRef: { current: Set<SVGElement> };
  hoveredCellIdRef: { current: string | null };
  hoveredLegendSpecRef: { current: string | null };
  pinnedLegendSpecRef: { current: string | null };
  cachedCrossingsSceneRef: { current: LayoutResult | null };
  cachedCrossingsRef: { current: CachedResolvedCrossing[] };
  canvasBgRef: { current: string };
  dragHaloFilterRef: { current: { excludeNodeIds?: Set<string> | null; hidden?: boolean } };
  displayedSceneRef: { current: LayoutResult | null };
  committedResultRef: { current: LayoutResult | null };
  routingModeRef: { current: EdgeRoutingMode };
  showCrossingGapsRef: { current: boolean };
}

function markEl(
  el: SVGElement | undefined,
  highlighted: Set<SVGElement>,
): void {
  if (!el) return;
  el.classList.add("is-highlighted");
  highlighted.add(el);
}

function collectHighlightedEdges(
  hoveredId: string,
  refs: HighlightIndexRefs,
): Set<string> {
  const activeEdgeIds = new Set<string>();
  const highlighted = refs.highlightedElsRef.current;
  if (refs.nodeElByIdRef.current.has(hoveredId)) {
    markEl(refs.nodeElByIdRef.current.get(hoveredId), highlighted);
    for (const eid of refs.incidentEdgesByNodeRef.current.get(hoveredId) ?? []) {
      activeEdgeIds.add(eid);
      markEl(refs.edgeElByIdRef.current.get(eid), highlighted);
      const ends = refs.edgeEndpointsByIdRef.current.get(eid);
      if (ends) {
        markEl(refs.nodeElByIdRef.current.get(ends[0]), highlighted);
        markEl(refs.nodeElByIdRef.current.get(ends[1]), highlighted);
      }
    }
    return activeEdgeIds;
  }
  const ends = refs.edgeEndpointsByIdRef.current.get(hoveredId);
  if (ends) {
    activeEdgeIds.add(hoveredId);
    markEl(refs.edgeElByIdRef.current.get(hoveredId), highlighted);
    markEl(refs.nodeElByIdRef.current.get(ends[0]), highlighted);
    markEl(refs.nodeElByIdRef.current.get(ends[1]), highlighted);
  }
  return activeEdgeIds;
}

export function applyHighlightDomState(
  container: HTMLElement | null,
  graph: Graph | null,
  refs: HighlightIndexRefs,
): void {
  if (!container || !graph) return;
  const svgRoot = container.querySelector("svg");
  if (!svgRoot) return;

  const activeLegendSpec = refs.pinnedLegendSpecRef.current ?? refs.hoveredLegendSpecRef.current;
  const hoveredId = refs.hoveredCellIdRef.current;
  const diag = (window as unknown as Record<string, unknown>).__LAYOUT_DIAGNOSTICS__ as
    | { viewport?: { interactionState?: string } }
    | undefined;
  if (diag?.viewport) {
    diag.viewport.interactionState = hoveredId ? `hover:${hoveredId}` : "idle";
  }

  const prevHighlighted = refs.highlightedElsRef.current;
  prevHighlighted.forEach((el) => {
    el.classList.remove("is-highlighted");
  });
  prevHighlighted.clear();

  const activeScene = refs.displayedSceneRef.current ?? refs.committedResultRef.current;
  const isOrthoScene = (activeScene?.routingMode ?? refs.routingModeRef.current) === "orthogonal";
  const dragFilter = refs.dragHaloFilterRef.current;

  if (!activeLegendSpec && !hoveredId) {
    svgRoot.removeAttribute("data-highlight-mode");
    renderBatchedCrossingHalos(
      container, graph, refs.cachedCrossingsRef.current, refs.canvasBgRef.current,
      refs.showCrossingGapsRef.current, isOrthoScene, dragFilter,
    );
    return;
  }

  if (activeLegendSpec) {
    svgRoot.setAttribute("data-highlight-mode", "legend");
    for (const eid of refs.edgesBySpecRef.current.get(activeLegendSpec) ?? []) {
      markEl(refs.edgeElByIdRef.current.get(eid), prevHighlighted);
      const ends = refs.edgeEndpointsByIdRef.current.get(eid);
      if (ends) {
        markEl(refs.nodeElByIdRef.current.get(ends[0]), prevHighlighted);
        markEl(refs.nodeElByIdRef.current.get(ends[1]), prevHighlighted);
      }
    }
    renderBatchedCrossingHalos(
      container, graph, refs.cachedCrossingsRef.current, refs.canvasBgRef.current,
      refs.showCrossingGapsRef.current, isOrthoScene, { ...dragFilter, activeLegendSpec },
    );
    return;
  }

  const activeEdgeIds = hoveredId ? collectHighlightedEdges(hoveredId, refs) : new Set<string>();
  if (activeEdgeIds.size === 0 && !refs.nodeElByIdRef.current.has(hoveredId ?? "")) {
    svgRoot.removeAttribute("data-highlight-mode");
    renderBatchedCrossingHalos(
      container, graph, refs.cachedCrossingsRef.current, refs.canvasBgRef.current,
      refs.showCrossingGapsRef.current, isOrthoScene, dragFilter,
    );
    return;
  }
  svgRoot.setAttribute("data-highlight-mode", "hover");
  renderBatchedCrossingHalos(
    container, graph, refs.cachedCrossingsRef.current, refs.canvasBgRef.current,
    refs.showCrossingGapsRef.current, isOrthoScene, { ...dragFilter, activeEdgeIds },
  );
}

function getCellSvgElement(
  view: ReturnType<Graph["getView"]>,
  model: ReturnType<Graph["getDataModel"]>,
  cellId: string,
): SVGElement | undefined {
  const cell = model.getCell(cellId);
  const st = cell ? view.getState(cell) : null;
  return st?.shape?.node as SVGElement | undefined;
}

function indexRenderedSvgDom(
  graph: Graph,
  res: LayoutResult,
  refs: HighlightIndexRefs,
): void {
  const view = graph.getView();
  const model = graph.getDataModel();
  const nodeElMap = new Map<string, SVGElement>();
  const edgeElMap = new Map<string, SVGElement>();
  const incidentMap = new Map<string, string[]>();
  const endpointsMap = new Map<string, [string, string]>();
  const specMap = new Map<string, string[]>();

  for (const n of res.nodes) {
    const gEl = getCellSvgElement(view, model, `node-${n.id}`);
    if (gEl) {
      gEl.setAttribute("data-layout-obj", n.id);
      gEl.setAttribute("data-layout-kind", "node");
      nodeElMap.set(n.id, gEl);
    }
  }
  for (const e of res.edges) {
    const gEl = getCellSvgElement(view, model, `edge-${e.id}`);
    const specs = e.bundleSpecKeys && e.bundleSpecKeys.length > 0 ? e.bundleSpecKeys : [e.specKey ?? e.kind];
    if (gEl) {
      gEl.setAttribute("data-layout-obj", e.id);
      gEl.setAttribute("data-layout-kind", "edge");
      gEl.setAttribute("data-source-id", e.sourceId);
      gEl.setAttribute("data-target-id", e.targetId);
      gEl.setAttribute("data-spec-key", e.specKey ?? e.kind);
      gEl.setAttribute("data-bundle-specs", specs.join(","));
      edgeElMap.set(e.id, gEl);
    }
    endpointsMap.set(e.id, [e.sourceId, e.targetId]);
    const srcInc = incidentMap.get(e.sourceId) ?? [];
    srcInc.push(e.id);
    incidentMap.set(e.sourceId, srcInc);
    if (e.targetId !== e.sourceId) {
      const tgtInc = incidentMap.get(e.targetId) ?? [];
      tgtInc.push(e.id);
      incidentMap.set(e.targetId, tgtInc);
    }
    for (const sk of specs) {
      const list = specMap.get(sk) ?? [];
      list.push(e.id);
      specMap.set(sk, list);
    }
  }
  for (const x of res.validation.crossings) {
    const gEl = getCellSvgElement(view, model, `cross-${x.id}`);
    if (gEl) {
      gEl.setAttribute("data-layout-obj", x.id);
      gEl.setAttribute("data-layout-kind", "crossing");
    }
  }

  refs.nodeElByIdRef.current = nodeElMap;
  refs.edgeElByIdRef.current = edgeElMap;
  refs.incidentEdgesByNodeRef.current = incidentMap;
  refs.edgeEndpointsByIdRef.current = endpointsMap;
  refs.edgesBySpecRef.current = specMap;
}

export function stampAndPublishDiagnostics(params: {
  container: HTMLElement | null;
  graph: Graph;
  res: LayoutResult;
  viewKind: ViewKind;
  refs: HighlightIndexRefs;
  onApplyHighlight: () => void;
}): void {
  const { container, graph, res, viewKind, refs, onApplyHighlight } = params;
  const view = graph.getView();
  const scale = view.scale || 1;
  const tr = (view.translate as unknown as { x: number; y: number } | null | undefined) ?? { x: 0, y: 0 };
  const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
  const worldToSvg = (p: Point2D): Point2D => ({
    x: (p.x + tr.x) * scale,
    y: (p.y + tr.y) * scale,
  });

  const svgRoot = container?.querySelector("svg") ?? null;
  if (svgRoot && !svgRoot.classList.contains("topology-canvas-svg")) {
    svgRoot.classList.add("topology-canvas-svg");
  }
  indexRenderedSvgDom(graph, res, refs);

  if (container) {
    const isOrthoScene = (res.routingMode ?? refs.routingModeRef.current) === "orthogonal";
    if (refs.cachedCrossingsSceneRef.current !== res) {
      refs.cachedCrossingsSceneRef.current = res;
      refs.cachedCrossingsRef.current = isOrthoScene ? resolveCrossingsForScene(res) : [];
    }
    const bgRaw = getComputedStyle(container).backgroundColor;
    refs.canvasBgRef.current =
      bgRaw && bgRaw !== "rgba(0, 0, 0, 0)" && bgRaw !== "transparent"
        ? bgRaw
        : document.documentElement.classList.contains("dark")
          ? "#020817"
          : "#ffffff";
    onApplyHighlight();
  }

  const endpointMasksScreen: Record<string, { nodeId: string; x: number; y: number; r: number }[]> = {};
  for (const e of res.edges) {
    const ps = worldToSvg(e.sourcePort.point);
    const pt = worldToSvg(e.targetPort.point);
    endpointMasksScreen[e.id] = [
      {
        nodeId: e.sourceId,
        x: ps.x,
        y: ps.y,
        r: Math.max(e.sourcePort.paintedHalfWidth, e.strokeWidth * 0.5) * scale + 3.5,
      },
      {
        nodeId: e.targetId,
        x: pt.x,
        y: pt.y,
        r: Math.max(e.targetPort.paintedHalfWidth, e.arrowLength, e.strokeWidth * 0.5) * scale + 4.0,
      },
    ];
  }

  const zoomMin = dpr >= 2 ? res.validation.analyticZoomMinDpr2 : res.validation.analyticZoomMinDpr1;
  (window as unknown as Record<string, unknown>).__LAYOUT_DIAGNOSTICS__ = {
    engineVersion: ENGINE_VERSION,
    view: viewKind,
    routingMode: res.routingMode ?? refs.routingModeRef.current,
    showCrossingGaps: refs.showCrossingGapsRef.current,
    graphRevision: res.graphRevision,
    anchorRevision: res.anchorRevision,
    seed: res.seed,
    status: { diagram: res.validation.diagramStatus, components: res.validation.components },
    viewport: {
      cssWidth: container?.clientWidth ?? 0,
      cssHeight: container?.clientHeight ?? 0,
      zoom: scale,
      translateX: tr.x,
      translateY: tr.y,
      dpr,
      analyticZoomMin: zoomMin,
      validatedZoom: scale >= zoomMin,
      interactionState: refs.hoveredCellIdRef.current ? `hover:${refs.hoveredCellIdRef.current}` : "idle",
    },
    nodeCount: res.nodes.length,
    edgeCount: res.edges.length,
    crossingCount: res.validation.crossings.length,
    crossings: res.validation.crossings,
    crossingsScreen: res.validation.crossings.map((c) => {
      const sp = worldToSvg(c.point);
      return { id: c.id, edgeIds: c.edgeIds, x: sp.x, y: sp.y, r: (c.discRadius + 2) * scale, angleDeg: c.angleDeg };
    }),
    endpointMasksScreen,
    violations: res.validation.violations,
    minEdgeGapWorld: res.validation.minEdgeGapWorld,
    minEdgeNodeGapWorld: res.validation.minEdgeNodeGapWorld,
    minNodeNodeGapWorld: res.validation.minNodeNodeGapWorld,
    minPortSepWorld: res.validation.minPortSepWorld,
    elegance: res.validation.elegance,
    orthogonalMetrics: res.orthogonalMetrics ?? null,
    computeTimeMs: res.computeTimeMs,
    nodes: res.nodes.map((n) => ({
      id: n.id,
      x: n.x,
      y: n.y,
      width: n.width,
      height: n.height,
      persistedAnchor: n.persistedAnchor,
      anchorDisplacement: n.anchorDisplacement,
    })),
  };
}

export function resolveOrthogonalSceneForRender(params: {
  res: LayoutResult;
  orthogonal: boolean;
  wantLabels: boolean;
  orthoLabelFont: number;
  labelMeasurer: ReturnType<typeof createBrowserTextMeasurer>;
  preRoutedOrtho: LayoutResult | null | undefined;
  cachedOrthoRef: { current: LayoutResult | null };
}): LayoutResult {
  const { res, orthogonal, wantLabels, orthoLabelFont, labelMeasurer, preRoutedOrtho, cachedOrthoRef } = params;
  if (!orthogonal) return res;
  const matches = (c: LayoutResult | null | undefined): c is LayoutResult =>
    Boolean(c && c.graphRevision === res.graphRevision && c.anchorRevision === res.anchorRevision && c.routingMode === "orthogonal");
  const candidate = matches(preRoutedOrtho) ? preRoutedOrtho : matches(cachedOrthoRef.current) ? cachedOrthoRef.current : null;
  let scene: LayoutResult;
  if (candidate) {
    const hasLabels = candidate.edges.some((e) => e.labelPlacement != null);
    scene =
      wantLabels !== hasLabels
        ? reapplyOrthogonalEdgeLabels(candidate, {
            showEdgeLabels: wantLabels,
            measureTextWidth: (text, fontSize) => labelMeasurer.measureWidth(text, fontSize, false),
            labelFontSize: orthoLabelFont,
          })
        : candidate;
  } else {
    scene = applyOrthogonalRouting(res, {
      showEdgeLabels: wantLabels,
      measureTextWidth: (text, fontSize) => labelMeasurer.measureWidth(text, fontSize, false),
      labelFontSize: orthoLabelFont,
    });
  }
  cachedOrthoRef.current = scene;
  return scene;
}

function insertSceneNodes(
  graph: Graph,
  nodes: LayoutResult["nodes"],
  fontMeasurer: ReturnType<typeof createBrowserTextMeasurer>,
  tooltips: Map<string, string>,
): { placedCellMap: Map<string, unknown>; vertexCells: unknown[] } {
  const placedCellMap = new Map<string, unknown>();
  const vertexCells: unknown[] = [];
  for (const n of nodes) {
    if (n.selfLoopBadge?.title) tooltips.set(`node-${n.id}`, n.selfLoopBadge.title);
    const nodeW = Math.round(n.width);
    const nodeH = Math.round(n.height);
    const layout = computeNodeLabelAndLoop(n.label, n.sublabel, nodeW, nodeH, Boolean(n.selfLoopBadge), fontMeasurer);
    const loopStyle = n.selfLoopBadge
      ? {
          shape: "selfLoopRectangle",
          selfLoopColor: n.selfLoopBadge.color,
          selfLoopDashed: n.selfLoopBadge.dashed,
          selfLoopX: Math.round(layout.loopX * 10) / 10,
          selfLoopY: Math.round(layout.loopY * 10) / 10,
          selfLoopSize: layout.loopSize,
          ...(layout.spacingRight > 0 ? { spacingRight: layout.spacingRight } : {}),
          ...(layout.spacingTop > 0 ? { spacingTop: layout.spacingTop } : {}),
        }
      : { shape: "rectangle" };
    const v = graph.insertVertex({
      id: `node-${n.id}`,
      value: layout.lines.join("\n"),
      position: [Math.round(n.x * 10) / 10, Math.round(n.y * 10) / 10],
      size: [nodeW, nodeH],
      style: {
        ...loopStyle,
        rounded: false,
        fillColor: nodeFill(),
        strokeColor: nodeStroke(),
        strokeWidth: 1.5,
        fontFamily: NODE_FONT_FAMILY,
        fontColor: "#0f172a",
        fontSize: layout.fontSize,
        fontStyle: 1,
        whiteSpace: layout.wrap ? "wrap" : "nowrap",
        opacity: 100,
      } as never,
    });
    placedCellMap.set(n.id, v);
    vertexCells.push(v);
  }
  return { placedCellMap, vertexCells };
}

function insertSceneEdges(params: {
  graph: Graph;
  edges: LayoutResult["edges"];
  placedCellMap: Map<string, unknown>;
  savedWaypoints: Record<string, EdgeWaypoint[]>;
  orthogonal: boolean;
  showEdgeLabels: boolean;
  orthoLabelFont: number;
  tooltips: Map<string, string>;
}): void {
  const { graph, edges, placedCellMap, savedWaypoints, orthogonal, showEdgeLabels, orthoLabelFont, tooltips } = params;
  const isDarkTheme =
    typeof document !== "undefined" && document.documentElement.classList.contains("dark");
  for (const e of edges) {
    const srcCell = placedCellMap.get(e.sourceId);
    const tgtCell = placedCellMap.get(e.targetId);
    if (!srcCell || !tgtCell) continue;
    if (e.tooltip) tooltips.set(`edge-${e.id}`, e.tooltip);
    const edgeCell = graph.insertEdge({
      id: `edge-${e.id}`,
      value: showEdgeLabels && e.labelPlacement ? e.labelPlacement.text : "",
      source: srcCell as never,
      target: tgtCell as never,
      style: {
        curved: e.routeKind === "curved",
        rounded: e.routeKind !== "polyline",
        strokeColor: e.color,
        strokeWidth: e.strokeWidth,
        dashed: e.dashed,
        ...(e.dashPattern ? { dashPattern: e.dashPattern } : {}),
        endArrow: e.directed ? "classic" : "none",
        endSize: e.directed ? Math.max(6, e.arrowWidth * 0.8) : 0,
        exitX: e.sourcePort.normX,
        exitY: e.sourcePort.normY,
        exitPerimeter: false,
        entryX: e.targetPort.normX,
        entryY: e.targetPort.normY,
        entryPerimeter: false,
        editable: !orthogonal,
        fontColor: isDarkTheme ? "#f1f5f9" : "#0f172a",
        labelBackgroundColor: isDarkTheme ? "#0f172a" : "#ffffff",
        labelBorderColor: orthogonal ? e.color : isDarkTheme ? "#334155" : "#cbd5e1",
        fontSize: orthogonal ? orthoLabelFont : 9.5,
      } as never,
    });

    const userWps = orthogonal ? undefined : savedWaypoints[e.id];
    const pts = userWps && userWps.length > 0 ? userWps : e.waypoints;
    const relPos = orthogonal && showEdgeLabels ? e.labelPlacement?.relativePos : undefined;
    if (pts.length > 0 || typeof relPos === "number") {
      const geo = edgeCell.getGeometry();
      if (geo) {
        if (pts.length > 0) geo.points = pts.map((p) => new Point(p.x, p.y));
        if (typeof relPos === "number") {
          geo.relative = true;
          geo.x = relPos;
          geo.y = 0;
          const ox = e.labelPlacement?.offsetX ?? 0;
          const oy = e.labelPlacement?.offsetY ?? 0;
          if (ox !== 0 || oy !== 0) geo.offset = new Point(ox, oy);
        }
        graph.getDataModel().setGeometry(edgeCell, geo);
      }
    }
  }
}

export function renderSceneCellsToGraph(params: {
  graph: Graph;
  res: LayoutResult;
  scene: LayoutResult;
  viewKind: ViewKind;
  orthogonal: boolean;
  showEdgeLabels: boolean;
  orthoLabelFont: number;
  tooltipsOut: { current: Map<string, string> };
}): void {
  const { graph, res, scene, viewKind, orthogonal, showEdgeLabels, orthoLabelFont, tooltipsOut } = params;
  const parent = graph.getDefaultParent();
  const savedWaypoints = loadViewWaypoints(viewKind);
  const tooltips = new Map<string, string>();
  const fontMeasurer = createBrowserTextMeasurer(NODE_FONT_FAMILY);

  graph.batchUpdate(() => {
    graph.removeCells(graph.getChildVertices(parent));
    graph.removeCells(graph.getChildEdges(parent));
    const { placedCellMap, vertexCells } = insertSceneNodes(graph, res.nodes, fontMeasurer, tooltips);
    insertSceneEdges({
      graph, edges: scene.edges, placedCellMap, savedWaypoints,
      orthogonal, showEdgeLabels, orthoLabelFont, tooltips,
    });
    if (!orthogonal) {
      const r = res.validation.crossings.length > 50 ? 3.2 : 5;
      for (const x of res.validation.crossings) {
        graph.insertVertex({
          id: `cross-${x.id}`,
          value: "",
          position: [x.point.x - r, x.point.y - r],
          size: [r * 2, r * 2],
          style: {
            shape: "ellipse",
            fillColor: "#f59e0b",
            fillOpacity: res.validation.crossings.length > 50 ? 15 : 25,
            strokeColor: "#f59e0b",
            strokeWidth: res.validation.crossings.length > 50 ? 0.9 : 1.3,
            movable: false, selectable: false, editable: false, resizable: false,
          } as never,
        });
      }
    }
    if (vertexCells.length > 0) graph.orderCells(false, vertexCells as never[]);
  });
  tooltipsOut.current = tooltips;
}
