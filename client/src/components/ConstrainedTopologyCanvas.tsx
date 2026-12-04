/**
 * Constrained Topology Canvas — renders the Stage A–G validated
 * topology layout inside @maxgraph/core (draw.io engine).
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Download, Maximize2, Redo2, RotateCcw, Undo2, Upload, ZoomIn, ZoomOut } from "lucide-react";
import "@maxgraph/core/css/common.css";
import { Graph, ModelXmlSerializer } from "@maxgraph/core";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useTheme } from "@/hooks/use-theme";
import { exportModelToDrawioXml, extractMxGraphModel, type EdgeWaypoint } from "@/lib/drawioFile";
import {
  applyOrthogonalRouting,
  clearPersistedAnchors,
  computeAnchorRevision,
  createBrowserTextMeasurer,
  loadPersistedAnchors,
  migrateLegacyLayoutSettings,
  replacePersistedAnchors,
  type LayoutInputGraph,
  type LayoutResult,
  type StoredAnchorEntry,
  type ViewKind,
} from "@/lib/layoutEngine";
import { getCachedScene, putCachedScene, solveLayoutAsync } from "@/lib/layoutEngine/layoutWorkerClient";
import type { AclLink, Connection, Device } from "@shared/schema";
import type { NodeLoopLine } from "./NetworkTopology";
import {
  CROSSING_GAPS_EVENT,
  GROUPING_MODE_EVENT,
  NODE_FONT_FAMILY,
  ROUTING_MODE_EVENT,
  loadCrossingGaps,
  loadGroupingMode,
  loadRoutingMode,
  persistCrossingGaps,
  persistGroupingMode,
  persistRoutingMode,
  type EdgeGroupingMode,
  type EdgeRoutingMode,
} from "./topologyCanvas/canvasPreferences";
import { initializeConstrainedGraphCanvas } from "./topologyCanvas/canvasInteractions";
import type { CachedResolvedCrossing } from "./topologyCanvas/crossingHalos";
import {
  applyHighlightDomState,
  renderSceneCellsToGraph,
  resolveOrthogonalSceneForRender,
  stampAndPublishDiagnostics,
  type HighlightIndexRefs,
} from "./topologyCanvas/graphRenderer";
import { buildConstrainedInputGraph } from "./topologyCanvas/inputGraphBuilder";
import { registerSelfLoopShape } from "./topologyCanvas/selfLoopShape";
import { TopologyLegendBar, TopologyStatusBadge } from "./topologyCanvas/TopologyOverlayBars";
import { clearViewWaypoints, loadViewWaypoints, saveViewWaypoints, stableNodeIdFor } from "./topologyCanvas/waypointPersistence";

registerSelfLoopShape();

export interface ConstrainedTopologyCanvasProps {
  viewKind: ViewKind;
  devices: Device[];
  connections: Connection[];
  aclLinks: AclLink[];
  aclWarnings: string[];
  aclUpdatedAt: string | null;
  onDeviceClick: (device: Device) => void;
  globalSpecKeys?: string[];
  nodeLoops?: Map<number, NodeLoopLine[]>;
}

interface HistorySnapshot {
  result: LayoutResult;
  anchors: Map<string, StoredAnchorEntry>;
  waypoints: Record<string, EdgeWaypoint[]>;
  label: string;
}

function buildSolveFingerprint(
  graph: LayoutInputGraph,
  anchorRev: string,
  seq: number,
  labels: boolean,
  mode: EdgeRoutingMode,
): string {
  const visualSig = graph.nodes
    .map((n) => `${n.id}:${n.status}:${n.isCoordinator ? 1 : 0}:${n.selfLoopBadge?.color ?? ""}:${n.selfLoopBadge?.dashed ? 1 : 0}`)
    .sort()
    .join(",");
  const edgeSig = graph.edges.map((e) => `${e.id}:${e.color}:${e.dashed ? 1 : 0}`).sort().join(",");
  return `${graph.view}|${graph.graphRevision}|${anchorRev}|${seq}|${labels ? 1 : 0}|${mode}|${visualSig}|${edgeSig}`;
}

function ConstrainedTopologyCanvasInner({
  viewKind,
  devices,
  connections,
  aclLinks,
  aclWarnings,
  aclUpdatedAt,
  onDeviceClick,
  globalSpecKeys,
  nodeLoops,
}: ConstrainedTopologyCanvasProps) {
  const { theme } = useTheme();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const graphRef = useRef<Graph | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const [fontsReady, setFontsReady] = useState(false);
  const [showEdgeLabels, setShowEdgeLabels] = useState(false);
  const [routingMode, setRoutingMode] = useState<EdgeRoutingMode>(loadRoutingMode);
  const [groupingMode, setGroupingMode] = useState<EdgeGroupingMode>(loadGroupingMode);
  const [showCrossingGaps, setShowCrossingGaps] = useState<boolean>(loadCrossingGaps);
  const [redraftSeq, setRedraftSeq] = useState(0);
  const [anchorVersion, setAnchorVersion] = useState(0);
  const [importError, setImportError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [storageWarning, setStorageWarning] = useState<string | null>(null);
  const [currentZoom, setCurrentZoom] = useState(1);
  const [committedResult, setCommittedResult] = useState<LayoutResult | null>(null);
  const [displayedScene, setDisplayedScene] = useState<LayoutResult | null>(null);
  const [orthoCrossingCount, setOrthoCrossingCount] = useState<number | null>(null);
  const [pinnedLegendSpec, setPinnedLegendSpec] = useState<string | null>(null);
  const [isSolving, setIsSolving] = useState(false);
  const cellTooltipsRef = useRef<Map<string, string>>(new Map());

  const hoveredCellIdRef = useRef<string | null>(null);
  const hoveredLegendSpecRef = useRef<string | null>(null);
  const pinnedLegendSpecRef = useRef<string | null>(pinnedLegendSpec);
  pinnedLegendSpecRef.current = pinnedLegendSpec;
  const nodeElByIdRef = useRef<Map<string, SVGElement>>(new Map());
  const edgeElByIdRef = useRef<Map<string, SVGElement>>(new Map());
  const incidentEdgesByNodeRef = useRef<Map<string, string[]>>(new Map());
  const edgeEndpointsByIdRef = useRef<Map<string, [string, string]>>(new Map());
  const edgesBySpecRef = useRef<Map<string, string[]>>(new Map());
  const highlightedElsRef = useRef<Set<SVGElement>>(new Set());
  const cachedCrossingsSceneRef = useRef<LayoutResult | null>(null);
  const cachedCrossingsRef = useRef<CachedResolvedCrossing[]>([]);
  const canvasBgRef = useRef<string>("#020817");
  const dragHaloFilterRef = useRef<{ excludeNodeIds?: Set<string> | null; hidden?: boolean }>({});

  const preRoutedOrthoRef = useRef<LayoutResult | null>(null);
  const solveSeqRef = useRef<number>(0);
  const flushPreviewTransformRef = useRef<(() => void) | null>(null);
  const undoStackRef = useRef<HistorySnapshot[]>([]);
  const redoStackRef = useRef<HistorySnapshot[]>([]);
  const [undoCount, setUndoCount] = useState(0);
  const [redoCount, setRedoCount] = useState(0);

  const captureSnapshot = useCallback(
    (result: LayoutResult | null, label: string): HistorySnapshot | null => {
      if (!result) return null;
      const anchors = new Map<string, StoredAnchorEntry>();
      for (const [k, v] of loadPersistedAnchors(viewKind).anchors) anchors.set(k, { ...v });
      const rawWps = loadViewWaypoints(viewKind);
      const waypoints: Record<string, EdgeWaypoint[]> = {};
      for (const [k, pts] of Object.entries(rawWps)) waypoints[k] = pts.map((p) => ({ x: p.x, y: p.y }));
      return { result, anchors, waypoints, label };
    },
    [viewKind],
  );

  const pushUndoSnapshot = useCallback(
    (result: LayoutResult | null, label: string) => {
      const snap = captureSnapshot(result, label);
      if (!snap) return;
      const next = [...undoStackRef.current.slice(-29), snap];
      undoStackRef.current = next;
      redoStackRef.current = [];
      setUndoCount(next.length);
      setRedoCount(0);
    },
    [captureSnapshot],
  );
  const pushUndoSnapshotRef = useRef(pushUndoSnapshot);
  pushUndoSnapshotRef.current = pushUndoSnapshot;

  const onDeviceClickRef = useRef(onDeviceClick);
  onDeviceClickRef.current = onDeviceClick;
  const deviceByNumericId = useMemo(() => new Map(devices.map((d) => [d.id, d])), [devices]);
  const deviceByStableId = useMemo(() => new Map(devices.map((d) => [stableNodeIdFor(d), d])), [devices]);
  const deviceMapRef = useRef(deviceByNumericId);
  deviceMapRef.current = deviceByNumericId;

  useEffect(() => {
    migrateLegacyLayoutSettings();
  }, []);

  useEffect(() => {
    let alive = true;
    const readyPromise = (
      globalThis as { document?: { fonts?: { ready?: Promise<unknown> } } }
    ).document?.fonts?.ready;
    if (readyPromise !== undefined) {
      void readyPromise
        .then(() => {
          if (alive) setFontsReady(true);
        })
        .catch(() => {
          if (alive) setFontsReady(true);
        });
    } else {
      setFontsReady(true);
    }
    return () => {
      alive = false;
    };
  }, []);

  void connections;
  const { inputGraph, aclLegend, storageWarning: builtStorageWarning } = useMemo(
    () => buildConstrainedInputGraph({
      viewKind, devices, deviceByStableId, aclLinks, nodeLoops, globalSpecKeys, groupingMode,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [viewKind, devices, deviceByStableId, aclLinks, nodeLoops, anchorVersion, redraftSeq, globalSpecKeys, groupingMode],
  );

  useEffect(() => {
    if (builtStorageWarning) setStorageWarning(builtStorageWarning);
  }, [builtStorageWarning]);

  const inputGraphRef = useRef(inputGraph);
  inputGraphRef.current = inputGraph;
  const committedResultRef = useRef<LayoutResult | null>(committedResult);
  committedResultRef.current = committedResult;
  const displayedSceneRef = useRef<LayoutResult | null>(displayedScene);
  displayedSceneRef.current = displayedScene;
  const lastSolvedKeyRef = useRef<string | null>(null);
  const redraftSeqRef = useRef(redraftSeq);
  redraftSeqRef.current = redraftSeq;
  const showEdgeLabelsRef = useRef(showEdgeLabels);
  showEdgeLabelsRef.current = showEdgeLabels;
  const routingModeRef = useRef(routingMode);
  routingModeRef.current = routingMode;
  const showCrossingGapsRef = useRef(showCrossingGaps);
  showCrossingGapsRef.current = showCrossingGaps;

  const highlightRefs: HighlightIndexRefs = {
    nodeElByIdRef, edgeElByIdRef, incidentEdgesByNodeRef, edgeEndpointsByIdRef,
    edgesBySpecRef, highlightedElsRef, hoveredCellIdRef, hoveredLegendSpecRef,
    pinnedLegendSpecRef, cachedCrossingsSceneRef, cachedCrossingsRef, canvasBgRef,
    dragHaloFilterRef, displayedSceneRef, committedResultRef, routingModeRef, showCrossingGapsRef,
  };

  const changeRoutingMode = useCallback((mode: EdgeRoutingMode) => {
    persistRoutingMode(mode);
    setRoutingMode(mode);
    window.dispatchEvent(new CustomEvent<EdgeRoutingMode>(ROUTING_MODE_EVENT, { detail: mode }));
  }, []);

  const changeGroupingMode = useCallback((mode: EdgeGroupingMode) => {
    persistGroupingMode(mode);
    setGroupingMode(mode);
    window.dispatchEvent(new CustomEvent<EdgeGroupingMode>(GROUPING_MODE_EVENT, { detail: mode }));
  }, []);

  const toggleCrossingGaps = useCallback(() => {
    setShowCrossingGaps((prev) => {
      const next = !prev;
      showCrossingGapsRef.current = next;
      persistCrossingGaps(next);
      window.dispatchEvent(new CustomEvent<boolean>(CROSSING_GAPS_EVENT, { detail: next }));
      return next;
    });
  }, []);

  useEffect(() => {
    if (!fontsReady) return;
    if (inputGraph.nodes.length === 0) {
      lastSolvedKeyRef.current = null;
      preRoutedOrthoRef.current = null;
      setIsSolving(false);
      setCommittedResult(null);
      return;
    }
    const solverLabels = routingMode === "orthogonal" ? false : showEdgeLabels;
    const solveKey = buildSolveFingerprint(inputGraph, inputGraph.anchorRevision, redraftSeq, solverLabels, routingMode);
    if (lastSolvedKeyRef.current === solveKey) return;
    lastSolvedKeyRef.current = solveKey;

    const cached = getCachedScene(solveKey);
    if (cached) {
      preRoutedOrthoRef.current = cached.routedBase;
      setIsSolving(false);
      setCommittedResult(cached.solved);
      return;
    }

    const seq = ++solveSeqRef.current;
    setIsSolving(true);
    const wantOrthoLabels = showEdgeLabelsRef.current;
    const cw = containerRef.current?.clientWidth;
    const ch = containerRef.current?.clientHeight;
    void solveLayoutAsync({
      input: inputGraph,
      showEdgeLabels: solverLabels,
      runLocalRerouteCheck: inputGraph.edges.length <= 60,
      routingMode,
      orthoShowEdgeLabels: wantOrthoLabels,
      orthoLabelFontSize: 9.5,
      viewportWidth: cw && cw > 0 ? cw : 1170,
      viewportHeight: ch && ch > 0 ? ch : 860,
      fontFamily: NODE_FONT_FAMILY,
    }).then(({ solved, routed }) => {
      if (solveSeqRef.current !== seq) return;
      putCachedScene(solveKey, solved, routed, routed ? `${wantOrthoLabels ? 1 : 0}` : undefined);
      preRoutedOrthoRef.current = routed;
      setIsSolving(false);
      setCommittedResult(solved);
    });
  }, [inputGraph, fontsReady, showEdgeLabels, redraftSeq, routingMode]);

  const fitToBounds = useCallback((graph: Graph, container: HTMLElement, res: LayoutResult) => {
    const cw = container.clientWidth;
    const ch = container.clientHeight;
    if (cw <= 0 || ch <= 0) return;
    const pad = 28;
    const s = Math.max(0.08, Math.min(4.0, Math.min(cw / Math.max(1, res.bounds.width + pad * 2), ch / Math.max(1, res.bounds.height + pad * 2), 1.0)));
    const view = graph.getView();
    view.scaleAndTranslate(s, (cw / s - res.bounds.width) * 0.5 - res.bounds.x, (ch / s - res.bounds.height) * 0.5 - res.bounds.y);
    try { view.validate(); } catch { /* Next frame settles */ }
    setCurrentZoom(s);
  }, []);

  const applyHighlightState = useCallback(() => {
    applyHighlightDomState(containerRef.current, graphRef.current, highlightRefs);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const applyHighlightStateRef = useRef(applyHighlightState);
  applyHighlightStateRef.current = applyHighlightState;

  const publishDiagnostics = useCallback(
    (graph: Graph, res: LayoutResult) => {
      stampAndPublishDiagnostics({
        container: containerRef.current, graph, res, viewKind, refs: highlightRefs,
        onApplyHighlight: () => {
          applyHighlightStateRef.current();
        },
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [viewKind],
  );

  const renderResultToGraph = useCallback(
    (graph: Graph, res: LayoutResult, reframe: boolean, preRoutedOrtho?: LayoutResult | null) => {
      flushPreviewTransformRef.current?.();
      const orthogonal = routingModeRef.current === "orthogonal";
      const wantLabels = showEdgeLabelsRef.current;
      const cwRaw = containerRef.current?.clientWidth;
      const chRaw = containerRef.current?.clientHeight;
      const cwEst = cwRaw && cwRaw > 0 ? cwRaw : 1170;
      const chEst = chRaw && chRaw > 0 ? chRaw : 860;
      const estZoom = Math.min(1, (cwEst - 48) / Math.max(1, res.bounds.width + 64), (chEst - 48) / Math.max(1, res.bounds.height + 64));
      const orthoLabelFont = orthogonal ? Math.round(Math.min(12.5, Math.max(9.5, 9.5 / Math.max(0.74, estZoom))) * 2) / 2 : 9.5;

      const scene = resolveOrthogonalSceneForRender({
        res, orthogonal, wantLabels, orthoLabelFont,
        labelMeasurer: createBrowserTextMeasurer(NODE_FONT_FAMILY),
        preRoutedOrtho, cachedOrthoRef: preRoutedOrthoRef,
      });
      displayedSceneRef.current = scene;
      setDisplayedScene(scene);
      setOrthoCrossingCount(orthogonal ? scene.validation.crossings.length : null);

      renderSceneCellsToGraph({
        graph, res, scene, viewKind, orthogonal, showEdgeLabels: wantLabels,
        orthoLabelFont, tooltipsOut: cellTooltipsRef,
      });

      if (reframe && containerRef.current) {
        fitToBounds(graph, containerRef.current, scene);
      } else {
        try { graph.getView().validate(); } catch { /* Ignore */ }
      }
      publishDiagnostics(graph, scene);
    },
    [viewKind, fitToBounds, publishDiagnostics],
  );

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return undefined;
    return initializeConstrainedGraphCanvas({
      container, viewKind, graphRef, cellTooltipsRef, hoveredCellIdRef, dragHaloFilterRef,
      inputGraphRef, committedResultRef, displayedSceneRef, preRoutedOrthoRef, deviceMapRef,
      onDeviceClickRef, pushUndoSnapshotRef, applyHighlightStateRef, flushPreviewTransformRef,
      solveSeqRef, lastSolvedKeyRef, redraftSeqRef, showEdgeLabelsRef, routingModeRef,
      computeSolveKey: buildSolveFingerprint, setCurrentZoom, setStatusMessage, setStorageWarning,
      setCommittedResult, publishDiagnostics, renderResultToGraph,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewKind]);

  const lastFramedRevRef = useRef<string | null>(null);
  const lastRenderedSigRef = useRef<string | null>(null);
  useEffect(() => {
    const graph = graphRef.current;
    if (!graph || !committedResult) return;
    if (isSolving && committedResult.routingMode && committedResult.routingMode !== routingMode) return;
    const frameKey = `${committedResult.graphRevision}:${redraftSeq}`;
    const shouldReframe = lastFramedRevRef.current !== frameKey;
    const renderSig = `${committedResult.graphRevision}|${committedResult.anchorRevision}|${redraftSeq}|${routingMode}|${showEdgeLabels ? 1 : 0}|${theme}`;
    if (!shouldReframe && lastRenderedSigRef.current === renderSig && displayedSceneRef.current) return;
    lastFramedRevRef.current = frameKey;
    lastRenderedSigRef.current = renderSig;
    renderResultToGraph(graph, committedResult, shouldReframe, preRoutedOrthoRef.current);
  }, [committedResult, redraftSeq, routingMode, showEdgeLabels, theme, isSolving, renderResultToGraph]);

  useEffect(() => {
    const onModeChange = (event: Event) => {
      const mode = (event as CustomEvent<unknown>).detail;
      if (mode === "smooth" || mode === "orthogonal") setRoutingMode(mode);
    };
    const onGroupingChange = (event: Event) => {
      const mode = (event as CustomEvent<unknown>).detail;
      if (mode === "expanded" || mode === "bundled") setGroupingMode(mode);
    };
    const onCrossingGapsChange = (event: Event) => {
      const enabled = (event as CustomEvent<boolean>).detail;
      if (typeof enabled === "boolean") setShowCrossingGaps(enabled);
    };
    window.addEventListener(ROUTING_MODE_EVENT, onModeChange);
    window.addEventListener(GROUPING_MODE_EVENT, onGroupingChange);
    window.addEventListener(CROSSING_GAPS_EVENT, onCrossingGapsChange);
    return () => {
      window.removeEventListener(ROUTING_MODE_EVENT, onModeChange);
      window.removeEventListener(GROUPING_MODE_EVENT, onGroupingChange);
      window.removeEventListener(CROSSING_GAPS_EVENT, onCrossingGapsChange);
    };
  }, []);

  useEffect(() => {
    const active = displayedSceneRef.current ?? committedResult;
    if (graphRef.current && active) {
      applyHighlightState();
      const diag = (window as unknown as Record<string, unknown>).__LAYOUT_DIAGNOSTICS__ as
        | { showCrossingGaps?: boolean } | undefined;
      if (diag) diag.showCrossingGaps = showCrossingGaps;
    }
  }, [showCrossingGaps, committedResult, applyHighlightState]);

  useEffect(() => {
    if (pinnedLegendSpec && pinnedLegendSpec !== "bundle" && !aclLegend.some((item) => item.specKey === pinnedLegendSpec)) {
      setPinnedLegendSpec(null);
    }
  }, [aclLegend, pinnedLegendSpec]);

  useEffect(() => {
    pinnedLegendSpecRef.current = pinnedLegendSpec;
    applyHighlightState();
  }, [pinnedLegendSpec, applyHighlightState]);

  const setLegendHoverSpec = useCallback(
    (specKey: string | null) => {
      if (hoveredLegendSpecRef.current === specKey) return;
      hoveredLegendSpecRef.current = specKey;
      applyHighlightState();
    },
    [applyHighlightState],
  );

  const zoomBy = useCallback(
    (factor: number) => {
      flushPreviewTransformRef.current?.();
      const g = graphRef.current;
      const c = containerRef.current;
      if (!g || !c) return;
      const view = g.getView();
      const s0 = view.scale || 1;
      const s1 = Math.max(0.05, Math.min(6.0, s0 * factor));
      const tr = (view.translate as unknown as { x: number; y: number } | null | undefined) ?? { x: 0, y: 0 };
      const wx = (c.clientWidth * 0.5) / s0 - tr.x;
      const wy = (c.clientHeight * 0.5) / s0 - tr.y;
      view.scaleAndTranslate(s1, (c.clientWidth * 0.5) / s1 - wx, (c.clientHeight * 0.5) / s1 - wy);
      setCurrentZoom(s1);
      const active = displayedSceneRef.current ?? committedResult;
      if (active) publishDiagnostics(g, active);
    },
    [committedResult, publishDiagnostics],
  );

  const fit = useCallback(() => {
    flushPreviewTransformRef.current?.();
    const g = graphRef.current;
    const c = containerRef.current;
    if (g && c && committedResult) {
      const target =
        displayedSceneRef.current ??
        (routingModeRef.current === "orthogonal" ? applyOrthogonalRouting(committedResult) : committedResult);
      fitToBounds(g, c, target);
      publishDiagnostics(g, target);
    }
  }, [committedResult, fitToBounds, publishDiagnostics]);

  const redraft = useCallback(() => {
    pushUndoSnapshot(committedResultRef.current, "redraft");
    clearPersistedAnchors(viewKind);
    clearViewWaypoints(viewKind);
    preRoutedOrthoRef.current = null;
    setStatusMessage("Layout redrafted from topology.");
    setStorageWarning(null);
    setAnchorVersion((v) => v + 1);
    setRedraftSeq((s) => s + 1);
  }, [viewKind, pushUndoSnapshot]);

  const applySnapshot = useCallback(
    (snap: HistorySnapshot) => {
      replacePersistedAnchors(viewKind, snap.anchors);
      if (Object.keys(snap.waypoints).length === 0) clearViewWaypoints(viewKind);
      else saveViewWaypoints(viewKind, snap.waypoints);
      lastSolvedKeyRef.current = buildSolveFingerprint(
        inputGraphRef.current,
        computeAnchorRevision(loadPersistedAnchors(viewKind).anchors),
        redraftSeqRef.current,
        showEdgeLabelsRef.current,
        routingModeRef.current,
      );
      setCommittedResult(snap.result);
      preRoutedOrthoRef.current = null;
      if (graphRef.current) renderResultToGraph(graphRef.current, snap.result, false, null);
    },
    [viewKind, renderResultToGraph],
  );

  const undo = useCallback(() => {
    const stack = undoStackRef.current;
    if (stack.length === 0) return;
    const prev = stack[stack.length - 1];
    const currentSnap = captureSnapshot(committedResultRef.current, prev.label);
    undoStackRef.current = stack.slice(0, -1);
    setUndoCount(undoStackRef.current.length);
    if (currentSnap) {
      redoStackRef.current = [...redoStackRef.current.slice(-29), currentSnap];
      setRedoCount(redoStackRef.current.length);
    }
    applySnapshot(prev);
    setStatusMessage(`Undid ${prev.label}.`);
  }, [captureSnapshot, applySnapshot]);

  const redo = useCallback(() => {
    const stack = redoStackRef.current;
    if (stack.length === 0) return;
    const next = stack[stack.length - 1];
    const currentSnap = captureSnapshot(committedResultRef.current, next.label);
    redoStackRef.current = stack.slice(0, -1);
    setRedoCount(redoStackRef.current.length);
    if (currentSnap) {
      undoStackRef.current = [...undoStackRef.current.slice(-29), currentSnap];
      setUndoCount(undoStackRef.current.length);
    }
    applySnapshot(next);
    setStatusMessage(`Redid ${next.label}.`);
  }, [captureSnapshot, applySnapshot]);

  useEffect(() => {
    const onHistoryKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return;
      const targetTagName = (e.target as HTMLElement | null)?.tagName;
      if (targetTagName === "INPUT" || targetTagName === "TEXTAREA") return;
      const key = e.key.toLowerCase();
      if (key === "z" && !e.shiftKey && undoStackRef.current.length > 0) {
        e.preventDefault();
        undo();
      } else if (((key === "z" && e.shiftKey) || key === "y") && redoStackRef.current.length > 0) {
        e.preventDefault();
        redo();
      }
    };
    window.addEventListener("keydown", onHistoryKey);
    return () => {
      window.removeEventListener("keydown", onHistoryKey);
    };
  }, [undo, redo]);

  const exportDrawio = useCallback(() => {
    if (!graphRef.current) return;
    try {
      const xml = exportModelToDrawioXml(graphRef.current);
      const url = URL.createObjectURL(new Blob([xml], { type: "application/xml" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = `tailscale-${viewKind}-topology-${new Date().toISOString().slice(0, 10)}.drawio`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      console.error("Draw.io export failed:", e);
    }
  }, [viewKind]);

  const importDrawio = useCallback(
    (file: File) => {
      const graph = graphRef.current;
      if (!graph) return;
      setImportError(null);
      const reader = new FileReader();
      reader.onload = () => {
        try {
          pushUndoSnapshot(committedResultRef.current, ".drawio import");
          new ModelXmlSerializer(graph.getDataModel()).import(extractMxGraphModel(String(reader.result ?? "")));
          setStatusMessage("Imported .drawio diagram.");
        } catch (e) {
          setImportError(`Import failed: ${e instanceof Error ? e.message : "Import failed"}`);
        }
      };
      reader.readAsText(file);
    },
    [pushUndoSnapshot],
  );

  if (devices.length === 0) {
    return (
      <div className="w-full h-full flex items-center justify-center text-sm text-muted-foreground">
        No devices to display — no devices match the current filters.
      </div>
    );
  }

  const activeScene = displayedScene ?? committedResult;
  const val = activeScene?.validation;
  const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
  const zoomMin = val ? (dpr >= 2 ? val.analyticZoomMinDpr2 : val.analyticZoomMinDpr1) : 0.25;
  const bundledMultiRuleCount =
    groupingMode === "bundled" ? (activeScene?.edges.filter((e) => (e.bundleRuleCount ?? 1) >= 2).length ?? 0) : 0;

  return (
    <div className="flex flex-col gap-3 h-full">
      <div className="flex flex-wrap items-center gap-1.5">
        <Button variant="outline" size="sm" className="px-2" onClick={redraft} title="Clear dragged positions and custom waypoints, and recompute topology-aware layout">
          <RotateCcw className="h-4 w-4 mr-1" /> Redraft
        </Button>
        <Select
          value={routingMode}
          onValueChange={(value) => {
            changeRoutingMode(value as EdgeRoutingMode);
          }}
        >
          <SelectTrigger className="h-8 w-[132px] text-xs" aria-label="Line routing mode" title="Choose how connection lines are routed">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="smooth">Smooth curves</SelectItem>
            <SelectItem value="orthogonal">Orthogonal (90°)</SelectItem>
          </SelectContent>
        </Select>
        <Select
          value={groupingMode}
          onValueChange={(value) => {
            changeGroupingMode(value as EdgeGroupingMode);
          }}
        >
          <Tooltip delayDuration={250}>
            <TooltipTrigger asChild>
              <SelectTrigger className="h-8 w-[118px] text-xs" aria-label="Edge grouping mode"><SelectValue /></SelectTrigger>
            </TooltipTrigger>
            <TooltipContent side="bottom" className="z-[60] max-w-xs text-xs leading-snug">
              {groupingMode === "bundled"
                ? "Bundled pairs: collapse multiple rules between the same pair of nodes into a single summary line to reduce clutter."
                : "All rules: show each permitted protocol/port rule as its own colored line between pairs."}
            </TooltipContent>
          </Tooltip>
          <SelectContent>
            <Tooltip delayDuration={250}>
              <TooltipTrigger asChild><SelectItem value="expanded">All rules</SelectItem></TooltipTrigger>
              <TooltipContent side="right" className="z-[60] max-w-xs text-xs leading-snug">Show each permitted protocol/port rule as its own colored line between pairs.</TooltipContent>
            </Tooltip>
            <Tooltip delayDuration={250}>
              <TooltipTrigger asChild><SelectItem value="bundled">Bundled pairs</SelectItem></TooltipTrigger>
              <TooltipContent side="right" className="z-[60] max-w-xs text-xs leading-snug">Collapse multiple rules between the same pair of nodes into a single summary line to reduce clutter.</TooltipContent>
            </Tooltip>
          </SelectContent>
        </Select>
        <Button variant="outline" size="sm" className="px-2" onClick={undo} disabled={undoCount === 0} title="Undo last layout change (⌘Z / Ctrl+Z)">
          <Undo2 className="h-4 w-4 mr-1" /> Undo
        </Button>
        <Button variant="outline" size="sm" className="px-2" onClick={redo} disabled={redoCount === 0} title="Redo layout change (⌘⇧Z / Ctrl+Y)">
          <Redo2 className="h-4 w-4 mr-1" /> Redo
        </Button>
        <Button variant="outline" size="sm" className="px-2" onClick={() => { zoomBy(1.25); }} title="Zoom in"><ZoomIn className="h-4 w-4" /></Button>
        <Button variant="outline" size="sm" className="px-2" onClick={() => { zoomBy(1 / 1.25); }} title="Zoom out"><ZoomOut className="h-4 w-4" /></Button>
        <Button variant="outline" size="sm" className="px-2" onClick={fit} title="Fit diagram to view"><Maximize2 className="h-4 w-4" /></Button>
        <Tooltip delayDuration={250}>
          <TooltipTrigger asChild><Button variant="outline" size="sm" className="px-2" onClick={exportDrawio}><Download className="h-4 w-4 mr-1" /> .drawio</Button></TooltipTrigger>
          <TooltipContent side="bottom" className="z-[60] max-w-xs text-xs leading-snug">Export this diagram as a .drawio XML file you can open and edit in draw.io / diagrams.net.</TooltipContent>
        </Tooltip>
        <Tooltip delayDuration={250}>
          <TooltipTrigger asChild><Button variant="outline" size="sm" className="px-2" onClick={() => fileRef.current?.click()}><Upload className="h-4 w-4 mr-1" /> Import</Button></TooltipTrigger>
          <TooltipContent side="bottom" className="z-[60] max-w-xs text-xs leading-snug">Import a .drawio or .xml diagram file to load its layout onto the canvas.</TooltipContent>
        </Tooltip>
        <Tooltip delayDuration={250}>
          <TooltipTrigger asChild><Button variant={showEdgeLabels ? "default" : "outline"} size="sm" className="px-2.5" onClick={() => { setShowEdgeLabels((v) => !v); }}>Labels</Button></TooltipTrigger>
          <TooltipContent side="bottom" className="z-[60] max-w-xs text-xs leading-snug">Show or hide non-overlapping rule labels (protocol and ports) along connection lines.</TooltipContent>
        </Tooltip>
        {routingMode === "orthogonal" && (
          <Tooltip delayDuration={250}>
            <TooltipTrigger asChild>
              <Button variant={showCrossingGaps ? "default" : "outline"} size="sm" className="px-2.5" aria-pressed={showCrossingGaps} onClick={toggleCrossingGaps}>Gaps</Button>
            </TooltipTrigger>
            <TooltipContent side="bottom" className="z-[60] max-w-xs text-xs leading-snug">Show or hide overpass cutout gaps where 90° orthogonal lines cross each other.</TooltipContent>
          </Tooltip>
        )}
        <input
          ref={fileRef} type="file" accept=".drawio,.xml" className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) importDrawio(f);
            e.target.value = "";
          }}
        />
        <div className="flex items-center gap-2 ml-auto" role="status" aria-live="polite">
          <TopologyStatusBadge
            isPending={isSolving || !committedResult || committedResult.graphRevision !== inputGraph.graphRevision}
            committedResult={committedResult}
            activeScene={activeScene}
            routingMode={routingMode}
            orthoCrossingCount={orthoCrossingCount}
            isOverviewZoom={currentZoom + 1e-3 < zoomMin}
          />
        </div>
      </div>

      <div aria-live="polite" className="empty:hidden flex flex-col gap-1">
        {importError && (
          <p role="alert" className="text-xs text-error-red flex items-center gap-1">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" /><span>{importError}</span>
          </p>
        )}
        {statusMessage && (
          <p className="text-xs text-amber-700 dark:text-amber-300 flex items-center gap-1">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" /><span>{statusMessage}</span>
          </p>
        )}
        {storageWarning && <p className="text-xs text-muted-foreground">{storageWarning}</p>}
      </div>

      <Card className="flex-1 min-h-0 min-w-0 overflow-hidden relative">
        <div
          ref={containerRef}
          className="absolute inset-0 overflow-hidden bg-background touch-none select-none"
          style={{ touchAction: "none", userSelect: "none", WebkitUserSelect: "none" }}
        />
      </Card>

      <TopologyLegendBar
        aclLegend={aclLegend}
        pinnedLegendSpec={pinnedLegendSpec}
        bundledMultiRuleCount={bundledMultiRuleCount}
        hasSelfLoopBadges={activeScene?.nodes.some((n) => n.selfLoopBadge != null) ?? false}
        routingMode={routingMode}
        activeScene={activeScene}
        aclUpdatedAt={aclUpdatedAt}
        aclWarnings={aclWarnings}
        onHoverSpec={setLegendHoverSpec}
        onTogglePinSpec={(k) => {
          setPinnedLegendSpec((prev) => (prev === k ? null : k));
        }}
        onClearPinned={() => {
          setPinnedLegendSpec(null);
        }}
      />
    </div>
  );
}

export const ConstrainedTopologyCanvas = memo(ConstrainedTopologyCanvasInner);
