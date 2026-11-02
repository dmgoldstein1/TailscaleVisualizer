import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ZoomIn, ZoomOut, Maximize2, RotateCcw, Info, Download, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  Tooltip,
  TooltipTrigger,
  TooltipContent,
} from "@/components/ui/tooltip";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { AdjacencyMatrix } from "@/components/AdjacencyMatrix";
import {
  VIEW_W,
  VIEW_H,
  LAYOUTS,
  NODE_NAME_FONT_SIZE,
  NODE_IP_FONT_SIZE,
  NODE_NAME_LINE_H,
  NODE_IP_LINE_H,
  computeLayout,
  neighborsOf,
  orthogonalPath,
  bundledPath,
  trimLineToNodes,
  BORDER_GAP,
  aggregateEdges,
  groupKeyFor,
  groupLabelFor,
  groupCodeFor,
  estimateTextWidth,
  nudgeBadgeCenter,
  boxIsFree,
  measureNodeBox,
  nodeFirstBaseline,
  ACL_SPEC_PALETTE,
  groupAclSpecs,
  aclSpecLabel,
  assignAclSpecColors,
  toSmallMarkerId,
  pairLaneOffsets,
  shiftPairPerpendicular,
  spreadEdgeEnds,
  reconcilePairLanes,
  resolveSharedCrossings,
  allocateAnchorFaces,
  floatHiddenHeads,
  fitMarkersToLength,
  trianglePenetrationDepth,
  NODE_HEAD_MARGIN,
  separateHeadTips,
  markerHeadTriangle,
  headTrianglesIntersect,
  type HeadTriangle,
  type EdgeEndInput,
  type LayoutMode,
  type LayoutResult,
  type ObstacleRect,
  type XY,
} from "@/lib/graphLayouts";
import { shortDeviceName } from "@/lib/networkUtils";
import type { Device, Connection, AclLink } from "@shared/schema";

/** Minimum chord distance between two edge attachment points on the
 *  same node border. Sized above the widest stroke-scaled arrowhead
 *  (marker 6 wide × strokeWidth 2 = 12): parallel arrivals sharing a
 *  node need the full head width plus margin, or their bodies overlap
 *  no matter how tip relaxation nudges them. Hub nodes with more ends
 *  than the circle holds fall back to equal spacing in the spreader. */
const EDGE_END_MIN_SEP = 14;

/** One rendered edge line with anti-overlap-spread endpoints. */
interface RenderedEdgeLine {
  key: string;
  kind: "mesh" | "acl" | "spec";
  /** Endpoint device ids (unordered) — powers line-hover isolation. */
  a: number;
  b: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  stroke: string;
  strokeWidth: number;
  strokeDasharray: string;
  markerStart?: string;
  markerEnd?: string;
  opacity: number;
  title: string | null;
}

/**
 * A self-access loop rendered as a semicircular arc outside one node
 * (Tag Topology intra-tag permissions: distinct members of the tag
 * reaching each other). Loops fan across whichever face of the node has
 * room, overlapping their neighbor by about half instead of nesting.
 * Styling mirrors the pair-edge rules — gray solid for an all-traffic
 * grant with a live mesh session, blue dashed when permitted but idle,
 * one colored arc per distinct `proto|ports` spec — so loop colors
 * always match the edge legend. Direction is ambiguous at tag
 * granularity, so each arc carries a single cosmetic return head: a
 * bent triangle centered on the ARC itself — its base is a radial
 * cross-section of the loop (the shaft bisects it) and its tip
 * continues along the end tangent but stops just short of the node's
 * painted outline, so every head pixel stays visible at rest (the one
 * sanctioned overlap is a hovered node's CSS grow, which may cover a
 * head a bit) — and the head bends around the end of the curve instead
 * of standing rigidly on the tangent like the straight-line heads do.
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
   * permissions). Absent/empty in the device graph.
   */
  nodeLoops?: Map<number, NodeLoopLine[]>;
  /**
   * Pack degree-0 nodes (no mesh edges — e.g. unused tags) into a
   * compact corner grid instead of letting force repulsion scatter
   * them across the canvas. Tag Topology sets this; the device graph
   * leaves every node in the arrangement.
   */
  packIsolatedNodes?: boolean;
}

/** Small ⓘ button showing its explanation as a hover tooltip. */
function InfoTip({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Tooltip delayDuration={200}>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          className="text-muted-foreground hover:text-foreground shrink-0"
        >
          <Info className="h-3.5 w-3.5" />
        </button>
      </TooltipTrigger>
      <TooltipContent side="top" className="max-w-xs">
        {children}
      </TooltipContent>
    </Tooltip>
  );
}

/** Comprehensive definitions for every term shown in the legend below. */
const LEGEND_DEFINITIONS = {
  Connected:
    "Device status `connected` from the Tailscale sync. The node is online and reachable over the tailnet, rendered at full opacity in green. Its mesh sessions render as solid gray active edges; click the node for IP, OS, and last-seen details.",
  Unstable:
    "Device status `unstable` — recent presence flaps, missed keepalives, or a degraded path. The node pulses (2s animation) in yellow to draw attention while staying interactive. Its links may flip between solid active and darker dashed inactive as live updates arrive over /ws.",
  Offline:
    "Device status `disconnected` — the control plane reports it as not reachable and last-seen is stale. The node renders faded (50% opacity, muted gray) so its expected position is preserved. Live mesh lines to it go inactive (darker, dashed) or are omitted entirely when the ACL forbids the pair.",
  Coordinator:
    "Reference node (`isCoordinator`: first imported device or an exit node). Its hostname supplies the tailnet label and it seeds hierarchical / radial layouts as the traversal root. Rendered in Tailscale blue, overriding the status fill, so it stays identifiable even when its own status changes.",
  Active:
    "Live mesh session (`connection.status === 'active'`) where the ACL imposes no port restriction (`*`, `tcp:*`, `udp:*`) — or where no ACL data has been fetched yet. Solid gray (2px). The arrowhead(s) show the policy's permitted direction: one when the grant is one-way (the physical session's stored direction is ignored — whoever initiated the tunnel says nothing about what the policy allows), two when both directions are permitted. Hover the line itself for the permitting rules (`via acls[i]`). Inactive sessions use the same hue, darker and dashed.",
  PermittedIdle:
    "Allowed by the tailnet ACL but with no current mesh session — typically an offline, idle, or on-demand peer. Blue dashed (1.5px, `6 3`) with arrowheads showing the allowed direction (double-headed when both directions are permitted). Dialing would succeed without a policy change.",
  AclColors:
    "Each distinct `proto:ports` restriction gets a deterministic color (spec keys sorted, drawn from the palette). One parallel line per spec, fanned together with the pair's gray all-traffic line — or its blue idle line — which takes the first fan slot, so no two lines ever stack exactly on top of each other: solid when the pair also has a live mesh link, dashed when permitted-but-idle. Tailscale SSH always keeps its own line because login capability is distinct from open ports. Hover any line for its source rules and direction.",
  SelfAccess:
    "A loop arcing outside a tag node means distinct members of that tag are permitted to reach each other — the tag can communicate with itself. Loops fan across whichever side of the node has room (overlapping rings rather than a nested stack). Colors follow the same rules as pair edges: gray solid for all traffic over a live mesh session (darker dashed when that session is inactive), blue dashed when permitted but idle, one spec-colored arc per distinct `proto:ports` restriction (Tailscale SSH keeps its own arc). Hover a loop for its source rules.",
} as const;

/** Per-spec definition for a dynamic ACL color entry (`proto|ports` key). */
function aclSpecDefinition(key: string): string {
  const sep = key.indexOf("|");
  const proto = sep < 0 ? "*" : key.slice(0, sep);
  const ports = sep < 0 ? "*" : key.slice(sep + 1);
  if (proto === "ssh") {
    return "Tailscale SSH login permitted — distinct from TCP/22 network access. Requires both a port-22 network rule and an `ssh` rule; the line tooltip names allowed local users (`as …`). Keeps its own line even when all traffic is also allowed.";
  }
  if (ports === "*") {
    if (proto === "*")
      return "Unrestricted: all protocols and ports permitted. Renders as the gray mesh edge rather than a colored line, unless paired with an SSH line.";
    return `All ${proto.toUpperCase()} traffic permitted, any port. Parallel colored line — solid when a live mesh session exists for the pair, dashed when idle. Hover the line for its source rules and direction.`;
  }
  if (proto === "*")
    return `Only ports ${ports} permitted, any protocol. Parallel colored line — solid with a live mesh session, dashed when permitted-but-idle. Hover the line for its source rules and direction.`;
  return `Only ${proto.toUpperCase()} ${ports} permitted (e.g. ${proto} ${ports}). Parallel colored line — solid with a live mesh session, dashed when permitted-but-idle. Hover the line for its source rules and direction.`;
}

/** Render `code` spans inside a plain definition string as <code>. */
function RichDefinition({ text }: { text: string }) {
  const parts = text.split("`");
  return (
    <>
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <code
            key={i}
            className="rounded bg-muted px-1 py-px font-mono text-[11px] text-foreground"
          >
            {part}
          </code>
        ) : (
          <span key={i}>{part}</span>
        ),
      )}
    </>
  );
}

/** Strip backticks for screen-reader labels (they would be read aloud). */
function plainLabel(term: string, definition: ReactNode): string {
  if (typeof definition !== "string") return term;
  return `${term} — ${definition.replaceAll("`", "")}`;
}

/** One legend row wrapped in a hover tooltip showing its full definition. */
function LegendItem({
  term,
  definition,
  children,
}: {
  term: string;
  definition: ReactNode;
  children: ReactNode;
}) {
  return (
    <Tooltip delayDuration={200}>
      <TooltipTrigger asChild>
        <div
          className="flex items-center space-x-2 cursor-help"
          tabIndex={0}
          aria-label={plainLabel(term, definition)}
        >
          {children}
          <Info className="h-3 w-3 text-muted-foreground/60 shrink-0" />
        </div>
      </TooltipTrigger>
      <TooltipContent side="right" className="max-w-xs">
        <p className="text-xs font-medium mb-1">{term}</p>
        <div className="text-xs text-muted-foreground leading-snug">
          {typeof definition === "string" ? (
            <RichDefinition text={definition} />
          ) : (
            definition
          )}
        </div>
      </TooltipContent>
    </Tooltip>
  );
}

interface PositionedDevice extends Device {
  layoutX: number;
  layoutY: number;
}

const MIN_SCALE = 0.5;
const MAX_SCALE = 2.5;
const CLICK_DRAG_THRESHOLD_PX = 5;

/** Canonical key for an unordered device pair. */
function pairKeyOf(a: number, b: number): string {
  return a < b ? `${a}>${b}` : `${b}>${a}`;
}

/** Layout id deep-linked via `?layout=<id>`, or null when not deep-linked. */
function deepLinkedLayoutMode(): LayoutMode | null {
  const q = new URLSearchParams(window.location.search).get("layout");
  if (q && (LAYOUTS.some((l) => l.id === q) as boolean)) return q as LayoutMode;
  return null;
}

/** Initial visualization method when the URL deep-links none. */
function initialLayoutMode(): LayoutMode {
  return deepLinkedLayoutMode() ?? "force";
}

/** Preset slot ids for the visualization-bar Layout A/B column. */
type PresetSlot = "A" | "B";

/** All user-changeable view parameters captured by a Layout preset. */
interface SavedLayout {
  layoutMode: LayoutMode;
  aggregate: boolean;
  focusOn: boolean;
  expanded: string[];
  scale: number;
  pan: { x: number; y: number };
  nodeOffsets: [number, { x: number; y: number }][];
}

const LAYOUT_PRESET_KEY = "tailscale-viz-layout-presets-v1";

/** Load persisted A/B presets (null slots when absent or invalid). */
function loadLayoutPresets(
  storageKey: string = LAYOUT_PRESET_KEY,
): Record<PresetSlot, SavedLayout | null> {
  const empty = { A: null, B: null } as Record<PresetSlot, SavedLayout | null>;
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return empty;
    const parsed = JSON.parse(raw) as Partial<Record<PresetSlot, SavedLayout>>;
    return {
      A: parseSavedLayout(parsed.A) ?? null,
      B: parseSavedLayout(parsed.B) ?? null,
    };
  } catch {
    return empty;
  }
}

/** Validate an unknown value as a SavedLayout file payload (null if invalid). */
function parseSavedLayout(data: unknown): SavedLayout | null {
  if (!data || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  if (!LAYOUTS.some((l) => l.id === d.layoutMode)) return null;
  if (typeof d.aggregate !== "boolean" || typeof d.focusOn !== "boolean")
    return null;
  if (!Array.isArray(d.expanded) || !d.expanded.every((e) => typeof e === "string"))
    return null;
  if (typeof d.scale !== "number" || !(d.scale >= 0.1 && d.scale <= 10))
    return null;
  const pan = d.pan as { x?: unknown; y?: unknown } | undefined;
  if (!pan || typeof pan.x !== "number" || typeof pan.y !== "number") return null;
  if (
    !Array.isArray(d.nodeOffsets) ||
    !d.nodeOffsets.every(
      (e) =>
        Array.isArray(e) &&
        e.length === 2 &&
        typeof e[0] === "number" &&
        e[1] !== null &&
        typeof e[1] === "object" &&
        typeof (e[1] as { x?: unknown }).x === "number" &&
        typeof (e[1] as { y?: unknown }).y === "number",
    )
  )
    return null;
  return {
    layoutMode: d.layoutMode as LayoutMode,
    aggregate: d.aggregate,
    focusOn: d.focusOn,
    expanded: d.expanded as string[],
    scale: d.scale,
    pan: { x: pan.x, y: pan.y },
    nodeOffsets: d.nodeOffsets as SavedLayout["nodeOffsets"],
  };
}

/**
 * Live-view snapshot of the last displayed state per `presetStorageKey`
 * (module memory, not persistent storage). Radix Tabs unmounts the
 * inactive tab panel, so leaving Network Topology / Tag Topology
 * discards every in-memory view parameter; the component's next mount
 * replays this snapshot so a round-trip through another tab is lossless
 * — whether or not that view was saved into a Layout A/B slot.
 * Deliberately session-scoped: a fresh page load starts with a clean
 * autofit (explicit Layout Apply is what survives reloads via the
 * localStorage presets above).
 */
const liveViewStore = new Map<string, SavedLayout>();

/** Live-state snapshot this view had when it was last unmounted. */
function loadLiveView(storageKey: string): SavedLayout | null {
  const snap = liveViewStore.get(storageKey);
  return snap ? parseSavedLayout(snap) : null;
}

export function NetworkTopology({
  devices,
  connections,
  aclLinks,
  aclWarnings,
  aclUpdatedAt,
  onDeviceClick,
  presetStorageKey = LAYOUT_PRESET_KEY,
  nodeLoops,
  packIsolatedNodes = false,
}: NetworkTopologyProps) {
  const svgRef = useRef<SVGSVGElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  // Boot restore: reopening this view replays the live snapshot taken
  // when it was last on screen (captured once per mount, before the
  // state initializers below). A `?layout=` deep link is an explicit
  // intent, so no restore happens for it. The mount autofit effects
  // further down still run; the re-assert effect near them re-applies
  // the camera afterwards, and the persistence effect (below) keeps the
  // store current whenever any user-changeable parameter changes.
  const bootViewRef = useRef<SavedLayout | null | undefined>(undefined);
  if (bootViewRef.current === undefined) {
    bootViewRef.current =
      deepLinkedLayoutMode() === null ? loadLiveView(presetStorageKey) : null;
  }
  const bootView = bootViewRef.current;

  // View transform in viewBox units: screen(x) = pan + scale * x
  const [scale, setScale] = useState(bootView?.scale ?? 1);
  const [pan, setPan] = useState(bootView?.pan ?? { x: 0, y: 0 });
  // Per-node drag offsets in viewBox units (local only, never mutates props)
  const [nodeOffsets, setNodeOffsets] = useState<Map<number, { x: number; y: number }>>(
    () => new Map(bootView?.nodeOffsets ?? []),
  );

  // --- Visualization-method state (Graph-Drawing-Algorithms.md §1 + §5) ---
  const [layoutMode, setLayoutMode] = useState<LayoutMode>(
    () => bootView?.layoutMode ?? initialLayoutMode(),
  );
  // Edge aggregation (§2C): collapse inter-group links into one thick edge.
  const [aggregate, setAggregate] = useState(bootView?.aggregate ?? false);
  // Focus-plus-context (§2D): hovering a node dims non-neighbors.
  const [focusOn, setFocusOn] = useState(bootView?.focusOn ?? true);
  const [focusId, setFocusId] = useState<number | null>(null);
  // Line-hover isolation (§2D): hovering a rendered edge keeps that line
  // plus its two endpoint nodes lit while everything else fades. Takes
  // over from node focus on entry, and yields back on node entry.
  const [focusLine, setFocusLine] = useState<{
    key: string;
    a: number;
    b: number;
  } | null>(null);
  // True while a line hover is actively isolating the view.
  const lineFocusActive = focusOn && focusLine !== null;

  // Hover-intent delays (ms): fades start only once the cursor rests on
  // a line/node, and linger briefly after it leaves, so sweeping the
  // cursor across the graph never strobes the view.
  const FOCUS_ON_DELAY = 180;
  const FOCUS_OFF_DELAY = 150;
  const focusTimerRef = useRef<number | null>(null);
  const cancelFocusTimer = () => {
    if (focusTimerRef.current !== null) {
      window.clearTimeout(focusTimerRef.current);
      focusTimerRef.current = null;
    }
  };
  const scheduleFocus = (fn: () => void, delay: number) => {
    cancelFocusTimer();
    focusTimerRef.current = window.setTimeout(() => {
      focusTimerRef.current = null;
      fn();
    }, delay);
  };
  // A pending timer must never fire after unmount (tab switches).
  useEffect(() => () => cancelFocusTimer(), []);
  // Community supernodes: which clusters are expanded.
  const [expanded, setExpanded] = useState<Set<string>>(
    () => new Set(bootView?.expanded ?? []),
  );

  // Active gesture bookkeeping (refs so handlers stay fresh without re-binding)
  const gestureRef = useRef<
    | {
        kind: "pan" | "node";
        nodeId?: string;
        startClientX: number;
        startClientY: number;
        lastSvgX: number;
        lastSvgY: number;
        origOffsetX: number;
        origOffsetY: number;
        moved: boolean;
      }
    | null
  >(null);
  // Set when the user takes control of the camera (pan / zoom / node
  // drag). Automatic fits never run while it is set; switching methods
  // or tailnet membership resets it along with the view.
  const userMovedRef = useRef(false);
  // Set when a pointer gesture turned into a drag — next click is swallowed
  const suppressClickRef = useRef(false);
  const stateRef = useRef({ scale, pan });
  stateRef.current = { scale, pan };

  // Layout A/B presets: snapshot + restore of every user-changeable
  // visualization parameter (method, both switches, community expansion,
  // and the camera: zoom, pan, manual node drags). Persisted so Apply
  // survives reloads.
  const [presets, setPresets] = useState<Record<PresetSlot, SavedLayout | null>>(
    () => loadLayoutPresets(presetStorageKey),
  );
  // Set while applying a preset whose method differs: skips the
  // layoutMode effect's reset + autofit so the restored camera survives.
  const applyingPresetRef = useRef(false);

  const savePreset = useCallback(
    (slot: PresetSlot) => {
      const preset: SavedLayout = {
        layoutMode,
        aggregate,
        focusOn,
        expanded: [...expanded],
        scale,
        pan,
        nodeOffsets: [...nodeOffsets.entries()],
      };
      setPresets((prev) => {
        const next = { ...prev, [slot]: preset };
        try {
          localStorage.setItem(presetStorageKey, JSON.stringify(next));
        } catch {
          // Storage full/blocked: keep the in-memory preset only.
        }
        return next;
      });
    },
    [layoutMode, aggregate, focusOn, expanded, scale, pan, nodeOffsets, presetStorageKey],
  );

  const applyPreset = useCallback(
    (slot: PresetSlot) => {
      const preset = presets[slot];
      if (!preset) return;
      // The layoutMode effect clears drags + refits on method change;
      // suppress it only when the method actually changes, or the flag
      // would leak into the next genuine switch.
      applyingPresetRef.current = preset.layoutMode !== layoutMode;
      userMovedRef.current = true;
      setLayoutMode(preset.layoutMode);
      setAggregate(preset.aggregate);
      setFocusOn(preset.focusOn);
      setExpanded(new Set(preset.expanded));
      setScale(preset.scale);
      setPan(preset.pan);
      setNodeOffsets(new Map(preset.nodeOffsets));
    },
    [presets, layoutMode],
  );

  // File-based presets: download the slot (saved value, else a snapshot
  // of the live view) as JSON, and upload a JSON file back into a slot
  // (stored + applied) — fully independent of the server / localStorage.
  const snapshotPreset = useCallback(
    (): SavedLayout => ({
      layoutMode,
      aggregate,
      focusOn,
      expanded: [...expanded],
      scale,
      pan,
      nodeOffsets: [...nodeOffsets.entries()],
    }),
    [layoutMode, aggregate, focusOn, expanded, scale, pan, nodeOffsets],
  );

  // Live-view persistence: whenever any user-changeable parameter changes,
  // record the snapshot so this view's next mount (a tab round-trip
  // unmounts and remounts the component) shows exactly what was on
  // screen when it went away — preset-applied or freehand alike.
  useEffect(() => {
    liveViewStore.set(presetStorageKey, snapshotPreset());
  }, [snapshotPreset, presetStorageKey]);

  const downloadPreset = useCallback(
    (slot: PresetSlot) => {
      const preset = presets[slot] ?? snapshotPreset();
      const blob = new Blob([JSON.stringify(preset, null, 2)], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      const fileSlug = presetStorageKey.includes("tag")
        ? "tailscale-tag-layout"
        : "tailscale-layout";
      a.download = `${fileSlug}-${slot}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    },
    [presets, snapshotPreset, presetStorageKey],
  );

  const [importError, setImportError] = useState<string | null>(null);
  const fileInputRefs = useRef<Record<PresetSlot, HTMLInputElement | null>>({
    A: null,
    B: null,
  });

  const importPresetFile = useCallback(
    (slot: PresetSlot, file: File) => {
      file
        .text()
        .then((text) => {
          let raw: unknown;
          try {
            raw = JSON.parse(text);
          } catch {
            throw new Error("not valid JSON");
          }
          const parsed = parseSavedLayout(raw);
          if (!parsed) throw new Error("not a layout file (bad shape)");
          setPresets((prev) => {
            const next = { ...prev, [slot]: parsed };
            try {
              localStorage.setItem(presetStorageKey, JSON.stringify(next));
            } catch {
              // Storage full/blocked: keep the in-memory preset only.
            }
            return next;
          });
          applyingPresetRef.current = parsed.layoutMode !== layoutMode;
          userMovedRef.current = true;
          setLayoutMode(parsed.layoutMode);
          setAggregate(parsed.aggregate);
          setFocusOn(parsed.focusOn);
          setExpanded(new Set(parsed.expanded));
          setScale(parsed.scale);
          setPan(parsed.pan);
          setNodeOffsets(new Map(parsed.nodeOffsets));
          setImportError(null);
        })
        .catch((e: unknown) => {
          setImportError(
            `Could not import Layout ${slot}: ${e instanceof Error ? e.message : "unreadable file"}`,
          );
        });
    },
    [layoutMode, presetStorageKey],
  );

  // Status colors (nodes are rounded rects filled by status)
  const getStatusColor = (status: string) => {
    switch (status) {
      case "connected":
        return "var(--connected-green)";
      case "unstable":
        return "var(--warning-yellow)";
      case "disconnected":
        return "hsl(240, 5%, 65%)";
      default:
        return "hsl(240, 5%, 65%)";
    }
  };

  // Picker chrome fades when idle so the graph shows through; it
  // returns to full opacity while hovered or while its menu is open.
  const [pickerHot, setPickerHot] = useState(false);
  const [pickerMenuOpen, setPickerMenuOpen] = useState(false);

  // Legend chrome fades the same way so the graph shows through; it
  // returns to full opacity while hovered (which includes reading a
  // legend tooltip, since the tooltip trigger lives inside this div).
  const [legendHot, setLegendHot] = useState(false);

  // --- Layout computation -----------------------------------------------
  const expandedSet = useMemo(() => expanded, [expanded]);

  // Only layout-relevant inputs may trigger a re-solve. Presence polls
  // touch device.status every few hundred ms and every refresh re-creates
  // the payload objects — neither may move a node. The cache key covers
  // exactly what the layout consumes: visualization mode, device identity
  // (name/IP affect measured body sizes), edge endpoint topology, and
  // community collapse state. A device flipping online/offline therefore
  // re-solves nothing, so its node holds its position while its color
  // updates.
  const layoutInputKey = useMemo(() => {
    const devSig = devices
      .map((d) => `${d.id}:${d.name}:${d.ipAddress}`)
      .sort()
      .join("|");
    const edgeSig = [
      ...new Set(
        connections.map((c) => {
          const a = Math.min(c.fromDeviceId, c.toDeviceId);
          const b = Math.max(c.fromDeviceId, c.toDeviceId);
          return `${a}-${b}`;
        }),
      ),
    ]
      .sort()
      .join("|");
    const collapseSig = [...expandedSet].sort().join(",");
    return `${layoutMode}#${devSig}#${edgeSig}#${collapseSig}`;
  }, [devices, connections, expandedSet, layoutMode]);

  const [layoutNonce, setLayoutNonce] = useState(0);
  const layoutCacheRef = useRef<{
    key: string;
    result: LayoutResult;
  } | null>(null);
  const layoutResult = useMemo(() => {
    const cached = layoutCacheRef.current;
    if (cached && cached.key === layoutInputKey) return cached.result;
    // Incremental layout (§2E): the force solve is seeded from the
    // previous arrangement, so genuine topology changes relax from where
    // nodes already are. "Reset layout" clears the cache and the next
    // solve starts from the deterministic circle instead.
    const result = computeLayout(
      layoutMode,
      devices,
      connections,
      expandedSet,
      VIEW_W,
      VIEW_H,
      (d) => measureNodeBox(shortDeviceName(d.name), d.ipAddress, true),
      cached ? cached.result.positions : undefined,
    );
    layoutCacheRef.current = { key: layoutInputKey, result };
    return result;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layoutInputKey, layoutNonce, devices, connections, expandedSet, layoutMode]);

  // Layout modes with no per-node positional semantics: isolated nodes
  // may be packed into a corner grid without breaking a metaphor.
  // Compound / constraint / community arrange nodes deliberately
  // (containers, type columns, clusters), so packing stays off there.
  const PACKABLE_LAYOUTS: ReadonlySet<LayoutMode> = useMemo(
    () => new Set<LayoutMode>(["force", "hierarchical", "orthogonal", "radial", "bundled"]),
    [],
  );

  // --- Isolated-node packing (space efficiency) -------------------------
  // Degree-0 nodes (no mesh edges — e.g. unused tags) shape the force
  // arrangement not at all, yet all-pairs repulsion still scatters them
  // across the canvas, pushing connected nodes apart and wasting space.
  // When packIsolatedNodes is set, they are flowed into a compact block
  // (rows of variable-width nodes, capped block width) placed in the
  // corner with the least overlap over arranged nodes, each nudged
  // clear with the same spiral search badge pills use (no text is
  // involved, so the legibility contract is unaffected). A pure
  // function of the layout inputs, so caching, tweening, and the
  // presence-not-topology rule all keep working: the packed map simply
  // replaces the raw positions as the tween target.
  const displayPositions = useMemo(() => {
    if (
      !packIsolatedNodes ||
      layoutMode === "matrix" ||
      (layoutResult.groups?.length ?? 0) > 0 ||
      !PACKABLE_LAYOUTS.has(layoutMode)
    ) {
      return layoutResult.positions;
    }
    const degree = new Map<number, number>();
    for (const d of devices) degree.set(d.id, 0);
    for (const c of connections) {
      degree.set(c.fromDeviceId, (degree.get(c.fromDeviceId) ?? 0) + 1);
      degree.set(c.toDeviceId, (degree.get(c.toDeviceId) ?? 0) + 1);
    }
    const isolated = devices.filter((d) => (degree.get(d.id) ?? 0) === 0);
    if (isolated.length === 0) return layoutResult.positions;
    // Worst-case boxes (IP line assumed visible) so packed nodes clear
    // neighbors at any zoom level.
    const boxes = new Map<number, { w: number; h: number }>();
    for (const d of isolated) {
      boxes.set(
        d.id,
        measureNodeBox(shortDeviceName(d.name), d.ipAddress, true),
      );
    }
    // Obstacles: arranged (non-isolated) node rects at solved positions.
    const obstacles: ObstacleRect[] = [];
    for (const d of devices) {
      if ((degree.get(d.id) ?? 0) === 0) continue;
      const p = layoutResult.positions.get(d.id);
      if (!p) continue;
      const b = measureNodeBox(shortDeviceName(d.name), d.ipAddress, true);
      obstacles.push({ x: p.x - b.w / 2, y: p.y - b.h / 2, w: b.w, h: b.h });
    }
    const order = [...isolated].sort((a, b) => a.id - b.id);
    const GAP_X = 14;
    const GAP_Y = 12;
    const MARGIN = 48;
    // Flow rows left-to-right up to a capped block width so one
    // long-named tag cannot coarsen the whole grid.
    const MAX_BLOCK_W = 400;
    interface FlowRow {
      ids: number[];
      w: number;
      h: number;
    }
    const rows: FlowRow[] = [];
    for (const d of order) {
      const b = boxes.get(d.id)!;
      const w = b.w + GAP_X;
      const h = b.h + GAP_Y;
      const cur = rows[rows.length - 1];
      if (cur && cur.w + w <= MAX_BLOCK_W + GAP_X) {
        cur.ids.push(d.id);
        cur.w += w;
        cur.h = Math.max(cur.h, h);
      } else {
        rows.push({ ids: [d.id], w, h });
      }
    }
    const blockH = rows.reduce((s, r) => s + r.h, 0);
    const blockW = Math.max(...rows.map((r) => r.w));
    // Candidate top-left origins: the four corners. Score each by how
    // many arranged node rects the un-nudged block would cover, and
    // take the emptiest (ties prefer bottom-left).
    const hitsAt = (ox: number, oy: number): number => {
      let n = 0;
      let y = oy;
      for (const row of rows) {
        let x = ox;
        for (const id of row.ids) {
          const b = boxes.get(id)!;
          if (!boxIsFree({ x, y, w: b.w, h: b.h }, obstacles, [])) n++;
          x += b.w + GAP_X;
        }
        y += row.h;
      }
      return n;
    };
    const corners = [
      { x: MARGIN, y: VIEW_H - MARGIN - blockH }, // bottom-left
      { x: VIEW_W - MARGIN - blockW, y: VIEW_H - MARGIN - blockH }, // bottom-right
      { x: MARGIN, y: MARGIN }, // top-left
      { x: VIEW_W - MARGIN - blockW, y: MARGIN }, // top-right
    ];
    let origin = corners[0]!;
    let best = Infinity;
    for (const c of corners) {
      const n = hitsAt(c.x, c.y);
      if (n < best) {
        best = n;
        origin = c;
      }
    }
    const clampBox = (x: number, y: number, w: number, h: number) => ({
      x: Math.min(Math.max(x, w / 2 + 8), VIEW_W - w / 2 - 8),
      y: Math.min(Math.max(y, h / 2 + 8), VIEW_H - h / 2 - 8),
    });
    const out = new Map(layoutResult.positions);
    const placed: ObstacleRect[] = [];
    let ry = origin.y;
    for (const row of rows) {
      let rx = origin.x;
      for (const id of row.ids) {
        const b = boxes.get(id)!;
        const c = nudgeBadgeCenter(
          rx + b.w / 2,
          ry + b.h / 2,
          b.w,
          b.h,
          [],
          [...obstacles, ...placed],
        );
        const rect = { x: c.x - b.w / 2, y: c.y - b.h / 2, w: b.w, h: b.h };
        if (c.placed) {
          placed.push(rect);
        }
        const cl = clampBox(c.x, c.y, b.w, b.h);
        out.set(id, { x: cl.x, y: cl.y });
        rx += b.w + GAP_X;
      }
      ry += row.h;
    }
    return out;
  }, [
    packIsolatedNodes,
    layoutResult,
    layoutMode,
    PACKABLE_LAYOUTS,
    devices,
    connections,
  ]);

  // --- Node motion smoothing --------------------------------------------
  // When a fresh layout result places nodes differently, interpolate the
  // rendered bases from the previous arrangement to the target so real
  // topology changes glide instead of teleporting. Pointer gestures win:
  // grabbing a node snaps the tween so dragging tracks the cursor 1:1.
  const NODE_TWEEN_MS = 450;
  const [smoothPositions, setSmoothPositions] = useState<Map<number, XY>>(
    () => new Map(),
  );
  const smoothRef = useRef<Map<number, XY>>(smoothPositions);
  smoothRef.current = smoothPositions;
  const tweenRafRef = useRef<number | null>(null);

  const snapTweenNow = useCallback(() => {
    if (tweenRafRef.current !== null) cancelAnimationFrame(tweenRafRef.current);
    tweenRafRef.current = null;
    const snap = new Map(displayPositions);
    smoothRef.current = snap;
    setSmoothPositions(snap);
  }, [displayPositions]);

  const restartNodeTween = useCallback(() => {
    const targets = displayPositions;
    if (gestureRef.current) {
      // A gesture is in flight: render the target as-is, never animate
      // anything under the user's hand.
      snapTweenNow();
      return;
    }
    const from = smoothRef.current;
    let needsTween = from.size !== targets.size;
    if (!needsTween) {
      for (const [id, p] of targets) {
        const f = from.get(id);
        if (!f || Math.abs(f.x - p.x) > 0.01 || Math.abs(f.y - p.y) > 0.01) {
          needsTween = true;
          break;
        }
      }
    }
    if (!needsTween) return;
    if (tweenRafRef.current !== null) cancelAnimationFrame(tweenRafRef.current);
    const startTime = performance.now();
    const tick = (now: number) => {
      const t = Math.min(1, (now - startTime) / NODE_TWEEN_MS);
      const e = 1 - (1 - t) * (1 - t); // ease-out quad
      const mid = new Map<number, XY>();
      for (const [id, p] of targets) {
        const f = from.get(id) ?? p;
        mid.set(id, { x: f.x + (p.x - f.x) * e, y: f.y + (p.y - f.y) * e });
      }
      smoothRef.current = mid;
      setSmoothPositions(mid);
      tweenRafRef.current = t < 1 ? requestAnimationFrame(tick) : null;
    };
    tweenRafRef.current = requestAnimationFrame(tick);
  }, [displayPositions, snapTweenNow]);

  useEffect(() => {
    restartNodeTween();
    return () => {
      if (tweenRafRef.current !== null) cancelAnimationFrame(tweenRafRef.current);
    };
  }, [restartNodeTween]);

  // Stable incremental layout (§2E): manual drag offsets survive data
  // refreshes and mode switches; layout solves are cached against
  // layout-relevant inputs (above) and re-solves are seeded from the
  // previous force arrangement, so presence flaps never move nodes and
  // genuine re-layouts are tweened via smoothPositions, not snapped.
  const positionedDevices: PositionedDevice[] = useMemo(() => {
    return devices.map((d) => {
      const base =
        smoothPositions.get(d.id) ??
        displayPositions.get(d.id) ?? {
          x: VIEW_W / 2,
          y: VIEW_H / 2,
        };
      const offset = nodeOffsets.get(d.id);
      return {
        ...d,
        layoutX: base.x + (offset?.x ?? 0),
        layoutY: base.y + (offset?.y ?? 0),
      };
    });
  }, [devices, displayPositions, nodeOffsets, smoothPositions]);

  const deviceById = useMemo(
    () => new Map(positionedDevices.map((d) => [d.id, d])),
    [positionedDevices],
  );

  const groups = layoutResult.groups;
  const communityOf = layoutResult.communityOf;

  const collapsedGroupIds = useMemo(() => {
    if (layoutMode !== "community" || !groups) return new Set<string>();
    return new Set(groups.filter((g) => !expanded.has(g.id)).map((g) => g.id));
  }, [layoutMode, groups, expanded]);

  const isHiddenByCollapse = useCallback(
    (deviceId: number) => {
      if (collapsedGroupIds.size === 0 || !communityOf) return false;
      const c = communityOf.get(deviceId);
      return c !== undefined && collapsedGroupIds.has(c);
    },
    [collapsedGroupIds, communityOf],
  );

  const visibleDevices = useMemo(
    () => positionedDevices.filter((d) => !isHiddenByCollapse(d.id)),
    [positionedDevices, isHiddenByCollapse],
  );

  // groupOf() powers edge aggregation in every graph mode: explicit
  // containers when they exist, device-type grouping otherwise.
  const groupOf = useCallback(
    (deviceId: number): string => {
      if (groups) {
        const g = groups.find((gr) => gr.memberIds.includes(deviceId));
        if (g) return `group:${g.id}`;
      }
      if (communityOf?.has(deviceId)) return `comm:${communityOf.get(deviceId)}`;
      const d = deviceById.get(deviceId);
      return `type:${d ? groupKeyFor(d) : "other"}`;
    },
    [groups, communityOf, deviceById],
  );

  // Short display name for an aggregation group key, e.g.
  // "Servers" or "Cluster 1" — used in summary badges and hull tags.
  const groupShortName = useCallback(
    (group: string): string => {
      if (groups) {
        const g = groups.find(
          (gr) => `group:${gr.id}` === group || `comm:${gr.id}` === group,
        );
        if (g) return g.label.split(" · ")[0];
      }
      if (group.startsWith("type:")) return groupLabelFor(group.slice(5));
      return group;
    },
    [groups],
  );

  const centroidOf = useCallback(
    (group: string): { x: number; y: number } => {
      if (groups) {
        const g = groups.find(
          (gr) => `group:${gr.id}` === group || `comm:${gr.id}` === group,
        );
        if (g) return { x: g.x + g.w / 2, y: g.y + g.h / 2 };
      }
      let sx = 0;
      let sy = 0;
      let n = 0;
      for (const d of positionedDevices) {
        if (groupOf(d.id) === group) {
          sx += d.layoutX;
          sy += d.layoutY;
          n += 1;
        }
      }
      if (n > 0) return { x: sx / n, y: sy / n };
      return { x: VIEW_W / 2, y: VIEW_H / 2 };
    },
    [groups, positionedDevices, groupOf],
  );

  // Auto-aggregate when collapsed supernodes exist (members share one
  // centroid, so individual lines would stack invisibly).
  const aggregationActive =
    layoutMode !== "matrix" &&
    (aggregate || collapsedGroupIds.size > 0) &&
    connections.length > 0;

  const aggregated = useMemo(() => {
    if (!aggregationActive) return [];
    return aggregateEdges(connections, groupOf, centroidOf);
  }, [aggregationActive, connections, groupOf, centroidOf]);

  // --- Permitted-vs-forbidden edge classification --------------------
  // Every visible unordered device pair falls in one bucket:
  //  - unrestricted (or no ACL data): the normal gray mesh edge; a pair
  //    with any unrestricted rule renders this way even if further
  //    specific rules also name it, since those add nothing;
  //  - mesh + NOT permitted: not drawn at all — the mesh assumption
  //    would overstate what the ACL allows, so those lines are omitted
  //    (and counted in the picker note below);
  //  - permitted only for specific traffic: NO gray line — instead one
  //    colored parallel line per distinct `proto:ports` spec so e.g.
  //    tcp:2222 and tcp:2223 render as two distinguishable lines
  //    (solid when the pair has a live mesh link, dashed when idle);
  //  - permitted but no mesh edge (offline/idle peer) and unrestricted:
  //    blue dashed directed edge with arrowheads showing the allowed
  //    direction(s).
  interface AclDir {
    from: number;
    to: number;
    via: string;
    ports: string;
    proto: string;
    detail?: string;
  }
  interface AclPair {
    a: number;
    b: number;
    dirs: AclDir[];
  }

  const idByTailscaleId = useMemo(
    () => new Map(positionedDevices.map((d) => [d.tailscaleId, d.id] as const)),
    [positionedDevices],
  );

  const permittedPairs = useMemo(() => {
    const m = new Map<string, AclPair>();
    for (const link of aclLinks) {
      const fromId = idByTailscaleId.get(link.fromTailscaleId);
      const toId = idByTailscaleId.get(link.toTailscaleId);
      if (fromId === undefined || toId === undefined) continue;
      if (isHiddenByCollapse(fromId) || isHiddenByCollapse(toId)) continue;
      const [a, b] =
        fromId < toId ? [fromId, toId] : [toId, fromId];
      const key = `${a}>${b}`;
      let pair = m.get(key);
      if (!pair) {
        pair = { a, b, dirs: [] };
        m.set(key, pair);
      }
      const dir = {
        from: fromId,
        to: toId,
        via: link.via,
        ports: link.ports,
        proto: link.proto,
        ...(link.detail === undefined ? {} : { detail: link.detail }),
      };
      if (
        !pair.dirs.some(
          (d) =>
            d.from === dir.from &&
            d.to === dir.to &&
            d.via === dir.via &&
            d.ports === dir.ports &&
            d.proto === dir.proto,
        )
      ) {
        pair.dirs.push(dir);
      }
    }
    return m;
  }, [aclLinks, idByTailscaleId, isHiddenByCollapse]);

  const hasAclData = aclUpdatedAt !== null;

  // Pairs with specific-only traffic get colored lines; ssh-auth lines
  // are always listed (see groupAclSpecs) even when an unrestricted
  // grant also covers the pair. Absent key ⇒ the pair renders as the
  // standard gray mesh edge.
  const pairSpecInfo = useMemo(() => {
    const m = new Map<
      string,
      { specs: { key: string; dirs: AclDir[] }[]; unrestricted: boolean }
    >();
    for (const pair of permittedPairs.values()) {
      const { specs, unrestricted } = groupAclSpecs(pair.dirs);
      if (specs.length > 0) {
        m.set(`${pair.a}>${pair.b}`, { specs, unrestricted });
      }
    }
    return m;
  }, [permittedPairs]);

  // Spec keys used only by self-access loops (no inter-node pair
  // carries them): their colors must still join the deterministic
  // assignment so loop arcs match the edge legend.
  const loopOnlySpecKeys = useMemo(() => {
    if (!nodeLoops) return [];
    const pairKeys = new Set(
      [...pairSpecInfo.values()].flatMap((p) => p.specs.map((s) => s.key)),
    );
    const out: string[] = [];
    for (const loops of nodeLoops.values()) {
      for (const loop of loops) {
        if (loop.specKey && !pairKeys.has(loop.specKey)) out.push(loop.specKey);
      }
    }
    return out;
  }, [nodeLoops, pairSpecInfo]);

  // Deterministic spec colors across the whole view.
  const specColors = useMemo(
    () =>
      assignAclSpecColors([
        ...[...pairSpecInfo.values()].flatMap((p) => p.specs.map((s) => s.key)),
        ...loopOnlySpecKeys,
      ]),
    [pairSpecInfo, loopOnlySpecKeys],
  );
  const usedSpecColorIdxs = useMemo(
    () => new Set(specColors.indices.values()),
    [specColors],
  );

  // Visible mesh pairs (same visibility rules as the individual edges,
  // ignoring the aggregation hiding, which is applied separately).
  const meshPairs = useMemo(() => {
    const m = new Map<string, number[]>();
    for (const c of connections) {
      const from = deviceById.get(c.fromDeviceId);
      const to = deviceById.get(c.toDeviceId);
      if (!from || !to) continue;
      if (isHiddenByCollapse(from.id) || isHiddenByCollapse(to.id)) continue;
      const key = pairKeyOf(from.id, to.id);
      const list = m.get(key);
      if (list) list.push(c.id);
      else m.set(key, [c.id]);
    }
    return m;
  }, [connections, deviceById, isHiddenByCollapse]);

  // Mesh pairs the ACL forbids. Only meaningful with policy data.
  const forbiddenPairKeys = useMemo(() => {
    if (!hasAclData) return new Set<string>();
    return new Set(
      [...meshPairs.keys()].filter((k) => !permittedPairs.has(k)),
    );
  }, [hasAclData, meshPairs, permittedPairs]);

  const forbiddenConnIds = useMemo(
    () =>
      new Set(
        [...forbiddenPairKeys].flatMap((k) => meshPairs.get(k) ?? []),
      ),
    [forbiddenPairKeys, meshPairs],
  );

  // Individual edges to draw: forbidden pairs are omitted entirely (a
  // missing line *is* the statement — the mesh must not overstate what
  // the ACL allows). Otherwise hide inter-group links when they are
  // represented by an aggregate edge, and hide links touching collapsed
  // members (their supernode edge stands in).
  const individualEdges = useMemo(() => {
    return connections.filter((c) => {
      const from = deviceById.get(c.fromDeviceId);
      const to = deviceById.get(c.toDeviceId);
      if (!from || !to) return false;
      if (isHiddenByCollapse(c.fromDeviceId) || isHiddenByCollapse(c.toDeviceId))
        return false;
      if (forbiddenConnIds.has(c.id)) return false;
      if (aggregationActive && groupOf(c.fromDeviceId) !== groupOf(c.toDeviceId))
        return false;
      return true;
    });
  }, [
    connections,
    deviceById,
    isHiddenByCollapse,
    aggregationActive,
    groupOf,
    forbiddenConnIds,
  ]);

  const focusSet = useMemo(() => {
    if (!focusOn) return null;
    // A hovered line isolates to its two endpoint nodes; a hovered node
    // keeps its 1-hop neighborhood. Line focus wins while it is set.
    if (focusLine) return new Set([focusLine.a, focusLine.b]);
    if (focusId === null) return null;
    return neighborsOf(focusId, connections);
  }, [focusOn, focusLine, focusId, connections]);

  const activeLayout = LAYOUTS.find((l) => l.id === layoutMode)!;

  // Semantic zoom (§2D): the IP line inside each node appears when zoomed in.
  const showDetails = scale >= 1.35;

  const collapsedSupernodes = useMemo(() => {
    if (layoutMode !== "community" || !groups) return [];
    return groups.filter((g) => collapsedGroupIds.has(g.id));
  }, [layoutMode, groups, collapsedGroupIds]);

  // --- Node bodies: rounded rects sized to the wrapped short name. -----
  // The name lives *inside* its node, so device captions can never
  // overlap each other or other nodes. The IP address joins the box as
  // an extra line once zoomed in (semantic zoom). When links are
  // summarized in a layout without visible containers, each node also
  // carries a one-letter group tag on its first line (legend below).
  const showGroupCodes = aggregationActive && !groups;

  const nodeBoxOf = useMemo(() => {
    const m = new Map<number, ReturnType<typeof measureNodeBox>>();
    for (const d of visibleDevices) {
      m.set(
        d.id,
        measureNodeBox(
          shortDeviceName(d.name),
          d.ipAddress,
          showDetails && layoutMode !== "matrix",
          showGroupCodes ? groupCodeFor(d.deviceType) : undefined,
        ),
      );
    }
    return m;
  }, [visibleDevices, showDetails, layoutMode, showGroupCodes]);

  // Legend data for the group tags (flat summarized views only).
  const presentGroups = useMemo(() => {
    const order = ["server", "desktop", "mobile", "other"];
    const seen = new Set(
      positionedDevices.map((d) => groupKeyFor(d)),
    );
    return order
      .filter((k) => seen.has(k))
      .map((k) => ({ code: groupCodeFor(k), name: groupLabelFor(k) }));
  }, [positionedDevices]);

  // Supernode bodies, likewise sized to their caption text.
  const superBoxOf = useMemo(() => {
    const m = new Map<string, { w: number; h: number }>();
    for (const g of collapsedSupernodes) {
      m.set(g.id, {
        w: estimateTextWidth(g.label, NODE_NAME_FONT_SIZE) + 28,
        h: 38,
      });
    }
    return m;
  }, [collapsedSupernodes]);

  // Node/supernode body rects, keyed for hull building and badge trim.
  const nodeRectOf = useMemo(() => {
    const m = new Map<number, ObstacleRect>();
    for (const d of visibleDevices) {
      const b = nodeBoxOf.get(d.id)!;
      m.set(d.id, {
        x: d.layoutX - b.w / 2,
        y: d.layoutY - b.h / 2,
        w: b.w,
        h: b.h,
      });
    }
    return m;
  }, [visibleDevices, nodeBoxOf]);

  const nodeRects: ObstacleRect[] = useMemo(
    () => [
      ...nodeRectOf.values(),
      ...collapsedSupernodes.map((g) => {
        const b = superBoxOf.get(g.id)!;
        const cx = g.x + g.w / 2;
        const cy = g.y + g.h / 2;
        return { x: cx - b.w / 2, y: cy - b.h / 2, w: b.w, h: b.h };
      }),
    ],
    [nodeRectOf, collapsedSupernodes, superBoxOf],
  );

  const membersOf = useCallback(
    (group: string): number[] => {
      if (groups) {
        const g = groups.find(
          (gr) => `group:${gr.id}` === group || `comm:${gr.id}` === group,
        );
        if (g) return g.memberIds;
      }
      return positionedDevices
        .filter((d) => groupOf(d.id) === group)
        .map((d) => d.id);
    },
    [groups, positionedDevices, groupOf],
  );

  // Representative endpoint for a summary line: the member carrying the
  // most links to the other side, so the thick line always touches real
  // nodes instead of dangling at a region border. Collapsed members share
  // their supernode's centroid, which keeps collapsed views connected.
  const portFor = useCallback(
    (group: string, other: string): { x: number; y: number } => {
      let best: number | null = null;
      let bestN = -1;
      for (const m of membersOf(group)) {
        if (!deviceById.has(m)) continue;
        let n = 0;
        for (const c of connections) {
          if (
            (c.fromDeviceId === m && groupOf(c.toDeviceId) === other) ||
            (c.toDeviceId === m && groupOf(c.fromDeviceId) === other)
          )
            n++;
        }
        if (n > bestN || (n === bestN && (best === null || m < best))) {
          bestN = n;
          best = m;
        }
      }
      if (best !== null) {
        const p = deviceById.get(best)!;
        return { x: p.layoutX, y: p.layoutY };
      }
      return centroidOf(group);
    },
    [membersOf, deviceById, connections, groupOf, centroidOf],
  );

  const groupPillOf = useMemo(() => {
    const m = new Map<string, ObstacleRect>();
    if (groups) {
      for (const g of groups) {
        const w = estimateTextWidth(g.label) + 14;
        m.set(g.id, { x: g.x + 12 - 7, y: g.y + 20 - 15, w, h: 21 });
      }
    }
    return m;
  }, [groups]);

  const badgeLayout = useMemo(() => {
    if (!aggregationActive) return [];
    // Node bodies are the only text-adjacent obstacles left now that
    // device captions live inside their own nodes.
    const baseObstacles: ObstacleRect[] = [...nodeRects];
    // Place badges one by one so later badges also clear earlier ones.
    const placedRects: ObstacleRect[] = [];
    return aggregated.map((a) => {
      const fromName = groupShortName(a.fromGroup);
      const toName = groupShortName(a.toGroup);
      const route = `${fromName} ↔ ${toName}`;
      const text = `${a.count} link${a.count === 1 ? "" : "s"}`;
      const pillW =
        Math.max(
          estimateTextWidth(route, 10),
          estimateTextWidth(text, 11),
        ) + 26;
      const pillH = 44;
      // Port to port: the thick line dives under both endpoint node
      // bodies, so it always reads as connected to real nodes.
      const p1 = portFor(a.fromGroup, a.toGroup);
      const p2 = portFor(a.toGroup, a.fromGroup);
      const mx = (p1.x + p2.x) / 2;
      const my = (p1.y + p2.y) / 2;
      const c = nudgeBadgeCenter(mx, my, pillW, pillH, [], [
        ...baseObstacles,
        ...placedRects,
      ]);
      const rect = {
        x: c.x - pillW / 2,
        y: c.y - pillH / 2,
        w: pillW,
        h: pillH,
      } as ObstacleRect;
      if (c.placed) placedRects.push(rect);
      return {
        ...a,
        route,
        text,
        pillW,
        pillH,
        placed: c.placed,
        tx1: p1.x,
        ty1: p1.y,
        tx2: p2.x,
        ty2: p2.y,
        cx: c.x,
        cy: c.y,
        rect,
      };
    });
  }, [aggregationActive, aggregated, nodeRects, groupShortName, portFor]);

  const toggleCommunity = useCallback((groupId: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });
  }, []);

  const expandAll = useCallback(() => {
    if (groups) setExpanded(new Set(groups.map((g) => g.id)));
  }, [groups]);

  const collapseAll = useCallback(() => {
    setExpanded(new Set());
  }, []);

  // Window-level move/up listeners: reliable for drags that leave the SVG,
  // with no setPointerCapture (which would retarget click away from nodes).
  // Stable identities (refs + setState only) so removeEventListener works.
  const toSvgPoint = useCallback((clientX: number, clientY: number) => {
    const svg = svgRef.current;
    if (!svg) return { x: 0, y: 0 };
    const ctm = svg.getScreenCTM();
    if (!ctm) return { x: 0, y: 0 };
    const pt = new DOMPoint(clientX, clientY).matrixTransform(ctm.inverse());
    return { x: pt.x, y: pt.y };
  }, []);

  const handleWinMove = useCallback(
    (e: PointerEvent) => {
      const g = gestureRef.current;
      if (!g) return;
      if (
        Math.hypot(e.clientX - g.startClientX, e.clientY - g.startClientY) >
        CLICK_DRAG_THRESHOLD_PX
      ) {
        g.moved = true;
        suppressClickRef.current = true;
        userMovedRef.current = true;
      }
      if (!g.moved) return;
      const p = toSvgPoint(e.clientX, e.clientY);
      const dx = p.x - g.lastSvgX;
      const dy = p.y - g.lastSvgY;
      g.lastSvgX = p.x;
      g.lastSvgY = p.y;
      if (g.kind === "pan") {
        setPan((prev) => ({ x: prev.x + dx, y: prev.y + dy }));
      } else if (g.nodeId !== undefined) {
        // Node positions are scaled by `scale` on screen: divide the
        // viewBox delta so the node tracks the cursor 1:1 at any zoom.
        const ds = stateRef.current.scale || 1;
        const stepX = dx / ds;
        const stepY = dy / ds;
        // A supernode drag moves every collapsed member with it.
        const targets: number[] = g.nodeId.startsWith("group:")
          ? (groups?.find((gr) => `group:${gr.id}` === g.nodeId)?.memberIds ?? [])
          : [Number(g.nodeId)];
        g.origOffsetX += stepX;
        g.origOffsetY += stepY;
        const ox = g.origOffsetX;
        const oy = g.origOffsetY;
        setNodeOffsets((prev) => {
          const next = new Map(prev);
          for (const id of targets) {
            const cur = prev.get(id) ?? { x: 0, y: 0 };
            if (targets.length === 1) {
              next.set(id, { x: ox, y: oy });
            } else {
              next.set(id, { x: cur.x + stepX, y: cur.y + stepY });
            }
          }
          return next;
        });
      }
    },
    [toSvgPoint, groups],
  );

  const handleWinUp = useCallback(() => {
    gestureRef.current = null;
    window.removeEventListener("pointermove", handleWinMove);
    window.removeEventListener("pointerup", handleWinUp);
    window.removeEventListener("pointercancel", handleWinUp);
  }, [handleWinMove]);

  // Window-level move/up listeners: reliable for drags that leave the SVG,
  // with no setPointerCapture (which would retarget click away from nodes).
  // Stable identities (refs + setState only) so removeEventListener works.
  // (useCallback definitions live above; see handleWinMove/handleWinUp.)

  const beginGesture = (e: React.PointerEvent) => {
    window.addEventListener("pointermove", handleWinMove);
    window.addEventListener("pointerup", handleWinUp);
    window.addEventListener("pointercancel", handleWinUp);
    e.preventDefault();
  };

  // Wheel zoom factor from the event magnitude so a single trackpad
  // tick zooms a little and a fast flick zooms a lot (capped per event).
  // Without this, devices that emit many small wheel events (or one
  // event with a huge delta, as WebDriver does) compound 1.15^n and the
  // view jumps wildly.
  const wheelFactor = (e: WheelEvent) => {
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
    const f = Math.exp((-e.deltaY * unit) / 900);
    return Math.min(1.3, Math.max(1 / 1.3, f));
  };

  const zoomAt = (clientX: number, clientY: number, factor: number) => {    const { scale: s, pan: p } = stateRef.current;
    const next = Math.min(MAX_SCALE, Math.max(MIN_SCALE, Number((s * factor).toFixed(3))));
    if (next === s) return;
    // Keep the content point under the cursor stationary: t' = p0 - (s'/s)(p0 - t)
    const k = next / s;
    const origin = toSvgPoint(clientX, clientY);
    setScale(next);
    setPan({ x: origin.x - k * (origin.x - p.x), y: origin.y - k * (origin.y - p.y) });
  };

  const handleZoomIn = () => {
    const el = containerRef.current;
    if (!el) return;
    userMovedRef.current = true;
    const r = el.getBoundingClientRect();
    zoomAt(r.x + r.width / 2, r.y + r.height / 2, 1.2);
  };

  const handleZoomOut = () => {
    const el = containerRef.current;
    if (!el) return;
    userMovedRef.current = true;
    const r = el.getBoundingClientRect();
    zoomAt(r.x + r.width / 2, r.y + r.height / 2, 1 / 1.2);
  };

  const handleResetView = () => {
    userMovedRef.current = false;
    fitViewRef.current();
  };

  const handleResetLayout = () => {
    setNodeOffsets(new Map());
    // Drop the incremental layout cache so the next solve starts from
    // the deterministic circular seed — a true fresh arrangement. The
    // ride there is tweened, so nodes glide back instead of snapping.
    layoutCacheRef.current = null;
    setLayoutNonce((n) => n + 1);
  };

  // Fit the default view to the content: choose scale + pan so every
  // node body is visible with padding. Runs on mount, visualization
  // switch, and device-set change — never while panning/zooming/dragging.
  // Worst-case (IP shown) boxes are measured so semantic zoom can never
  // push content out of frame after fitting.
  const fitView = useCallback(() => {
    const svg = svgRef.current;
    if (!svg || layoutMode === "matrix") return;
    const r = svg.getBoundingClientRect();
    const ctm = svg.getScreenCTM();
    if (!ctm || r.width < 10 || r.height < 10) return;
    // Screen px per viewBox unit (uniform under preserveAspectRatio).
    const s0 = ctm.a;
    if (!(s0 > 0)) return;
    const PAD_PX = 80;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    const eat = (x: number, y: number, w: number, h: number) => {
      minX = Math.min(minX, x - w / 2);
      minY = Math.min(minY, y - h / 2);
      maxX = Math.max(maxX, x + w / 2);
      maxY = Math.max(maxY, y + h / 2);
    };
    for (const d of positionedDevices) {
      const b = measureNodeBox(shortDeviceName(d.name), d.ipAddress, true);
      eat(d.layoutX, d.layoutY, b.w, b.h);
    }
    for (const g of collapsedSupernodes) {
      const b = superBoxOf.get(g.id);
      if (!b) continue;
      eat(g.x + g.w / 2, g.y + g.h / 2, b.w, b.h);
    }
    if (!isFinite(minX)) return;
    const bw = Math.max(1, maxX - minX);
    const bh = Math.max(1, maxY - minY);
    const next = Math.min(
      MAX_SCALE,
      Math.max(
        MIN_SCALE,
        Math.min(
          (r.width - PAD_PX * 2) / (s0 * bw),
          (r.height - PAD_PX * 2) / (s0 * bh),
        ),
      ),
    );
    // Center the content bbox on the viewport center.
    const origin = toSvgPoint(r.x + r.width / 2, r.y + r.height / 2);
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    setScale(next);
    setPan({ x: origin.x - next * cx, y: origin.y - next * cy });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [positionedDevices, superBoxOf, collapsedSupernodes, layoutMode, toSvgPoint]);
  const fitViewRef = useRef(fitView);
  fitViewRef.current = fitView;

  // Device-set signature: refit when the tailnet membership changes, but
  // not on every poll (same ids => same view, user pan/zoom untouched).
  const deviceSignature = useMemo(
    () =>
      devices
        .map((d) => d.id)
        .sort((a, b) => a - b)
        .join(","),
    [devices],
  );
  useEffect(() => {
    if (applyingPresetRef.current) {
      applyingPresetRef.current = false;
      return;
    }
    setNodeOffsets(new Map());
    userMovedRef.current = false;
    fitViewRef.current();
  }, [layoutMode]);
  useEffect(() => {
    userMovedRef.current = false;
    fitViewRef.current();
  }, [deviceSignature]);
  // Boot-restore re-assert: the two autofit effects above run
  // unconditionally on mount and would clobber the restored camera and
  // drags; re-apply them here so the view the user left has the final
  // word. Mount-only (empty deps) — later autofits on genuine tailnet
  // membership changes must still win.
  useEffect(() => {
    const restored = bootViewRef.current;
    if (!restored) return;
    userMovedRef.current = true;
    setScale(restored.scale);
    setPan(restored.pan);
    setNodeOffsets(new Map(restored.nodeOffsets));
  }, []);

  // Window resizes change the viewport geometry, which can strand content
  // outside the visible area — refit, unless the user arranged the view
  // themselves (their pan/zoom/drag wins over automation).
  useEffect(() => {
    const onResize = () => {
      if (!userMovedRef.current) fitViewRef.current();
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // Wheel zoom (native listener: React's onWheel is passive, we need preventDefault)
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg || layoutMode === "matrix") return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      userMovedRef.current = true;
      zoomAt(e.clientX, e.clientY, wheelFactor(e));
    };
    svg.addEventListener("wheel", onWheel, { passive: false });
    return () => svg.removeEventListener("wheel", onWheel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layoutMode]);

  const handleDeviceClick = (device: Device) => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    onDeviceClick(device);
  };

  const onBackgroundPointerDown = (e: React.PointerEvent) => {
    const p = toSvgPoint(e.clientX, e.clientY);
    gestureRef.current = {
      kind: "pan",
      startClientX: e.clientX,
      startClientY: e.clientY,
      lastSvgX: p.x,
      lastSvgY: p.y,
      origOffsetX: 0,
      origOffsetY: 0,
      moved: false,
    };
    beginGesture(e);
  };

  const onNodePointerDown = (e: React.PointerEvent, device: PositionedDevice) => {
    e.stopPropagation();
    // Grabbing a node must track the cursor 1:1: finish any running
    // position tween before the drag starts.
    snapTweenNow();
    const p = toSvgPoint(e.clientX, e.clientY);
    const orig = nodeOffsets.get(device.id) ?? { x: 0, y: 0 };
    gestureRef.current = {
      kind: "node",
      nodeId: String(device.id),
      startClientX: e.clientX,
      startClientY: e.clientY,
      lastSvgX: p.x,
      lastSvgY: p.y,
      origOffsetX: orig.x,
      origOffsetY: orig.y,
      moved: false,
    };
    beginGesture(e);
  };

  const onGroupPointerDown = (e: React.PointerEvent, groupKey: string) => {
    e.stopPropagation();
    snapTweenNow();
    const p = toSvgPoint(e.clientX, e.clientY);
    gestureRef.current = {
      kind: "node",
      nodeId: groupKey,
      startClientX: e.clientX,
      startClientY: e.clientY,
      lastSvgX: p.x,
      lastSvgY: p.y,
      origOffsetX: 0,
      origOffsetY: 0,
      moved: false,
    };
    beginGesture(e);
  };

  const edgeDimmed = (a: number, b: number) =>
    focusSet !== null && !(focusSet.has(a) && focusSet.has(b));
  const nodeDimmed = (id: number) => focusSet !== null && !focusSet.has(id);

  // Line-hover isolation: entering an edge clears node focus and keeps
  // only that line plus its two endpoints lit; leaving restores the
  // full view. The clear is unconditional: with a single shared
  // hover-intent timer, a key-guarded clear cannot distinguish "left A
  // for B" (A's clear is cancelled by B's enter) from "swept A -> B ->
  // off before B's enter fired" — the guarded version then keeps A
  // isolated forever. Unconditional is safe because the shared timer
  // keeps only the last scheduled action: a leave scheduled after an
  // enter always loses to the next enter.
  // Both directions run through the hover-intent delay.
  const onEdgeEnter = (line: RenderedEdgeLine) => {
    scheduleFocus(() => {
      setFocusId(null);
      setFocusLine({ key: line.key, a: line.a, b: line.b });
    }, FOCUS_ON_DELAY);
  };
  const onEdgeLeave = () => {
    scheduleFocus(() => {
      setFocusLine(null);
    }, FOCUS_OFF_DELAY);
  };

  // Human-readable ACL summary for a permitted pair, e.g.
  // "laptop → server via acls[2] (tcp, ports 443); via ssh[0] as admin".
  const describePermittedPair = (pair: {
    a: number;
    b: number;
    dirs: AclDir[];
  }): string => {
    const nm = (id: number) => {
      const full = deviceById.get(id)?.name ?? `#${id}`;
      return full.startsWith("#") ? full : shortDeviceName(full);
    };
    const parts = pair.dirs.slice(0, 2).map((d) => {
      const proto = d.proto && d.proto !== "*" ? `${d.proto} ` : "";
      const ports =
        d.ports && d.ports !== "*" ? `ports ${d.ports}` : null;
      const qualifier = [proto + (ports ? ports : ""), d.detail]
        .filter(Boolean)
        .join(" ")
        .trim();
      const suffix = qualifier ? ` (${qualifier})` : "";
      return `${nm(d.from)} → ${nm(d.to)} via ${d.via}${suffix}`;
    });
    const more =
      pair.dirs.length > 2 ? ` (+${pair.dirs.length - 2} more)` : "";
    return `Permitted: ${parts.join("; ")}${more}`;
  };

  // Every edge line in one list: gray mesh, blue unrestricted ACL, and
  // colored spec parallels. Endpoints are trimmed to the node borders
  // and then fanned out around each shared node (spreadEdgeEnds runs
  // over ALL lines at once) so converging arrowheads and fan-out
  // lines never overlap — the spread is geometry-only, so focusing or
  // presence flaps never reposition a line. Marker heads are then
  // fitted to the spread length (fitMarkersToLength) so the two heads
  // of a short double-headed line never intersect either.
  const edgeLines = useMemo<RenderedEdgeLine[]>(() => {
    interface Draft {
      key: string;
      kind: RenderedEdgeLine["kind"];
      a: number;
      b: number;
      start: EdgeEndInput;
      end: EdgeEndInput;
      stroke: string;
      strokeWidth: number;
      strokeDasharray: string;
      markerStart?: string;
      markerEnd?: string;
      opacity: number;
      title: string | null;
    }
    const drafts: Draft[] = [];

    // 1) Standard gray mesh edges (ACL-covered specific-only pairs are
    //    skipped — they render as colored parallels below). Unrestricted
    //    pairs keep the gray line even when they also carry ssh-auth or
    //    other spec lines — and it joins their fan (slot 0 of N+1) so
    //    no line ever hides exactly underneath another.
    for (const connection of individualEdges) {
      const fromDevice = deviceById.get(connection.fromDeviceId);
      const toDevice = deviceById.get(connection.toDeviceId);
      if (!fromDevice || !toDevice) continue;
      const fromBox = nodeBoxOf.get(connection.fromDeviceId);
      const toBox = nodeBoxOf.get(connection.toDeviceId);
      if (!fromBox || !toBox) continue;
    const key = pairKeyOf(fromDevice.id, toDevice.id);
    // Skip the gray mesh edge only for specific-only pairs (their
    // colored parallels render below). Unrestricted pairs keep the
    // gray line even when they also carry an ssh-auth line.
    const specInfo = pairSpecInfo.get(key);
    if (specInfo && !specInfo.unrestricted) continue;
      // The rendered mesh edge is either permitted unrestrictedly
      // (tooltip names the rules) or from a tailnet with no ACL data.
      let title: string | null = null;
      if (hasAclData) {
        const pair = permittedPairs.get(key);
        if (pair) title = describePermittedPair(pair);
      }
      const dimmed = edgeDimmed(connection.fromDeviceId, connection.toDeviceId);
      const active = connection.status === "active";
      // The physical session's stored from→to is arbitrary (whichever
      // peer initiated the tunnel), so the arrow must show the POLICY's
      // permitted direction instead: a one-way grant flips the line so
      // the head points at the permitted target; grants in both
      // directions render double-headed. Without ACL data the stored
      // direction is all that is known, so the single head stays.
      const pair = hasAclData ? permittedPairs.get(key) : undefined;
      const fromPermitted = pair?.dirs.some(
        (d) => d.from === connection.fromDeviceId,
      ) ?? false;
      const toPermitted = pair?.dirs.some(
        (d) => d.from === connection.toDeviceId,
      ) ?? false;
      const bothWays = fromPermitted && toPermitted;
      const flip = !!pair && !fromPermitted && toPermitted;
      // The lane shift must live in ONE canonical frame per pair (the
      // sorted-id axis the spec lines use): shifting the flipped line's
      // own axis would move it to the opposite lateral side — onto its
      // sibling's lane — stacking the pair and crossing it. So shift
      // the canonical axis, then merely re-orient the line.
      const aId = Math.min(connection.fromDeviceId, connection.toDeviceId);
      const bId = Math.max(connection.fromDeviceId, connection.toDeviceId);
      const aDev = deviceById.get(aId)!;
      const bDev = deviceById.get(bId)!;
      // Fan with the pair's spec parallels (slot 0 of N+1) instead of
      // sitting on the center line underneath them.
      const laneShift =
        specInfo && specInfo.unrestricted && specInfo.specs.length > 0
          ? pairLaneOffsets(specInfo.specs.length, true)[0]!
          : 0;
      const sc = shiftPairPerpendicular(
        aDev.layoutX,
        aDev.layoutY,
        bDev.layoutX,
        bDev.layoutY,
        laneShift,
      );
      // Orientation: the ACL-permitted source (the stored direction is
      // arbitrary). The trim runs along the shifted canonical axis in
      // the line's own direction.
      const sId = flip ? connection.toDeviceId : connection.fromDeviceId;
      const tId = flip ? connection.fromDeviceId : connection.toDeviceId;
      const sDev = deviceById.get(sId)!;
      const tDev = deviceById.get(tId)!;
      const sBox = nodeBoxOf.get(sId)!;
      const tBox = nodeBoxOf.get(tId)!;
      const sPt = sId === aId ? { x: sc.ax, y: sc.ay } : { x: sc.bx, y: sc.by };
      const tPt = tId === aId ? { x: sc.ax, y: sc.ay } : { x: sc.bx, y: sc.by };
      const e = trimLineToNodes(
        sPt.x,
        sPt.y,
        sBox.w,
        sBox.h,
        tPt.x,
        tPt.y,
        tBox.w,
        tBox.h,
        BORDER_GAP,
        sDev.layoutX,
        sDev.layoutY,
        tDev.layoutX,
        tDev.layoutY,
      );
      drafts.push({
        key: `mesh-${connection.id}`,
        kind: "mesh",
        a: connection.fromDeviceId,
        b: connection.toDeviceId,
        start: {
          nodeKey: `n${sDev.id}`,
          cx: sDev.layoutX,
          cy: sDev.layoutY,
          w: sBox.w,
          h: sBox.h,
          x: e.x1,
          y: e.y1,
        },
        end: {
          nodeKey: `n${tDev.id}`,
          cx: tDev.layoutX,
          cy: tDev.layoutY,
          w: tBox.w,
          h: tBox.h,
          x: e.x2,
          y: e.y2,
        },
        stroke: active ? "hsl(240, 5%, 65%)" : "hsl(240, 5%, 35%)",
        strokeWidth: 2,
        strokeDasharray: active ? "none" : "5,5",
        markerStart: bothWays ? "url(#arrowhead-start)" : undefined,
        markerEnd: "url(#arrowhead)",
        opacity: dimmed ? 0.08 : 0.7,
        title,
      });
    }

    // 2) Blue dashed ACL lines for unrestricted idle pairs (the gray
    //    mesh edge already covers active pairs). Specific-only pairs
    //    are skipped (their colored parallels render below), but
    //    unrestricted pairs keep the blue line even when they also
    //    carry an ssh-auth line — fanned with the specs (slot 0 of N+1)
    //    so it never hides underneath them.
    for (const pair of permittedPairs.values()) {
      const pairKey = `${pair.a}>${pair.b}`;
      const specInfo = pairSpecInfo.get(pairKey);
      if (specInfo && !specInfo.unrestricted) continue;
      if (meshPairs.has(pairKey)) continue;
      const aDev = deviceById.get(pair.a);
      const bDev = deviceById.get(pair.b);
      if (!aDev || !bDev) continue;
      const aBox = nodeBoxOf.get(pair.a);
      const bBox = nodeBoxOf.get(pair.b);
      if (!aBox || !bBox) continue;
      const fromFirst = pair.dirs.every((d) => d.from === pair.a);
      const fromSecond = pair.dirs.every((d) => d.from === pair.b);
      // Orient the line so a one-way edge points at its target.
      const flip = !fromFirst && fromSecond;
      const s = flip ? bDev : aDev;
      const t = flip ? aDev : bDev;
      const sBox = flip ? bBox : aBox;
      const tBox = flip ? aBox : bBox;
      // Fan with the pair's spec parallels (slot 0 of N+1); the shift
      // is orientation-independent, so flip assignment is unaffected.
      const laneShift =
        specInfo && specInfo.unrestricted && specInfo.specs.length > 0
          ? pairLaneOffsets(specInfo.specs.length, true)[0]!
          : 0;
      const asc = shiftPairPerpendicular(
        aDev.layoutX,
        aDev.layoutY,
        bDev.layoutX,
        bDev.layoutY,
        laneShift,
      );
      const sCx = flip ? asc.bx : asc.ax;
      const sCy = flip ? asc.by : asc.ay;
      const tCx = flip ? asc.ax : asc.bx;
      const tCy = flip ? asc.ay : asc.by;
      const e = trimLineToNodes(
        sCx,
        sCy,
        sBox.w,
        sBox.h,
        tCx,
        tCy,
        tBox.w,
        tBox.h,
        BORDER_GAP,
        s.layoutX,
        s.layoutY,
        t.layoutX,
        t.layoutY,
      );
      const bothWays =
        pair.dirs.some((d) => d.from === pair.a) &&
        pair.dirs.some((d) => d.from === pair.b);
      const dimmed = edgeDimmed(pair.a, pair.b);
      drafts.push({
        key: `acl-${pairKey}`,
        kind: "acl",
        a: pair.a,
        b: pair.b,
        start: {
          nodeKey: `n${s.id}`,
          cx: s.layoutX,
          cy: s.layoutY,
          w: sBox.w,
          h: sBox.h,
          x: e.x1,
          y: e.y1,
        },
        end: {
          nodeKey: `n${t.id}`,
          cx: t.layoutX,
          cy: t.layoutY,
          w: tBox.w,
          h: tBox.h,
          x: e.x2,
          y: e.y2,
        },
        stroke: "hsl(217, 91%, 60%)",
        strokeWidth: 1.5,
        strokeDasharray: "6 3",
        markerStart: bothWays ? "url(#arrowhead-acl-start)" : undefined,
        markerEnd: "url(#arrowhead-acl)",
        opacity: (dimmed ? 0.08 : 1) * 0.9,
        title: describePermittedPair(pair),
      });
    }

    // 3) Colored spec parallels: one line per distinct spec, fanned
    //    into parallels around the a→b center line. This covers
    //    specific-only pairs (solid when the pair has a live mesh link,
    //    dashed when permitted but idle) as well as ssh-auth lines for
    //    unrestricted pairs (ssh keeps its own line so Tailscale login
    //    stays visible next to the gray "all traffic" edge). When the
    //    pair also renders a gray/blue line, that line takes slot 0 of
    //    the same fan (slots 1..N for the specs) so parallel lines never
    //    stack exactly on top of each other.
    for (const pair of permittedPairs.values()) {
      const pairKey = `${pair.a}>${pair.b}`;
      const info = pairSpecInfo.get(pairKey);
      if (!info) continue;
      const inMesh = meshPairs.has(pairKey);
      const aDev = deviceById.get(pair.a);
      const bDev = deviceById.get(pair.b);
      if (!aDev || !bDev) continue;
      const aBox = nodeBoxOf.get(pair.a);
      const bBox = nodeBoxOf.get(pair.b);
      if (!aBox || !bBox) continue;
      const dimmed = edgeDimmed(pair.a, pair.b);
      // Unrestricted pairs render their gray/blue line in the same fan;
      // specific-only pairs fan the specs among themselves.
      const grouped = info.unrestricted && info.specs.length > 0;
      const laneOffsets = grouped
        ? pairLaneOffsets(info.specs.length, true)
        : pairLaneOffsets(info.specs.length, false);
      info.specs.forEach((spec, i) => {
        const fromFirst = spec.dirs.some((d) => d.from === pair.a);
        const fromSecond = spec.dirs.some((d) => d.from === pair.b);
        // Orient the line so a one-way edge points at its target.
        const flip = !fromFirst && fromSecond;
        const bothWays = fromFirst && fromSecond;
        const colorIdx = specColors.indices.get(spec.key)!;
        const color = specColors.colors.get(spec.key)!;
        // Offset both endpoints of the canonical a→b axis so the
        // parallel lines stay parallel regardless of orientation.
        // laneOffsets[0] belongs to the gray/blue line; specs take 1..N
        // (or 0..N-1 when the pair has no gray/blue line).
        const shifted = shiftPairPerpendicular(
          aDev.layoutX,
          aDev.layoutY,
          bDev.layoutX,
          bDev.layoutY,
          laneOffsets[grouped ? i + 1 : i]!,
        );
        const sCx = flip ? shifted.bx : shifted.ax;
        const sCy = flip ? shifted.by : shifted.ay;
        const tCx = flip ? shifted.ax : shifted.bx;
        const tCy = flip ? shifted.ay : shifted.by;
        const sBox = flip ? bBox : aBox;
        const tBox = flip ? aBox : bBox;
        const sDev = flip ? bDev : aDev;
        const tDev = flip ? aDev : bDev;
        const e = trimLineToNodes(
          sCx,
          sCy,
          sBox.w,
          sBox.h,
          tCx,
          tCy,
          tBox.w,
          tBox.h,
          BORDER_GAP,
          sDev.layoutX,
          sDev.layoutY,
          tDev.layoutX,
          tDev.layoutY,
        );
        drafts.push({
          key: `spec-${pairKey}-${spec.key}`,
          kind: "spec",
          a: pair.a,
          b: pair.b,
          start: {
            nodeKey: `n${sDev.id}`,
            cx: sDev.layoutX,
            cy: sDev.layoutY,
            w: sBox.w,
            h: sBox.h,
            x: e.x1,
            y: e.y1,
          },
          end: {
            nodeKey: `n${tDev.id}`,
            cx: tDev.layoutX,
            cy: tDev.layoutY,
            w: tBox.w,
            h: tBox.h,
            x: e.x2,
            y: e.y2,
          },
          stroke: color,
          strokeWidth: inMesh ? 2 : 1.5,
          strokeDasharray: inMesh ? "none" : "6 3",
          markerStart: bothWays
            ? `url(#arrowhead-spec-${colorIdx}-s)`
            : undefined,
          markerEnd: `url(#arrowhead-spec-${colorIdx})`,
          opacity: (dimmed ? 0.08 : 1) * 0.9,
          title: describePermittedPair({
            a: pair.a,
            b: pair.b,
            dirs: spec.dirs,
          }),
        });
      });
    }

    // Spread runs BEFORE tip separation: same-node minimums rotate fan
    // lines substantially, so collision grouping must see post-spread
    // geometry to match what actually renders. Tip separation moves
    // ends along borders, so no second spread pass is needed.
    const spreadInto = (pts: { x: number; y: number }[]) => {
      for (let i = 0; i < drafts.length; i++) {
        drafts[i].start.x = pts[2 * i].x;
        drafts[i].start.y = pts[2 * i].y;
        drafts[i].end.x = pts[2 * i + 1].x;
        drafts[i].end.y = pts[2 * i + 1].y;
      }
    };
    spreadInto(
      spreadEdgeEnds(
        drafts.flatMap((d) => [d.start, d.end]),
        EDGE_END_MIN_SEP,
      ),
    );

    // Lane discipline for shared endpoints (straight-line modes only:
    // orthogonal L-paths and bundled curves cross by routing style, and
    // the matrix has no lines). Same-pair bundles get a consistent lane
    // order at both ends — per-node spreading mirrors their order,
    // which otherwise crosses the bundle mid-canvas and stacks the
    // arrowheads. Residual fan crossings (typically a tip-relaxation
    // walk leapfrogging a neighbor at a crowded hub) are swapped out.
    // Both passes permute each node's point set, so the minimum
    // separation established above is preserved; head clearance is
    // re-derived below on the final lanes.
    if (layoutMode !== "orthogonal" && layoutMode !== "bundled" && layoutMode !== "matrix") {
      reconcilePairLanes(drafts);
      resolveSharedCrossings(drafts);
    }

    // Walk apart arrowheads that would otherwise intersect in open
    // space — typically one source fanning out to adjacent targets,
    // where per-node port spreading cannot help because the colliding
    // heads sit on different node bodies. Tips walk along their node
    // borders (re-projected, so ends stay valid without re-trimming).
    const relaxed = separateHeadTips(
      drafts.map((d) => ({
        key: d.key,
        start: d.start,
        end: d.end,
        strokeWidth: d.strokeWidth,
        hasStartHead: d.markerStart !== undefined,
        // Bundled mesh edges render headless: no head, no separation.
        hasEndHead:
          d.markerEnd !== undefined &&
          !(d.kind === "mesh" && layoutMode === "bundled"),
        // Orthogonal mesh edges render as L-paths: relax their heads
        // along the final axis-aligned segment, like the renderer does.
        lPathHeads: d.kind === "mesh" && layoutMode === "orthogonal",
      })),
    );
    for (let i = 0; i < drafts.length; i++) {
      drafts[i].start.x = relaxed[i].start.x;
      drafts[i].start.y = relaxed[i].start.y;
      drafts[i].end.x = relaxed[i].end.x;
      drafts[i].end.y = relaxed[i].end.y;
    }

    // Post-relaxation lane check (same straight-line modes): head-tip
    // walks are bounded at a crowded hub a tip can still migrate
    // past its neighbor, inverting a lane. Re-reconcile same-pair
    // bundles and re-resolve fan crossings on the final geometry; the
    // overlap fallback below then re-derives head sizes on the
    // uncrossed lanes.
    if (layoutMode !== "orthogonal" && layoutMode !== "bundled" && layoutMode !== "matrix") {
      reconcilePairLanes(drafts);
      resolveSharedCrossings(drafts);
    }

    // Face-aware endpoint repair (same straight-line modes): line ends
    // whose rendered geometry runs under their own node body — arrowhead
    // triangles whose base sinks behind the opaque node, or bare spans
    // diving below it — are re-slotted along each node's border to a
    // face the line actually presses into, keeping ≥ EDGE_END_MIN_SEP
    // chord distance from every sibling end. One press-gated lane pass
    // follows (allocation walks can invert a same-pair bundle's lane
    // order; the re-lane fixes crossings and its press gate keeps heads
    // visible), and heads with no valid on-border slot at all finally
    // float a hair off the border — arrowheads only — always visible.
    // The exact final geometry then feeds the fit/shrink fallback below.
    if (layoutMode !== "orthogonal" && layoutMode !== "bundled" && layoutMode !== "matrix") {
      allocateAnchorFaces(drafts, EDGE_END_MIN_SEP);
      reconcilePairLanes(drafts);
      resolveSharedCrossings(drafts);
      floatHiddenHeads(drafts);
    }

    // Post-relaxation fallback: heads that still overlap after the
    // walk (typically a crowded border carrying more full-size heads
    // than it has room for) are drawn at the small 0.6× variant so the
    // non-overlap invariant holds even when no placement would suffice.
    const shrunk = new Set<string>();
    for (let pass = 0; pass < 6; pass++) {
      const heads: { key: string; tri: HeadTriangle }[] = [];
      drafts.forEach((d) => {
        const dx = d.end.x - d.start.x;
        const dy = d.end.y - d.start.y;
        const len = Math.hypot(dx, dy);
        if (!(len > 0)) return;
        let ux = dx / len;
        let uy = dy / len;
        if (d.kind === "mesh" && layoutMode === "orthogonal" && Math.abs(dx) >= 4 && Math.abs(dy) >= 4) {
          ux = Math.sign(dx);
          uy = 0;
        }
        if (d.markerStart) {
          const small = shrunk.has(d.key + ":s");
          heads.push({
            key: d.key + ":s",
            tri: markerHeadTriangle(d.start.x, d.start.y, ux, uy, d.strokeWidth, true, small),
          });
        }
        if (d.markerEnd) {
          const small = shrunk.has(d.key + ":e");
          heads.push({
            key: d.key + ":e",
            tri: markerHeadTriangle(d.end.x, d.end.y, ux, uy, d.strokeWidth, false, small),
          });
        }
      });
      const overlaps = new Set<string>();
      for (let i = 0; i < heads.length; i++) {
        for (let j = i + 1; j < heads.length; j++) {
          const a = heads[i].key.slice(0, -2);
          const b = heads[j].key.slice(0, -2);
          if (a === b) continue;
          if (headTrianglesIntersect(heads[i].tri, heads[j].tri)) {
            overlaps.add(heads[i].key);
            overlaps.add(heads[j].key);
          }
        }
      }
      if (overlaps.size === 0) break;
      for (const k of overlaps) shrunk.add(k);
    }
    // Foreign-body stabs: a head whose reach (8·sw + tip) exceeds the
    // gap to an ADJACENT node pokes its base into that neighbor's
    // opaque body or outline — unavoidable at full size, fully cleared
    // by the 0.6× variant whenever the gap is ≥ 4.8·sw. Neighbors are
    // probed with the NODE_HEAD_MARGIN inflation so a head grazing a
    // neighbor's painted border counts as covered, per the same
    // visibility rule as the head's own node. Mark such heads small.
    {
      const bodies = visibleDevices
        .map((d) => {
          const b = nodeBoxOf.get(d.id);
          return b
            ? { key: `n${d.id}`, cx: d.layoutX, cy: d.layoutY, hw: b.w / 2, hh: b.h / 2 }
            : null;
        })
        .filter(Boolean) as { key: string; cx: number; cy: number; hw: number; hh: number }[];
      for (const d of drafts) {
        const dx = d.end.x - d.start.x;
        const dy = d.end.y - d.start.y;
        const len = Math.hypot(dx, dy);
        if (!(len > 0)) continue;
        let ux = dx / len;
        let uy = dy / len;
        if (d.kind === "mesh" && layoutMode === "orthogonal" && Math.abs(dx) >= 4 && Math.abs(dy) >= 4) {
          ux = Math.sign(dx);
          uy = 0;
        }
        const stabbed = (anchorX: number, anchorY: number, flip: boolean, headKey: string) => {
          const tri = markerHeadTriangle(anchorX, anchorY, ux, uy, d.strokeWidth, flip, shrunk.has(headKey));
          for (const b of bodies) {
            if (b.key === (flip ? d.start.nodeKey : d.end.nodeKey)) continue;
            if (
              trianglePenetrationDepth(
                tri,
                b.cx,
                b.cy,
                b.hw + NODE_HEAD_MARGIN,
                b.hh + NODE_HEAD_MARGIN,
              ) > 0.05
            ) {
              shrunk.add(headKey);
              return;
            }
          }
        };
        if (d.markerStart) stabbed(d.start.x, d.start.y, true, d.key + ":s");
        if (d.markerEnd) stabbed(d.end.x, d.end.y, false, d.key + ":e");
      }
    }
    const toSmall = toSmallMarkerId;

    return drafts.map((d) => {
      const x1 = d.start.x;
      const y1 = d.start.y;
      const x2 = d.end.x;
      const y2 = d.end.y;
      // A spread line between adjacent nodes can be shorter than its
      // two arrowheads: shrink the heads (or drop the source head when
      // even small heads would collide) so they never intersect.
      const fit = fitMarkersToLength(
        Math.hypot(x2 - x1, y2 - y1),
        d.strokeWidth,
        d.markerStart,
        d.markerEnd,
      );
      return {
        key: d.key,
        kind: d.kind,
        a: d.a,
        b: d.b,
        x1,
        y1,
        x2,
        y2,
        stroke: d.stroke,
        strokeWidth: d.strokeWidth,
        strokeDasharray: d.strokeDasharray,
        markerStart: shrunk.has(d.key + ":s") ? toSmall(fit.markerStart) : fit.markerStart,
        markerEnd: shrunk.has(d.key + ":e") ? toSmall(fit.markerEnd) : fit.markerEnd,
        opacity: d.opacity,
        title: d.title,
      };
    });
  }, [
    individualEdges,
    deviceById,
    nodeBoxOf,
    pairSpecInfo,
    permittedPairs,
    meshPairs,
    hasAclData,
    focusSet,
    specColors,
    layoutMode,
    // describePermittedPair / edgeDimmed only read the maps above
    // (deviceById, focusSet), so the memo stays correct without them.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  ]);

  // Self-access loops: one semicircular arc per entry, drawn as a fan
  // of same-radius arcs overlapping their neighbor by about half
  // (consecutive centers slide along the face by one radius — crossing
  // rings, not a nested stack), planted on whichever face of the node
  // has the clearest outward space and the fewest attached line ends
  // (ties keep top → right → bottom → left). Each arc ends on the node
  // border with a small return head — direction is ambiguous at tag
  // granularity, so the head marks the arc rejoining the node rather
  // than asserting a flow. Styling mirrors the pair rules exactly:
  // gray solid for an all-traffic grant over a live mesh session
  // (darker dashed when that session is inactive), blue dashed when
  // permitted but idle, one spec-colored arc per distinct spec (solid
  // with mesh, dashed when idle). Hovering a loop isolates its node
  // via the shared focusLine mechanism (a === b).
  interface RenderedLoop {
    key: string;
    nodeId: number;
    d: string;
    /**
     * Filled bent triangle for the return head, precomputed in the
     * arc's local frame: base is a radial cross-section centered on the
     * shaft (the curve bisects it), tip continues along the end tangent
     * but stops NODE_HEAD_MARGIN short of the node path — clear of the
     * painted outline. Drawn by the head-overlay group in the loop's
     * exact stroke color (no marker underneath).
     */
    headPath: string;
    stroke: string;
    strokeWidth: number;
    strokeDasharray: string;
    opacity: number;
    title: string | null;
  }
  const LOOP_BASE_R = 15;
  type LoopFace = "top" | "right" | "bottom" | "left";
  const loopLines = useMemo<RenderedLoop[]>(() => {
    if (!nodeLoops) return [];
    const out: RenderedLoop[] = [];
    // Approximate edge-foot counts per node face (center-to-center
    // direction picks the exit face) so loops prefer the quiet side of
    // a hub instead of threading through its fan of lines.
    const feetPerFace = new Map<number, Record<LoopFace, number>>();
    const bump = (id: number, face: LoopFace) => {
      const rec = feetPerFace.get(id) ?? { top: 0, right: 0, bottom: 0, left: 0 };
      rec[face] += 1;
      feetPerFace.set(id, rec);
    };
    for (const c of individualEdges) {
      const f = deviceById.get(c.fromDeviceId);
      const t = deviceById.get(c.toDeviceId);
      if (!f || !t) continue;
      const dx = t.layoutX - f.layoutX;
      const dy = t.layoutY - f.layoutY;
      const h = Math.abs(dx) > Math.abs(dy);
      bump(f.id, h ? (dx > 0 ? "right" : "left") : dy > 0 ? "bottom" : "top");
      bump(t.id, h ? (dx > 0 ? "left" : "right") : dy > 0 ? "top" : "bottom");
    }
    for (const [nodeId, loops] of nodeLoops) {
      const node = deviceById.get(nodeId);
      if (!node) continue;
      if (isHiddenByCollapse(nodeId)) continue;
      const box = nodeBoxOf.get(nodeId);
      if (!box) continue;
      const dimmed = focusSet !== null && !focusSet.has(nodeId);
      const hw = box.w / 2;
      const hh = box.h / 2;
      const left = node.layoutX - hw;
      const right = node.layoutX + hw;
      const top = node.layoutY - hh;
      const bottom = node.layoutY + hh;
      const feet = feetPerFace.get(nodeId) ?? { top: 0, right: 0, bottom: 0, left: 0 };
      // Outward clearance per face: the gap to the nearest other node
      // body standing ON THAT SIDE (bodies elsewhere don't block the
      // face), with the perpendicular span expanded by a loop radius.
      const clearance = (face: LoopFace): number => {
        let mn = Number.POSITIVE_INFINITY;
        for (const d of visibleDevices) {
          if (d.id === nodeId) continue;
          const b = nodeBoxOf.get(d.id);
          if (!b) continue;
          const oL = d.layoutX - b.w / 2 - LOOP_BASE_R;
          const oR = d.layoutX + b.w / 2 + LOOP_BASE_R;
          const oT = d.layoutY - b.h / 2 - LOOP_BASE_R;
          const oB = d.layoutY + b.h / 2 + LOOP_BASE_R;
          const dBottom = d.layoutY + b.h / 2;
          const dTop = d.layoutY - b.h / 2;
          const dRight = d.layoutX + b.w / 2;
          const dLeft = d.layoutX - b.w / 2;
          if (face === "top") {
            if (oR <= left || oL >= right) continue;
            if (dBottom > top + 0.5) continue; // not above this node
            mn = Math.min(mn, top - dBottom);
          } else if (face === "bottom") {
            if (oR <= left || oL >= right) continue;
            if (dTop < bottom - 0.5) continue; // not below this node
            mn = Math.min(mn, dTop - bottom);
          } else if (face === "left") {
            if (oB <= top || oT >= bottom) continue;
            if (dRight > left + 0.5) continue; // not left of this node
            mn = Math.min(mn, left - dRight);
          } else {
            if (oB <= top || oT >= bottom) continue;
            if (dLeft < right - 0.5) continue; // not right of this node
            mn = Math.min(mn, dLeft - right);
          }
        }
        return mn;
      };
      const faces: { id: LoopFace; clear: number; feet: number; len: number }[] = [
        { id: "top", clear: clearance("top"), feet: feet.top, len: box.w },
        { id: "right", clear: clearance("right"), feet: feet.right, len: box.h },
        { id: "bottom", clear: clearance("bottom"), feet: feet.bottom, len: box.w },
        { id: "left", clear: clearance("left"), feet: feet.left, len: box.h },
      ];
      const n = loops.length;
      let best = faces[0];
      let bestCost = Number.POSITIVE_INFINITY;
      for (const f of faces) {
        // A face without room for even the apex loses outright; ties
        // keep the declaration order (top first) so the choice is
        // stable whenever space is equal.
        const cost = (f.clear < LOOP_BASE_R + 2 ? 1000 : 0) + f.feet * 10;
        if (cost < bestCost) {
          bestCost = cost;
          best = f;
        }
      }
      // Same-radius overlapping fan: consecutive centers one radius
      // apart (each loop overlaps its neighbor by half the loop), so
      // the span is r·(n+1); shrink the radius uniformly when the face
      // is too short for the fan, and keep the apex clear of the
      // nearest body on this face when space allows.
      const faceLen = best.len;
      const r = Math.max(
        8,
        Math.min(LOOP_BASE_R, (faceLen - 8) / (n + 1), best.clear - 2),
      );
      const step = r;
      loops.forEach((loop, j) => {
        const off = (j - (n - 1) / 2) * step;
        let d: string;
        // Arc end + local frame for the return head: e = end point on
        // the border, (rx, ry) the radial-out unit there, (ux, uy) the
        // tangent pointing INTO the node. In this frame the loop circle
        // is P(θ) = C + r·(cosθ·(rx,ry) + sinθ·(ux,uy)) with
        // C = e − r·(rx,ry): θ=0 is the end, θ>0 continues the arc
        // into the node, θ<0 traces back along the drawn arc — uniform
        // across all four faces.
        let ex: number;
        let ey: number;
        let rx: number;
        let ry: number;
        let ux: number;
        let uy: number;
        if (best.id === "top") {
          const cxj = node.layoutX + off;
          d = `M ${cxj - r} ${top} A ${r} ${r} 0 0 1 ${cxj + r} ${top}`;
          ex = cxj + r;
          ey = top;
          rx = 1;
          ry = 0;
          ux = 0;
          uy = 1;
        } else if (best.id === "bottom") {
          const cxj = node.layoutX + off;
          d = `M ${cxj - r} ${bottom} A ${r} ${r} 0 0 0 ${cxj + r} ${bottom}`;
          ex = cxj + r;
          ey = bottom;
          rx = 1;
          ry = 0;
          ux = 0;
          uy = -1;
        } else if (best.id === "left") {
          const cyj = node.layoutY + off;
          d = `M ${left} ${cyj - r} A ${r} ${r} 0 0 0 ${left} ${cyj + r}`;
          ex = left;
          ey = cyj + r;
          rx = 0;
          ry = 1;
          ux = 1;
          uy = 0;
        } else {
          const cyj = node.layoutY + off;
          d = `M ${right} ${cyj - r} A ${r} ${r} 0 0 1 ${right} ${cyj + r}`;
          ex = right;
          ey = cyj + r;
          rx = 0;
          ry = 1;
          ux = -1;
          uy = 0;
        }
        let stroke: string;
        let strokeWidth: number;
        let strokeDasharray: string;
        if (loop.specKey) {
          stroke = specColors.colors.get(loop.specKey)!;
          strokeWidth = loop.inMesh ? 2 : 1.5;
          strokeDasharray = loop.inMesh ? "none" : "6 3";
        } else if (loop.inMesh) {
          const active = loop.inMeshActive;
          stroke = active ? "hsl(240, 5%, 65%)" : "hsl(240, 5%, 35%)";
          strokeWidth = 2;
          strokeDasharray = active ? "none" : "5,5";
        } else {
          stroke = "hsl(217, 91%, 60%)";
          strokeWidth = 1.5;
          strokeDasharray = "6 3";
        }
        // Bent return head — a sharp triangle centered on the ARC rather
        // than standing rigidly on the end tangent: its base is a radial
        // cross-section of the loop (the shaft passes exactly through
        // its midpoint, so the curve bisects the head), and its tip
        // continues along the end tangent but stops NODE_HEAD_MARGIN
        // short of the node path — clear of the painted outline — so
        // every head pixel stays visible at rest (a hovered node's CSS
        // grow may still cover it a bit). The base therefore tilts with
        // the curve's bend while the silhouette stays a clean triangle.
        // Sized to match the straight edge heads (4·sw along the shaft,
        // ±3·sw radial half-width), scaled down proportionally on
        // small-radius loops.
        const hw = Math.min(3 * strokeWidth, r * 0.45);
        const span = Math.min((4 * strokeWidth) / r, 1.1);
        const ccx = ex - r * rx;
        const ccy = ey - r * ry;
        const at = (angle: number, radius: number): string =>
          `${ccx + radius * (Math.cos(angle) * rx + Math.sin(angle) * ux)},${
            ccy + radius * (Math.cos(angle) * ry + Math.sin(angle) * uy)
          }`;
        const headPath =
          `M ${ex - ux * NODE_HEAD_MARGIN},${ey - uy * NODE_HEAD_MARGIN} ` +
          `L ${at(-span, r + hw)} ` +
          `L ${at(-span, r - hw)} Z`;
        out.push({
          key: `loop-${nodeId}-${loop.specKey ?? "all"}`,
          nodeId,
          d,
          headPath,
          stroke,
          strokeWidth,
          strokeDasharray,
          opacity: dimmed ? 0.08 : loop.specKey || !loop.inMesh ? 0.9 : 0.7,
          title: loop.title,
        });
      });
    }
    return out;
  }, [nodeLoops, deviceById, isHiddenByCollapse, nodeBoxOf, focusSet, specColors, visibleDevices, individualEdges]);

  /** Loop arc/head opacity with line-hover isolation applied. Shared by
   *  the visible arcs and their arrowhead overlays so both dim exactly
   *  together when another loop or line is isolated. */
  const renderedLoopOpacity = useCallback(
    (loop: RenderedLoop): number =>
      lineFocusActive && focusLine?.key !== loop.key ? 0.08 : loop.opacity,
    [lineFocusActive, focusLine],
  );

  const isMatrix = layoutMode === "matrix";

  return (
    <div
      ref={containerRef}
      className="relative w-full h-full bg-muted/20 rounded-lg overflow-hidden select-none"
    >
      {isMatrix ? (
        <div className="w-full h-full pt-16">
          <AdjacencyMatrix
            devices={devices}
            connections={connections}
            onDeviceClick={onDeviceClick}
          />
        </div>
      ) : (
        <svg
          ref={svgRef}
          data-testid="topology-svg"
          className="w-full h-full cursor-grab active:cursor-grabbing"
          style={{ touchAction: "none" }}
          viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
          preserveAspectRatio="xMidYMid meet"
          onPointerDown={onBackgroundPointerDown}
          onMouseLeave={() => {
            // Escape hatch: an edge/node can unmount mid-hover on live
            // refreshes without firing its own mouse-leave, leaving a
            // line isolated forever. Leaving the canvas always restores
            // the full view immediately.
            cancelFocusTimer();
            setFocusLine(null);
            setFocusId(null);
          }}
        >
          <defs>
            <marker
              id="arrowhead"
              markerWidth="9"
              markerHeight="6"
              refX="8"
              refY="3"
              orient="auto"
              fill="hsl(240, 5%, 65%)"
            >
          <polygon points="0 0, 9 3, 0 6" />
        </marker>
        <marker
          id="arrowhead-sm"
          markerWidth="5.4"
          markerHeight="3.6"
          refX="4.8"
          refY="1.8"
          orient="auto"
          fill="hsl(240, 5%, 65%)"
        >
          <polygon points="0 0, 5.4 1.8, 0 3.6" />
        </marker>
        {/* Start-side heads for double-headed gray mesh lines (both
            directions permitted): same shape as arrowhead-acl-start,
            gray fill. */}
        <marker
          id="arrowhead-start"
          markerWidth="9"
          markerHeight="6"
          refX="8"
          refY="3"
          orient="auto-start-reverse"
          fill="hsl(240, 5%, 65%)"
        >
          <polygon points="0 0, 9 3, 0 6" />
        </marker>
        <marker
          id="arrowhead-start-sm"
          markerWidth="5.4"
          markerHeight="3.6"
          refX="4.8"
          refY="1.8"
          orient="auto-start-reverse"
          fill="hsl(240, 5%, 65%)"
        >
          <polygon points="0 0, 5.4 1.8, 0 3.6" />
        </marker>
    <marker
      id="arrowhead-acl"
      markerWidth="9"
      markerHeight="6"
      refX="8"
      refY="3"
      orient="auto"
      fill="hsl(217, 91%, 60%)"
    >
      <polygon points="0 0, 9 3, 0 6" />
    </marker>
    <marker
      id="arrowhead-acl-start"
      markerWidth="9"
      markerHeight="6"
      refX="8"
      refY="3"
      orient="auto-start-reverse"
      fill="hsl(217, 91%, 60%)"
    >
      <polygon points="0 0, 9 3, 0 6" />
    </marker>
    {/* 0.6× variants for double-headed lines too short for full heads
        (see fitMarkersToLength): same shape, 5.4-wide viewport. */}
    <marker
      id="arrowhead-acl-sm"
      markerWidth="5.4"
      markerHeight="3.6"
      refX="4.8"
      refY="1.8"
      orient="auto"
      fill="hsl(217, 91%, 60%)"
    >
      <polygon points="0 0, 5.4 1.8, 0 3.6" />
    </marker>
    <marker
      id="arrowhead-acl-start-sm"
      markerWidth="5.4"
      markerHeight="3.6"
      refX="4.8"
      refY="1.8"
      orient="auto-start-reverse"
      fill="hsl(217, 91%, 60%)"
    >
      <polygon points="0 0, 5.4 1.8, 0 3.6" />
    </marker>
    {[...usedSpecColorIdxs].sort().map((i) => (
      <g key={`spec-arrows-${i}`}>
        <marker
          id={`arrowhead-spec-${i}`}
          markerWidth="9"
          markerHeight="6"
          refX="8"
          refY="3"
          orient="auto"
          fill={ACL_SPEC_PALETTE[i]}
        >
          <polygon points="0 0, 9 3, 0 6" />
        </marker>
        <marker
          id={`arrowhead-spec-${i}-s`}
          markerWidth="9"
          markerHeight="6"
          refX="8"
          refY="3"
          orient="auto-start-reverse"
          fill={ACL_SPEC_PALETTE[i]}
        >
          <polygon points="0 0, 9 3, 0 6" />
        </marker>
        <marker
          id={`arrowhead-spec-${i}-sm`}
          markerWidth="5.4"
          markerHeight="3.6"
          refX="4.8"
          refY="1.8"
          orient="auto"
          fill={ACL_SPEC_PALETTE[i]}
        >
          <polygon points="0 0, 5.4 1.8, 0 3.6" />
        </marker>
        <marker
          id={`arrowhead-spec-${i}-s-sm`}
          markerWidth="5.4"
          markerHeight="3.6"
          refX="4.8"
          refY="1.8"
          orient="auto-start-reverse"
          fill={ACL_SPEC_PALETTE[i]}
        >
          <polygon points="0 0, 5.4 1.8, 0 3.6" />
        </marker>
      </g>
    ))}
          </defs>

          <g transform={`translate(${pan.x} ${pan.y}) scale(${scale})`}>
            {/* Compound / community containers (§2A) */}
            {groups?.map((g) => {
              const pill = groupPillOf.get(g.id);
              return (
                <g key={g.id}>
                  <rect
                    x={g.x}
                    y={g.y}
                    width={g.w}
                    height={g.h}
                    rx={12}
                    fill="hsl(217, 91%, 60%)"
                    fillOpacity={0.06}
                    stroke="hsl(217, 91%, 60%)"
                    strokeOpacity={0.45}
                    strokeWidth={1.5}
                    strokeDasharray={layoutMode === "community" ? "6 4" : "none"}
                  />
                  {pill && (
                    <rect
                      x={pill.x}
                      y={pill.y}
                      width={pill.w}
                      height={pill.h}
                      rx={10}
                      fill="var(--card)"
                      stroke="hsl(217, 91%, 60%)"
                      strokeOpacity={0.45}
                    />
                  )}
                  <text
                    x={g.x + 12}
                    y={g.y + 20}
                    fontSize="12"
                    fontWeight={600}
                    fill="currentColor"
                    data-label="group"
                  >
                    {g.label}
                  </text>
                </g>
              );
            })}

            {/* Summarized group-to-group links (§2C) */}
            {badgeLayout.map((a) => (
              <g
                key={a.key}
                className="network-badge"
                opacity={lineFocusActive ? 0.15 : 0.9}
              >
                <title>{`${a.route}: ${a.text}`}</title>
                <line
                  x1={a.tx1}
                  y1={a.ty1}
                  x2={a.tx2}
                  y2={a.ty2}
                  stroke="hsl(217, 91%, 60%)"
                  strokeWidth={2 + Math.min(6, a.count)}
                  strokeLinecap="round"
                  opacity={0.55}
                />
                {a.placed && (
                <g>
                  <rect
                    x={a.cx - a.pillW / 2}
                    y={a.cy - a.pillH / 2}
                    width={a.pillW}
                    height={a.pillH}
                    rx={11}
                    fill="hsl(222, 84%, 5%)"
                    stroke="hsl(217, 91%, 60%)"
                    strokeWidth={1}
                  />
                  <text
                    x={a.cx}
                    y={a.cy - 7}
                    textAnchor="middle"
                    fontSize="10"
                    fill="white"
                    opacity={0.85}
                    data-label="badge-route"
                  >
                    {a.route}
                  </text>
                  <text
                    x={a.cx}
                    y={a.cy + 11}
                    textAnchor="middle"
                    fontSize="11"
                    fontWeight={700}
                    fill="white"
                    data-label="badge"
                  >
                    {a.text}
                  </text>
                </g>
                )}
              </g>
            ))}

            {/* Connection lines (see edgeLines): gray mesh edges for
                unrestricted pairs, blue dashed for unrestricted idle
                pairs, and colored parallels for specific-only pairs —
                all with endpoints fanned out around node borders so
                converging arrowheads and fan-out lines never overlap.
                Each line carries an invisible fat hit stroke (thin
                strokes are hard to hover) that isolates the line plus
                its two endpoint nodes while hovered. */}
            <g>
              {edgeLines.map((line) => {
                const titleEl = line.title ? <title>{line.title}</title> : null;
                // Render-time isolation: every line but the hovered one
                // fades, including sibling lines between the same pair.
                // (Node-focus dimming is already baked into line.opacity.)
                const renderedOpacity =
                  lineFocusActive && line.key !== focusLine?.key
                    ? 0.08
                    : line.opacity;
                const hoverProps = {
                  onMouseEnter: () => onEdgeEnter(line),
                  onMouseLeave: () => onEdgeLeave(),
                };
                if (line.kind === "mesh" && layoutMode === "orthogonal") {
                  const d = orthogonalPath(line.x1, line.y1, line.x2, line.y2);
                  return (
                    <g key={line.key} {...hoverProps}>
                      <path
                        d={d}
                        fill="none"
                        stroke={line.stroke}
                        strokeWidth={line.strokeWidth}
                        strokeDasharray={line.strokeDasharray}
                        markerEnd={line.markerEnd}
                        opacity={renderedOpacity}
                        className="network-connection"
                      >
                        {titleEl}
                      </path>
                      <path
                        d={d}
                        fill="none"
                        stroke="transparent"
                        strokeWidth={12}
                        pointerEvents="stroke"
                      />
                    </g>
                  );
                }
                if (line.kind === "mesh" && layoutMode === "bundled") {
                  const d = bundledPath(line.x1, line.y1, line.x2, line.y2);
                  return (
                    <g key={line.key} {...hoverProps}>
                      <path
                        d={d}
                        fill="none"
                        stroke={line.stroke}
                        strokeWidth={line.strokeWidth}
                        strokeDasharray={line.strokeDasharray}
                        opacity={renderedOpacity}
                        className="network-connection"
                      >
                        {titleEl}
                      </path>
                      <path
                        d={d}
                        fill="none"
                        stroke="transparent"
                        strokeWidth={12}
                        pointerEvents="stroke"
                      />
                    </g>
                  );
                }
                return (
                  <g key={line.key} {...hoverProps}>
                    <line
                      x1={line.x1}
                      y1={line.y1}
                      x2={line.x2}
                      y2={line.y2}
                      stroke={line.stroke}
                      strokeWidth={line.strokeWidth}
                      strokeDasharray={line.strokeDasharray}
                      markerStart={line.markerStart}
                      markerEnd={line.markerEnd}
                      opacity={renderedOpacity}
                      className="network-connection"
                    >
                      {titleEl}
                    </line>
                    <line
                      x1={line.x1}
                      y1={line.y1}
                      x2={line.x2}
                      y2={line.y2}
                      stroke="transparent"
                      strokeWidth={12}
                      pointerEvents="stroke"
                    />
                  </g>
                );
              })}
            </g>

            {/* Self-access loops (see loopLines): arcs fanned outside
                their node's quietest face (overlapping rings), one per
                self-access grant — gray solid for all-traffic over a
                live mesh session, blue dashed when permitted but idle,
                spec-colored otherwise. Each arc closes with a curved
                return head (see loop.headPath — drawn only by the head
                overlay below, in the loop's exact color), and carries a
                fat hit stroke that isolates its node while hovered, like
                edge lines do. */}
            <g>
              {loopLines.map((loop) => {
                const titleEl = loop.title ? <title>{loop.title}</title> : null;
                const renderedOpacity = renderedLoopOpacity(loop);
                return (
                  <g
                    key={loop.key}
                    onMouseEnter={() =>
                      onEdgeEnter({
                        key: loop.key,
                        a: loop.nodeId,
                        b: loop.nodeId,
                      } as RenderedEdgeLine)
                    }
                    onMouseLeave={() => onEdgeLeave()}
                  >
                    <path
                      d={loop.d}
                      fill="none"
                      stroke={loop.stroke}
                      strokeWidth={loop.strokeWidth}
                      strokeDasharray={loop.strokeDasharray}
                      opacity={renderedOpacity}
                      className="network-connection"
                    >
                      {titleEl}
                    </path>
                    <path
                      d={loop.d}
                      fill="none"
                      stroke="transparent"
                      strokeWidth={12}
                      pointerEvents="stroke"
                    />
                  </g>
                );
              })}
            </g>

            {/* Head overlays: every rendered arrowhead re-drawn as a
                filled polygon on top of ALL lines, so a head can never
                be buried under a neighbor's body no matter how crowded
                the hub. Geometry, size variant, color, and opacity match
                the marker heads exactly (same triangle function the
                shrink pass uses); pointer events stay on the fat hit
                strokes below. Heads are placed by the geometry engine so
                the whole triangle — tip included — clears every node
                body and its painted outline at rest; a hovered node's
                1.1× grow may still cover a nearby head a bit. Bundled-
                mesh lines are headless by design and orthogonal-mesh
                heads follow the L-path's final axis rather than this
                center line, so both keep their markers only. Loop return
                heads join the same protection: bent triangles centered
                on the arc itself, drawn in the loop's exact stroke color
                for every variant. */}
            <g pointerEvents="none">
              {edgeLines.map((line) => {
                if (
                  line.kind === "mesh" &&
                  (layoutMode === "orthogonal" || layoutMode === "bundled")
                ) {
                  return null;
                }
                const dx = line.x2 - line.x1;
                const dy = line.y2 - line.y1;
                const len = Math.hypot(dx, dy);
                if (!(len > 0)) return null;
                const ux = dx / len;
                const uy = dy / len;
                const renderedOpacity =
                  lineFocusActive && line.key !== focusLine?.key
                    ? 0.08
                    : line.opacity;
                const heads: { key: string; points: string }[] = [];
                if (line.markerEnd) {
                  const tri = markerHeadTriangle(
                    line.x2, line.y2, ux, uy, line.strokeWidth, false,
                    line.markerEnd.endsWith("-sm)"),
                  );
                  heads.push({
                    key: `${line.key}-e`,
                    points: tri.map((p) => p.join(",")).join(" "),
                  });
                }
                if (line.markerStart) {
                  const tri = markerHeadTriangle(
                    line.x1, line.y1, ux, uy, line.strokeWidth, true,
                    line.markerStart.endsWith("-sm)"),
                  );
                  heads.push({
                    key: `${line.key}-s`,
                    points: tri.map((p) => p.join(",")).join(" "),
                  });
                }
                if (heads.length === 0) return null;
                return (
                  <g key={line.key} opacity={renderedOpacity}>
                    {heads.map((h) => (
                      <polygon key={h.key} points={h.points} fill={line.stroke} />
                    ))}
                  </g>
                );
              })}
              {/* Loop return heads: bent triangles precomputed per loop
                  (loop.headPath) — base is a radial cross-section centered
                  on the shaft, tip continues along the end tangent but
                  stops NODE_HEAD_MARGIN short of the node path, clear of
                  the painted outline. Drawn only here — no marker
                  underneath, since no straight marker matches this bent
                  silhouette — always in the loop's exact stroke color. No
                  shrink pass: the face was chosen for ≥ LOOP_BASE_R + 2
                  clearance, so the head always fits in the loop's own
                  outward space. */}
              {loopLines.map((loop) => (
                <g key={loop.key} opacity={renderedLoopOpacity(loop)}>
                  <path d={loop.headPath} fill={loop.stroke} />
                </g>
              ))}
            </g>

            {/* Collapsed community supernodes: caption inside the body */}
            {layoutMode === "community" &&
              groups
                ?.filter((g) => collapsedGroupIds.has(g.id))
                .map((g) => {
                  const cx = g.x + g.w / 2;
                  const cy = g.y + g.h / 2;
                  const dim = focusSet !== null && !g.memberIds.some((id) => focusSet.has(id));
                  const sb = superBoxOf.get(g.id)!;
                  return (
                    <g
                      key={`super-${g.id}`}
                      className="network-node cursor-pointer"
                      opacity={dim ? 0.2 : 1}
                      onPointerDown={(e) => onGroupPointerDown(e, `group:${g.id}`)}
                      onClick={() => {
                        if (suppressClickRef.current) {
                          suppressClickRef.current = false;
                          return;
                        }
                        toggleCommunity(g.id);
                      }}
                    >
                      <title>{`${g.label} — click to expand`}</title>
                      <rect
                        x={cx - sb.w / 2}
                        y={cy - sb.h / 2}
                        width={sb.w}
                        height={sb.h}
                        rx={12}
                        fill="hsl(217, 91%, 60%)"
                        stroke="white"
                        strokeWidth="3"
                      />
                      <text
                        x={cx}
                        y={cy + NODE_NAME_FONT_SIZE * 0.35}
                        textAnchor="middle"
                        fill="white"
                        fontSize={NODE_NAME_FONT_SIZE}
                        fontWeight={700}
                        className="pointer-events-none"
                        data-inside="true"
                      >
                        {g.label}
                      </text>
                    </g>
                  );
                })}

            {/* Device nodes: short wrapped name inside a rounded rect */}
            <g>
              {visibleDevices.map((device) => {
                const dim = nodeDimmed(device.id);
                const box = nodeBoxOf.get(device.id)!;
                const firstY = nodeFirstBaseline(device.layoutY, box);

                return (
                  <g
                    key={device.id}
                    className="network-node cursor-pointer"
                    opacity={dim ? 0.15 : 1}
                    onPointerDown={(e) => onNodePointerDown(e, device)}
                    onClick={() => handleDeviceClick(device)}
                    onMouseEnter={() => {
                      scheduleFocus(() => {
                        setFocusLine(null);
                        setFocusId(device.id);
                      }, FOCUS_ON_DELAY);
                    }}
                    onMouseLeave={() =>
                      scheduleFocus(() => {
                        setFocusId(null);
                      }, FOCUS_OFF_DELAY)
                    }
                  >
                    <title>{`${shortDeviceName(device.name)} (${device.ipAddress})`}</title>
                    <rect
                      x={device.layoutX - box.w / 2}
                      y={device.layoutY - box.h / 2}
                      width={box.w}
                      height={box.h}
                      rx={8}
                      fill={
                        device.isCoordinator
                          ? "var(--tailscale-blue)"
                          : getStatusColor(device.status)
                      }
                      stroke={
                        focusSet?.has(device.id) && focusId !== device.id
                          ? "hsl(217, 91%, 72%)"
                          : "white"
                      }
                      strokeWidth={
                        focusSet?.has(device.id) && focusId !== device.id ? 3 : 2.5
                      }
                      style={{
                        animation:
                          device.status === "unstable"
                            ? "pulse 2s infinite"
                            : "none",
                        opacity: device.status === "disconnected" ? 0.5 : 1,
                      }}
                    />

                    <text
                      x={device.layoutX}
                      y={firstY}
                      textAnchor="middle"
                      fill="white"
                      fontSize={NODE_NAME_FONT_SIZE}
                      className="pointer-events-none"
                      data-inside="true"
                    >
                      {box.lines.map((ln, i) => (
                        <tspan
                          key={i}
                          x={device.layoutX}
                          dy={i === 0 ? 0 : NODE_NAME_LINE_H}
                        >
                          {ln}
                        </tspan>
                      ))}
                      {box.showIp && (
                        <tspan
                          x={device.layoutX}
                          dy={NODE_IP_LINE_H}
                          fontSize={NODE_IP_FONT_SIZE}
                          fontFamily="monospace"
                        >
                          {device.ipAddress}
                        </tspan>
                      )}
                    </text>
                  </g>
                );
              })}
            </g>

            {/* Constraint-mode column headers */}
            {layoutMode === "constraint" && (
              <g opacity={0.7}>
                {["server", "desktop", "mobile", "other"]
                  .filter((col) =>
                    positionedDevices.some(
                      (d) =>
                        (d.deviceType === col ||
                          (col === "other" &&
                            !["server", "desktop", "mobile"].includes(
                              d.deviceType,
                            ))),
                    ),
                  )
                  .map((col) => {
                    const xs = positionedDevices
                      .filter(
                        (d) =>
                          d.deviceType === col ||
                          (col === "other" &&
                            !["server", "desktop", "mobile"].includes(
                              d.deviceType,
                            )),
                      )
                      .map((d) => d.layoutX);
                    const x = xs.length
                      ? xs.reduce((s, v) => s + v, 0) / xs.length
                      : VIEW_W / 2;
                    return (
                      <text
                        key={col}
                        x={x}
                        y={34}
                        textAnchor="middle"
                        fontSize="12"
                        fontWeight={600}
                        fill="currentColor"
                        className="svg-text-halo"
                        data-label="header"
                        style={{ textTransform: "capitalize" }}
                      >
                        {col}
                      </text>
                    );
                  })}
              </g>
            )}
          </g>
        </svg>
      )}

      {/* Visualization picker */}
      <div
        className={`absolute top-4 left-4 transition-opacity duration-200 ${
          isMatrix ? "w-[30rem] max-w-[calc(100%-2rem)]" : "w-[62rem] max-w-[calc(100%-2rem)]"
        } ${pickerHot || pickerMenuOpen ? "opacity-100" : "opacity-60"}`}
        onMouseEnter={() => setPickerHot(true)}
        onMouseLeave={() => setPickerHot(false)}
      >
        <Card className="p-3 space-y-2">
          <div className="flex items-center gap-1.5">
            <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Visualization
            </p>
            <Tooltip delayDuration={200}>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  aria-label={`About: ${activeLayout.label}`}
                  className="text-muted-foreground hover:text-foreground"
                >
                  <Info className="h-3.5 w-3.5" />
                </button>
              </TooltipTrigger>
              <TooltipContent side="right" className="max-w-xs">
                <span className="font-medium">{activeLayout.subtitle}</span>
                {" — "}
                {activeLayout.description}
              </TooltipContent>
            </Tooltip>
          </div>
          <div
            className={
              isMatrix
                ? "grid grid-cols-[220px_minmax(0,1fr)] gap-4 items-start"
                : "grid grid-cols-[220px_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.15fr)] gap-4 items-start"
            }
          >
            <Select
              value={layoutMode}
              onValueChange={(v) => setLayoutMode(v as LayoutMode)}
              onOpenChange={setPickerMenuOpen}
            >
              <SelectTrigger
                aria-label="Choose visualization method"
                className="whitespace-nowrap"
              >
                <SelectValue placeholder="Choose layout" />
              </SelectTrigger>
              <SelectContent>
                {LAYOUTS.map((l) => (
                  <SelectItem key={l.id} value={l.id}>
                    {l.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {!isMatrix && (
              <>
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="flex items-center gap-1">
                    <span>Summarize links between groups</span>
                    <InfoTip label="About summarizing links">
                      Replaces every bundle of lines between two groups with
                      one thick labeled line.
                    </InfoTip>
                  </span>
                  <Switch
                    checked={aggregate}
                    onCheckedChange={setAggregate}
                    aria-label="Summarize links between groups"
                  />
                </div>
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="flex items-center gap-1">
                    <span>Highlight neighbors on hover</span>
                    <InfoTip label="About highlighting neighbors">
                      While hovering a node, fade out everything except that
                      node and its direct connections.
                    </InfoTip>
                  </span>
                  <Switch
                    checked={focusOn}
                    onCheckedChange={setFocusOn}
                    aria-label="Highlight neighbors on hover"
                  />
                </div>
              </>
            )}
            <div className="space-y-1.5">
              {(["A", "B"] as PresetSlot[]).map((slot) => {
                const saved = presets[slot];
                const savedLabel = saved
                  ? LAYOUTS.find((l) => l.id === saved.layoutMode)?.label ??
                    saved.layoutMode
                  : null;
                return (
                  <div
                    key={slot}
                    className="flex items-center justify-between gap-2 text-xs"
                  >
                    <span className="flex items-center gap-1">
                      <span>Layout {slot}</span>
                      <InfoTip label={`About Layout ${slot}`}>
                        {saved && savedLabel
                          ? `Saved: ${savedLabel}${saved.aggregate ? " · summarized" : ""}${saved.focusOn ? "" : " · no highlight"}${saved.expanded.length > 0 ? ` · ${saved.expanded.length} expanded` : ""}. Save overwrites; Apply restores method, switches, expansion, zoom, pan, and dragged nodes. Download writes the slot to a JSON file (current view when empty); Upload reads a file back into the slot.`
                          : "Empty slot. Save stores the current method, both switches, community expansion, zoom, pan, and dragged nodes; Apply restores them. Download saves the current view as a JSON file; Upload reads a file into the slot."}
                      </InfoTip>
                    </span>
                    <div className="flex gap-1">
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-6 px-2 text-[11px]"
                        onClick={() => savePreset(slot)}
                        aria-label={`Save current view to Layout ${slot}`}
                      >
                        Save
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-6 px-2 text-[11px]"
                        onClick={() => applyPreset(slot)}
                        disabled={!saved}
                        aria-label={`Apply Layout ${slot}`}
                        title={
                          saved && savedLabel
                            ? `Apply ${savedLabel}`
                            : `Nothing saved to Layout ${slot} yet`
                        }
                      >
                        Apply
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-6 w-6 px-0"
                        onClick={() => downloadPreset(slot)}
                        aria-label={`Download Layout ${slot} as a JSON file`}
                        title={
                          saved
                            ? `Download saved Layout ${slot} as JSON`
                            : `Download current view as Layout ${slot} JSON`
                        }
                      >
                        <Download className="h-3 w-3" />
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-6 w-6 px-0"
                        onClick={() => fileInputRefs.current[slot]?.click()}
                        aria-label={`Upload a JSON file into Layout ${slot}`}
                        title={`Upload a JSON file into Layout ${slot} (stores + applies)`}
                      >
                        <Upload className="h-3 w-3" />
                      </Button>
                      <input
                        ref={(el) => {
                          fileInputRefs.current[slot] = el;
                        }}
                        type="file"
                        accept="application/json,.json"
                        className="hidden"
                        name={`layout-${slot}-file`}
                        aria-label={`Layout ${slot} file input`}
                        onChange={(e) => {
                          const file = e.target.files?.[0];
                          e.target.value = "";
                          if (file) importPresetFile(slot, file);
                        }}
                      />
                    </div>
                  </div>
                );
              })}
              {importError && (
                <p className="text-[11px] text-destructive leading-snug" role="alert">
                  {importError}
                </p>
              )}
            </div>
          </div>
          {!isMatrix && (
            <div className="space-y-2 pt-1">
              {showGroupCodes && presentGroups.length > 0 && (
                <p className="text-xs text-muted-foreground leading-snug">
                  Node tags:{" "}
                  {presentGroups
                    .map((g) => `[${g.code}] ${g.name}`)
                    .join(" · ")}
                </p>
              )}
                {aclLinks.length === 0 && (
                  <p className="text-xs text-muted-foreground leading-snug">
                    {aclWarnings[0] ??
                      "No ACL-permitted links for the current view."}
                  </p>
                )}
                {aclLinks.length > 0 && forbiddenPairKeys.size > 0 && (
                  <p className="text-xs text-muted-foreground leading-snug">
                    {forbiddenPairKeys.size} connected pair
                    {forbiddenPairKeys.size === 1 ? "" : "s"} hidden — no ACL
                    rule permits {forbiddenPairKeys.size === 1 ? "it" : "them"}.
                  </p>
                )}
              {layoutMode === "community" && (
            <div className="flex gap-2 pt-1">
              <Button
                    variant="outline"
                    size="sm"
                    className="flex-1 h-7 text-xs"
                    onClick={expandAll}
                  >
                    Expand all
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    className="flex-1 h-7 text-xs"
                    onClick={collapseAll}
                  >
                    Collapse
                  </Button>
                </div>
              )}
            </div>
          )}
        </Card>
      </div>

      {/* Zoom / pan controls (mid-right edge, clear of the wide picker) */}
      {!isMatrix && (
        <div className="absolute top-1/2 -translate-y-1/2 right-4 flex flex-col space-y-2">
          <Button variant="outline" size="icon" onClick={handleZoomIn} aria-label="Zoom in">
            <ZoomIn className="h-4 w-4" />
          </Button>
          <Button variant="outline" size="icon" onClick={handleZoomOut} aria-label="Zoom out">
            <ZoomOut className="h-4 w-4" />
          </Button>
          <Button
            variant="outline"
            size="icon"
            onClick={handleResetView}
            aria-label="Reset view"
          >
            <Maximize2 className="h-4 w-4" />
          </Button>
          <Button
            variant="outline"
            size="icon"
            onClick={handleResetLayout}
            aria-label="Reset layout"
          >
            <RotateCcw className="h-4 w-4" />
          </Button>
        </div>
      )}

      {/* Legend */}
      {!isMatrix && (
        <div
          className={`absolute bottom-4 left-4 transition-opacity duration-200 ${
            legendHot ? "opacity-100" : "opacity-60"
          }`}
          onMouseEnter={() => setLegendHot(true)}
          onMouseLeave={() => setLegendHot(false)}
        >
          <Card className="p-4">
            <h4 className="text-sm font-medium mb-3">Legend</h4>
            <div className="space-y-2">
              <LegendItem
                term="Connected"
                definition={LEGEND_DEFINITIONS.Connected}
              >
                <div className="w-4 h-4 bg-connected-green rounded-full" />
                <span className="text-xs">Connected</span>
              </LegendItem>
              <LegendItem
                term="Unstable"
                definition={LEGEND_DEFINITIONS.Unstable}
              >
                <div className="w-4 h-4 bg-warning-yellow rounded-full" />
                <span className="text-xs">Unstable</span>
              </LegendItem>
              <LegendItem term="Offline" definition={LEGEND_DEFINITIONS.Offline}>
                <div className="w-4 h-4 bg-muted rounded-full" />
                <span className="text-xs">Offline</span>
              </LegendItem>
              <LegendItem
                term="Coordinator"
                definition={LEGEND_DEFINITIONS.Coordinator}
              >
                <div className="w-4 h-4 bg-tailscale-blue rounded-full" />
                <span className="text-xs">Coordinator</span>
              </LegendItem>
            </div>
            <h4 className="text-sm font-medium mt-4 mb-3">Edges</h4>
            <div className="space-y-2">
              <LegendItem
                term="Active (all traffic permitted)"
                definition={LEGEND_DEFINITIONS.Active}
              >
                <span
                  className="inline-block h-0 w-4 border-t-2 border-solid"
                  style={{ borderColor: "hsl(240, 5%, 65%)" }}
                />
                <span className="text-xs">
                  Active (all traffic permitted)
                </span>
              </LegendItem>
              <LegendItem
                term="Permitted, idle"
                definition={LEGEND_DEFINITIONS.PermittedIdle}
              >
                <span
                  className="inline-block h-0 w-4 border-t-2 border-dashed"
                  style={{ borderColor: "hsl(217, 91%, 60%)" }}
                />
                <span className="text-xs">Permitted, idle</span>
              </LegendItem>
              {loopLines.length > 0 && (
                <LegendItem
                  term="Self-access loop"
                  definition={LEGEND_DEFINITIONS.SelfAccess}
                >
                  <svg
                    width="18"
                    height="12"
                    viewBox="0 0 18 12"
                    aria-hidden="true"
                    className="shrink-0 text-muted-foreground"
                  >
                    <path
                      d="M3 11 A 6 6 0 0 1 15 11"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.8"
                    />
                  </svg>
                  <span className="text-xs">Self-access (tag members)</span>
                </LegendItem>
              )}
              {hasAclData && specColors.order.length > 0 && (
                <LegendItem
                  term="ACL rule colors"
                  definition={LEGEND_DEFINITIONS.AclColors}
                >
                  <span className="text-xs font-medium text-muted-foreground">
                    ACL rule colors
                  </span>
                </LegendItem>
              )}
              {hasAclData &&
                specColors.order.slice(0, 6).map((key) => (
                  <LegendItem
                    key={key}
                    term={aclSpecLabel(key)}
                    definition={aclSpecDefinition(key)}
                  >
                    <span
                      className="inline-block h-0 w-4 border-t-2 border-solid"
                      style={{ borderColor: specColors.colors.get(key) }}
                    />
                    <span className="text-xs">{aclSpecLabel(key)}</span>
                  </LegendItem>
                ))}
                {hasAclData && specColors.order.length > 6 && (
                  <p className="text-xs text-muted-foreground leading-snug">
                    +{specColors.order.length - 6} more rule types (hover a
                    line for its rule)
                  </p>
                )}
              </div>
            </Card>
          </div>
        )}

      <p className="absolute bottom-4 right-4 text-xs text-muted-foreground pointer-events-none">
        {isMatrix
          ? "Drag to pan • scroll to zoom • click a device to inspect it"
          : layoutMode === "community"
            ? "Click a cluster to expand/collapse • drag to pan • scroll to zoom"
            : "Hover to highlight neighbors • hover a line to isolate it • drag to pan • drag a node to move it • scroll to zoom"}
      </p>

      {/* Status for screen readers */}
      <span className="sr-only">
        {positionedDevices.length} devices shown with {activeLayout.label} layout
      </span>
    </div>
  );
}
