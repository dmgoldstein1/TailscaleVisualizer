import type { LayoutInputGraph, LayoutResult, Point2D } from "./types";
import {
  applyUserNodeMove,
  createBrowserTextMeasurer,
  premeasureGraphTexts,
  solveLayout,
} from "./solver";
import { applyOrthogonalRouting } from "./orthogonalRouter";
import type {
  LayoutWorkerRequest,
  LayoutWorkerResponse,
} from "./layoutWorker";

export interface CachedSceneEntry {
  solved: LayoutResult;
  /** Pre-routed orthogonal scene (keyed separately by label toggle / font size if needed). */
  routedBase: LayoutResult | null;
  routedLabeled: Map<string, LayoutResult>;
}

const SCENE_CACHE_MAX = 16;
const sceneCache = new Map<string, CachedSceneEntry>();

export function getCachedScene(key: string): CachedSceneEntry | undefined {
  const entry = sceneCache.get(key);
  if (!entry) return undefined;
  // Refresh LRU recency
  sceneCache.delete(key);
  sceneCache.set(key, entry);
  return entry;
}

function updateExistingSceneEntry(
  entry: CachedSceneEntry,
  solved: LayoutResult,
  routed: LayoutResult | null,
  labelCacheKey?: string,
): CachedSceneEntry {
  entry.solved = solved;
  if (!routed) return entry;
  if (!entry.routedBase) entry.routedBase = routed;
  if (labelCacheKey) entry.routedLabeled.set(labelCacheKey, routed);
  return entry;
}

function evictOverflowScenes(): void {
  while (sceneCache.size > SCENE_CACHE_MAX) {
    const oldestKey = sceneCache.keys().next().value;
    if (oldestKey === undefined) break;
    sceneCache.delete(oldestKey);
  }
}

export function putCachedScene(
  key: string,
  solved: LayoutResult,
  routed: LayoutResult | null,
  labelCacheKey?: string,
): CachedSceneEntry {
  const existing = sceneCache.get(key);
  if (existing) sceneCache.delete(key);
  const entry = existing
    ? updateExistingSceneEntry(existing, solved, routed, labelCacheKey)
    : updateExistingSceneEntry(
        { solved, routedBase: routed, routedLabeled: new Map() },
        solved,
        routed,
        labelCacheKey,
      );
  sceneCache.set(key, entry);
  evictOverflowScenes();
  return entry;
}

export function clearSceneCache(): void {
  sceneCache.clear();
}

// Singleton shared worker with graceful main-thread fallback
let sharedWorker: Worker | null = null;
let workerFailed = false;
let nextRequestId = 1;
const pendingRequests = new Map<
  number,
  {
    resolve: (res: { solved: LayoutResult; routed: LayoutResult | null }) => void;
    reject: (err: Error) => void;
  }
>();

function getLayoutWorker(): Worker | null {
  if (workerFailed || typeof Worker === "undefined") return null;
  if (!sharedWorker) {
    try {
      sharedWorker = new Worker(new URL("./layoutWorker.ts", import.meta.url), {
        type: "module",
      });
      sharedWorker.onmessage = (evt: MessageEvent<LayoutWorkerResponse>) => {
        const msg = evt.data;
        const pending = pendingRequests.get(msg.requestId);
        if (!pending) return;
        pendingRequests.delete(msg.requestId);
        if (msg.error || !msg.solved) {
          pending.reject(new Error(msg.error || "Layout worker failed"));
        } else {
          pending.resolve({ solved: msg.solved, routed: msg.routed });
        }
      };
      sharedWorker.onerror = () => {
        workerFailed = true;
        sharedWorker?.terminate();
        sharedWorker = null;
        for (const [id, p] of pendingRequests) {
          pendingRequests.delete(id);
          p.reject(new Error("Layout worker crashed"));
        }
      };
    } catch {
      workerFailed = true;
      return null;
    }
  }
  return sharedWorker;
}

export interface AsyncSolveParams {
  input: LayoutInputGraph;
  showEdgeLabels: boolean;
  runLocalRerouteCheck: boolean;
  routingMode: "smooth" | "orthogonal";
  orthoShowEdgeLabels: boolean;
  orthoLabelFontSize: number;
  viewportWidth: number;
  viewportHeight: number;
  fontFamily: string;
}

export async function solveLayoutAsync(
  params: AsyncSolveParams,
): Promise<{ solved: LayoutResult; routed: LayoutResult | null }> {
  const worker = getLayoutWorker();
  if (!worker) {
    const measurer = createBrowserTextMeasurer(params.fontFamily);
    const solved = solveLayout(params.input, {
      measurer,
      showEdgeLabels: params.showEdgeLabels,
      runLocalRerouteCheck: params.runLocalRerouteCheck,
      routingMode: params.routingMode,
    });
    const routed =
      params.routingMode === "orthogonal"
        ? applyOrthogonalRouting(solved, {
            showEdgeLabels: params.orthoShowEdgeLabels,
            measureTextWidth: (t, sz) => measurer.measureWidth(t, sz, false),
            labelFontSize: params.orthoLabelFontSize,
          })
        : null;
    return { solved, routed };
  }

  const requestId = nextRequestId++;
  const textWidths = premeasureGraphTexts(params.input, params.fontFamily, [
    params.orthoLabelFontSize,
  ]);
  const payload: LayoutWorkerRequest = {
    type: "solve",
    requestId,
    input: params.input,
    showEdgeLabels: params.showEdgeLabels,
    runLocalRerouteCheck: params.runLocalRerouteCheck,
    routingMode: params.routingMode,
    orthoShowEdgeLabels: params.orthoShowEdgeLabels,
    orthoLabelFontSize: params.orthoLabelFontSize,
    viewportWidth: params.viewportWidth,
    viewportHeight: params.viewportHeight,
    textWidths,
  };

  return new Promise<{ solved: LayoutResult; routed: LayoutResult | null }>((resolve, reject) => {
    pendingRequests.set(requestId, { resolve, reject });
    worker.postMessage(payload);
  }).catch(() => {
    // Seamless synchronous fallback if worker fails at runtime
    const measurer = createBrowserTextMeasurer(params.fontFamily);
    const solved = solveLayout(params.input, {
      measurer,
      showEdgeLabels: params.showEdgeLabels,
      runLocalRerouteCheck: params.runLocalRerouteCheck,
      routingMode: params.routingMode,
    });
    const routed =
      params.routingMode === "orthogonal"
        ? applyOrthogonalRouting(solved, {
            showEdgeLabels: params.orthoShowEdgeLabels,
            measureTextWidth: (t, sz) => measurer.measureWidth(t, sz, false),
            labelFontSize: params.orthoLabelFontSize,
          })
        : null;
    return { solved, routed };
  });
}

export interface AsyncMoveParams {
  input: LayoutInputGraph;
  currentResult: LayoutResult;
  movedNodeId: string;
  dropCenter: Point2D;
  showEdgeLabels: boolean;
  routingMode: "smooth" | "orthogonal";
  orthoShowEdgeLabels: boolean;
  orthoLabelFontSize: number;
  viewportWidth: number;
  viewportHeight: number;
  fontFamily: string;
}

export async function applyUserNodeMoveAsync(
  params: AsyncMoveParams,
): Promise<{ solved: LayoutResult; routed: LayoutResult | null }> {
  const worker = getLayoutWorker();
  if (!worker) {
    const measurer = createBrowserTextMeasurer(params.fontFamily);
    const solved = applyUserNodeMove(
      params.input,
      params.currentResult,
      params.movedNodeId,
      params.dropCenter,
      {
        measurer,
        showEdgeLabels: params.showEdgeLabels,
        routingMode: params.routingMode,
      },
    );
    const routed =
      params.routingMode === "orthogonal"
        ? applyOrthogonalRouting(solved, {
            showEdgeLabels: params.orthoShowEdgeLabels,
            measureTextWidth: (t, sz) => measurer.measureWidth(t, sz, false),
            labelFontSize: params.orthoLabelFontSize,
          })
        : null;
    return { solved, routed };
  }

  const requestId = nextRequestId++;
  const textWidths = premeasureGraphTexts(params.input, params.fontFamily, [
    params.orthoLabelFontSize,
  ]);
  const payload: LayoutWorkerRequest = {
    type: "move",
    requestId,
    input: params.input,
    currentResult: params.currentResult,
    movedNodeId: params.movedNodeId,
    dropCenter: params.dropCenter,
    showEdgeLabels: params.showEdgeLabels,
    routingMode: params.routingMode,
    orthoShowEdgeLabels: params.orthoShowEdgeLabels,
    orthoLabelFontSize: params.orthoLabelFontSize,
    viewportWidth: params.viewportWidth,
    viewportHeight: params.viewportHeight,
    textWidths,
  };

  return new Promise<{ solved: LayoutResult; routed: LayoutResult | null }>((resolve, reject) => {
    pendingRequests.set(requestId, { resolve, reject });
    worker.postMessage(payload);
  }).catch(() => {
    const measurer = createBrowserTextMeasurer(params.fontFamily);
    const solved = applyUserNodeMove(
      params.input,
      params.currentResult,
      params.movedNodeId,
      params.dropCenter,
      {
        measurer,
        showEdgeLabels: params.showEdgeLabels,
        routingMode: params.routingMode,
      },
    );
    const routed =
      params.routingMode === "orthogonal"
        ? applyOrthogonalRouting(solved, {
            showEdgeLabels: params.orthoShowEdgeLabels,
            measureTextWidth: (t, sz) => measurer.measureWidth(t, sz, false),
            labelFontSize: params.orthoLabelFontSize,
          })
        : null;
    return { solved, routed };
  });
}
