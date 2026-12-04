import type { createBrowserTextMeasurer } from "@/lib/layoutEngine";

/** Line height factor maxGraph uses to stack label lines. */
const LABEL_LINE_HEIGHT = 1.2;
/** Horizontal gap (world px) between title text and an inline self-access icon. */
export const SELF_LOOP_INLINE_GAP = 4;
/** Vertical gap (world px) between an above-title self-access icon and the title block. */
const SELF_LOOP_ABOVE_GAP = 4;
/** Minimum margin (world px) kept between the visible icon ink and node borders/corners. */
export const SELF_LOOP_EDGE_MARGIN = 6;
/** Corner arc factor for node vertices (`0` = sharp 90° rectangle corners). */
const NODE_ARC_FRACTION = 0;
/** Maximum number of lines a single node/tag title may split into. */
const MAX_TITLE_SPLIT_LINES = 5;

const MIN_FONT = 11;
const MAX_FONT = 13;

type TextMeasurer = ReturnType<typeof createBrowserTextMeasurer>;

export function selfLoopIconSize(fontSize: number): number {
  return Math.max(14, Math.min(24, Math.round(14 + Math.max(0, fontSize - 12) * 0.65)));
}

function checkRoundedCorner(
  px: number,
  py: number,
  cx: number,
  cy: number,
  safeR: number,
): boolean {
  return Math.hypot(px - cx, py - cy) <= safeR;
}

export function rectClearsRoundedNode(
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
  const corners: [boolean, number, number, number, number][] = [
    [x0 < r && y0 < r, x0, y0, r, r],
    [x1 > w - r && y0 < r, x1, y0, w - r, r],
    [x0 < r && y1 > h - r, x0, y1, r, h - r],
    [x1 > w - r && y1 > h - r, x1, y1, w - r, h - r],
  ];
  return corners.every(([inZone, px, py, cx, cy]) => !inZone || checkRoundedCorner(px, py, cx, cy, safeR));
}

export function clearsRoundedNodeBorder(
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

function splitCamelToken(tok: string): string[] {
  const out: string[] = [];
  let sub = "";
  for (let i = 0; i < tok.length; i++) {
    const c = tok[i];
    const prev = i > 0 ? tok[i - 1] : "";
    const isLowerOrDigitPrev = (prev >= "a" && prev <= "z") || (prev >= "0" && prev <= "9");
    if (i > 0 && c >= "A" && c <= "Z" && isLowerOrDigitPrev) {
      out.push(sub);
      sub = c;
    } else {
      sub += c;
    }
  }
  if (sub) out.push(sub);
  return out;
}

export function tokenizeNameForSplitting(label: string): string[] {
  const rawTokens: string[] = [];
  let cur = "";
  for (let i = 0; i < label.length; i++) {
    const ch = label[i];
    cur += ch;
    const isDelim = ch === "-" || ch === "_" || ch === "/" || ch === "." || ch === ":" || ch === " ";
    if (isDelim && i < label.length - 1) {
      rawTokens.push(cur);
      cur = "";
    }
  }
  if (cur) rawTokens.push(cur);

  const tokens: string[] = [];
  for (const tok of rawTokens) {
    if (tok.length > 10 && /^[A-Za-z0-9]+$/.test(tok)) {
      tokens.push(...splitCamelToken(tok));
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

export function isCleanTitlePartition(lines: string[], totalTokens: number): boolean {
  if (lines.length <= 1) return true;
  for (const raw of lines) {
    const ln = raw.trim();
    if (!ln) return false;
    if (/^tag:$/i.test(ln) && totalTokens > 2) return false;
    const alnum = ln.replace(/[^A-Za-z0-9]/g, "");
    const hasLetter = /[A-Za-z]/.test(alnum);
    if (alnum.length < 3 || (!hasLetter && alnum.length < 4)) return false;
  }
  return true;
}

function enumerateSmallPartitions(tokens: string[], maxLines: number): TitlePartition[] {
  const n = tokens.length;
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
      const brokeColon = end < n - 1 && tokens[end].endsWith(":");
      acc.push(built.trim());
      dfs(end + 1, colonSplit || brokeColon);
      acc.pop();
    }
  };
  dfs(0, false);
  return out;
}

interface DpEntry {
  maxW: number;
  sumSq: number;
  lines: string[];
  colonSplit: boolean;
}

function buildSegmentTables(
  tokens: string[],
  measurer: TextMeasurer,
): { segText: string[][]; segWidth: number[][] } {
  const n = tokens.length;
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
  return { segText, segWidth };
}

function findBestDpEntry(
  k: number,
  end: number,
  n: number,
  prevRow: (DpEntry | null)[],
  tokens: string[],
  segText: string[][],
  segWidth: number[][],
): DpEntry | null {
  let best: DpEntry | null = null;
  for (let start = k - 1; start < end; start++) {
    const prev = prevRow[start];
    if (!prev) continue;
    const ln = segText[start][end - 1];
    if ((k > 1 || end < n) && !isCleanTitlePartition([ln], n)) continue;
    const w = segWidth[start][end - 1];
    const maxW = Math.max(prev.maxW, w);
    const sumSq = prev.sumSq + w * w;
    const brokeColon = end < n && tokens[end - 1].endsWith(":");
    const better =
      !best ||
      maxW < best.maxW - 0.5 ||
      (Math.abs(maxW - best.maxW) <= 0.5 && sumSq < best.sumSq);
    if (better) {
      best = { maxW, sumSq, lines: [...prev.lines, ln], colonSplit: prev.colonSplit || brokeColon };
    }
  }
  return best;
}

function dpLongPartitions(
  label: string,
  tokens: string[],
  maxLines: number,
  measurer: TextMeasurer,
): TitlePartition[] {
  const n = tokens.length;
  const { segText, segWidth } = buildSegmentTables(tokens, measurer);
  const dp: (DpEntry | null)[][] = Array.from({ length: maxLines + 1 }, () =>
    Array.from({ length: n + 1 }, (): DpEntry | null => null),
  );
  dp[0][0] = { maxW: 0, sumSq: 0, lines: [], colonSplit: false };

  for (let k = 1; k <= maxLines; k++) {
    for (let end = k; end <= n; end++) {
      dp[k][end] = findBestDpEntry(k, end, n, dp[k - 1], tokens, segText, segWidth);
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

export function generateTitlePartitions(label: string, measurer: TextMeasurer): TitlePartition[] {
  const tokens = tokenizeNameForSplitting(label);
  if (tokens.length <= 1) return [{ lines: [label], colonSplit: false }];
  const maxLines = Math.min(MAX_TITLE_SPLIT_LINES, tokens.length);
  if (tokens.length <= 9) {
    const out = enumerateSmallPartitions(tokens, maxLines);
    return out.length > 0 ? out : [{ lines: [label], colonSplit: false }];
  }
  return dpLongPartitions(label, tokens, maxLines, measurer);
}

export interface NodeLabelAndLoopLayout {
  lines: string[];
  fontSize: number;
  wrap: boolean;
  loopX: number;
  loopY: number;
  loopSize: number;
  spacingRight: number;
  spacingTop: number;
}

type PlacementCandidate = Omit<NodeLabelAndLoopLayout, "lines" | "fontSize" | "wrap">;

interface LabelBoxContext {
  nodeW: number;
  nodeH: number;
  textMarginX: number;
  textMarginY: number;
  cornerMargin: number;
  measurer: TextMeasurer;
}

function lineBoundsY(lineCount: number, fs: number, centerY: number, idx: number) {
  const lh = Math.round(fs * LABEL_LINE_HEIGHT);
  const textHeight = fs + (lineCount - 1) * lh;
  const baseline = centerY + fs - 1 - textHeight * 0.5 + idx * lh;
  return { top: baseline - fs * 0.86, bottom: baseline + fs * 0.22 };
}

function linesFitBox(
  lines: string[],
  safeWs: number[],
  fs: number,
  centerX: number,
  centerY: number,
  ctx: LabelBoxContext,
): boolean {
  for (let i = 0; i < lines.length; i++) {
    const w = safeWs[i];
    const x0 = centerX - w * 0.5;
    const x1 = centerX + w * 0.5;
    if (x0 < ctx.textMarginX || x1 > ctx.nodeW - ctx.textMarginX) return false;
    const { top: y0, bottom: y1 } = lineBoundsY(lines.length, fs, centerY, i);
    if (y0 < ctx.textMarginY || y1 > ctx.nodeH - ctx.textMarginY) return false;
    if (!rectClearsRoundedNode(x0, y0, x1, y1, ctx.nodeW, ctx.nodeH, ctx.cornerMargin)) {
      return false;
    }
  }
  return true;
}

function binaryMaxPlacement<T>(tryFn: (fs: number) => T | null): { fs: number; val: T } | null {
  const minVal = tryFn(MIN_FONT);
  if (!minVal) return null;
  let lo = MIN_FONT;
  let hi = MAX_FONT;
  let best = minVal;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const res = tryFn(mid);
    if (res) {
      lo = mid;
      best = res;
    } else {
      hi = mid - 1;
    }
  }
  return { fs: lo, val: best };
}

function tryBesidePlacement(
  lines: string[],
  fs: number,
  ctx: LabelBoxContext,
): PlacementCandidate | null {
  const safeWs = lines.map((ln) => ctx.measurer.measureWidth(ln, fs, true) * 1.05);
  const titleVisW = ctx.measurer.measureWidth(lines[0] ?? "", fs, true) * 1.03;
  const loopSize = selfLoopIconSize(fs);
  const inkInset = loopSize * (2.5 / 24);

  const centeredLoopX = ctx.nodeW * 0.5 + titleVisW * 0.5 + SELF_LOOP_INLINE_GAP;
  const inlineRightMargin = Math.max(10, Math.round(ctx.nodeW * 0.09));
  const maxLoopX = ctx.nodeW - inlineRightMargin - (loopSize - inkInset);
  const neededShift = Math.max(0, centeredLoopX - maxLoopX);
  const maxShift = (loopSize + SELF_LOOP_INLINE_GAP) * 0.5;
  if (neededShift > maxShift + 0.5) return null;

  const spacingRight = Math.round(Math.min(maxShift, neededShift) * 2);
  const textCenterX = ctx.nodeW * 0.5 - spacingRight * 0.5;
  if (!linesFitBox(lines, safeWs, fs, textCenterX, ctx.nodeH * 0.5, ctx)) return null;

  const loopX = textCenterX + titleVisW * 0.5 + SELF_LOOP_INLINE_GAP;
  const line0Y = lineBoundsY(lines.length, fs, ctx.nodeH * 0.5, 0);
  const titleCenterY = (line0Y.top + line0Y.bottom) * 0.5;
  const loopY = Math.max(
    SELF_LOOP_EDGE_MARGIN - inkInset,
    Math.min(ctx.nodeH - loopSize - SELF_LOOP_EDGE_MARGIN + inkInset, titleCenterY - loopSize * 0.5),
  );
  if (!clearsRoundedNodeBorder(loopX, loopY, loopSize, ctx.nodeW, ctx.nodeH, SELF_LOOP_EDGE_MARGIN)) {
    return null;
  }
  if (lines.length > 1) {
    const line1Y = lineBoundsY(lines.length, fs, ctx.nodeH * 0.5, 1);
    const line1Right = textCenterX + ctx.measurer.measureWidth(lines[1], fs, true) * 1.03 * 0.5;
    if (loopY + loopSize - inkInset > line1Y.top - 2 && loopX + inkInset < line1Right + 3) {
      return null;
    }
  }
  return { loopX, loopY, loopSize, spacingRight, spacingTop: 0 };
}

function tryAbovePlacement(
  lines: string[],
  fs: number,
  ctx: LabelBoxContext,
): PlacementCandidate | null {
  const safeWs = lines.map((ln) => ctx.measurer.measureWidth(ln, fs, true) * 1.05);
  const visWs = lines.map((ln) => ctx.measurer.measureWidth(ln, fs, true) * 1.03);
  const loopSize = selfLoopIconSize(fs);
  const inkInset = loopSize * (2.5 / 24);
  const minTopInk = Math.max(SELF_LOOP_EDGE_MARGIN + 2, ctx.textMarginY);

  const unshiftedTop = lineBoundsY(lines.length, fs, ctx.nodeH * 0.5, 0).top;
  const neededDown = Math.max(0, minTopInk - (unshiftedTop - loopSize - SELF_LOOP_ABOVE_GAP + inkInset));
  const maxDown = (loopSize + SELF_LOOP_ABOVE_GAP) * 0.5;
  if (neededDown > maxDown + 0.5) return null;

  const spacingTop = Math.round(Math.min(maxDown, neededDown) * 2);
  const textCenterY = ctx.nodeH * 0.5 + spacingTop * 0.5;
  if (!linesFitBox(lines, safeWs, fs, ctx.nodeW * 0.5, textCenterY, ctx)) return null;

  const loopY = lineBoundsY(lines.length, fs, textCenterY, 0).top - loopSize - SELF_LOOP_ABOVE_GAP;
  const wallInsetX = Math.max(12, Math.round(ctx.nodeW * 0.11));
  const maxLoopX = ctx.nodeW - wallInsetX - (loopSize - inkInset);
  const minLoopX = Math.max(SELF_LOOP_EDGE_MARGIN, (ctx.nodeW - loopSize) * 0.5);
  const line0Right = ctx.nodeW * 0.5 + (visWs[0] ?? 0) * 0.5;
  const maxBlockRight = ctx.nodeW * 0.5 + Math.max(...visWs, 0) * 0.5;
  const anchorRight = Math.min(maxBlockRight, line0Right + loopSize * 0.5);
  const loopX = Math.max(minLoopX, Math.min(maxLoopX, anchorRight - (loopSize - inkInset)));
  if (!clearsRoundedNodeBorder(loopX, loopY, loopSize, ctx.nodeW, ctx.nodeH, SELF_LOOP_EDGE_MARGIN)) {
    return null;
  }
  return { loopX, loopY, loopSize, spacingRight: 0, spacingTop };
}

function evaluateCandidateLines(
  lines: string[],
  hasLoopIcon: boolean,
  ctx: LabelBoxContext,
): { fontSize: number; wrap: boolean; placement: PlacementCandidate } {
  if (!hasLoopIcon) {
    const plain = binaryMaxPlacement((fs) => {
      const safeWs = lines.map((ln) => ctx.measurer.measureWidth(ln, fs, true) * 1.05);
      return linesFitBox(lines, safeWs, fs, ctx.nodeW * 0.5, ctx.nodeH * 0.5, ctx) ? true : null;
    });
    const fs = plain ? plain.fs : MIN_FONT;
    const sz = selfLoopIconSize(fs);
    return {
      fontSize: fs,
      wrap: !plain,
      placement: {
        loopX: ctx.nodeW - sz - SELF_LOOP_EDGE_MARGIN,
        loopY: SELF_LOOP_EDGE_MARGIN,
        loopSize: sz,
        spacingRight: 0,
        spacingTop: 0,
      },
    };
  }

  const besideBest = binaryMaxPlacement((fs) => tryBesidePlacement(lines, fs, ctx));
  const aboveBest = binaryMaxPlacement((fs) => tryAbovePlacement(lines, fs, ctx));
  const besideBonus = besideBest && besideBest.fs >= 16 ? 5 : 1;

  if (aboveBest && (!besideBest || aboveBest.fs > besideBest.fs + besideBonus)) {
    return { fontSize: aboveBest.fs, wrap: false, placement: aboveBest.val };
  }
  if (besideBest) {
    return { fontSize: besideBest.fs, wrap: false, placement: besideBest.val };
  }
  const fallbackSize = selfLoopIconSize(MIN_FONT);
  return {
    fontSize: MIN_FONT,
    wrap: true,
    placement: {
      loopX: Math.max(SELF_LOOP_EDGE_MARGIN, ctx.nodeW - fallbackSize - SELF_LOOP_EDGE_MARGIN),
      loopY: SELF_LOOP_EDGE_MARGIN,
      loopSize: fallbackSize,
      spacingRight: Math.round(fallbackSize + SELF_LOOP_INLINE_GAP),
      spacingTop: 0,
    },
  };
}

/**
 * Jointly choose the optimal line-splitting of `titleLabel`, font size,
 * and text-proximate self-loop icon coordinates.
 */
export function computeNodeLabelAndLoop(
  titleLabel: string,
  sublabel: string | undefined,
  nodeW: number,
  nodeH: number,
  hasLoopIcon: boolean,
  measurer: TextMeasurer,
): NodeLabelAndLoopLayout {
  const ctx: LabelBoxContext = {
    nodeW,
    nodeH,
    textMarginX: nodeW <= 140 ? 6 : Math.min(18, Math.round(6 + (nodeW - 140) * 0.08)),
    textMarginY: nodeH <= 60 ? 4 : Math.min(20, Math.round(4 + (nodeH - 60) * 0.09)),
    cornerMargin: Math.max(5, Math.min(12, Math.round(Math.min(nodeW, nodeH) * 0.06))),
    measurer,
  };

  const partitions = generateTitlePartitions(titleLabel, measurer);
  let bestChoice: { score: number; result: NodeLabelAndLoopLayout } | null = null;
  for (const part of partitions) {
    const candidateLines = sublabel ? [...part.lines, sublabel] : part.lines;
    const evalRes = evaluateCandidateLines(candidateLines, hasLoopIcon, ctx);
    const titleWs12 = part.lines.map((ln) => measurer.measureWidth(ln, 12, true));
    const maxW12 = Math.max(...titleWs12, 1);
    const minW12 = Math.min(...titleWs12, maxW12);
    const score =
      evalRes.fontSize -
      (part.lines.length - 1) * 1.6 -
      (part.colonSplit ? 1.5 : 0) -
      ((maxW12 - minW12) * 0.01 + maxW12 * 0.002);
    if (!bestChoice || score > bestChoice.score) {
      bestChoice = {
        score,
        result: { lines: candidateLines, fontSize: evalRes.fontSize, wrap: evalRes.wrap, ...evalRes.placement },
      };
    }
  }
  if (!bestChoice) {
    throw new Error("No label partition candidates evaluated");
  }
  return bestChoice.result;
}
