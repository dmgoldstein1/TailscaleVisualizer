/**
 * Constrained Topology Canvas — renders the Stage A–G validated
 * topology layout inside @maxgraph/core (draw.io engine) while preserving:
 *  - .drawio XML export and import
 *  - Manual edge-waypoint dragging
 *  - Labels toggle & Redraft button
 *  - In-box circular self-loop arrow (SelfLoopRectangleShape)
 *  - Free human node dragging with live drag preview & D9 persistence (manual overrides never rejected)
 *  - Honest H5 per-component & diagram status + analytic zoom_min indicator
 *  - Visible crossing indicators (D1)
 *  - Stage H DOM tagging (data-layout-obj) & window.__LAYOUT_DIAGNOSTICS__
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Info,
  Loader2,
  Maximize2,
  Redo2,
  RotateCcw,
  Undo2,
  Upload,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useTheme } from "@/components/ThemeProvider";
import { shortDeviceName } from "@/lib/networkUtils";
import { aclSpecKey } from "@/lib/graphLayouts";
import {
  buildAclSpecVisuals,
  UNRESTRICTED_ACL_COLOR,
  type AclSpecVisual,
} from "@/lib/aclSpecStyles";
import {
  exportModelToDrawioXml,
  extractMxGraphModel,
  type EdgeWaypoint,
} from "@/lib/drawioFile";
import {
  ENGINE_VERSION,
  applyOrthogonalRouting,
  clearPersistedAnchors,
  computeAnchorRevision,
  computeGraphRevision,
  createBrowserTextMeasurer,
  loadPersistedAnchors,
  migrateLegacyLayoutSettings,
  reapplyOrthogonalEdgeLabels,
  replacePersistedAnchors,
  savePersistedAnchor,
  type LayoutInputEdge,
  type LayoutInputGraph,
  type LayoutInputNode,
  type LayoutResult,
  type Point2D,
  type StoredAnchorEntry,
  type ViewKind,
} from "@/lib/layoutEngine";
import {
  applyUserNodeMoveAsync,
  getCachedScene,
  putCachedScene,
  solveLayoutAsync,
} from "@/lib/layoutEngine/layoutWorkerClient";
import type { AclLink, Connection, Device } from "@shared/schema";
import type { NodeLoopLine } from "./NetworkTopology";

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

const NODE_FONT_FAMILY = "Inter, system-ui, sans-serif";

type EdgeRoutingMode = "smooth" | "orthogonal";
const ROUTING_MODE_KEY = "tailscale-viz:edge-routing-mode";
const ROUTING_MODE_EVENT = "tailscale-viz:edge-routing-mode-change";

type EdgeGroupingMode = "expanded" | "bundled";
const GROUPING_MODE_KEY = "tailscale-viz:edge-grouping-mode";
const GROUPING_MODE_EVENT = "tailscale-viz:edge-grouping-mode-change";
const BUNDLED_MULTI_RULE_COLOR = "#94a3b8";

const CROSSING_GAPS_KEY = "tailscale-viz:crossing-gaps";
const CROSSING_GAPS_EVENT = "tailscale-viz:crossing-gaps-change";

function loadRoutingMode(): EdgeRoutingMode {
  try {
    return localStorage.getItem(ROUTING_MODE_KEY) === "orthogonal"
      ? "orthogonal"
      : "smooth";
  } catch {
    return "smooth";
  }
}

function persistRoutingMode(mode: EdgeRoutingMode): void {
  try {
    localStorage.setItem(ROUTING_MODE_KEY, mode);
  } catch {
    // Non-fatal: the mode still applies for this session.
  }
}

function loadGroupingMode(): EdgeGroupingMode {
  try {
    return localStorage.getItem(GROUPING_MODE_KEY) === "bundled"
      ? "bundled"
      : "expanded";
  } catch {
    return "expanded";
  }
}

function persistGroupingMode(mode: EdgeGroupingMode): void {
  try {
    localStorage.setItem(GROUPING_MODE_KEY, mode);
  } catch {
    // Non-fatal: the mode still applies for this session.
  }
}

function loadCrossingGaps(): boolean {
  try {
    return localStorage.getItem(CROSSING_GAPS_KEY) !== "0";
  } catch {
    return true;
  }
}

function persistCrossingGaps(enabled: boolean): void {
  try {
    localStorage.setItem(CROSSING_GAPS_KEY, enabled ? "1" : "0");
  } catch {
    // Non-fatal: the setting still applies for this session.
  }
}

/** Line height factor maxGraph uses to stack label lines. */
const LABEL_LINE_HEIGHT = 1.2;
/** Horizontal gap (world px) between title text and an inline self-access icon. */
const SELF_LOOP_INLINE_GAP = 4;
/** Vertical gap (world px) between an above-title self-access icon and the title block. */
const SELF_LOOP_ABOVE_GAP = 4;
/** Minimum margin (world px) kept between the visible icon ink and node borders/corners. */
const SELF_LOOP_EDGE_MARGIN = 6;
/** Corner arc factor for node vertices (`0` = sharp 90° rectangle corners). */
const NODE_ARC_FRACTION = 0;
/** Maximum number of lines a single node/tag title may split into. */
const MAX_TITLE_SPLIT_LINES = 5;

/**
 * Self-access icon viewBox size (world px) scaled sublinearly with font size so
 * large multi-line labels get a proportional (never oversized) circular arrow.
 */
function selfLoopIconSize(fontSize: number): number {
  return Math.max(14, Math.min(24, Math.round(14 + Math.max(0, fontSize - 12) * 0.65)));
}

/**
 * True when a sub-rectangle `[x0, x1] × [y0, y1]` stays at least `margin` world px
 * inside the node rectangle `(0, 0, w, h)` (and its corner arcs if `NODE_ARC_FRACTION > 0`).
 */
function rectClearsRoundedNode(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  w: number,
  h: number,
  margin: number,
): boolean {
  if (x0 < margin || y0 < margin || x1 > w - margin || y1 > h - margin) {
    return false;
  }
  const r = NODE_ARC_FRACTION * Math.min(w, h);
  if (r <= 0) return true;
  const safeR = Math.max(0, r - margin);
  const checkCorner = (cx: number, cy: number, px: number, py: number): boolean =>
    Math.hypot(px - cx, py - cy) <= safeR;
  if (x0 < r && y0 < r && !checkCorner(r, r, x0, y0)) return false;
  if (x1 > w - r && y0 < r && !checkCorner(w - r, r, x1, y0)) return false;
  if (x0 < r && y1 > h - r && !checkCorner(r, h - r, x0, y1)) return false;
  if (x1 > w - r && y1 > h - r && !checkCorner(w - r, h - r, x1, y1)) return false;
  return true;
}

/**
 * True when the visible ink of a `RotateCcw` icon box `[ix, ix+size] × [iy, iy+size]`
 * stays at least `margin` world px inside the rounded rectangle `(0, 0, w, h)`.
 * Lucide `RotateCcw` strokes span `[3..21]` inside its `24×24` viewBox.
 */
function clearsRoundedNodeBorder(
  ix: number,
  iy: number,
  size: number,
  w: number,
  h: number,
  margin: number,
): boolean {
  const inkInset = size * (2.5 / 24);
  return rectClearsRoundedNode(
    ix + inkInset,
    iy + inkInset,
    ix + size - inkInset,
    iy + size - inkInset,
    w,
    h,
    margin,
  );
}

/**
 * Tokenize a node or tag name into natural breakable segments, keeping trailing
 * punctuation (`-`, `_`, `/`, `.`, `:`) attached to the preceding segment (e.g.
 * `"tag:dads-infra-upstream"` -> `["tag:", "dads-", "infra-", "upstream"]`), plus
 * CamelCase boundaries inside long unbroken identifiers.
 */
function tokenizeNameForSplitting(label: string): string[] {
  const rawTokens: string[] = [];
  let cur = "";
  for (let i = 0; i < label.length; i++) {
    const ch = label[i];
    cur += ch;
    const isBreakDelim =
      ch === "-" || ch === "_" || ch === "/" || ch === "." || ch === ":" || ch === " ";
    if (isBreakDelim && i < label.length - 1) {
      rawTokens.push(cur);
      cur = "";
    }
  }
  if (cur) rawTokens.push(cur);

  // Sub-split long CamelCase segments (>10 chars with no punctuation) at aB transitions
  const tokens: string[] = [];
  for (const tok of rawTokens) {
    if (tok.length > 10 && /^[A-Za-z0-9]+$/.test(tok)) {
      let sub = "";
      for (let i = 0; i < tok.length; i++) {
        const c = tok[i];
        if (
          i > 0 &&
          c >= "A" &&
          c <= "Z" &&
          ((tok[i - 1] >= "a" && tok[i - 1] <= "z") ||
            (tok[i - 1] >= "0" && tok[i - 1] <= "9"))
        ) {
          tokens.push(sub);
          sub = c;
        } else {
          sub += c;
        }
      }
      if (sub) tokens.push(sub);
    } else {
      tokens.push(tok);
    }
  }
  return tokens;
}

interface TitlePartition {
  lines: string[];
  colonSplit: boolean;
}

function isCleanTitlePartition(lines: string[], totalTokens: number): boolean {
  if (lines.length <= 1) return true;
  for (const raw of lines) {
    const ln = raw.trim();
    if (!ln) return false;
    // Keep "tag:" attached to the first segment whenever other break points exist
    if (/^tag:$/i.test(ln) && totalTokens > 2) return false;
    const alnum = ln.replace(/[^A-Za-z0-9]/g, "");
    const hasLetter = /[A-Za-z]/.test(alnum);
    // Avoid 1–2 char orphan stubs ("9", "5", "3b", "my-") or short numeric-only lines ("12-", "9-")
    if (alnum.length < 3) return false;
    if (!hasLetter && alnum.length < 4) return false;
  }
  return true;
}

/**
 * Generate clean candidate multi-line partitions of `label` (up to `MAX_TITLE_SPLIT_LINES`).
 * Uses exact enumeration for `<= 9` tokens and $O(T^2 \cdot L)$ balanced width DP for `> 9` tokens.
 */
function generateTitlePartitions(
  label: string,
  measurer: ReturnType<typeof createBrowserTextMeasurer>,
): TitlePartition[] {
  const tokens = tokenizeNameForSplitting(label);
  if (tokens.length <= 1) {
    return [{ lines: [label], colonSplit: false }];
  }

  const n = tokens.length;
  const maxLines = Math.min(MAX_TITLE_SPLIT_LINES, n);

  if (n <= 9) {
    const out: TitlePartition[] = [];
    const acc: string[] = [];
    const dfs = (idx: number, colonSplit: boolean): void => {
      if (idx === n) {
        if (isCleanTitlePartition(acc, n)) {
          out.push({ lines: [...acc], colonSplit });
        }
        return;
      }
      if (acc.length >= maxLines) return;
      let built = "";
      for (let end = idx; end < n; end++) {
        built += tokens[end];
        if (acc.length + 1 === maxLines && end < n - 1) continue;
        const lineStr = built.trim();
        const brokeColon = end < n - 1 && tokens[end].endsWith(":");
        acc.push(lineStr);
        dfs(end + 1, colonSplit || brokeColon);
        acc.pop();
      }
    };
    dfs(0, false);
    if (out.length === 0) out.push({ lines: [label], colonSplit: false });
    return out;
  }

  // Painter's Partition DP for unusually long >9-token names (O(n^2 * maxLines))
  const segText: string[][] = Array.from({ length: n }, () => Array<string>(n).fill(""));
  const segWidth: number[][] = Array.from({ length: n }, () => Array<number>(n).fill(0));
  for (let i = 0; i < n; i++) {
    let s = "";
    for (let j = i; j < n; j++) {
      s += tokens[j];
      const trimmed = s.trim();
      segText[i][j] = trimmed;
      segWidth[i][j] = measurer.measureWidth(trimmed, 12, true);
    }
  }

  interface DpEntry {
    maxW: number;
    sumSq: number;
    lines: string[];
    colonSplit: boolean;
  }
  const dp: Array<Array<DpEntry | null>> = Array.from({ length: maxLines + 1 }, () =>
    Array<DpEntry | null>(n + 1).fill(null),
  );
  dp[0][0] = { maxW: 0, sumSq: 0, lines: [], colonSplit: false };

  for (let k = 1; k <= maxLines; k++) {
    for (let end = k; end <= n; end++) {
      let best: DpEntry | null = null;
      for (let start = k - 1; start < end; start++) {
        const prev = dp[k - 1][start];
        if (!prev) continue;
        const ln = segText[start][end - 1];
        if (k > 1 || end < n) {
          if (!isCleanTitlePartition([ln], n)) continue;
        }
        const w = segWidth[start][end - 1];
        const maxW = Math.max(prev.maxW, w);
        const sumSq = prev.sumSq + w * w;
        const brokeColon = end < n && tokens[end - 1].endsWith(":");
        if (
          !best ||
          maxW < best.maxW - 0.5 ||
          (Math.abs(maxW - best.maxW) <= 0.5 && sumSq < best.sumSq)
        ) {
          best = {
            maxW,
            sumSq,
            lines: [...prev.lines, ln],
            colonSplit: prev.colonSplit || brokeColon,
          };
        }
      }
      dp[k][end] = best;
    }
  }

  const out: TitlePartition[] = [{ lines: [label], colonSplit: false }];
  for (let k = 2; k <= maxLines; k++) {
    const entry = dp[k][n];
    if (entry && isCleanTitlePartition(entry.lines, n)) {
      out.push({ lines: entry.lines, colonSplit: entry.colonSplit });
    }
  }
  return out;
}

interface NodeLabelAndLoopLayout {
  lines: string[];
  fontSize: number;
  wrap: boolean;
  loopX: number;
  loopY: number;
  loopSize: number;
  spacingRight: number;
  spacingTop: number;
}

/**
 * Jointly choose the optimal line-splitting of `titleLabel` (breaking cleanly
 * after dashes/delimiters when doing so uses more of the rectangle's space),
 * the largest clean integer font size (`8–72 px`), and text-proximate self-loop
 * icon coordinates (in node-local world units).
 */
function computeNodeLabelAndLoop(
  titleLabel: string,
  sublabel: string | undefined,
  nodeW: number,
  nodeH: number,
  hasLoopIcon: boolean,
  measurer: ReturnType<typeof createBrowserTextMeasurer>,
): NodeLabelAndLoopLayout {
  const MIN_FONT = 11;
  const MAX_FONT = 13;
  const textMarginX =
    nodeW <= 140 ? 6 : Math.min(18, Math.round(6 + (nodeW - 140) * 0.08));
  const textMarginY =
    nodeH <= 60 ? 4 : Math.min(20, Math.round(4 + (nodeH - 60) * 0.09));
  const cornerMargin = Math.max(5, Math.min(12, Math.round(Math.min(nodeW, nodeH) * 0.06)));

  // 1.05 safety margin accounts for SVG bold (700) vs Canvas semibold (600)
  const safeWidthOf = (ln: string, fs: number): number =>
    measurer.measureWidth(ln, fs, true) * 1.05;
  const visualWidthOf = (ln: string, fs: number): number =>
    measurer.measureWidth(ln, fs, true) * 1.03;

  // Exact vertical glyph bounds matching maxGraph SvgCanvas2D.plainText
  const lineBoundsY = (
    lineCount: number,
    fs: number,
    centerY: number,
    idx: number,
  ): { top: number; bottom: number } => {
    const lh = Math.round(fs * LABEL_LINE_HEIGHT);
    const textHeight = fs + (lineCount - 1) * lh;
    const baseline = centerY + fs - 1 - textHeight * 0.5 + idx * lh;
    return {
      top: baseline - fs * 0.86,
      bottom: baseline + fs * 0.22,
    };
  };

  const linesFitBox = (
    lines: string[],
    safeWs: number[],
    fs: number,
    centerX: number,
    centerY: number,
  ): boolean => {
    for (let i = 0; i < lines.length; i++) {
      const w = safeWs[i];
      const x0 = centerX - w * 0.5;
      const x1 = centerX + w * 0.5;
      if (x0 < textMarginX || x1 > nodeW - textMarginX) return false;
      const { top: y0, bottom: y1 } = lineBoundsY(lines.length, fs, centerY, i);
      if (y0 < textMarginY || y1 > nodeH - textMarginY) return false;
      if (!rectClearsRoundedNode(x0, y0, x1, y1, nodeW, nodeH, cornerMargin)) return false;
    }
    return true;
  };

  type PlacementCandidate = Omit<NodeLabelAndLoopLayout, "lines" | "fontSize" | "wrap">;

  const evaluateLines = (
    lines: string[],
  ): { fontSize: number; wrap: boolean; placement: PlacementCandidate } => {
    if (!hasLoopIcon) {
      const fitsPlain = (fs: number): boolean => {
        const safeWs = lines.map((ln) => safeWidthOf(ln, fs));
        return linesFitBox(lines, safeWs, fs, nodeW * 0.5, nodeH * 0.5);
      };
      if (!fitsPlain(MIN_FONT)) {
        const sz = selfLoopIconSize(MIN_FONT);
        return {
          fontSize: MIN_FONT,
          wrap: true,
          placement: {
            loopX: nodeW - sz - SELF_LOOP_EDGE_MARGIN,
            loopY: SELF_LOOP_EDGE_MARGIN,
            loopSize: sz,
            spacingRight: 0,
            spacingTop: 0,
          },
        };
      }
      let lo = MIN_FONT;
      let hi = MAX_FONT;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (fitsPlain(mid)) lo = mid;
        else hi = mid - 1;
      }
      const sz = selfLoopIconSize(lo);
      return {
        fontSize: lo,
        wrap: false,
        placement: {
          loopX: nodeW - sz - SELF_LOOP_EDGE_MARGIN,
          loopY: SELF_LOOP_EDGE_MARGIN,
          loopSize: sz,
          spacingRight: 0,
          spacingTop: 0,
        },
      };
    }

    const tryBeside = (fs: number): PlacementCandidate | null => {
      const safeWs = lines.map((ln) => safeWidthOf(ln, fs));
      const titleVisW = visualWidthOf(lines[0] ?? "", fs);
      const loopSize = selfLoopIconSize(fs);
      const inkInset = loopSize * (2.5 / 24);

      const centeredLoopX = nodeW * 0.5 + titleVisW * 0.5 + SELF_LOOP_INLINE_GAP;
      const inlineRightMargin = Math.max(10, Math.round(nodeW * 0.09));
      const maxLoopX = nodeW - inlineRightMargin - (loopSize - inkInset);
      const neededShift = Math.max(0, centeredLoopX - maxLoopX);
      const maxShift = (loopSize + SELF_LOOP_INLINE_GAP) * 0.5;
      if (neededShift > maxShift + 0.5) return null;
      const spacingRight = Math.round(Math.min(maxShift, neededShift) * 2);
      const actualShift = spacingRight * 0.5;
      const textCenterX = nodeW * 0.5 - actualShift;

      if (!linesFitBox(lines, safeWs, fs, textCenterX, nodeH * 0.5)) return null;

      const loopX = textCenterX + titleVisW * 0.5 + SELF_LOOP_INLINE_GAP;
      const line0Y = lineBoundsY(lines.length, fs, nodeH * 0.5, 0);
      const titleCenterY = (line0Y.top + line0Y.bottom) * 0.5;
      const loopY = Math.max(
        SELF_LOOP_EDGE_MARGIN - inkInset,
        Math.min(nodeH - loopSize - SELF_LOOP_EDGE_MARGIN + inkInset, titleCenterY - loopSize * 0.5),
      );
      if (!clearsRoundedNodeBorder(loopX, loopY, loopSize, nodeW, nodeH, SELF_LOOP_EDGE_MARGIN)) {
        return null;
      }
      // Also ensure the icon never overlaps line 1 if line 1 is wider than line 0
      if (lines.length > 1) {
        const line1Y = lineBoundsY(lines.length, fs, nodeH * 0.5, 1);
        const line1Right = textCenterX + visualWidthOf(lines[1], fs) * 0.5;
        if (loopY + loopSize - inkInset > line1Y.top - 2 && loopX + inkInset < line1Right + 3) {
          return null;
        }
      }
      return { loopX, loopY, loopSize, spacingRight, spacingTop: 0 };
    };

    const tryAbove = (fs: number): PlacementCandidate | null => {
      const safeWs = lines.map((ln) => safeWidthOf(ln, fs));
      const visWs = lines.map((ln) => visualWidthOf(ln, fs));
      const loopSize = selfLoopIconSize(fs);
      const inkInset = loopSize * (2.5 / 24);
      const minTopInk = Math.max(SELF_LOOP_EDGE_MARGIN + 2, textMarginY);

      const unshiftedTop = lineBoundsY(lines.length, fs, nodeH * 0.5, 0).top;
      const unshiftedLoopY = unshiftedTop - loopSize - SELF_LOOP_ABOVE_GAP;
      const neededDown = Math.max(0, minTopInk - (unshiftedLoopY + inkInset));
      const maxDown = (loopSize + SELF_LOOP_ABOVE_GAP) * 0.5;
      if (neededDown > maxDown + 0.5) return null;
      const spacingTop = Math.round(Math.min(maxDown, neededDown) * 2);
      const actualDown = spacingTop * 0.5;
      const textCenterY = nodeH * 0.5 + actualDown;

      if (!linesFitBox(lines, safeWs, fs, nodeW * 0.5, textCenterY)) return null;

      const textTop = lineBoundsY(lines.length, fs, textCenterY, 0).top;
      const loopY = textTop - loopSize - SELF_LOOP_ABOVE_GAP;

      const wallInsetX = Math.max(12, Math.round(nodeW * 0.11));
      const maxLoopX = nodeW - wallInsetX - (loopSize - inkInset);
      const minLoopX = Math.max(SELF_LOOP_EDGE_MARGIN, (nodeW - loopSize) * 0.5);
      const line0Right = nodeW * 0.5 + (visWs[0] ?? 0) * 0.5;
      const maxBlockRight = nodeW * 0.5 + Math.max(...visWs, 0) * 0.5;
      const anchorRight = Math.min(maxBlockRight, line0Right + loopSize * 0.5);
      const loopX = Math.max(minLoopX, Math.min(maxLoopX, anchorRight - (loopSize - inkInset)));

      if (!clearsRoundedNodeBorder(loopX, loopY, loopSize, nodeW, nodeH, SELF_LOOP_EDGE_MARGIN)) {
        return null;
      }
      return { loopX, loopY, loopSize, spacingRight: 0, spacingTop };
    };

    const maxFontFor = (
      fn: (fs: number) => PlacementCandidate | null,
    ): { fs: number; placement: PlacementCandidate } | null => {
      const minP = fn(MIN_FONT);
      if (!minP) return null;
      let lo = MIN_FONT;
      let hi = MAX_FONT;
      let best = minP;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        const p = fn(mid);
        if (p) {
          lo = mid;
          best = p;
        } else {
          hi = mid - 1;
        }
      }
      return { fs: lo, placement: best };
    };

    const besideBest = maxFontFor(tryBeside);
    const aboveBest = maxFontFor(tryAbove);

    // Prefer inline `beside` placement (tucked directly beside the first line,
    // maximally close to text and away from box corners) whenever `beside`
    // already achieves a comfortable font size; switch to `above` only when
    // vertical stacking unlocks a substantially larger font.
    const besideBonus = besideBest && besideBest.fs >= 16 ? 5 : 1;
    if (aboveBest && (!besideBest || aboveBest.fs > besideBest.fs + besideBonus)) {
      return { fontSize: aboveBest.fs, wrap: false, placement: aboveBest.placement };
    }
    if (besideBest) {
      return { fontSize: besideBest.fs, wrap: false, placement: besideBest.placement };
    }

    const fallbackSize = selfLoopIconSize(MIN_FONT);
    return {
      fontSize: MIN_FONT,
      wrap: true,
      placement: {
        loopX: Math.max(SELF_LOOP_EDGE_MARGIN, nodeW - fallbackSize - SELF_LOOP_EDGE_MARGIN),
        loopY: SELF_LOOP_EDGE_MARGIN,
        loopSize: fallbackSize,
        spacingRight: Math.round(fallbackSize + SELF_LOOP_INLINE_GAP),
        spacingTop: 0,
      },
    };
  };

  const partitions = generateTitlePartitions(titleLabel, measurer);
  let bestChoice: { score: number; result: NodeLabelAndLoopLayout } | null = null;

  for (const part of partitions) {
    const candidateLines = sublabel ? [...part.lines, sublabel] : part.lines;
    const evalRes = evaluateLines(candidateLines);
    const titleWs12 = part.lines.map((ln) => measurer.measureWidth(ln, 12, true));
    const maxW12 = Math.max(...titleWs12, 1);
    const minW12 = Math.min(...titleWs12, maxW12);
    // Prefer unbroken single-line hostnames unless wrapping yields a clear readability gain
    const lineBreakCost = (part.lines.length - 1) * 1.6;
    const colonCost = part.colonSplit ? 1.5 : 0;
    const balanceCost = (maxW12 - minW12) * 0.01 + maxW12 * 0.002;
    const score = evalRes.fontSize - lineBreakCost - colonCost - balanceCost;

    if (!bestChoice || score > bestChoice.score) {
      bestChoice = {
        score,
        result: {
          lines: candidateLines,
          fontSize: evalRes.fontSize,
          wrap: evalRes.wrap,
          ...evalRes.placement,
        },
      };
    }
  }

  return bestChoice!.result;
}

/**
 * Register the in-box self-loop shape once: draws the exact Lucide `RotateCcw`
 * circular arrow (same icon as the Redraft button). `paintBackground` receives
 * `(x, y, w, h)` in unscaled world units (`SvgCanvas2D` applies view zoom
 * internally), so `selfLoopX/Y/Size` are applied directly in world units.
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
      selfLoopDashed?: string | boolean;
      selfLoopX?: number | string;
      selfLoopY?: number | string;
      selfLoopSize?: number | string;
    };
    const color = st.selfLoopColor ?? "#3b82f6";
    const parsedSize = Number(st.selfLoopSize);
    const iconSize =
      Number.isFinite(parsedSize) && parsedSize > 0 ? parsedSize : h >= 80 ? 17 : 15;
    const parsedX = Number(st.selfLoopX);
    const parsedY = Number(st.selfLoopY);
    const ox = Number.isFinite(parsedX) ? x + parsedX : x + w - iconSize - 8;
    const oy = Number.isFinite(parsedY) ? y + parsedY : y + 8;
    const s = iconSize / 24;
    const px = (vx: number) => ox + vx * s;
    const py = (vy: number) => oy + vy * s;

    c.save();
    c.setStrokeColor(color);
    c.setFillColor("none");
    c.setStrokeWidth(Math.max(1.55, 2.15 * s));
    c.setLineCap("round");
    c.setLineJoin("round");
    c.setDashed(st.selfLoopDashed === true || st.selfLoopDashed === "1" || st.selfLoopDashed === "true");

    // Path 1: M 3 12 a 9 9 0 1 0 9 -9 a 9.74 9.74 0 0 0 -6.74 2.74 L 3 8
    c.begin();
    c.moveTo(px(3), py(12));
    c.arcTo(9 * s, 9 * s, 0, true, false, px(12), py(3));
    c.arcTo(9.74 * s, 9.74 * s, 0, false, false, px(5.26), py(5.74));
    c.lineTo(px(3), py(8));
    c.stroke();

    // Path 2 (arrowhead): M 3 3 v 5 h 5
    c.setDashed(false);
    c.begin();
    c.moveTo(px(3), py(3));
    c.lineTo(px(3), py(8));
    c.lineTo(px(8), py(8));
    c.stroke();
    c.restore();
  }
}
ShapeRegistry.add("selfLoopRectangle", SelfLoopRectangleShape as never);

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

function nodeFill(): string {
  return "#f1f5f9";
}

function nodeStroke(): string {
  return "#64748b";
}

function waypointKey(viewKind: ViewKind): string {
  return `tailscale-viz:edge-waypoints:${viewKind}`;
}

function legacyV2WaypointKey(viewKind: ViewKind): string {
  return `tailscale-viz:edge-waypoints:v2:${viewKind}`;
}

function loadViewWaypoints(viewKind: ViewKind): Record<string, EdgeWaypoint[]> {
  try {
    let raw = localStorage.getItem(waypointKey(viewKind));
    if (raw === null) {
      const legacyRaw = localStorage.getItem(legacyV2WaypointKey(viewKind));
      if (legacyRaw !== null) {
        raw = legacyRaw;
        try {
          localStorage.setItem(waypointKey(viewKind), legacyRaw);
          localStorage.removeItem(legacyV2WaypointKey(viewKind));
        } catch {
          // Non-fatal
        }
      }
    }
    if (!raw) return {};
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
  } catch {
    return {};
  }
}

function saveViewWaypoints(
  viewKind: ViewKind,
  map: Record<string, EdgeWaypoint[]>,
): void {
  try {
    localStorage.setItem(waypointKey(viewKind), JSON.stringify(map));
  } catch {
    // Non-fatal
  }
}

function clearViewWaypoints(viewKind: ViewKind): void {
  try {
    localStorage.removeItem(waypointKey(viewKind));
    localStorage.removeItem(legacyV2WaypointKey(viewKind));
  } catch {
    // Non-fatal
  }
}

function stableNodeIdFor(device: Device): string {
  return device.tailscaleId || `dev-${device.id}`;
}

interface CachedResolvedCrossing {
  hEdgeId: string;
  vEdgeId: string;
  hColor: string;
  hStrokeWidth: number;
  vStrokeWidth: number;
  hDashed: boolean;
  hDashPattern: string | undefined;
  worldX: number;
  worldY: number;
  minDxWorld: number;
  minDyWorld: number;
  nodeIds: [string, string, string, string];
  specKeys: string[];
}

function resolveCrossingsForScene(res: LayoutResult): CachedResolvedCrossing[] {
  if (res.validation.crossings.length === 0) return [];
  const edgeById = new Map(res.edges.map((e) => [e.id, e]));

  const isHorizontalAt = (edge: (typeof res.edges)[number], pt: Point2D): boolean => {
    const pts = [edge.sourcePort.point, ...edge.waypoints, edge.targetPort.point];
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1];
      const b = pts[i];
      if (Math.abs(a.y - b.y) <= 0.6 && Math.abs((a.y + b.y) * 0.5 - pt.y) <= 1.2) {
        const lo = Math.min(a.x, b.x);
        const hi = Math.max(a.x, b.x);
        if (pt.x >= lo - 0.5 && pt.x <= hi + 0.5) return true;
      }
    }
    return false;
  };

  interface RawCross {
    e1: (typeof res.edges)[number];
    e2: (typeof res.edges)[number];
    hEdge: (typeof res.edges)[number];
    vEdge: (typeof res.edges)[number];
    pt: Point2D;
  }
  const raw: RawCross[] = [];
  const hCrossXs = new Map<string, number[]>();
  const vCrossYs = new Map<string, number[]>();

  for (const x of res.validation.crossings) {
    const e1 = edgeById.get(x.edgeIds[0]);
    const e2 = edgeById.get(x.edgeIds[1]);
    if (!e1 || !e2) continue;
    const hEdge = isHorizontalAt(e1, x.point) ? e1 : isHorizontalAt(e2, x.point) ? e2 : null;
    if (!hEdge) continue;
    const vEdge = hEdge === e1 ? e2 : e1;
    raw.push({ e1, e2, hEdge, vEdge, pt: x.point });
    let xs = hCrossXs.get(hEdge.id);
    if (!xs) {
      xs = [];
      hCrossXs.set(hEdge.id, xs);
    }
    xs.push(x.point.x);
    let ys = vCrossYs.get(vEdge.id);
    if (!ys) {
      ys = [];
      vCrossYs.set(vEdge.id, ys);
    }
    ys.push(x.point.y);
  }

  for (const xs of hCrossXs.values()) xs.sort((a, b) => a - b);
  for (const ys of vCrossYs.values()) ys.sort((a, b) => a - b);

  const nearestSpacing = (sorted: number[], val: number): number => {
    let best = Infinity;
    for (const v of sorted) {
      const d = Math.abs(v - val);
      if (d > 0.5 && d < best) best = d;
    }
    return best;
  };

  return raw.map(({ e1, e2, hEdge, vEdge, pt }) => {
    const specKeys = [
      ...(e1.bundleSpecKeys ?? [e1.specKey ?? e1.kind]),
      ...(e2.bundleSpecKeys ?? [e2.specKey ?? e2.kind]),
    ];
    return {
      hEdgeId: hEdge.id,
      vEdgeId: vEdge.id,
      hColor: hEdge.color,
      hStrokeWidth: hEdge.strokeWidth,
      vStrokeWidth: vEdge.strokeWidth,
      hDashed: Boolean(hEdge.dashed && hEdge.dashPattern),
      hDashPattern: hEdge.dashPattern,
      worldX: pt.x,
      worldY: pt.y,
      minDxWorld: nearestSpacing(hCrossXs.get(hEdge.id) ?? [], pt.x),
      minDyWorld: nearestSpacing(vCrossYs.get(vEdge.id) ?? [], pt.y),
      nodeIds: [e1.sourceId, e1.targetId, e2.sourceId, e2.targetId],
      specKeys,
    };
  });
}

interface HaloRenderFilter {
  excludeNodeIds?: Set<string> | null;
  activeEdgeIds?: Set<string> | null;
  activeLegendSpec?: string | null;
  hidden?: boolean;
}

/**
 * Render crossing overpass cutouts and horizontal bridges using compound SVG
 * `<path>` batches (cutting ~2,800 DOM elements down to ~10–60 elements) while
 * preserving exact pitch-adaptive sizing, solid/dashed parity, hover/legend
 * dimming, and live node-drag hiding.
 */
function renderBatchedCrossingHalos(
  container: HTMLElement,
  graph: Graph,
  crossings: CachedResolvedCrossing[],
  canvasBg: string,
  showGaps: boolean,
  isOrthoScene: boolean,
  filter: HaloRenderFilter = {},
): void {
  const svgRoot = container.querySelector("svg");
  if (!svgRoot) return;
  let haloLayer = svgRoot.querySelector<SVGGElement>('g[data-layout-kind="crossing-halos"]');

  if (filter.hidden || !showGaps || !isOrthoScene || crossings.length === 0) {
    if (haloLayer) haloLayer.remove();
    return;
  }

  const view = graph.getView();
  const scale = view.scale || 1;
  const tr = (view.translate as unknown as { x: number; y: number }) ?? { x: 0, y: 0 };
  const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
  const svgOriginX = svgRoot.getBoundingClientRect().left;
  // Match maxGraph SvgCanvas2D.format() & getCurrentStrokeWidth() (>= 1px clamp)
  // so horizontal bridge strokes match the original wire thickness at every zoom.
  const formatSvg = (v: number): number => Number.parseFloat(v.toFixed(2));
  const maxGraphStrokeWidth = (worldSw: number): number =>
    Math.max(1, Math.max(0.01, formatSvg(worldSw * scale)));
  // Snap cutout X boundaries to exact physical device pixels so `under` (bg)
  // and `over` (colored bridge) never conflate/anti-alias black seams into
  // the horizontal wire on 1x, Retina 2x, or zoomed displays.
  const snapDevFloor = (svgX: number): number =>
    Math.floor((svgOriginX + svgX) * dpr) / dpr - svgOriginX;
  const snapDevCeil = (svgX: number): number =>
    Math.ceil((svgOriginX + svgX) * dpr) / dpr - svgOriginX;

  const SVG_NS = "http://www.w3.org/2000/svg";
  if (!haloLayer) {
    const firstNodeEl = svgRoot.querySelector('g[data-layout-kind="node"]');
    const drawLayer = firstNodeEl?.parentNode ?? svgRoot.querySelector("g");
    if (!drawLayer) return;
    haloLayer = document.createElementNS(SVG_NS, "g");
    haloLayer.setAttribute("data-layout-kind", "crossing-halos");
    haloLayer.setAttribute("pointer-events", "none");

    const edgeEls = svgRoot.querySelectorAll('g[data-layout-kind="edge"]');
    const lastEdgeEl = edgeEls.length > 0 ? edgeEls[edgeEls.length - 1] : null;
    if (lastEdgeEl && lastEdgeEl.parentNode === drawLayer) {
      drawLayer.insertBefore(haloLayer, lastEdgeEl.nextSibling);
    } else if (firstNodeEl && firstNodeEl.parentNode === drawLayer) {
      drawLayer.insertBefore(haloLayer, firstNodeEl);
    } else {
      drawLayer.appendChild(haloLayer);
    }
  }

  haloLayer.setAttribute("data-halo-tx", String(tr.x));
  haloLayer.setAttribute("data-halo-ty", String(tr.y));
  haloLayer.setAttribute("data-halo-scale", String(scale));
  haloLayer.setAttribute("transform", "translate(0.5,0.5)");

  const baseBreakGap = Math.max(1.5, 2.2 * scale);
  const { excludeNodeIds, activeEdgeIds, activeLegendSpec } = filter;
  const hasHighlight = Boolean(activeLegendSpec || (activeEdgeIds && activeEdgeIds.size > 0));

  interface CrossingSpan {
    x0: number;
    x1: number;
    sy: number;
    underHalfH: number;
    hSw: number;
    hColor: string;
    hDashed: boolean;
    hDashPattern: string | undefined;
  }

  const activeSpansByRow = new Map<string, CrossingSpan[]>();
  const dimmedSpansByRow = hasHighlight ? new Map<string, CrossingSpan[]>() : null;

  for (let i = 0; i < crossings.length; i++) {
    const c = crossings[i];
    if (
      excludeNodeIds &&
      (excludeNodeIds.has(c.nodeIds[0]) ||
        excludeNodeIds.has(c.nodeIds[1]) ||
        excludeNodeIds.has(c.nodeIds[2]) ||
        excludeNodeIds.has(c.nodeIds[3]))
    ) {
      continue;
    }

    const sx = (c.worldX + tr.x) * scale;
    const sy = formatSvg((c.worldY + tr.y) * scale);
    const hSw = maxGraphStrokeWidth(c.hStrokeWidth);
    const vSw = maxGraphStrokeWidth(c.vStrokeWidth);
    const minDxCss = c.minDxWorld * scale;
    const minDyCss = c.minDyWorld * scale;

    const pitchBreakLimit = Number.isFinite(minDyCss)
      ? Math.max(0.75, minDyCss * 0.30 - hSw * 0.5)
      : baseBreakGap;
    const breakGap = Math.min(baseBreakGap, pitchBreakLimit);
    const underHalfH = hSw * 0.5 + breakGap;

    const rawHalfCutW = vSw * 0.5 + 1;
    const pitchCutLimit = Number.isFinite(minDxCss)
      ? Math.max(vSw * 0.5 + 0.25, minDxCss * 0.36)
      : rawHalfCutW;
    const halfCutW = Math.min(rawHalfCutW, pitchCutLimit);
    const cutX0 = snapDevFloor(sx + 0.5 - halfCutW);
    const cutX1 = snapDevCeil(sx + 0.5 + halfCutW);

    let targetMap = activeSpansByRow;
    if (dimmedSpansByRow) {
      const isHighlighted = activeLegendSpec
        ? c.specKeys.includes(activeLegendSpec)
        : Boolean(activeEdgeIds?.has(c.hEdgeId));
      if (!isHighlighted) targetMap = dimmedSpansByRow;
    }

    const rowKey = `${c.hEdgeId}\0${sy.toFixed(2)}`;
    let row = targetMap.get(rowKey);
    if (!row) {
      row = [];
      targetMap.set(rowKey, row);
    }
    row.push({
      x0: cutX0,
      x1: Math.max(cutX0 + 1 / dpr, cutX1),
      sy,
      underHalfH,
      hSw,
      hColor: c.hColor,
      hDashed: c.hDashed,
      hDashPattern: c.hDashPattern,
    });
  }

  const emitBucket = (
    rowsMap: Map<string, CrossingSpan[]>,
    opacity: string | null,
  ): SVGGElement | null => {
    if (rowsMap.size === 0) return null;

    const underParts: string[] = [];
    const solidByStyle = new Map<string, { color: string; sw: string; parts: string[] }>();
    const dashedByStyle = new Map<
      string,
      { color: string; sw: string; dash: string; lines: Array<[number, number, number]> }
    >();

    for (const row of rowsMap.values()) {
      // Merge touching/overlapping device-pixel spans on the same horizontal wire
      // so stroked bridges never double-blend anti-aliased top/bottom rows.
      if (row.length > 1) row.sort((a, b) => a.x0 - b.x0);
      const merged: CrossingSpan[] = [];
      for (let k = 0; k < row.length; k++) {
        const cur = row[k];
        const prev = merged.length > 0 ? merged[merged.length - 1] : null;
        if (prev && cur.x0 <= prev.x1 + 1e-4) {
          prev.x1 = Math.max(prev.x1, cur.x1);
          prev.underHalfH = Math.max(prev.underHalfH, cur.underHalfH);
        } else {
          merged.push({ ...cur });
        }
      }

      for (let k = 0; k < merged.length; k++) {
        const span = merged[k];
        const localX0 = span.x0 - 0.5;
        const localX1 = span.x1 - 0.5;
        const localW = localX1 - localX0;

        const lxStr = localX0.toFixed(3);
        const lx1Str = localX1.toFixed(3);
        const lwStr = localW.toFixed(3);
        const uyStr = (span.sy - span.underHalfH).toFixed(2);
        const uhStr = (span.underHalfH * 2).toFixed(2);
        underParts.push(`M${lxStr} ${uyStr}h${lwStr}v${uhStr}h-${lwStr}Z`);

        const swStr = String(span.hSw);
        if (span.hDashed && span.hDashPattern) {
          const dashStr = span.hDashPattern
            .split(" ")
            .map((v) => formatSvg(Number(v) * scale).toString())
            .join(" ");
          const key = `${span.hColor}\0${swStr}\0${dashStr}`;
          let grp = dashedByStyle.get(key);
          if (!grp) {
            grp = { color: span.hColor, sw: swStr, dash: dashStr, lines: [] };
            dashedByStyle.set(key, grp);
          }
          grp.lines.push([localX0, localX1, span.sy]);
        } else {
          // Paint solid overpass bridges with stroked horizontal segments matching
          // maxGraph's exact stroke rasterizer (same stroke-width and y) so wire
          // thickness stays completely uniform across every crossing.
          const key = `${span.hColor}\0${swStr}`;
          let grp = solidByStyle.get(key);
          if (!grp) {
            grp = { color: span.hColor, sw: swStr, parts: [] };
            solidByStyle.set(key, grp);
          }
          grp.parts.push(`M${lxStr} ${span.sy}L${lx1Str} ${span.sy}`);
        }
      }
    }

    if (underParts.length === 0) return null;
    const g = document.createElementNS(SVG_NS, "g");
    if (opacity !== null) g.setAttribute("opacity", opacity);

    const underPath = document.createElementNS(SVG_NS, "path");
    underPath.setAttribute("d", underParts.join(""));
    underPath.setAttribute("fill", canvasBg);
    underPath.setAttribute("stroke", "none");
    g.appendChild(underPath);

    for (const grp of solidByStyle.values()) {
      const overPath = document.createElementNS(SVG_NS, "path");
      overPath.setAttribute("d", grp.parts.join(""));
      overPath.setAttribute("fill", "none");
      overPath.setAttribute("stroke", grp.color);
      overPath.setAttribute("stroke-width", grp.sw);
      overPath.setAttribute("stroke-linecap", "butt");
      g.appendChild(overPath);
    }

    for (const grp of dashedByStyle.values()) {
      const dg = document.createElementNS(SVG_NS, "g");
      dg.setAttribute("stroke", grp.color);
      dg.setAttribute("stroke-width", grp.sw);
      dg.setAttribute("stroke-linecap", "butt");
      dg.setAttribute("stroke-dasharray", grp.dash);
      dg.setAttribute("fill", "none");
      for (let k = 0; k < grp.lines.length; k++) {
        const [x1, x2, y] = grp.lines[k];
        const line = document.createElementNS(SVG_NS, "line");
        line.setAttribute("x1", x1.toFixed(3));
        line.setAttribute("y1", String(y));
        line.setAttribute("x2", x2.toFixed(3));
        line.setAttribute("y2", String(y));
        dg.appendChild(line);
      }
      g.appendChild(dg);
    }

    return g;
  };

  const frag = document.createDocumentFragment();
  // Paint dimmed crossings first so highlighted bridges always sit cleanly on top
  if (dimmedSpansByRow) {
    const dimG = emitBucket(dimmedSpansByRow, "0.08");
    if (dimG) frag.appendChild(dimG);
    const activeOpacity = activeLegendSpec ? "0.85" : "1";
    const actG = emitBucket(activeSpansByRow, activeOpacity);
    if (actG) frag.appendChild(actG);
  } else {
    const normG = emitBucket(activeSpansByRow, null);
    if (normG) frag.appendChild(normG);
  }

  haloLayer.replaceChildren(frag);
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

  // Imperative hover/highlight state & pre-indexed SVG lookup maps (zero React re-renders on hover)
  const hoveredCellIdRef = useRef<string | null>(null);
  const hoveredLegendSpecRef = useRef<string | null>(null);
  const pinnedLegendSpecRef = useRef<string | null>(null);
  pinnedLegendSpecRef.current = pinnedLegendSpec;
  const nodeElByIdRef = useRef<Map<string, SVGElement>>(new Map());
  const edgeElByIdRef = useRef<Map<string, SVGElement>>(new Map());
  const incidentEdgesByNodeRef = useRef<Map<string, string[]>>(new Map());
  const edgeEndpointsByIdRef = useRef<Map<string, [string, string]>>(new Map());
  const edgesBySpecRef = useRef<Map<string, string[]>>(new Map());
  const highlightedElsRef = useRef<Set<SVGElement>>(new Set());

  // Cached crossing geometry & canvas background for sub-millisecond halo updates
  const cachedCrossingsSceneRef = useRef<LayoutResult | null>(null);
  const cachedCrossingsRef = useRef<CachedResolvedCrossing[]>([]);
  const canvasBgRef = useRef<string>("#020817");
  const dragHaloFilterRef = useRef<{ excludeNodeIds?: Set<string> | null; hidden?: boolean }>({});

  // Pre-routed orthogonal scene from worker/cache + monotonic worker request ID + zoom preview flush hook
  const preRoutedOrthoRef = useRef<LayoutResult | null>(null);
  const solveSeqRef = useRef<number>(0);
  const flushPreviewTransformRef = useRef<(() => void) | null>(null);

  // Bounded Undo/Redo stacks covering node drags, manual edge waypoints, Redraft, and .drawio imports
  interface HistorySnapshot {
    result: LayoutResult;
    anchors: Map<string, StoredAnchorEntry>;
    waypoints: Record<string, EdgeWaypoint[]>;
    label: string;
  }
  const undoStackRef = useRef<HistorySnapshot[]>([]);
  const redoStackRef = useRef<HistorySnapshot[]>([]);
  const [undoCount, setUndoCount] = useState(0);
  const [redoCount, setRedoCount] = useState(0);

  const captureSnapshot = useCallback(
    (result: LayoutResult | null, label: string): HistorySnapshot | null => {
      if (!result) return null;
      const anchors = new Map<string, StoredAnchorEntry>();
      for (const [k, v] of loadPersistedAnchors(viewKind).anchors) {
        anchors.set(k, { ...v });
      }
      const rawWps = loadViewWaypoints(viewKind);
      const waypoints: Record<string, EdgeWaypoint[]> = {};
      for (const [k, pts] of Object.entries(rawWps)) {
        waypoints[k] = pts.map((p) => ({ x: p.x, y: p.y }));
      }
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
  const deviceByNumericId = useMemo(
    () => new Map(devices.map((d) => [d.id, d])),
    [devices],
  );
  const deviceByStableId = useMemo(
    () => new Map(devices.map((d) => [stableNodeIdFor(d), d])),
    [devices],
  );
  const deviceMapRef = useRef(deviceByNumericId);
  deviceMapRef.current = deviceByNumericId;

  // Migrate removed legacy layout-mode settings once on mount (§1)
  useEffect(() => {
    migrateLegacyLayoutSettings();
  }, []);

  // Wait for document.fonts.ready before measuring node labels (§2)
  useEffect(() => {
    let alive = true;
    if (typeof document !== "undefined" && document.fonts?.ready) {
      document.fonts.ready.then(() => {
        if (alive) setFontsReady(true);
      });
    } else {
      setFontsReady(true);
    }
    return () => {
      alive = false;
    };
  }, []);

  // Build normalized Stage A LayoutInputGraph from React props + D9 persisted anchors,
  // assigning distinct colors, dash patterns, labels, and tooltips per permitted
  // protocol/port spec (and producing the active legend entries for this view).
  const { inputGraph, aclLegend } = useMemo<{
    inputGraph: LayoutInputGraph;
    aclLegend: AclSpecVisual[];
  }>(() => {
    const loaded = loadPersistedAnchors(viewKind);
    if (loaded.warning && loaded.degraded) {
      setStorageWarning(loaded.warning);
    }

    // Deduplicate identical (from, to, proto|ports) grants so each distinct
    // protocol/port permission renders as one clear colored directed line
    // while preserving all contributing rule references in its tooltip.
    interface GroupedAclEdge {
      fromTailscaleId: string;
      toTailscaleId: string;
      specKey: string;
      vias: string[];
      details: string[];
    }
    const groupedAclMap = new Map<string, GroupedAclEdge>();
    for (const l of aclLinks) {
      if (!deviceByStableId.has(l.fromTailscaleId) || !deviceByStableId.has(l.toTailscaleId)) {
        continue;
      }
      if (l.fromTailscaleId === l.toTailscaleId) continue;
      const sk = aclSpecKey(l.proto, l.ports);
      const gk = `${l.fromTailscaleId}\0${l.toTailscaleId}\0${sk}`;
      const existing = groupedAclMap.get(gk);
      if (existing) {
        if (l.via && !existing.vias.includes(l.via)) existing.vias.push(l.via);
        if (l.detail && !existing.details.includes(l.detail)) existing.details.push(l.detail);
      } else {
        groupedAclMap.set(gk, {
          fromTailscaleId: l.fromTailscaleId,
          toTailscaleId: l.toTailscaleId,
          specKey: sk,
          vias: l.via ? [l.via] : [],
          details: l.detail ? [l.detail] : [],
        });
      }
    }
    const groupedAclEdges = [...groupedAclMap.values()];

    // Collect every distinct spec key present in this view (pair edges + self-loops)
    const specKeysForPalette: string[] = groupedAclEdges.map((g) => g.specKey);
    if (nodeLoops) {
      for (const loops of nodeLoops.values()) {
        for (const lp of loops) {
          if (lp.specKey) specKeysForPalette.push(lp.specKey);
        }
      }
    }
    const specVisuals = buildAclSpecVisuals(specKeysForPalette, globalSpecKeys);

    const inputNodes: LayoutInputNode[] = devices.map((d) => {
      const sid = stableNodeIdFor(d);
      const anchor = loaded.anchors.get(sid);
      const loop = nodeLoops?.get(d.id)?.[0];
      const loopVisual = loop?.specKey ? specVisuals.byKey.get(loop.specKey) : undefined;
      return {
        id: sid,
        numericId: d.id,
        label: shortDeviceName(d.name),
        sublabel: d.ipAddress,
        status: "connected",
        isCoordinator: false,
        selfLoopBadge: loop
          ? {
              color: loopVisual ? loopVisual.color : UNRESTRICTED_ACL_COLOR,
              dashed: loopVisual?.dashed ?? false,
              title: loop.title ?? undefined,
            }
          : null,
        persistedAnchor: anchor ? { x: anchor.x, y: anchor.y } : null,
      };
    });

    const labelByStableId = new Map(
      devices.map((d) => [stableNodeIdFor(d), shortDeviceName(d.name)]),
    );
    const inputEdges: LayoutInputEdge[] = [];
    const usedIds = new Set<string>();

    // Pure ACL-policy visualization: render only policy-permitted edges
    // (no synthetic online/active mesh-session edges).
    void connections;

    const slug = (s: string) =>
      s
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "") || "rule";

    if (groupingMode === "bundled") {
      // Collapse all rules between the same (source -> target) pair into one
      // directed summary edge while preserving all rule specs for tooltips and
      // legend hover/pin highlighting.
      const pairRuleMap = new Map<string, GroupedAclEdge[]>();
      for (const g of groupedAclEdges) {
        const pk = `${g.fromTailscaleId}\0${g.toTailscaleId}`;
        let list = pairRuleMap.get(pk);
        if (!list) {
          list = [];
          pairRuleMap.set(pk, list);
        }
        list.push(g);
      }

      for (const [, list] of pairRuleMap) {
        // Order rules deterministically (All traffic first, then SSH, then ports/protocols)
        const ordered = [...list].sort((a, b) => {
          const va = specVisuals.byKey.get(a.specKey);
          const vb = specVisuals.byKey.get(b.specKey);
          const catRank = (c?: string) => (c === "all" ? 0 : c === "ssh" ? 1 : c === "ports" ? 2 : 3);
          return catRank(va?.category) - catRank(vb?.category) || a.specKey.localeCompare(b.specKey);
        });
        const first = ordered[0];
        const sName = labelByStableId.get(first.fromTailscaleId) ?? first.fromTailscaleId;
        const tName = labelByStableId.get(first.toTailscaleId) ?? first.toTailscaleId;

        if (ordered.length === 1) {
          const visual = specVisuals.byKey.get(first.specKey);
          const base = `acl-${first.fromTailscaleId}-${first.toTailscaleId}-${slug(first.specKey)}`;
          let id = base;
          for (let n = 2; usedIds.has(id); n++) id = `${base}-${n}`;
          usedIds.add(id);
          const label = visual?.label ?? first.specKey;
          const detailPart = first.details.length > 0 ? ` (${first.details.join("; ")})` : "";
          const viaPart = first.vias.length > 0 ? ` · via ${first.vias.join(", ")}` : "";
          inputEdges.push({
            id,
            sourceId: first.fromTailscaleId,
            targetId: first.toTailscaleId,
            directed: true,
            kind: "acl",
            specKey: first.specKey,
            bundleSpecKeys: [first.specKey],
            bundleRuleCount: 1,
            label,
            tooltip: `${sName} → ${tName} · ${label}${detailPart}${viaPart}`,
            color: visual?.color ?? UNRESTRICTED_ACL_COLOR,
            strokeWidth: visual?.strokeWidth ?? 1.75,
            dashed: visual?.dashed ?? false,
            dashPattern: visual?.dashPattern,
            arrowWidth: 8,
            arrowLength: 10,
          });
        } else {
          const specKeys = ordered.map((g) => g.specKey);
          const specLabels = ordered.map((g) => specVisuals.byKey.get(g.specKey)?.label ?? g.specKey);
          const hasAll = ordered.some((g) => specVisuals.byKey.get(g.specKey)?.category === "all");
          const base = `acl-${first.fromTailscaleId}-${first.toTailscaleId}-bundle-${ordered.length}`;
          let id = base;
          for (let n = 2; usedIds.has(id); n++) id = `${base}-${n}`;
          usedIds.add(id);
          const label = hasAll ? `All +${ordered.length - 1}` : `${ordered.length} rules`;
          inputEdges.push({
            id,
            sourceId: first.fromTailscaleId,
            targetId: first.toTailscaleId,
            directed: true,
            kind: "acl",
            specKey: "bundle",
            // Include "bundle" alongside every constituent rule key so hovering either
            // "Multiple rules" OR any specific rule in the legend highlights this edge.
            bundleSpecKeys: ["bundle", ...specKeys],
            bundleRuleCount: ordered.length,
            label,
            tooltip: `${sName} → ${tName} (${ordered.length} rules): ${specLabels.join(", ")}`,
            color: BUNDLED_MULTI_RULE_COLOR,
            strokeWidth: 2.4,
            dashed: false,
            arrowWidth: 9,
            arrowLength: 10,
          });
        }
      }
    } else {
      groupedAclEdges.forEach((g) => {
        const visual = specVisuals.byKey.get(g.specKey);
        const base = `acl-${g.fromTailscaleId}-${g.toTailscaleId}-${slug(g.specKey)}`;
        let id = base;
        for (let n = 2; usedIds.has(id); n++) id = `${base}-${n}`;
        usedIds.add(id);
        const sName = labelByStableId.get(g.fromTailscaleId) ?? g.fromTailscaleId;
        const tName = labelByStableId.get(g.toTailscaleId) ?? g.toTailscaleId;
        const label = visual?.label ?? g.specKey;
        const detailPart = g.details.length > 0 ? ` (${g.details.join("; ")})` : "";
        const viaPart = g.vias.length > 0 ? ` · via ${g.vias.join(", ")}` : "";
        inputEdges.push({
          id,
          sourceId: g.fromTailscaleId,
          targetId: g.toTailscaleId,
          directed: true,
          kind: "acl",
          specKey: g.specKey,
          bundleSpecKeys: [g.specKey],
          bundleRuleCount: 1,
          label,
          tooltip: `${sName} → ${tName} · ${label}${detailPart}${viaPart}`,
          color: visual?.color ?? UNRESTRICTED_ACL_COLOR,
          strokeWidth: visual?.strokeWidth ?? 1.75,
          dashed: visual?.dashed ?? false,
          dashPattern: visual?.dashPattern,
          arrowWidth: 8,
          arrowLength: 10,
        });
      });
    }

    const graphRevision = computeGraphRevision(inputNodes, inputEdges);
    const anchorRevision = computeAnchorRevision(loaded.anchors);
    return {
      inputGraph: {
        view: viewKind,
        nodes: inputNodes,
        edges: inputEdges,
        graphRevision,
        anchorRevision,
        seed: 42,
      },
      aclLegend: specVisuals.legend,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewKind, devices, connections, aclLinks, nodeLoops, anchorVersion, redraftSeq, globalSpecKeys, groupingMode]);

  const inputGraphRef = useRef(inputGraph);
  inputGraphRef.current = inputGraph;
  const committedResultRef = useRef<LayoutResult | null>(committedResult);
  committedResultRef.current = committedResult;
  const displayedSceneRef = useRef<LayoutResult | null>(displayedScene);
  displayedSceneRef.current = displayedScene;

  // Build a content fingerprint that covers topology structure, persisted anchors,
  // visual status/badges, redraftSeq, and edge-label mode so unchanged 60s background
  // polls do not needlessly re-solve or redraw the canvas.
  const computeSolveKey = useCallback(
    (
      graph: LayoutInputGraph,
      anchorRev: string,
      seq: number,
      labels: boolean,
      mode: EdgeRoutingMode,
    ): string => {
      const visualSig = graph.nodes
        .map(
          (n) =>
            `${n.id}:${n.status}:${n.isCoordinator ? 1 : 0}:${n.selfLoopBadge?.color ?? ""}:${n.selfLoopBadge?.dashed ? 1 : 0}`,
        )
        .sort()
        .join(",");
      const edgeSig = graph.edges
        .map((e) => `${e.id}:${e.color}:${e.dashed ? 1 : 0}`)
        .sort()
        .join(",");
      return `${graph.view}|${graph.graphRevision}|${anchorRev}|${seq}|${labels ? 1 : 0}|${mode}|${visualSig}|${edgeSig}`;
    },
    [],
  );
  const lastSolvedKeyRef = useRef<string | null>(null);
  const redraftSeqRef = useRef(redraftSeq);
  redraftSeqRef.current = redraftSeq;
  const showEdgeLabelsRef = useRef(showEdgeLabels);
  showEdgeLabelsRef.current = showEdgeLabels;
  const routingModeRef = useRef(routingMode);
  routingModeRef.current = routingMode;
  const showCrossingGapsRef = useRef(showCrossingGaps);
  showCrossingGapsRef.current = showCrossingGaps;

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

  // Solve layout deterministically (via LRU cache or background Web Worker) whenever
  // input content, anchors, fontsReady, redraftSeq, or showEdgeLabels changes.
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
    const solveKey = computeSolveKey(
      inputGraph,
      inputGraph.anchorRevision,
      redraftSeq,
      solverLabels,
      routingMode,
    );
    if (lastSolvedKeyRef.current === solveKey) return;
    lastSolvedKeyRef.current = solveKey;

    // Fast path: LRU scene cache hit (instant tab switch / mode toggle)
    const cached = getCachedScene(solveKey);
    if (cached) {
      preRoutedOrthoRef.current = cached.routedBase;
      setIsSolving(false);
      setCommittedResult(cached.solved);
      return;
    }

    const seq = ++solveSeqRef.current;
    setIsSolving(true);
    const cwEst = containerRef.current?.clientWidth || 1170;
    const chEst = containerRef.current?.clientHeight || 860;
    const wantOrthoLabels = showEdgeLabelsRef.current;

    void solveLayoutAsync({
      input: inputGraph,
      showEdgeLabels: solverLabels,
      runLocalRerouteCheck: inputGraph.edges.length <= 60,
      routingMode,
      orthoShowEdgeLabels: wantOrthoLabels,
      orthoLabelFontSize: 9.5,
      viewportWidth: cwEst,
      viewportHeight: chEst,
      fontFamily: NODE_FONT_FAMILY,
    }).then(({ solved, routed }) => {
      if (solveSeqRef.current !== seq) return;
      const labelKey = routed ? `${wantOrthoLabels ? 1 : 0}` : undefined;
      putCachedScene(solveKey, solved, routed, labelKey);
      preRoutedOrthoRef.current = routed;
      setIsSolving(false);
      setCommittedResult(solved);
    });
  }, [inputGraph, fontsReady, showEdgeLabels, redraftSeq, routingMode, computeSolveKey]);

  // Reframe helper: centers bounds cleanly inside the visible viewport container
  const fitToBounds = useCallback(
    (graph: Graph, container: HTMLElement, res: LayoutResult) => {
      const cw = container.clientWidth;
      const ch = container.clientHeight;
      if (cw <= 0 || ch <= 0) return;
      const pad = 28;
      const bw = Math.max(1, res.bounds.width + pad * 2);
      const bh = Math.max(1, res.bounds.height + pad * 2);
      const fitScale = Math.min(cw / bw, ch / bh, 1.0);
      const s = Math.max(0.08, Math.min(4.0, fitScale));
      const view = graph.getView();
      const tx = (cw / s - res.bounds.width) * 0.5 - res.bounds.x;
      const ty = (ch / s - res.bounds.height) * 0.5 - res.bounds.y;
      view.scaleAndTranslate(s, tx, ty);
      try {
        view.validate();
      } catch {
        // Next frame settles
      }
      setCurrentZoom(s);
    },
    [],
  );

  // Imperative hover/legend path-isolation controller (zero React re-renders,
  // zero querySelectorAll scans, zero Gecko-slow SVG filter blur surfaces).
  const applyHighlightState = useCallback(() => {
    const container = containerRef.current;
    const graph = graphRef.current;
    if (!container || !graph) return;
    const svgRoot = container.querySelector("svg");
    if (!svgRoot) return;

    const activeLegendSpec = pinnedLegendSpecRef.current ?? hoveredLegendSpecRef.current;
    const hoveredId = hoveredCellIdRef.current;

    // Update diagnostics interactionState in place without rebuilding the DOM
    const diag = (window as unknown as Record<string, unknown>).__LAYOUT_DIAGNOSTICS__ as
      | { viewport?: { interactionState?: string } }
      | undefined;
    if (diag?.viewport) {
      diag.viewport.interactionState = hoveredId ? `hover:${hoveredId}` : "idle";
    }

    // Clear previous highlighted classes in O(highlighted count)
    const prevHighlighted = highlightedElsRef.current;
    if (prevHighlighted.size > 0) {
      prevHighlighted.forEach((el) => el.classList.remove("is-highlighted"));
      prevHighlighted.clear();
    }

    const activeScene = displayedSceneRef.current ?? committedResultRef.current;
    const isOrthoScene =
      (activeScene?.routingMode ?? routingModeRef.current) === "orthogonal";
    const dragFilter = dragHaloFilterRef.current;

    if (!activeLegendSpec && !hoveredId) {
      svgRoot.removeAttribute("data-highlight-mode");
      renderBatchedCrossingHalos(
        container,
        graph,
        cachedCrossingsRef.current,
        canvasBgRef.current,
        showCrossingGapsRef.current,
        isOrthoScene,
        dragFilter,
      );
      return;
    }

    const markEl = (el: SVGElement | undefined) => {
      if (!el) return;
      el.classList.add("is-highlighted");
      prevHighlighted.add(el);
    };

    if (activeLegendSpec) {
      svgRoot.setAttribute("data-highlight-mode", "legend");
      const matchingEdges = edgesBySpecRef.current.get(activeLegendSpec) ?? [];
      for (let i = 0; i < matchingEdges.length; i++) {
        const eid = matchingEdges[i];
        markEl(edgeElByIdRef.current.get(eid));
        const ends = edgeEndpointsByIdRef.current.get(eid);
        if (ends) {
          markEl(nodeElByIdRef.current.get(ends[0]));
          markEl(nodeElByIdRef.current.get(ends[1]));
        }
      }
      renderBatchedCrossingHalos(
        container,
        graph,
        cachedCrossingsRef.current,
        canvasBgRef.current,
        showCrossingGapsRef.current,
        isOrthoScene,
        { ...dragFilter, activeLegendSpec },
      );
      return;
    }

    // Hover-path isolation (node or edge hovered)
    const isNodeHover = Boolean(hoveredId && nodeElByIdRef.current.has(hoveredId));
    const hoveredEdgeEndpoints = !isNodeHover && hoveredId
      ? edgeEndpointsByIdRef.current.get(hoveredId)
      : undefined;

    if (!isNodeHover && !hoveredEdgeEndpoints) {
      svgRoot.removeAttribute("data-highlight-mode");
      renderBatchedCrossingHalos(
        container,
        graph,
        cachedCrossingsRef.current,
        canvasBgRef.current,
        showCrossingGapsRef.current,
        isOrthoScene,
        dragFilter,
      );
      return;
    }

    svgRoot.setAttribute("data-highlight-mode", "hover");
    const activeEdgeIds = new Set<string>();
    if (isNodeHover && hoveredId) {
      markEl(nodeElByIdRef.current.get(hoveredId));
      const incEdges = incidentEdgesByNodeRef.current.get(hoveredId) ?? [];
      for (let i = 0; i < incEdges.length; i++) {
        const eid = incEdges[i];
        activeEdgeIds.add(eid);
        markEl(edgeElByIdRef.current.get(eid));
        const ends = edgeEndpointsByIdRef.current.get(eid);
        if (ends) {
          markEl(nodeElByIdRef.current.get(ends[0]));
          markEl(nodeElByIdRef.current.get(ends[1]));
        }
      }
    } else if (hoveredId && hoveredEdgeEndpoints) {
      activeEdgeIds.add(hoveredId);
      markEl(edgeElByIdRef.current.get(hoveredId));
      markEl(nodeElByIdRef.current.get(hoveredEdgeEndpoints[0]));
      markEl(nodeElByIdRef.current.get(hoveredEdgeEndpoints[1]));
    }

    renderBatchedCrossingHalos(
      container,
      graph,
      cachedCrossingsRef.current,
      canvasBgRef.current,
      showCrossingGapsRef.current,
      isOrthoScene,
      { ...dragFilter, activeEdgeIds },
    );
  }, []);
  const applyHighlightStateRef = useRef(applyHighlightState);
  applyHighlightStateRef.current = applyHighlightState;

  // Publish Stage H diagnostics & stamp SVG DOM attributes (`data-layout-obj`)
  const publishDiagnostics = useCallback(
    (graph: Graph, res: LayoutResult) => {
      const container = containerRef.current;
      const view = graph.getView();
      const model = graph.getDataModel();
      const scale = view.scale || 1;
      const tr = (view.translate as unknown as { x: number; y: number }) ?? { x: 0, y: 0 };
      const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;

      const worldToSvg = (p: Point2D): Point2D => ({
        x: (p.x + tr.x) * scale,
        y: (p.y + tr.y) * scale,
      });

      const svgRoot = container?.querySelector("svg") ?? null;
      if (svgRoot && !svgRoot.classList.contains("topology-canvas-svg")) {
        svgRoot.classList.add("topology-canvas-svg");
      }

      // Stamp data-layout-obj on every rendered SVG cell group for the independent raster validator
      // and build pre-indexed maps for O(degree) hover/legend highlighting.
      const nodeElMap = new Map<string, SVGElement>();
      const edgeElMap = new Map<string, SVGElement>();
      const incidentMap = new Map<string, string[]>();
      const endpointsMap = new Map<string, [string, string]>();
      const specMap = new Map<string, string[]>();

      for (const n of res.nodes) {
        const cell = model.getCell(`node-${n.id}`);
        const st = cell ? view.getState(cell) : null;
        const gEl = st?.shape?.node as SVGElement | undefined;
        if (gEl) {
          gEl.setAttribute("data-layout-obj", n.id);
          gEl.setAttribute("data-layout-kind", "node");
          nodeElMap.set(n.id, gEl);
        }
      }
      for (const e of res.edges) {
        const cell = model.getCell(`edge-${e.id}`);
        const st = cell ? view.getState(cell) : null;
        const gEl = st?.shape?.node as SVGElement | undefined;
        const specs =
          e.bundleSpecKeys && e.bundleSpecKeys.length > 0
            ? e.bundleSpecKeys
            : [e.specKey ?? e.kind];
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
        let srcInc = incidentMap.get(e.sourceId);
        if (!srcInc) {
          srcInc = [];
          incidentMap.set(e.sourceId, srcInc);
        }
        srcInc.push(e.id);
        if (e.targetId !== e.sourceId) {
          let tgtInc = incidentMap.get(e.targetId);
          if (!tgtInc) {
            tgtInc = [];
            incidentMap.set(e.targetId, tgtInc);
          }
          tgtInc.push(e.id);
        }
        for (const sk of specs) {
          let list = specMap.get(sk);
          if (!list) {
            list = [];
            specMap.set(sk, list);
          }
          list.push(e.id);
        }
      }
      for (const x of res.validation.crossings) {
        const cell = model.getCell(`cross-${x.id}`);
        const st = cell ? view.getState(cell) : null;
        const gEl = st?.shape?.node as SVGElement | undefined;
        if (gEl) {
          gEl.setAttribute("data-layout-obj", x.id);
          gEl.setAttribute("data-layout-kind", "crossing");
        }
      }

      nodeElByIdRef.current = nodeElMap;
      edgeElByIdRef.current = edgeElMap;
      incidentEdgesByNodeRef.current = incidentMap;
      edgeEndpointsByIdRef.current = endpointsMap;
      edgesBySpecRef.current = specMap;

      // Resolve crossing geometry ONCE per routed scene, then render batched compound <path> halos
      if (container) {
        const isOrthoScene = (res.routingMode ?? routingModeRef.current) === "orthogonal";
        if (cachedCrossingsSceneRef.current !== res) {
          cachedCrossingsSceneRef.current = res;
          cachedCrossingsRef.current = isOrthoScene ? resolveCrossingsForScene(res) : [];
        }
        const bgRaw = getComputedStyle(container).backgroundColor;
        canvasBgRef.current =
          bgRaw && bgRaw !== "rgba(0, 0, 0, 0)" && bgRaw !== "transparent"
            ? bgRaw
            : document.documentElement.classList.contains("dark")
              ? "#020817"
              : "#ffffff";

        // Re-apply active hover/legend/drag state (which renders batched crossing halos)
        applyHighlightStateRef.current();
      }

      const crossingsScreen = res.validation.crossings.map((c) => {
        const sp = worldToSvg(c.point);
        return {
          id: c.id,
          edgeIds: c.edgeIds,
          x: sp.x,
          y: sp.y,
          r: (c.discRadius + 2) * scale,
          angleDeg: c.angleDeg,
        };
      });

      const endpointMasksScreen: Record<
        string,
        Array<{ nodeId: string; x: number; y: number; r: number }>
      > = {};
      for (const e of res.edges) {
        const ps = worldToSvg(e.sourcePort.point);
        const pt = worldToSvg(e.targetPort.point);
        // AA bleed allowance (3px) is in screen/device pixels, NOT scaled down by zoom!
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
            r:
              Math.max(e.targetPort.paintedHalfWidth, e.arrowLength, e.strokeWidth * 0.5) *
                scale +
              4.0,
          },
        ];
      }

      const w = container?.clientWidth ?? 0;
      const h = container?.clientHeight ?? 0;
      const zoomMin =
        dpr >= 2 ? res.validation.analyticZoomMinDpr2 : res.validation.analyticZoomMinDpr1;

      (window as unknown as Record<string, unknown>).__LAYOUT_DIAGNOSTICS__ = {
        engineVersion: ENGINE_VERSION,
        view: viewKind,
        routingMode: res.routingMode ?? routingModeRef.current,
        showCrossingGaps: showCrossingGapsRef.current,
        graphRevision: res.graphRevision,
        anchorRevision: res.anchorRevision,
        seed: res.seed,
        status: {
          diagram: res.validation.diagramStatus,
          components: res.validation.components,
        },
        viewport: {
          cssWidth: w,
          cssHeight: h,
          zoom: scale,
          translateX: tr.x,
          translateY: tr.y,
          dpr,
          analyticZoomMin: zoomMin,
          validatedZoom: scale >= zoomMin,
          interactionState: hoveredCellIdRef.current ? `hover:${hoveredCellIdRef.current}` : "idle",
        },
        nodeCount: res.nodes.length,
        edgeCount: res.edges.length,
        crossingCount: res.validation.crossings.length,
        crossings: res.validation.crossings,
        crossingsScreen,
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
    },
    [viewKind],
  );

  // Render a LayoutResult atomically into maxGraph
  const renderResultToGraph = useCallback(
    (graph: Graph, res: LayoutResult, reframe: boolean, preRoutedOrtho?: LayoutResult | null) => {
      flushPreviewTransformRef.current?.();
      const parent = graph.getDefaultParent();
      const savedWaypoints = loadViewWaypoints(viewKind);
      const orthogonal = routingModeRef.current === "orthogonal";
      const wantLabels = showEdgeLabelsRef.current;
      const labelMeasurer = createBrowserTextMeasurer(NODE_FONT_FAMILY);
      // Estimate fit zoom so orthogonal edge labels scale cleanly above ~9 CSS px
      // even when large graphs zoom out to fit the viewport.
      const cwEst = containerRef.current?.clientWidth || 1170;
      const chEst = containerRef.current?.clientHeight || 860;
      const estZoom = Math.min(
        1,
        (cwEst - 48) / Math.max(1, res.bounds.width + 64),
        (chEst - 48) / Math.max(1, res.bounds.height + 64),
      );
      const orthoLabelFont = orthogonal
        ? Math.round(Math.min(12.5, Math.max(9.5, 9.5 / Math.max(0.74, estZoom))) * 2) / 2
        : 9.5;
      // Reuse pre-routed orthogonal geometry from worker/cache when available;
      // toggling Labels only re-runs label placement instead of Stages 0–2E routing.
      let scene: LayoutResult = res;
      if (orthogonal) {
        const candidate =
          preRoutedOrtho &&
          preRoutedOrtho.graphRevision === res.graphRevision &&
          preRoutedOrtho.anchorRevision === res.anchorRevision
            ? preRoutedOrtho
            : preRoutedOrthoRef.current &&
                preRoutedOrthoRef.current.graphRevision === res.graphRevision &&
                preRoutedOrthoRef.current.anchorRevision === res.anchorRevision
              ? preRoutedOrthoRef.current
              : null;
        if (candidate && candidate.routingMode === "orthogonal") {
          const hasLabels = candidate.edges.some((e) => e.labelPlacement != null);
          const needsLabelPass = wantLabels !== hasLabels;
          scene = needsLabelPass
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
        preRoutedOrthoRef.current = scene;
      }
      displayedSceneRef.current = scene;
      setDisplayedScene(scene);
      if (orthogonal) {
        setOrthoCrossingCount(scene.validation.crossings.length);
      } else {
        setOrthoCrossingCount(null);
      }
      const vertexCells: unknown[] = [];
      const tooltips = new Map<string, string>();

      graph.batchUpdate(() => {
        graph.removeCells(graph.getChildVertices(parent));
        graph.removeCells(graph.getChildEdges(parent));

        const placedCellMap = new Map<string, unknown>();
        const fontMeasurer = createBrowserTextMeasurer(NODE_FONT_FAMILY);

        // 1. Insert dynamically sized vertices (with in-box self-loop icon if applicable)
        for (const n of res.nodes) {
          if (n.selfLoopBadge?.title) {
            tooltips.set(`node-${n.id}`, n.selfLoopBadge.title);
          }
          const hasLoop = Boolean(n.selfLoopBadge);
          const nodeW = Math.round(n.width);
          const nodeH = Math.round(n.height);
          const {
            lines,
            fontSize: adaptiveFont,
            wrap,
            loopX,
            loopY,
            loopSize,
            spacingRight,
            spacingTop,
          } = computeNodeLabelAndLoop(n.label, n.sublabel, nodeW, nodeH, hasLoop, fontMeasurer);
          const label = lines.join("\n");
          const loopStyle = n.selfLoopBadge
            ? {
                shape: "selfLoopRectangle",
                selfLoopColor: n.selfLoopBadge.color,
                selfLoopDashed: n.selfLoopBadge.dashed,
                selfLoopX: Math.round(loopX * 10) / 10,
                selfLoopY: Math.round(loopY * 10) / 10,
                selfLoopSize: loopSize,
                ...(spacingRight > 0 ? { spacingRight } : {}),
                ...(spacingTop > 0 ? { spacingTop } : {}),
              }
            : { shape: "rectangle" };
          const v = graph.insertVertex({
            id: `node-${n.id}`,
            value: label,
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
              fontSize: adaptiveFont,
              fontStyle: 1,
              whiteSpace: wrap ? "wrap" : "nowrap",
              opacity: 100,
            } as never,
          });
          placedCellMap.set(n.id, v);
          vertexCells.push(v);
        }

        // 2. Insert routed edges with exact boundary ports & smooth curve/straight/polyline style
        const isDarkTheme =
          typeof document !== "undefined" && document.documentElement.classList.contains("dark");
        for (const e of scene.edges) {
          const srcCell = placedCellMap.get(e.sourceId);
          const tgtCell = placedCellMap.get(e.targetId);
          if (!srcCell || !tgtCell) continue;
          const isCurved = e.routeKind === "curved";
          if (e.tooltip) {
            tooltips.set(`edge-${e.id}`, e.tooltip);
          }
          const edgeCell = graph.insertEdge({
            id: `edge-${e.id}`,
            value: showEdgeLabels && e.labelPlacement ? e.labelPlacement.text : "",
            source: srcCell as never,
            target: tgtCell as never,
            style: {
              curved: isCurved,
              rounded: e.routeKind === "polyline" ? false : true,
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
              // Orthogonal routes are generated from ports; dragging bend points
              // would let a human reintroduce diagonal segments.
              editable: !orthogonal,
              fontColor: isDarkTheme ? "#f1f5f9" : "#0f172a",
              labelBackgroundColor: isDarkTheme ? "#0f172a" : "#ffffff",
              labelBorderColor: orthogonal ? e.color : isDarkTheme ? "#334155" : "#cbd5e1",
              fontSize: orthogonal ? orthoLabelFont : 9.5,
            } as never,
          });

          // Manual human-dragged waypoints win in Smooth mode. Orthogonal mode
          // ignores them so every visible segment stays axis-aligned.
          const userWps = orthogonal ? undefined : savedWaypoints[e.id];
          const pts = userWps && userWps.length > 0 ? userWps : e.waypoints;
          const hasLabelPos =
            orthogonal &&
            showEdgeLabels &&
            e.labelPlacement !== null &&
            e.labelPlacement !== undefined &&
            typeof e.labelPlacement.relativePos === "number";
          if (pts.length > 0 || hasLabelPos) {
            const geo = edgeCell.getGeometry();
            if (geo) {
              if (pts.length > 0) {
                geo.points = pts.map((p) => new Point(p.x, p.y));
              }
              if (hasLabelPos && e.labelPlacement?.relativePos !== undefined) {
                geo.relative = true;
                geo.x = e.labelPlacement.relativePos;
                geo.y = 0;
                const ox = e.labelPlacement.offsetX ?? 0;
                const oy = e.labelPlacement.offsetY ?? 0;
                if (ox !== 0 || oy !== 0) {
                  geo.offset = new Point(ox, oy);
                }
              }
              graph.getDataModel().setGeometry(edgeCell, geo);
            }
          }
        }

        // 3. Insert visible crossing indicators (D1) inside each permitted crossing disc.
        // Crossing analysis describes the automatic smooth routes, so it is not
        // overlaid on the independent orthogonal routing pass.
        if (!orthogonal) {
          for (const x of res.validation.crossings) {
            const r = res.validation.crossings.length > 50 ? 3.2 : 5;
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
                movable: false,
                selectable: false,
                editable: false,
                resizable: false,
              } as never,
            });
          }
        }

        // Bring node vertices to front so clicks never get swallowed by edges
        if (vertexCells.length > 0) {
          graph.orderCells(false, vertexCells as never[]);
        }
      });

      cellTooltipsRef.current = tooltips;

      if (reframe && containerRef.current) {
        fitToBounds(graph, containerRef.current, scene);
      } else {
        try {
          graph.getView().validate();
        } catch {
          // Ignore
        }
      }
      publishDiagnostics(graph, scene);
    },
    [viewKind, showEdgeLabels, fitToBounds, publishDiagnostics],
  );

    // Initialize maxGraph canvas once
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    InternalEvent.disableContextMenu(container);
    const graph = new Graph(container);
    // Custom pointer panning below handles left-drag on empty canvas,
    // middle/right drag anywhere, and Space+drag cleanly without fighting
    // node/waypoint edits.
    graph.setPanning(false);
    graph.setConnectable(false);
    graph.setCellsEditable(false);
    graph.setCellsResizable(false);
    graph.setAllowDanglingEdges(false);
    graph.setDropEnabled(false);
    graph.setSplitEnabled(false);
    graph.setTooltips(true);
    const tooltipHandler = graph.getPlugin("TooltipHandler") as
      | {
          getTooltipForCell?: (cell: { getId?: () => string | null }) => string | null;
          setDelay?: (delay: number) => void;
        }
      | undefined;
    if (tooltipHandler) {
      tooltipHandler.setDelay?.(220);
      tooltipHandler.getTooltipForCell = (cell) => {
        const cid = cell?.getId?.();
        if (!cid) return null;
        return cellTooltipsRef.current.get(cid) ?? null;
      };
    }

    // Enable live SVG drag preview so the dragged node (box, label & connected
    // edges) visibly moves under the cursor while dragging, not only on release.
    const selectionHandler = graph.getPlugin("SelectionHandler") as
      | {
          allowLivePreview?: boolean;
          maxLivePreview?: number;
          previewColor?: string;
        }
      | undefined;
    if (selectionHandler) {
      selectionHandler.allowLivePreview = true;
      selectionHandler.maxLivePreview = 1000;
      selectionHandler.previewColor = "#60a5fa";
    }

    graphRef.current = graph;
    container.style.cursor = "grab";

    const MIN_ZOOM = 0.05;
    const MAX_ZOOM = 6.0;

    // Unified GPU-composited CSS transform preview for pan, wheel zoom, pinch zoom,
    // and Safari gestures. Avoids per-frame maxGraph revalidate() & SVG path mutations;
    // commits crisp vector coordinates once on pointerup / zoom idle / next pointerdown.
    let previewState: {
      active: boolean;
      ratio: number;
      tx: number;
      ty: number;
      baseScale: number;
      baseTx: number;
      baseTy: number;
    } | null = null;
    let previewRafId = 0;
    let zoomCommitTimer: ReturnType<typeof setTimeout> | null = null;

    const getSvgRoot = () => container.querySelector<SVGSVGElement>("svg");

    const applyPreviewCssNow = () => {
      previewRafId = 0;
      if (!previewState || !previewState.active) return;
      const svgRoot = getSvgRoot();
      if (!svgRoot) return;
      svgRoot.style.overflow = "visible";
      svgRoot.style.transformOrigin = "0 0";
      svgRoot.style.willChange = "transform";
      const { ratio, tx, ty } = previewState;
      if (Math.abs(ratio - 1) < 1e-6) {
        svgRoot.style.transform = `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0)`;
      } else {
        svgRoot.style.transform = `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${ratio.toFixed(6)})`;
      }
    };

    const schedulePreviewPaint = () => {
      if (!previewRafId) {
        previewRafId = requestAnimationFrame(applyPreviewCssNow);
      }
    };

    const ensurePreviewStarted = () => {
      if (previewState?.active) return previewState;
      const view = graph.getView();
      const tr = (view.translate as unknown as { x: number; y: number }) ?? { x: 0, y: 0 };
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
      const svgRoot = getSvgRoot();
      if (svgRoot) {
        svgRoot.style.transform = "";
        svgRoot.style.willChange = "";
        svgRoot.style.transformOrigin = "";
      }
      if (!st || !st.active) return false;
      const moved =
        Math.abs(st.ratio - 1) > 1e-5 || Math.abs(st.tx) > 0.25 || Math.abs(st.ty) > 0.25;
      if (!moved) return false;

      const view = graph.getView();
      const s1 = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, st.baseScale * st.ratio));
      const tx1 = st.baseTx + st.tx / s1;
      const ty1 = st.baseTy + st.ty / s1;
      if (Math.abs(s1 - st.baseScale) < 1e-6) {
        view.setTranslate(tx1, ty1);
      } else {
        view.scaleAndTranslate(s1, tx1, ty1);
        setCurrentZoom(s1);
      }
      if (publishAfter) {
        const cur = displayedSceneRef.current ?? committedResultRef.current;
        if (cur) publishDiagnostics(graph, cur);
      }
      return true;
    };

    flushPreviewTransformRef.current = () => {
      commitPreviewTransform(true);
    };

    // Shared atomic pointer-anchored zoom helper (used by wheel, trackpad
    // pinch, and Safari gesture events) using GPU preview + debounced vector commit.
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
      zoomCommitTimer = setTimeout(() => {
        commitPreviewTransform(true);
      }, 120);
    };

    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    const ro =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            if (resizeTimer !== null) clearTimeout(resizeTimer);
            resizeTimer = setTimeout(() => {
              resizeTimer = null;
              commitPreviewTransform(false);
              graph.refresh();
              const cur = displayedSceneRef.current ?? committedResultRef.current;
              if (cur) publishDiagnostics(graph, cur);
            }, 80);
          })
        : null;
    ro?.observe(container);

    // Click node -> inspect device/tag members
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
        const res = committedResultRef.current;
        const pNode = res?.nodes.find((n) => n.id === stableId);
        if (pNode) {
          const dev = deviceMapRef.current.get(pNode.numericId);
          if (dev) onDeviceClickRef.current(dev);
        }
      }
    };
    graph.addListener(InternalEvent.CLICK, clickHandler as never);

    // Keep crossing-gap overpass halos synced if anything calls view.setTranslate
    // or view.scaleAndTranslate directly outside the GPU preview path.
    const syncCrossingHalosTransform = () => {
      const haloLayer = container.querySelector<SVGGElement>(
        'g[data-layout-kind="crossing-halos"]',
      );
      if (!haloLayer) return;
      const baseTx = Number(haloLayer.getAttribute("data-halo-tx"));
      const baseTy = Number(haloLayer.getAttribute("data-halo-ty"));
      const baseScale = Number(haloLayer.getAttribute("data-halo-scale"));
      if (
        !Number.isFinite(baseTx) ||
        !Number.isFinite(baseTy) ||
        !Number.isFinite(baseScale) ||
        baseScale <= 0
      ) {
        return;
      }
      const view = graph.getView();
      const curScale = view.scale || 1;
      const curTr = (view.translate as unknown as { x: number; y: number }) ?? { x: 0, y: 0 };
      if (Math.abs(curScale - baseScale) < 1e-6) {
        const shiftX = (curTr.x - baseTx) * baseScale;
        const shiftY = (curTr.y - baseTy) * baseScale;
        haloLayer.setAttribute(
          "transform",
          `translate(${(0.5 + shiftX).toFixed(2)},${(0.5 + shiftY).toFixed(2)})`,
        );
      } else {
        const ratio = curScale / baseScale;
        const txCss = 0.5 + (curTr.x - baseTx) * curScale;
        const tyCss = 0.5 + (curTr.y - baseTy) * curScale;
        haloLayer.setAttribute(
          "transform",
          `translate(${txCss.toFixed(2)},${tyCss.toFixed(2)}) scale(${ratio.toFixed(6)})`,
        );
      }
    };
    const graphView = graph.getView();
    graphView.addListener(InternalEvent.TRANSLATE, syncCrossingHalosTransform);
    graphView.addListener(InternalEvent.SCALE, syncCrossingHalosTransform);
    graphView.addListener(InternalEvent.SCALE_AND_TRANSLATE, syncCrossingHalosTransform);

    // Track dragged cell IDs during a pointer gesture & canvas panning state
    let pointerDown = false;
    let pointerDownX = 0;
    let pointerDownY = 0;
    let pointerDownHitId = "";
    let halosHiddenForDrag = false;
    let draggedNodeId: string | null = null;
    let draggedEdgeIds = new Set<string>();
    let panState: {
      pointerId: number;
      startX: number;
      startY: number;
      moved: boolean;
    } | null = null;

    const hideCrossingHalosForDrag = () => {
      if (halosHiddenForDrag) return;
      const movingNodeIds = new Set<string>();
      if (pointerDownHitId.startsWith("node-")) {
        movingNodeIds.add(pointerDownHitId.slice("node-".length));
      }
      for (const sel of graph.getSelectionCells() as Array<{ getId?: () => string | null }>) {
        const sid = sel?.getId?.() ?? "";
        if (sid.startsWith("node-")) {
          movingNodeIds.add(sid.slice("node-".length));
        }
      }
      if (movingNodeIds.size > 0 && !pointerDownHitId.startsWith("edge-")) {
        dragHaloFilterRef.current = { excludeNodeIds: movingNodeIds };
      } else {
        dragHaloFilterRef.current = { hidden: true };
      }
      halosHiddenForDrag = true;
      applyHighlightStateRef.current();
    };

    const restoreCrossingHalosAfterDrag = () => {
      if (!halosHiddenForDrag) return;
      halosHiddenForDrag = false;
      dragHaloFilterRef.current = {};
      applyHighlightStateRef.current();
    };

    // Imperative rAF-coalesced hover handler (zero React re-renders, zero halo rebuilds)
    let hoverRafId = 0;
    let pendingHoverTarget: Element | null = null;
    const flushHover = () => {
      hoverRafId = 0;
      if (panState || pointerDown) return;
      const obj =
        pendingHoverTarget?.closest?.("[data-layout-obj]")?.getAttribute("data-layout-obj") ?? null;
      if (hoveredCellIdRef.current === obj) return;
      hoveredCellIdRef.current = obj;
      applyHighlightStateRef.current();
    };
    const onMouseMove = (e: MouseEvent) => {
      if (panState || pointerDown) return;
      pendingHoverTarget = e.target as Element | null;
      if (!hoverRafId) {
        hoverRafId = requestAnimationFrame(flushHover);
      }
    };
    const onMouseLeave = () => {
      pendingHoverTarget = null;
      if (hoverRafId) {
        cancelAnimationFrame(hoverRafId);
        hoverRafId = 0;
      }
      if (hoveredCellIdRef.current !== null) {
        hoveredCellIdRef.current = null;
        applyHighlightStateRef.current();
      }
    };
    container.addEventListener("mousemove", onMouseMove);
    container.addEventListener("mouseleave", onMouseLeave);

    // Track Space key for Space+drag panning anywhere over the canvas
    let spaceHeld = false;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === "Space" && !e.repeat) {
        const tag = (e.target as HTMLElement | null)?.tagName;
        if (tag !== "INPUT" && tag !== "TEXTAREA") spaceHeld = true;
      } else if (e.key === "Escape") {
        restoreCrossingHalosAfterDrag();
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space") spaceHeld = false;
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);

    const modelListener = (_s: unknown, evt: { getProperty: (k: string) => unknown }) => {
      if (!pointerDown || panState) return;
      const changes = evt.getProperty("changes") as unknown;
      if (!Array.isArray(changes)) return;
      for (const c of changes) {
        if (c && typeof c === "object" && "geometry" in (c as Record<string, unknown>)) {
          const cell = (c as { cell?: { getId?: () => string | null } }).cell;
          const cid = cell?.getId?.();
          if (!cid) continue;
          if (cid.startsWith("node-")) {
            draggedNodeId = cid.slice("node-".length);
            lastDragEndedAt = Date.now();
          } else if (cid.startsWith("edge-")) {
            draggedEdgeIds.add(cid.slice("edge-".length));
            lastDragEndedAt = Date.now();
          }
        }
      }
    };
    const model = graph.getDataModel();
    (model as unknown as { addListener: (e: string, h: (...a: never[]) => void) => void }).addListener?.(
      InternalEvent.CHANGE,
      modelListener as never,
    );

    const onPointerDown = (e: PointerEvent) => {
      // Multi-touch is handled by touchstart/touchmove
      if (e.pointerType === "touch" && !e.isPrimary) return;

      // Flush any uncommitted wheel/pinch zoom preview synchronously before hit-testing
      // so clicks, tooltips, node drags, and waypoint drags are always pixel-accurate.
      commitPreviewTransform(true);

      const rect = container.getBoundingClientRect();
      const lx = e.clientX - rect.left;
      const ly = e.clientY - rect.top;

      // Determine whether this click landed on empty background vs an interactive cell/handle
      const hitCell = graph.getCellAt(lx, ly) as { getId?: () => string | null } | null;
      const hitId = hitCell?.getId?.() ?? "";
      const isInteractiveCell =
        hitId.startsWith("node-") || hitId.startsWith("edge-");
      const targetEl = e.target as Element | null;
      const isEdgeHandle =
        targetEl?.tagName === "image" ||
        (targetEl instanceof SVGElement &&
          (targetEl.style?.cursor === "pointer" ||
            targetEl.style?.cursor === "move" ||
            targetEl.getAttribute("cursor") === "pointer" ||
            targetEl.getAttribute("cursor") === "move"));

      const shouldPan =
        e.button === 1 ||
        e.button === 2 ||
        spaceHeld ||
        (e.button === 0 && !isInteractiveCell && !isEdgeHandle);

      if (shouldPan) {
        ensurePreviewStarted();
        panState = {
          pointerId: e.pointerId,
          startX: e.clientX,
          startY: e.clientY,
          moved: false,
        };
        container.style.cursor = "grabbing";
        // Stop maxGraph from starting rubberband/selection while panning
        e.preventDefault();
        e.stopPropagation();
        return;
      }

      pointerDown = true;
      pointerDownX = e.clientX;
      pointerDownY = e.clientY;
      pointerDownHitId = hitId;
      halosHiddenForDrag = false;
      dragHaloFilterRef.current = {};
      draggedNodeId = null;
      draggedEdgeIds = new Set();
    };

    const onPointerMove = (e: PointerEvent) => {
      if (pointerDown && !panState) {
        const moveDist = Math.hypot(e.clientX - pointerDownX, e.clientY - pointerDownY);
        if (moveDist > 2) {
          hideCrossingHalosForDrag();
        }
        if (moveDist > 4) {
          lastDragEndedAt = Date.now();
        }
        return;
      }
      if (!panState || e.pointerId !== panState.pointerId) return;
      const dx = e.clientX - panState.startX;
      const dy = e.clientY - panState.startY;
      if (Math.hypot(dx, dy) > 2) panState.moved = true;
      const st = ensurePreviewStarted();
      st.tx = dx;
      st.ty = dy;
      schedulePreviewPaint();
      e.preventDefault();
    };

    const onPointerUp = (e: PointerEvent) => {
      if (panState && e.pointerId === panState.pointerId) {
        const didMove = panState.moved;
        panState = null;
        container.style.cursor = "grab";
        const committed = commitPreviewTransform(true);
        if (didMove || committed) {
          lastPanEndedAt = Date.now();
        }
        return;
      }
      if (!pointerDown) return;
      pointerDown = false;
      const isCancel = e.type === "pointercancel";
      const movedNode = draggedNodeId;
      const movedEdges = new Set(draggedEdgeIds);
      if (isCancel) {
        restoreCrossingHalosAfterDrag();
        return;
      }

      setTimeout(() => {
        const g = graphRef.current;
        const curRes = committedResultRef.current;
        if (!g || !curRes) {
          restoreCrossingHalosAfterDrag();
          return;
        }

        // Case A: Human dragged manual edge waypoints -> persist waypoints!
        if (movedEdges.size > 0 && !movedNode) {
          const store = loadViewWaypoints(viewKind);
          let touched = false;
          for (const eid of movedEdges) {
            const cell = g.getDataModel().getCell(`edge-${eid}`);
            const pts = cell?.getGeometry()?.points;
            if (pts && pts.length > 0) {
              const clean = pts
                .filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.y))
                .map((p) => ({ x: p.x, y: p.y }));
              if (clean.length > 0) {
                store[eid] = clean;
                touched = true;
              }
            }
          }
          if (touched) {
            pushUndoSnapshotRef.current(curRes, "edge waypoint edit");
            saveViewWaypoints(viewKind, store);
            setStatusMessage("Saved custom edge waypoints.");
            halosHiddenForDrag = false;
            dragHaloFilterRef.current = {};
            publishDiagnostics(g, displayedSceneRef.current ?? curRes);
          } else {
            restoreCrossingHalosAfterDrag();
          }
          return;
        }

        // Case B: Human dragged a node -> always honor the human's placement!
        if (movedNode) {
          const cell = g.getDataModel().getCell(`node-${movedNode}`);
          const geo = cell?.getGeometry();
          const prevNode = curRes.nodes.find((n) => n.id === movedNode);
          if (!geo || !prevNode) {
            restoreCrossingHalosAfterDrag();
            return;
          }
          const dropCenter: Point2D = {
            x: geo.x + geo.width * 0.5,
            y: geo.y + geo.height * 0.5,
          };
          // Ignore trivial clicks (< 3px move)
          if (Math.hypot(dropCenter.x - prevNode.cx, dropCenter.y - prevNode.cy) < 3) {
            restoreCrossingHalosAfterDrag();
            return;
          }

          // Persist anchor immediately so reloads or rapid checks see it without delay
          pushUndoSnapshotRef.current(curRes, `move ${prevNode.label}`);
          const presentIds = new Set(inputGraphRef.current.nodes.map((n) => n.id));
          const saveRes = savePersistedAnchor(
            viewKind,
            movedNode,
            dropCenter,
            presentIds,
          );
          if (saveRes.degraded && saveRes.warning) {
            setStorageWarning(saveRes.warning);
          }
          const updatedAnchorRev = computeAnchorRevision(loadPersistedAnchors(viewKind).anchors);
          const activeMode = routingModeRef.current;
          const activeLabels = showEdgeLabelsRef.current;
          const solverLabels = activeMode === "orthogonal" ? false : activeLabels;
          const nextSolveKey = computeSolveKey(
            inputGraphRef.current,
            updatedAnchorRev,
            redraftSeqRef.current,
            solverLabels,
            activeMode,
          );
          lastSolvedKeyRef.current = nextSolveKey;
          const seq = ++solveSeqRef.current;
          const cwEst = containerRef.current?.clientWidth || 1170;
          const chEst = containerRef.current?.clientHeight || 860;

          void applyUserNodeMoveAsync({
            input: inputGraphRef.current,
            currentResult: curRes,
            movedNodeId: movedNode,
            dropCenter,
            showEdgeLabels: solverLabels,
            routingMode: activeMode,
            orthoShowEdgeLabels: activeLabels,
            orthoLabelFontSize: 9.5,
            viewportWidth: cwEst,
            viewportHeight: chEst,
            fontFamily: NODE_FONT_FAMILY,
          }).then(({ solved, routed }) => {
            if (solveSeqRef.current !== seq) return;
            const liveGraph = graphRef.current;
            if (!liveGraph) return;
            putCachedScene(nextSolveKey, solved, routed, routed ? `${activeLabels ? 1 : 0}` : undefined);
            preRoutedOrthoRef.current = routed;
            setStatusMessage(null);
            halosHiddenForDrag = false;
            dragHaloFilterRef.current = {};
            setCommittedResult(solved);
            renderResultToGraph(liveGraph, solved, false, routed);
          });
          return;
        }

        restoreCrossingHalosAfterDrag();
      }, 45);
    };

    container.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("pointermove", onPointerMove, { passive: false });
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);

    // Scroll-to-zoom (mouse wheel & trackpad scroll) + trackpad pinch-to-zoom (ctrlKey + wheel)
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const rect = container.getBoundingClientRect();
      const lx = e.clientX - rect.left;
      const ly = e.clientY - rect.top;
      const unitScale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
      const dy = e.deltaY * unitScale;
      if (Math.abs(dy) < 1e-4) return;
      // Trackpad pinch fires wheel with ctrlKey=true and finer deltas
      const sensitivity = e.ctrlKey ? 0.012 : 0.0022;
      const factor = Math.max(0.65, Math.min(1.55, Math.exp(-dy * sensitivity)));
      applyZoomAt(factor, lx, ly);
    };
    container.addEventListener("wheel", onWheel, { passive: false });

    // Multitouch pinch-zoom & two-finger pan (GPU-composited during gesture, committed on touchend)
    let pinch: { dist: number; cx: number; cy: number } | null = null;
    const localPt = (t: Touch): Point2D => {
      const r = container.getBoundingClientRect();
      return { x: t.clientX - r.left, y: t.clientY - r.top };
    };
    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 2) return;
      e.preventDefault();
      panState = null;
      lastMultiTouchAt = Date.now();
      const a = localPt(e.touches[0]);
      const b = localPt(e.touches[1]);
      pinch = {
        dist: Math.hypot(b.x - a.x, b.y - a.y) || 1,
        cx: (a.x + b.x) / 2,
        cy: (a.y + b.y) / 2,
      };
      ensurePreviewStarted();
    };
    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length !== 2) return;
      e.preventDefault();
      lastMultiTouchAt = Date.now();
      const a = localPt(e.touches[0]);
      const b = localPt(e.touches[1]);
      const d = Math.hypot(b.x - a.x, b.y - a.y) || 1;
      const cx = (a.x + b.x) / 2;
      const cy = (a.y + b.y) / 2;
      if (!pinch) {
        pinch = { dist: d, cx, cy };
        return;
      }
      const st = ensurePreviewStarted();
      const curScale = st.baseScale * st.ratio;
      const nextScale = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, curScale * (d / pinch.dist)));
      const actualFactor = nextScale / curScale;
      st.tx = (st.tx - pinch.cx) * actualFactor + cx;
      st.ty = (st.ty - pinch.cy) * actualFactor + cy;
      st.ratio *= actualFactor;
      schedulePreviewPaint();
      pinch = { dist: d, cx, cy };
    };
    const onTouchEnd = (e: TouchEvent) => {
      if (e.touches.length < 2) {
        pinch = null;
        commitPreviewTransform(true);
      }
    };
    container.addEventListener("touchstart", onTouchStart, { passive: false });
    container.addEventListener("touchmove", onTouchMove, { passive: false });
    container.addEventListener("touchend", onTouchEnd);
    container.addEventListener("touchcancel", onTouchEnd);

    // Safari / macOS proprietary gesture pinch-to-zoom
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
      applyZoomAt(factor, lx, ly);
    };
    const onGestureEnd = (e: Event) => {
      e.preventDefault();
      lastGestureScale = 1;
      commitPreviewTransform(true);
    };
    container.addEventListener("gesturestart", onGestureStart, { passive: false } as AddEventListenerOptions);
    container.addEventListener("gesturechange", onGestureChange, { passive: false } as AddEventListenerOptions);
    container.addEventListener("gestureend", onGestureEnd, { passive: false } as AddEventListenerOptions);

    return () => {
      flushPreviewTransformRef.current = null;
      if (zoomCommitTimer !== null) clearTimeout(zoomCommitTimer);
      if (resizeTimer !== null) clearTimeout(resizeTimer);
      if (previewRafId) cancelAnimationFrame(previewRafId);
      if (hoverRafId) cancelAnimationFrame(hoverRafId);
      container.removeEventListener("mousemove", onMouseMove);
      container.removeEventListener("mouseleave", onMouseLeave);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      container.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
      container.removeEventListener("wheel", onWheel);
      container.removeEventListener("touchstart", onTouchStart);
      container.removeEventListener("touchmove", onTouchMove);
      container.removeEventListener("touchend", onTouchEnd);
      container.removeEventListener("touchcancel", onTouchEnd);
      container.removeEventListener("gesturestart", onGestureStart);
      container.removeEventListener("gesturechange", onGestureChange);
      container.removeEventListener("gestureend", onGestureEnd);
      graphView.removeListener(syncCrossingHalosTransform);
      ro?.disconnect();
      graph.destroy();
      graphRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewKind]);

  // Unified render effect: renders committedResult into maxGraph without duplicate
  // passes when committedResult, routingMode, showEdgeLabels, or theme change.
  const lastFramedRevRef = useRef<string | null>(null);
  const lastRenderedSigRef = useRef<string | null>(null);
  useEffect(() => {
    const graph = graphRef.current;
    if (!graph || !committedResult) return;
    // If routingMode changed and the worker is still solving for the new mode, wait
    // for the matching committedResult rather than double-rendering the stale one.
    if (isSolving && committedResult.routingMode && committedResult.routingMode !== routingMode) {
      return;
    }
    const frameKey = `${committedResult.graphRevision}:${redraftSeq}`;
    const shouldReframe = lastFramedRevRef.current !== frameKey;
    const renderSig = `${committedResult.graphRevision}|${committedResult.anchorRevision}|${redraftSeq}|${routingMode}|${showEdgeLabels ? 1 : 0}|${theme}`;
    if (!shouldReframe && lastRenderedSigRef.current === renderSig && displayedSceneRef.current) {
      return;
    }
    lastFramedRevRef.current = frameKey;
    lastRenderedSigRef.current = renderSig;
    renderResultToGraph(graph, committedResult, shouldReframe, preRoutedOrthoRef.current);
  }, [committedResult, redraftSeq, routingMode, showEdgeLabels, theme, isSolving, renderResultToGraph]);

  // Keep both topology views in sync when they are mounted together.
  useEffect(() => {
    const onModeChange = (event: Event) => {
      const mode = (event as CustomEvent<EdgeRoutingMode>).detail;
      if (mode === "smooth" || mode === "orthogonal") setRoutingMode(mode);
    };
    const onGroupingChange = (event: Event) => {
      const mode = (event as CustomEvent<EdgeGroupingMode>).detail;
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

  // Re-render batched crossing halos when the Gaps toggle changes (no hover dependency!)
  useEffect(() => {
    const graph = graphRef.current;
    const active = displayedSceneRef.current ?? committedResult;
    if (graph && active) {
      applyHighlightState();
      const diag = (window as unknown as Record<string, unknown>).__LAYOUT_DIAGNOSTICS__ as
        | { showCrossingGaps?: boolean }
        | undefined;
      if (diag) diag.showCrossingGaps = showCrossingGaps;
    }
  }, [showCrossingGaps, committedResult, applyHighlightState]);

  // Clear pinned legend filter if that spec disappears from the current view
  useEffect(() => {
    if (!pinnedLegendSpec) return;
    if (pinnedLegendSpec !== "bundle" && !aclLegend.some((item) => item.specKey === pinnedLegendSpec)) {
      setPinnedLegendSpec(null);
    }
  }, [aclLegend, pinnedLegendSpec]);

  // Apply pinned legend highlight changes via the imperative controller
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
      const tr = (view.translate as unknown as { x: number; y: number }) ?? { x: 0, y: 0 };
      const cx = c.clientWidth * 0.5;
      const cy = c.clientHeight * 0.5;
      // Keep the world point at viewport center anchored during zoom
      const wx = cx / s0 - tr.x;
      const wy = cy / s0 - tr.y;
      view.scaleAndTranslate(s1, cx / s1 - wx, cy / s1 - wy);
      setCurrentZoom(s1);
      const active = displayedSceneRef.current ?? committedResult;
      if (active) publishDiagnostics(g, active);
    },
    [committedResult, publishDiagnostics],
  );

  const zoomIn = () => zoomBy(1.25);
  const zoomOut = () => zoomBy(1 / 1.25);

  const fit = useCallback(() => {
    flushPreviewTransformRef.current?.();
    const g = graphRef.current;
    const c = containerRef.current;
    if (g && c && committedResult) {
      const target =
        displayedSceneRef.current ??
        (routingModeRef.current === "orthogonal"
          ? applyOrthogonalRouting(committedResult)
          : committedResult);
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
      if (Object.keys(snap.waypoints).length === 0) {
        clearViewWaypoints(viewKind);
      } else {
        saveViewWaypoints(viewKind, snap.waypoints);
      }
      const updatedAnchorRev = computeAnchorRevision(loadPersistedAnchors(viewKind).anchors);
      lastSolvedKeyRef.current = computeSolveKey(
        inputGraphRef.current,
        updatedAnchorRev,
        redraftSeqRef.current,
        showEdgeLabelsRef.current,
        routingModeRef.current,
      );
      setCommittedResult(snap.result);
      preRoutedOrthoRef.current = null;
      const g = graphRef.current;
      if (g) {
        renderResultToGraph(g, snap.result, false, null);
      }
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

  // Support Cmd/Ctrl+Z (Undo) and Cmd/Ctrl+Shift+Z or Cmd/Ctrl+Y (Redo)
  useEffect(() => {
    const onHistoryKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA") return;
      const key = e.key.toLowerCase();
      if (key === "z" && !e.shiftKey) {
        if (undoStackRef.current.length > 0) {
          e.preventDefault();
          undo();
        }
      } else if ((key === "z" && e.shiftKey) || key === "y") {
        if (redoStackRef.current.length > 0) {
          e.preventDefault();
          redo();
        }
      }
    };
    window.addEventListener("keydown", onHistoryKey);
    return () => window.removeEventListener("keydown", onHistoryKey);
  }, [undo, redo]);

  const exportDrawio = useCallback(() => {
    const graph = graphRef.current;
    if (!graph) return;
    try {
      const xml = exportModelToDrawioXml(graph);
      const blob = new Blob([xml], { type: "application/xml" });
      const url = URL.createObjectURL(blob);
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
          const xml = String(reader.result ?? "");
          pushUndoSnapshot(committedResultRef.current, ".drawio import");
          new ModelXmlSerializer(graph.getDataModel()).import(
            extractMxGraphModel(xml),
          );
          setStatusMessage("Imported .drawio diagram.");
        } catch (e) {
          const msg = e instanceof Error ? e.message : "Import failed";
          setImportError(`Import failed: ${msg}`);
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
  const zoomMin = val
    ? dpr >= 2
      ? val.analyticZoomMinDpr2
      : val.analyticZoomMinDpr1
    : 0.25;
  const isOverviewZoom = currentZoom + 1e-3 < zoomMin;
  const isPending =
    isSolving || !committedResult || committedResult.graphRevision !== inputGraph.graphRevision;
  const allCertified = val?.components.every((c) => c.certifiedMinimal) ?? false;
  const hasNonPlanarComp = activeScene?.analysis.components.some((c) => !c.isPlanar) ?? false;
  const bundledMultiRuleCount =
    groupingMode === "bundled"
      ? (activeScene?.edges.filter((e) => (e.bundleRuleCount ?? 1) >= 2).length ?? 0)
      : 0;
  const hasSelfLoopBadges = activeScene?.nodes.some((n) => n.selfLoopBadge != null) ?? false;
  const orthoHardViolationCount =
    routingMode === "orthogonal" && activeScene?.orthogonalMetrics
      ? activeScene.orthogonalMetrics.nonOrthoSegs +
        activeScene.orthogonalMetrics.selfIntersections +
        activeScene.orthogonalMetrics.hairpins +
        activeScene.orthogonalMetrics.collinearOverlaps +
        activeScene.orthogonalMetrics.nodePenetrations +
        activeScene.orthogonalMetrics.samePairCrossings
      : 0;
  const orthoClearanceViolationCount =
    routingMode === "orthogonal" && val
      ? val.violations.filter((v) => v.rule === "H2" || v.rule === "H3").length
      : 0;

  return (
    <div className="flex flex-col gap-3 h-full">
      {/* Toolbar: line-style selector plus Redraft, Zoom, Fit, .drawio Export/Import, Labels */}
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          variant="outline"
          size="sm"
          className="px-2"
          onClick={redraft}
          title="Clear dragged positions and custom waypoints, and recompute topology-aware layout"
        >
          <RotateCcw className="h-4 w-4 mr-1" /> Redraft
        </Button>
        <Select
          value={routingMode}
          onValueChange={(value) => changeRoutingMode(value as EdgeRoutingMode)}
        >
          <SelectTrigger
            className="h-8 w-[132px] text-xs"
            aria-label="Line routing mode"
            title="Choose how connection lines are routed"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="smooth">Smooth curves</SelectItem>
            <SelectItem value="orthogonal">Orthogonal (90°)</SelectItem>
          </SelectContent>
        </Select>
        <Select
          value={groupingMode}
          onValueChange={(value) => changeGroupingMode(value as EdgeGroupingMode)}
        >
          <Tooltip delayDuration={250}>
            <TooltipTrigger asChild>
              <SelectTrigger
                className="h-8 w-[118px] text-xs"
                aria-label="Edge grouping mode"
              >
                <SelectValue />
              </SelectTrigger>
            </TooltipTrigger>
            <TooltipContent side="bottom" className="z-[60] max-w-xs text-xs leading-snug">
              {groupingMode === "bundled"
                ? "Bundled pairs: collapse multiple rules between the same pair of nodes into a single summary line to reduce clutter."
                : "All rules: show each permitted protocol/port rule as its own colored line between pairs."}
            </TooltipContent>
          </Tooltip>
          <SelectContent>
            <Tooltip delayDuration={250}>
              <TooltipTrigger asChild>
                <SelectItem value="expanded">All rules</SelectItem>
              </TooltipTrigger>
              <TooltipContent side="right" className="z-[60] max-w-xs text-xs leading-snug">
                Show each permitted protocol/port rule as its own colored line between pairs.
              </TooltipContent>
            </Tooltip>
            <Tooltip delayDuration={250}>
              <TooltipTrigger asChild>
                <SelectItem value="bundled">Bundled pairs</SelectItem>
              </TooltipTrigger>
              <TooltipContent side="right" className="z-[60] max-w-xs text-xs leading-snug">
                Collapse multiple rules between the same pair of nodes into a single summary line to reduce clutter.
              </TooltipContent>
            </Tooltip>
          </SelectContent>
        </Select>
        <Button
          variant="outline"
          size="sm"
          className="px-2"
          onClick={undo}
          disabled={undoCount === 0}
          title="Undo last layout change (⌘Z / Ctrl+Z)"
        >
          <Undo2 className="h-4 w-4 mr-1" /> Undo
        </Button>
        <Button
          variant="outline"
          size="sm"
          className="px-2"
          onClick={redo}
          disabled={redoCount === 0}
          title="Redo layout change (⌘⇧Z / Ctrl+Y)"
        >
          <Redo2 className="h-4 w-4 mr-1" /> Redo
        </Button>
        <Button variant="outline" size="sm" className="px-2" onClick={zoomIn} title="Zoom in">
          <ZoomIn className="h-4 w-4" />
        </Button>
        <Button variant="outline" size="sm" className="px-2" onClick={zoomOut} title="Zoom out">
          <ZoomOut className="h-4 w-4" />
        </Button>
        <Button variant="outline" size="sm" className="px-2" onClick={fit} title="Fit diagram to view">
          <Maximize2 className="h-4 w-4" />
        </Button>
        <Tooltip delayDuration={250}>
          <TooltipTrigger asChild>
            <Button
              variant="outline"
              size="sm"
              className="px-2"
              onClick={exportDrawio}
            >
              <Download className="h-4 w-4 mr-1" /> .drawio
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom" className="z-[60] max-w-xs text-xs leading-snug">
            Export this diagram as a .drawio XML file you can open and edit in draw.io / diagrams.net.
          </TooltipContent>
        </Tooltip>
        <Tooltip delayDuration={250}>
          <TooltipTrigger asChild>
            <Button
              variant="outline"
              size="sm"
              className="px-2"
              onClick={() => fileRef.current?.click()}
            >
              <Upload className="h-4 w-4 mr-1" /> Import
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom" className="z-[60] max-w-xs text-xs leading-snug">
            Import a .drawio or .xml diagram file to load its layout onto the canvas.
          </TooltipContent>
        </Tooltip>
        <Tooltip delayDuration={250}>
          <TooltipTrigger asChild>
            <Button
              variant={showEdgeLabels ? "default" : "outline"}
              size="sm"
              className="px-2.5"
              onClick={() => setShowEdgeLabels((v) => !v)}
            >
              Labels
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom" className="z-[60] max-w-xs text-xs leading-snug">
            Show or hide non-overlapping rule labels (protocol and ports) along connection lines.
          </TooltipContent>
        </Tooltip>
        {routingMode === "orthogonal" && (
          <Tooltip delayDuration={250}>
            <TooltipTrigger asChild>
              <Button
                variant={showCrossingGaps ? "default" : "outline"}
                size="sm"
                className="px-2.5"
                aria-pressed={showCrossingGaps}
                onClick={toggleCrossingGaps}
              >
                Gaps
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom" className="z-[60] max-w-xs text-xs leading-snug">
              Show or hide overpass cutout gaps where 90° orthogonal lines cross each other.
            </TooltipContent>
          </Tooltip>
        )}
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

        {/* H5 / D1 Honest Status Pill (text + icon, never color alone) */}
        <div className="flex items-center gap-2 ml-auto" role="status" aria-live="polite">
          {isPending ? (
            <Badge variant="secondary" className="gap-1.5 font-normal">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              <span>Updating layout…</span>
            </Badge>
          ) : val?.diagramStatus === "VALID" ? (
            <Badge variant="outline" className="gap-1.5 border-green-600/40 text-green-700 dark:text-green-400 font-normal">
              <CheckCircle2 className="h-3.5 w-3.5" />
              <span>
                Valid · 0 crossings
                {isOverviewZoom ? " · Overview (zoom in to validate)" : ""}
              </span>
            </Badge>
          ) : val?.diagramStatus === "VALID_WITH_CROSSINGS" ? (
            <Badge variant="outline" className="gap-1.5 border-amber-500/50 text-amber-700 dark:text-amber-300 font-normal">
              <Info className="h-3.5 w-3.5" />
              <span>
                {hasNonPlanarComp ? "Non-planar" : "Planar"} · {val.crossings.length} crossing
                {val.crossings.length === 1 ? "" : "s"} (
                {allCertified
                  ? "certified minimal"
                  : hasNonPlanarComp
                    ? "locally minimal"
                    : "avoidable"}
                )
                {isOverviewZoom ? " · Overview (not pixel-validated)" : ""}
              </span>
            </Badge>
          ) : committedResult?.nodes.some((n) => n.persistedAnchor != null) ? (
            <Badge variant="outline" className="gap-1.5 border-sky-500/50 text-sky-700 dark:text-sky-300 font-normal">
              <Info className="h-3.5 w-3.5" />
              <span>
                Custom layout
                {(() => {
                  const xc =
                    routingMode === "orthogonal" && orthoCrossingCount !== null
                      ? orthoCrossingCount
                      : (val?.crossings.length ?? 0);
                  return xc > 0 ? ` · ${xc} crossing${xc === 1 ? "" : "s"}` : "";
                })()}
              </span>
            </Badge>
          ) : routingMode === "orthogonal" &&
            orthoHardViolationCount === 0 &&
            hasNonPlanarComp ? (
            <Badge
              variant="outline"
              className="gap-1.5 border-amber-500/50 text-amber-700 dark:text-amber-300 font-normal"
              title={
                orthoClearanceViolationCount > 0
                  ? `${orthoClearanceViolationCount} parallel/node clearance warning(s) below H2/H3 threshold`
                  : undefined
              }
            >
              <Info className="h-3.5 w-3.5" />
              <span>
                Non-planar
                {orthoCrossingCount !== null
                  ? ` · ${orthoCrossingCount} crossing${orthoCrossingCount === 1 ? "" : "s"}`
                  : ""}
                {orthoClearanceViolationCount > 0
                  ? ` · ${orthoClearanceViolationCount} tight`
                  : ""}
              </span>
            </Badge>
          ) : (
            <Badge variant="destructive" className="gap-1.5 font-normal">
              <AlertTriangle className="h-3.5 w-3.5" />
              <span>
                Layout constraint violation (
                {orthoHardViolationCount > 0
                  ? `${orthoHardViolationCount} hard`
                  : (val?.violations.length ?? 0)}
                )
              </span>
            </Badge>
          )}
        </div>
      </div>

      {/* Live region for rejected drags, storage warnings, or import errors */}
      <div aria-live="polite" className="empty:hidden flex flex-col gap-1">
        {importError && (
          <p role="alert" className="text-xs text-error-red flex items-center gap-1">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span>{importError}</span>
          </p>
        )}
        {statusMessage && (
          <p className="text-xs text-amber-700 dark:text-amber-300 flex items-center gap-1">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span>{statusMessage}</span>
          </p>
        )}
        {storageWarning && (
          <p className="text-xs text-muted-foreground">{storageWarning}</p>
        )}
      </div>

      <Card className="flex-1 min-h-0 min-w-0 overflow-hidden relative">
        <div
          ref={containerRef}
          className="absolute inset-0 overflow-hidden bg-background touch-none select-none"
          style={{ touchAction: "none", userSelect: "none", WebkitUserSelect: "none" }}
        />
      </Card>

      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-muted-foreground">
        {aclLegend.length > 0 && (
          <>
            <span className="font-medium text-foreground/80">Permitted:</span>
            {aclLegend.map((spec) => {
              const scaledDash = spec.dashed && spec.dashPattern
                ? spec.dashPattern
                    .split(" ")
                    .map((n) => (Number(n) * 1.5).toFixed(1))
                    .join(" ")
                : undefined;
              const isPinned = pinnedLegendSpec === spec.specKey;
              return (
                <button
                  key={spec.specKey}
                  type="button"
                  data-legend-spec={spec.specKey}
                  onMouseEnter={() => setLegendHoverSpec(spec.specKey)}
                  onMouseLeave={() => setLegendHoverSpec(null)}
                  onClick={() =>
                    setPinnedLegendSpec((prev) => (prev === spec.specKey ? null : spec.specKey))
                  }
                  className={`inline-flex items-center gap-1.5 rounded px-1.5 py-0.5 transition-colors hover:bg-muted/60 ${
                    isPinned ? "bg-muted text-foreground ring-1 ring-border font-medium" : ""
                  }`}
                  title={`Hover or click to highlight "${spec.label}" connections (${spec.count})`}
                >
                  <svg width="26" height="10" viewBox="0 0 26 10" aria-hidden="true" className="shrink-0">
                    <line
                      x1="1"
                      y1="5"
                      x2="19"
                      y2="5"
                      stroke={spec.color}
                      strokeWidth={Math.min(3.2, Math.max(1.8, spec.strokeWidth))}
                      strokeDasharray={scaledDash}
                    />
                    <polygon points="25,5 18,2 18,8" fill={spec.color} />
                  </svg>
                  <span>{spec.label}</span>
                </button>
              );
            })}
            {bundledMultiRuleCount > 0 && (
              <button
                type="button"
                data-legend-spec="bundle"
                onMouseEnter={() => setLegendHoverSpec("bundle")}
                onMouseLeave={() => setLegendHoverSpec(null)}
                onClick={() =>
                  setPinnedLegendSpec((prev) => (prev === "bundle" ? null : "bundle"))
                }
                className={`inline-flex items-center gap-1.5 rounded px-1.5 py-0.5 transition-colors hover:bg-muted/60 ${
                  pinnedLegendSpec === "bundle" ? "bg-muted text-foreground ring-1 ring-border font-medium" : ""
                }`}
                title={`Hover or click to highlight bundled multi-rule connections (${bundledMultiRuleCount})`}
              >
                <svg width="26" height="10" viewBox="0 0 26 10" aria-hidden="true" className="shrink-0">
                  <line
                    x1="1"
                    y1="5"
                    x2="19"
                    y2="5"
                    stroke={BUNDLED_MULTI_RULE_COLOR}
                    strokeWidth={2.6}
                  />
                  <polygon points="25,5 18,2 18,8" fill={BUNDLED_MULTI_RULE_COLOR} />
                </svg>
                <span>Multiple rules ({bundledMultiRuleCount})</span>
              </button>
            )}
            {pinnedLegendSpec && (
              <button
                type="button"
                onClick={() => setPinnedLegendSpec(null)}
                className="text-[11px] underline text-muted-foreground hover:text-foreground ml-0.5"
              >
                Clear highlight
              </button>
            )}
          </>
        )}
        {hasSelfLoopBadges && (
          <span
            className="inline-flex items-center gap-1 ml-1 text-muted-foreground"
            title="In-box circular arrow indicates permitted self-access; icon color matches the rule"
          >
            <RotateCcw className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>Self-access</span>
          </span>
        )}
        {routingMode !== "orthogonal" && val && val.crossings.length > 0 && (
          <span className="flex items-center gap-1 ml-1">
            <span
              className="inline-block h-2.5 w-2.5 rounded-full"
              style={{ background: "rgba(245, 158, 11, 0.25)", border: "1.2px solid #f59e0b" }}
            />
            Crossing
          </span>
        )}
        {aclUpdatedAt && (
          <span className="ml-auto">Policy {new Date(aclUpdatedAt).toLocaleString()}</span>
        )}
        {aclWarnings.length > 0 && (
          <span className="text-warning-yellow">
            {aclWarnings.length} policy warning{aclWarnings.length === 1 ? "" : "s"}
          </span>
        )}
      </div>
    </div>
  );
}

export const ConstrainedTopologyCanvas = memo(ConstrainedTopologyCanvasInner);
