import type { LayoutInputGraph, LayoutResult, Point2D } from "./types";
import {
  applyUserNodeMove,
  createSerializedTextMeasurer,
  solveLayout,
} from "./solver";
import { applyOrthogonalRouting } from "./orthogonalRouter";

export interface LayoutWorkerSolveRequest {
  type: "solve";
  requestId: number;
  input: LayoutInputGraph;
  showEdgeLabels: boolean;
  runLocalRerouteCheck: boolean;
  routingMode: "smooth" | "orthogonal";
  orthoShowEdgeLabels: boolean;
  orthoLabelFontSize: number;
  viewportWidth: number;
  viewportHeight: number;
  textWidths: Record<string, number>;
}

export interface LayoutWorkerMoveRequest {
  type: "move";
  requestId: number;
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
  textWidths: Record<string, number>;
}

export interface LayoutWorkerOrthoRequest {
  type: "orthogonal";
  requestId: number;
  baseResult: LayoutResult;
  orthoShowEdgeLabels: boolean;
  orthoLabelFontSize: number;
  textWidths: Record<string, number>;
}

export type LayoutWorkerRequest =
  | LayoutWorkerSolveRequest
  | LayoutWorkerMoveRequest
  | LayoutWorkerOrthoRequest;

export interface LayoutWorkerResponse {
  requestId: number;
  solved: LayoutResult;
  routed: LayoutResult | null;
  error?: string;
}

function estimateOrthoLabelFont(
  res: LayoutResult,
  viewportWidth: number,
  viewportHeight: number,
  fallbackFont: number,
): number {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) return fallbackFont;
  const estZoom = Math.min(
    1,
    (viewportWidth - 48) / Math.max(1, res.bounds.width + 64),
    (viewportHeight - 48) / Math.max(1, res.bounds.height + 64),
  );
  return Math.round(Math.min(12.5, Math.max(9.5, 9.5 / Math.max(0.74, estZoom))) * 2) / 2;
}

type TextMeasurer = ReturnType<typeof createSerializedTextMeasurer>;

function routeIfOrthogonal(
  solved: LayoutResult,
  msg: LayoutWorkerSolveRequest | LayoutWorkerMoveRequest,
  measurer: TextMeasurer,
): LayoutResult | null {
  if (msg.routingMode !== "orthogonal") return null;
  return applyOrthogonalRouting(solved, {
    showEdgeLabels: msg.orthoShowEdgeLabels,
    measureTextWidth: (text, fontSize) =>
      measurer.measureWidth(text, fontSize, false),
    labelFontSize: estimateOrthoLabelFont(
      solved,
      msg.viewportWidth,
      msg.viewportHeight,
      msg.orthoLabelFontSize,
    ),
  });
}

function handleSolveRequest(
  msg: LayoutWorkerSolveRequest,
  measurer: TextMeasurer,
): LayoutWorkerResponse {
  const solved = solveLayout(msg.input, {
    measurer,
    showEdgeLabels: msg.showEdgeLabels,
    runLocalRerouteCheck: msg.runLocalRerouteCheck,
    routingMode: msg.routingMode,
  });
  return {
    requestId: msg.requestId,
    solved,
    routed: routeIfOrthogonal(solved, msg, measurer),
  };
}

function handleMoveRequest(
  msg: LayoutWorkerMoveRequest,
  measurer: TextMeasurer,
): LayoutWorkerResponse {
  const solved = applyUserNodeMove(
    msg.input,
    msg.currentResult,
    msg.movedNodeId,
    msg.dropCenter,
    {
      measurer,
      showEdgeLabels: msg.showEdgeLabels,
      routingMode: msg.routingMode,
    },
  );
  return {
    requestId: msg.requestId,
    solved,
    routed: routeIfOrthogonal(solved, msg, measurer),
  };
}

function handleOrthoRequest(
  msg: LayoutWorkerOrthoRequest,
  measurer: TextMeasurer,
): LayoutWorkerResponse {
  const routed = applyOrthogonalRouting(msg.baseResult, {
    showEdgeLabels: msg.orthoShowEdgeLabels,
    measureTextWidth: (text, fontSize) =>
      measurer.measureWidth(text, fontSize, false),
    labelFontSize: msg.orthoLabelFontSize,
  });
  return {
    requestId: msg.requestId,
    solved: msg.baseResult,
    routed,
  };
}

self.onmessage = (evt: MessageEvent<LayoutWorkerRequest>) => {
  const msg = evt.data;
  try {
    const measurer = createSerializedTextMeasurer(msg.textWidths);
    let resp: LayoutWorkerResponse;
    if (msg.type === "solve") {
      resp = handleSolveRequest(msg, measurer);
    } else if (msg.type === "move") {
      resp = handleMoveRequest(msg, measurer);
    } else {
      resp = handleOrthoRequest(msg, measurer);
    }
    self.postMessage(resp);
  } catch (err) {
    const resp: LayoutWorkerResponse = {
      requestId: msg.requestId,
      solved: null as unknown as LayoutResult,
      routed: null,
      error: err instanceof Error ? err.message : String(err),
    };
    self.postMessage(resp);
  }
};
