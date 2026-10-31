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
  aggregateEdges,
  groupKeyFor,
  groupLabelFor,
  groupCodeFor,
  estimateTextWidth,
  nudgeBadgeCenter,
  measureNodeBox,
  nodeFirstBaseline,
  ACL_SPEC_PALETTE,
  groupAclSpecs,
  aclSpecLabel,
  assignAclSpecColors,
  parallelEdgeOffset,
  shiftPairPerpendicular,
  spreadEdgeEnds,
  fitMarkersToLength,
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
}

/** Small ⓘ button showing its explanation as a hover tooltip. */
function InfoTip({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Tooltip>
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
    "Live mesh session (`connection.status === 'active'`) where the ACL imposes no port restriction (`*`, `tcp:*`, `udp:*`) — or where no ACL data has been fetched yet. Solid gray (2px, single arrowhead). Hover the line itself for the permitting rules (`via acls[i]`). Inactive sessions use the same hue, darker and dashed.",
  PermittedIdle:
    "Allowed by the tailnet ACL but with no current mesh session — typically an offline, idle, or on-demand peer. Blue dashed (1.5px, `6 3`) with arrowheads showing the allowed direction (double-headed when both directions are permitted). Dialing would succeed without a policy change.",
  AclColors:
    "Each distinct `proto:ports` restriction gets a deterministic color (spec keys sorted, drawn from the palette). One parallel line per spec, offset symmetrically around the pair axis: solid when the pair also has a live mesh link, dashed when permitted-but-idle. Tailscale SSH always keeps its own line because login capability is distinct from open ports. Hover any line for its source rules and direction.",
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
    <Tooltip>
      <TooltipTrigger asChild>
        <div
          className="flex items-center space-x-2 cursor-help"
          tabIndex={0}
          aria-label={`${term} — ${typeof definition === "string" ? definition : term}`}
        >
          {children}
          <Info className="h-3 w-3 text-muted-foreground/60 shrink-0" />
        </div>
      </TooltipTrigger>
      <TooltipContent side="right" className="max-w-xs">
        <p className="text-xs font-medium mb-1">{term}</p>
        <div className="text-xs text-muted-foreground leading-snug">
          {definition}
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

/** Initial visualization method; `?layout=<id>` deep-links a specific view. */
function initialLayoutMode(): LayoutMode {
  const q = new URLSearchParams(window.location.search).get("layout");
  if (q && (LAYOUTS.some((l) => l.id === q) as boolean)) return q as LayoutMode;
  return "force";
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
function loadLayoutPresets(): Record<PresetSlot, SavedLayout | null> {
  const empty = { A: null, B: null } as Record<PresetSlot, SavedLayout | null>;
  try {
    const raw = localStorage.getItem(LAYOUT_PRESET_KEY);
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

export function NetworkTopology({
  devices,
  connections,
  aclLinks,
  aclWarnings,
  aclUpdatedAt,
  onDeviceClick,
}: NetworkTopologyProps) {
  const svgRef = useRef<SVGSVGElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  // View transform in viewBox units: screen(x) = pan + scale * x
  const [scale, setScale] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  // Per-node drag offsets in viewBox units (local only, never mutates props)
  const [nodeOffsets, setNodeOffsets] = useState<Map<number, { x: number; y: number }>>(new Map());

  // --- Visualization-method state (Graph-Drawing-Algorithms.md §1 + §5) ---
  const [layoutMode, setLayoutMode] = useState<LayoutMode>(initialLayoutMode);
  // Edge aggregation (§2C): collapse inter-group links into one thick edge.
  const [aggregate, setAggregate] = useState(false);
  // Focus-plus-context (§2D): hovering a node dims non-neighbors.
  const [focusOn, setFocusOn] = useState(true);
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
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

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
    loadLayoutPresets,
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
          localStorage.setItem(LAYOUT_PRESET_KEY, JSON.stringify(next));
        } catch {
          // Storage full/blocked: keep the in-memory preset only.
        }
        return next;
      });
    },
    [layoutMode, aggregate, focusOn, expanded, scale, pan, nodeOffsets],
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

  const downloadPreset = useCallback(
    (slot: PresetSlot) => {
      const preset = presets[slot] ?? snapshotPreset();
      const blob = new Blob([JSON.stringify(preset, null, 2)], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `tailscale-layout-${slot}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    },
    [presets, snapshotPreset],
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
              localStorage.setItem(LAYOUT_PRESET_KEY, JSON.stringify(next));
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
    [layoutMode],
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
      (d) => measureNodeBox(d.name, d.ipAddress, true),
      cached ? cached.result.positions : undefined,
    );
    layoutCacheRef.current = { key: layoutInputKey, result };
    return result;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layoutInputKey, layoutNonce, devices, connections, expandedSet, layoutMode]);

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
    const snap = new Map(layoutResult.positions);
    smoothRef.current = snap;
    setSmoothPositions(snap);
  }, [layoutResult]);

  const restartNodeTween = useCallback(() => {
    const targets = layoutResult.positions;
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
  }, [layoutResult, snapTweenNow]);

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
        layoutResult.positions.get(d.id) ?? {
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
  }, [devices, layoutResult, nodeOffsets, smoothPositions]);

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

  // Deterministic spec colors across the whole view.
  const specColors = useMemo(
    () =>
      assignAclSpecColors(
        [...pairSpecInfo.values()].flatMap((p) => p.specs.map((s) => s.key)),
      ),
    [pairSpecInfo],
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
          d.name,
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
      const b = measureNodeBox(d.name, d.ipAddress, true);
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
    const nm = (id: number) => deviceById.get(id)?.name ?? `#${id}`;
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
    //    skipped — they render as colored parallels below).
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
      const e = trimLineToNodes(
        fromDevice.layoutX,
        fromDevice.layoutY,
        fromBox.w,
        fromBox.h,
        toDevice.layoutX,
        toDevice.layoutY,
        toBox.w,
        toBox.h,
      );
      drafts.push({
        key: `mesh-${connection.id}`,
        kind: "mesh",
        a: connection.fromDeviceId,
        b: connection.toDeviceId,
        start: {
          nodeKey: `n${fromDevice.id}`,
          cx: fromDevice.layoutX,
          cy: fromDevice.layoutY,
          w: fromBox.w,
          h: fromBox.h,
          x: e.x1,
          y: e.y1,
        },
        end: {
          nodeKey: `n${toDevice.id}`,
          cx: toDevice.layoutX,
          cy: toDevice.layoutY,
          w: toBox.w,
          h: toBox.h,
          x: e.x2,
          y: e.y2,
        },
        stroke: active ? "hsl(240, 5%, 65%)" : "hsl(240, 5%, 35%)",
        strokeWidth: 2,
        strokeDasharray: active ? "none" : "5,5",
        markerEnd: "url(#arrowhead)",
        opacity: dimmed ? 0.08 : 0.7,
        title,
      });
    }

    // 2) Blue dashed ACL lines for unrestricted idle pairs (the gray
    //    mesh edge already covers active pairs). Specific-only pairs
    //    are skipped (their colored parallels render below), but
    //    unrestricted pairs keep the blue line even when they also
    //    carry an ssh-auth line.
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
      const e = trimLineToNodes(
        s.layoutX,
        s.layoutY,
        sBox.w,
        sBox.h,
        t.layoutX,
        t.layoutY,
        tBox.w,
        tBox.h,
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
    //    stays visible next to the gray "all traffic" edge).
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
        const shifted = shiftPairPerpendicular(
          aDev.layoutX,
          aDev.layoutY,
          bDev.layoutX,
          bDev.layoutY,
          parallelEdgeOffset(i, info.specs.length),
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
    const toSmall = (m: string | undefined) =>
      m === undefined ? undefined : m.replace(/\)$/, "-sm)");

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
                    <title>{`${device.name} (${device.ipAddress})`}</title>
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
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  aria-label={`About: ${activeLayout.label}`}
                  title={`${activeLayout.subtitle} — ${activeLayout.description}`}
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
                specColors.order.map((key) => (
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
