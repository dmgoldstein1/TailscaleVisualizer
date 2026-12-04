import { aclSpecKey } from "@/lib/aclSpecs";
import {
  buildAclSpecVisuals,
  UNRESTRICTED_ACL_COLOR,
  type AclSpecVisual,
} from "@/lib/aclSpecStyles";
import {
  computeAnchorRevision,
  computeGraphRevision,
  loadPersistedAnchors,
  type LayoutInputEdge,
  type LayoutInputGraph,
  type LayoutInputNode,
  type StoredAnchorEntry,
  type ViewKind,
} from "@/lib/layoutEngine";
import { shortDeviceName } from "@/lib/networkUtils";
import type { AclLink, Device } from "@shared/schema";
import type { NodeLoopLine } from "../NetworkTopology";
import { BUNDLED_MULTI_RULE_COLOR, type EdgeGroupingMode } from "./canvasPreferences";
import { stableNodeIdFor } from "./waypointPersistence";

interface GroupedAclEdge {
  fromTailscaleId: string;
  toTailscaleId: string;
  specKey: string;
  vias: string[];
  details: string[];
}

function slugRuleKey(s: string): string {
  const dashed = s.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  let start = 0;
  let end = dashed.length;
  while (start < end && dashed[start] === "-") start++;
  while (end > start && dashed[end - 1] === "-") end--;
  return dashed.slice(start, end) || "rule";
}

function uniqueEdgeId(base: string, usedIds: Set<string>): string {
  let id = base;
  for (let n = 2; usedIds.has(id); n++) id = `${base}-${n}`;
  usedIds.add(id);
  return id;
}

function dedupeAclEdges(
  aclLinks: AclLink[],
  deviceByStableId: Map<string, Device>,
): GroupedAclEdge[] {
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
  return [...groupedAclMap.values()];
}

function collectSpecKeysForPalette(
  groupedAclEdges: GroupedAclEdge[],
  nodeLoops?: Map<number, NodeLoopLine[]>,
): string[] {
  const keys = groupedAclEdges.map((g) => g.specKey);
  if (nodeLoops) {
    for (const loops of nodeLoops.values()) {
      for (const lp of loops) {
        if (lp.specKey) keys.push(lp.specKey);
      }
    }
  }
  return keys;
}

function buildInputNodes(
  devices: Device[],
  anchors: Map<string, StoredAnchorEntry>,
  specVisuals: ReturnType<typeof buildAclSpecVisuals>,
  nodeLoops?: Map<number, NodeLoopLine[]>,
): LayoutInputNode[] {
  return devices.map((d) => {
    const sid = stableNodeIdFor(d);
    const anchor = anchors.get(sid);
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
}

function makeSingleRuleEdge(
  rule: GroupedAclEdge,
  labelByStableId: Map<string, string>,
  specVisuals: ReturnType<typeof buildAclSpecVisuals>,
  usedIds: Set<string>,
): LayoutInputEdge {
  const visual = specVisuals.byKey.get(rule.specKey);
  const id = uniqueEdgeId(
    `acl-${rule.fromTailscaleId}-${rule.toTailscaleId}-${slugRuleKey(rule.specKey)}`,
    usedIds,
  );
  const sName = labelByStableId.get(rule.fromTailscaleId) ?? rule.fromTailscaleId;
  const tName = labelByStableId.get(rule.toTailscaleId) ?? rule.toTailscaleId;
  const label = visual?.label ?? rule.specKey;
  const detailPart = rule.details.length > 0 ? ` (${rule.details.join("; ")})` : "";
  const viaPart = rule.vias.length > 0 ? ` · via ${rule.vias.join(", ")}` : "";
  return {
    id,
    sourceId: rule.fromTailscaleId,
    targetId: rule.toTailscaleId,
    directed: true,
    kind: "acl",
    specKey: rule.specKey,
    bundleSpecKeys: [rule.specKey],
    bundleRuleCount: 1,
    label,
    tooltip: `${sName} → ${tName} · ${label}${detailPart}${viaPart}`,
    color: visual?.color ?? UNRESTRICTED_ACL_COLOR,
    strokeWidth: visual?.strokeWidth ?? 1.75,
    dashed: visual?.dashed ?? false,
    dashPattern: visual?.dashPattern,
    arrowWidth: 8,
    arrowLength: 10,
  };
}

function buildBundledInputEdges(
  groupedAclEdges: GroupedAclEdge[],
  labelByStableId: Map<string, string>,
  specVisuals: ReturnType<typeof buildAclSpecVisuals>,
  usedIds: Set<string>,
): LayoutInputEdge[] {
  const pairRuleMap = new Map<string, GroupedAclEdge[]>();
  for (const g of groupedAclEdges) {
    const pk = `${g.fromTailscaleId}\0${g.toTailscaleId}`;
    const list = pairRuleMap.get(pk) ?? [];
    list.push(g);
    pairRuleMap.set(pk, list);
  }
  const catRank = (c?: string) => (c === "all" ? 0 : c === "ssh" ? 1 : c === "ports" ? 2 : 3);
  const out: LayoutInputEdge[] = [];

  for (const list of pairRuleMap.values()) {
    const ordered = [...list].sort((a, b) => {
      const va = specVisuals.byKey.get(a.specKey);
      const vb = specVisuals.byKey.get(b.specKey);
      return catRank(va?.category) - catRank(vb?.category) || a.specKey.localeCompare(b.specKey);
    });
    if (ordered.length === 1) {
      out.push(makeSingleRuleEdge(ordered[0], labelByStableId, specVisuals, usedIds));
      continue;
    }
    const first = ordered[0];
    const sName = labelByStableId.get(first.fromTailscaleId) ?? first.fromTailscaleId;
    const tName = labelByStableId.get(first.toTailscaleId) ?? first.toTailscaleId;
    const specKeys = ordered.map((g) => g.specKey);
    const specLabels = ordered.map((g) => specVisuals.byKey.get(g.specKey)?.label ?? g.specKey);
    const hasAll = ordered.some((g) => specVisuals.byKey.get(g.specKey)?.category === "all");
    const id = uniqueEdgeId(
      `acl-${first.fromTailscaleId}-${first.toTailscaleId}-bundle-${ordered.length}`,
      usedIds,
    );
    out.push({
      id,
      sourceId: first.fromTailscaleId,
      targetId: first.toTailscaleId,
      directed: true,
      kind: "acl",
      specKey: "bundle",
      bundleSpecKeys: ["bundle", ...specKeys],
      bundleRuleCount: ordered.length,
      label: hasAll ? `All +${ordered.length - 1}` : `${ordered.length} rules`,
      tooltip: `${sName} → ${tName} (${ordered.length} rules): ${specLabels.join(", ")}`,
      color: BUNDLED_MULTI_RULE_COLOR,
      strokeWidth: 2.4,
      dashed: false,
      arrowWidth: 9,
      arrowLength: 10,
    });
  }
  return out;
}

export function buildConstrainedInputGraph(params: {
  viewKind: ViewKind;
  devices: Device[];
  deviceByStableId: Map<string, Device>;
  aclLinks: AclLink[];
  nodeLoops?: Map<number, NodeLoopLine[]>;
  globalSpecKeys?: string[];
  groupingMode: EdgeGroupingMode;
}): {
  inputGraph: LayoutInputGraph;
  aclLegend: AclSpecVisual[];
  storageWarning: string | null;
} {
  const loaded = loadPersistedAnchors(params.viewKind);
  const storageWarning = loaded.warning && loaded.degraded ? loaded.warning : null;

  const groupedAclEdges = dedupeAclEdges(params.aclLinks, params.deviceByStableId);
  const specVisuals = buildAclSpecVisuals(
    collectSpecKeysForPalette(groupedAclEdges, params.nodeLoops),
    params.globalSpecKeys,
  );
  const inputNodes = buildInputNodes(params.devices, loaded.anchors, specVisuals, params.nodeLoops);
  const labelByStableId = new Map(
    params.devices.map((d) => [stableNodeIdFor(d), shortDeviceName(d.name)]),
  );
  const usedIds = new Set<string>();
  const inputEdges =
    params.groupingMode === "bundled"
      ? buildBundledInputEdges(groupedAclEdges, labelByStableId, specVisuals, usedIds)
      : groupedAclEdges.map((g) => makeSingleRuleEdge(g, labelByStableId, specVisuals, usedIds));

  return {
    inputGraph: {
      view: params.viewKind,
      nodes: inputNodes,
      edges: inputEdges,
      graphRevision: computeGraphRevision(inputNodes, inputEdges),
      anchorRevision: computeAnchorRevision(loaded.anchors),
      seed: 42,
    },
    aclLegend: specVisuals.legend,
    storageWarning,
  };
}
