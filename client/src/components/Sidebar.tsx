import { useMemo, useState } from "react";
import { PanelLeftClose } from "lucide-react";
import { Checkbox } from "@/components/ui/checkbox";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  RadioGroup,
  RadioGroupItem,
} from "@/components/ui/radio-group";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import type { AclLink, Device } from "@shared/schema";
import { shortDeviceName, shortTagName } from "@/lib/networkUtils";
import {
  UNTAGGED,
  defaultNodeFilters,
  distinctTags,
  parsePortNumber,
  portNodeIds,
  sshNodeIds,
  type TopologyNodeFilters,
} from "@/lib/nodeFilters";

interface SidebarProps {
  devices: Device[];
  aclLinks: AclLink[];
  filters: TopologyNodeFilters;
  onChange: (next: TopologyNodeFilters) => void;
  /** Ids passing every filter dimension (for dimming list rows). */
  visibleIds: Set<number>;
  /**
   * Tags defined by the tailnet policy, whether or not any device
   * carries them. Unused ones list with a zero count so every known
   * tag can be hidden from the tag graph.
   */
  definedTags: string[];
  /**
   * Collapse the panel (dashboard swaps this sidebar for a slim rail
   * with the matching expand button). Optional so the panel stays
   * usable without a collapse affordance.
   */
  onCollapse?: () => void;
}

function statusDot(status: string): string {
  if (status === "connected") return "bg-connected-green";
  if (status === "unstable") return "bg-warning-yellow";
  return "bg-muted-foreground";
}

function FacetRow({
  id,
  checked,
  onChecked,
  label,
  count,
  dimmed,
}: {
  id: string;
  checked: boolean;
  onChecked: (checked: boolean) => void;
  label: React.ReactNode;
  count?: number;
  dimmed?: boolean;
}) {
  return (
    <div
      className={`flex items-center space-x-2 ${dimmed ? "opacity-50" : ""}`}
    >
      <Checkbox
        id={id}
        checked={checked}
        onCheckedChange={(c) => onChecked(c === true)}
      />
      <label
        htmlFor={id}
        className="text-sm flex-1 min-w-0 truncate cursor-pointer"
      >
        {label}
      </label>
      {count !== undefined && (
        <Badge variant="secondary" className="shrink-0">
          {count}
        </Badge>
      )}
    </div>
  );
}

export function Sidebar({
  devices,
  aclLinks,
  filters,
  onChange,
  visibleIds,
  definedTags,
  onCollapse,
}: SidebarProps) {
  const patch = (p: Partial<TopologyNodeFilters>) =>
    onChange({ ...filters, ...p });

  const toggleId = (list: number[], id: number) =>
    list.includes(id) ? list.filter((x) => x !== id) : [...list, id];

  const toggleTag = (tag: string) =>
    patch({
      hiddenTags: filters.hiddenTags.includes(tag)
        ? filters.hiddenTags.filter((t) => t !== tag)
        : [...filters.hiddenTags, tag],
    });

  const counts = useMemo(() => {
    const status: Record<string, number> = {
      connected: 0,
      disconnected: 0,
      unstable: 0,
    };
    const type: Record<string, number> = {
      desktop: 0,
      mobile: 0,
      server: 0,
    };
    const tag: Record<string, number> = {};
    let untagged = 0;
    for (const d of devices) {
      if (d.status in status) status[d.status] += 1;
      else status.disconnected += 1;
      if (d.deviceType in type) type[d.deviceType] += 1;
      const tags = d.tags ?? [];
      if (tags.length === 0) untagged += 1;
      for (const t of tags) tag[t] = (tag[t] ?? 0) + 1;
    }
    return { status, type, tag, untagged };
  }, [devices]);

  const tags = useMemo(() => {
    const set = new Set(distinctTags(devices));
    for (const t of definedTags) {
      const tag = t.trim();
      if (tag) set.add(tag);
    }
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [devices, definedTags]);
  const hasPolicyData = aclLinks.length > 0;
  const conn = filters.connection;

  // Hovering a node name spotlights the facets that apply to it: every
  // facet row that node fails is dimmed.
  const [hoveredId, setHoveredId] = useState<number | null>(null);
  const hovered = useMemo(
    () =>
      hoveredId === null
        ? null
        : (devices.find((d) => d.id === hoveredId) ?? null),
    [devices, hoveredId],
  );
  const hoverTags = useMemo(() => new Set(hovered?.tags ?? []), [hovered]);

  const sshIds = useMemo(() => sshNodeIds(aclLinks), [aclLinks]);
  // Nodes touching any network (non-SSH) permission — used to dim the
  // port option when no concrete port is configured.
  const anyPortIds = useMemo(() => {
    const ids = new Set<string>();
    for (const l of aclLinks) {
      if ((l.proto ?? "*").trim().toLowerCase() === "ssh") continue;
      ids.add(l.fromTailscaleId);
      ids.add(l.toTailscaleId);
    }
    return ids;
  }, [aclLinks]);
  const configuredPort =
    conn.kind === "port" ? parsePortNumber(conn.port) : null;
  const configuredPortIds =
    conn.kind === "port" && configuredPort !== null
      ? portNodeIds(aclLinks, conn.proto, configuredPort)
      : null;

  /** True when no node is hovered or the hovered node satisfies `applies`. */
  const lit = (applies: boolean) => hovered === null || applies;

  // Hover dimming for the connection options. "All" always applies;
  // SSH applies when the hovered node touches an SSH-permitted link;
  // the port option applies to the configured port when one is set,
  // otherwise to any network (non-SSH) permission.
  const sshDimmed =
    hovered !== null &&
    hasPolicyData &&
    !sshIds.has(hovered.tailscaleId);
  const portDimmed =
    hovered !== null &&
    hasPolicyData &&
    !(
      configuredPortIds !== null
        ? configuredPortIds.has(hovered.tailscaleId)
        : anyPortIds.has(hovered.tailscaleId)
    );

  const sortedDevices = useMemo(
    () =>
      [...devices].sort((a, b) =>
        shortDeviceName(a.name).localeCompare(shortDeviceName(b.name), undefined, {
          sensitivity: "base",
        }),
      ),
    [devices],
  );

  return (
    <div className="w-80 shrink-0 bg-card border-r p-6 overflow-y-auto">
      <div className="space-y-6">
        {/* Header */}
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <h2 className="text-lg font-semibold">Nodes</h2>
            <Badge variant="secondary">
              {visibleIds.size} / {devices.length}
            </Badge>
          </div>
          <div className="flex items-center gap-1">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => onChange(defaultNodeFilters())}
              title="Reset all node filters"
            >
              Reset
            </Button>
            {onCollapse && (
              <Button
                variant="ghost"
                size="icon"
                className="h-8 w-8"
                onClick={onCollapse}
                aria-label="Collapse node filters panel"
                title="Collapse node filters panel"
              >
                <PanelLeftClose className="h-4 w-4" />
              </Button>
            )}
          </div>
        </div>

        {/* Every node (top: hovering a name spotlights the facets below
            that apply to it) */}
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-md font-medium">All nodes</h3>
            <div className="flex gap-1 text-xs">
              <button
                type="button"
                onClick={() => patch({ hiddenIds: [] })}
                className="text-muted-foreground hover:text-foreground"
              >
                Show all
              </button>
              <span className="text-muted-foreground">·</span>
              <button
                type="button"
                onClick={() =>
                  patch({ hiddenIds: devices.map((d) => d.id) })
                }
                className="text-muted-foreground hover:text-foreground"
              >
                Hide all
              </button>
            </div>
          </div>
          <div className="space-y-1 max-h-80 overflow-y-auto pr-1">
            {sortedDevices.map((d) => {
              const included = !filters.hiddenIds.includes(d.id);
              const visible = visibleIds.has(d.id);
              return (
                <div
                  key={d.id}
                  title={`${shortDeviceName(d.name)} (${d.ipAddress})`}
                  onMouseEnter={() => setHoveredId(d.id)}
                  onMouseLeave={() =>
                    setHoveredId((prev) => (prev === d.id ? null : prev))
                  }
                  className={`flex items-center space-x-2 rounded-md px-1 py-1 hover:bg-muted/50 ${
                    visible ? "" : "opacity-50"
                  }`}
                >
                  <Checkbox
                    id={`node-filter-node-${d.id}`}
                    checked={included}
                    onCheckedChange={() =>
                      patch({ hiddenIds: toggleId(filters.hiddenIds, d.id) })
                    }
                  />
                  <span
                    className={`h-2 w-2 rounded-full shrink-0 ${statusDot(d.status)}`}
                  />
                  <label
                    htmlFor={`node-filter-node-${d.id}`}
                    className="text-sm flex-1 min-w-0 truncate cursor-pointer"
                  >
                    {shortDeviceName(d.name)}
                  </label>
                </div>
              );
            })}
          </div>
        </div>

        <Separator />

        {/* Status */}
        <div className="space-y-3">
          <h3 className="text-md font-medium">Status</h3>
          <div className="space-y-2">
            <FacetRow
              id="node-filter-online"
              checked={filters.showConnected}
              onChecked={(c) => patch({ showConnected: c })}
              label="Online"
              count={counts.status.connected}
              dimmed={!lit(hovered?.status === "connected")}
            />
            <FacetRow
              id="node-filter-offline"
              checked={filters.showDisconnected}
              onChecked={(c) => patch({ showDisconnected: c })}
              label="Offline"
              count={counts.status.disconnected}
              dimmed={
                !lit(
                  hovered !== null &&
                    hovered.status !== "connected" &&
                    hovered.status !== "unstable",
                )
              }
            />
            <FacetRow
              id="node-filter-unstable"
              checked={filters.showUnstable}
              onChecked={(c) => patch({ showUnstable: c })}
              label="Unstable"
              count={counts.status.unstable}
              dimmed={!lit(hovered?.status === "unstable")}
            />
          </div>
        </div>

        <Separator />

        {/* Device type */}
        <div className="space-y-3">
          <h3 className="text-md font-medium">Device type</h3>
          <div className="space-y-2">
            <FacetRow
              id="node-filter-desktop"
              checked={filters.showDesktop}
              onChecked={(c) => patch({ showDesktop: c })}
              label="Desktop"
              count={counts.type.desktop}
              dimmed={!lit(hovered?.deviceType === "desktop")}
            />
            <FacetRow
              id="node-filter-mobile"
              checked={filters.showMobile}
              onChecked={(c) => patch({ showMobile: c })}
              label="Mobile"
              count={counts.type.mobile}
              dimmed={!lit(hovered?.deviceType === "mobile")}
            />
            <FacetRow
              id="node-filter-server"
              checked={filters.showServer}
              onChecked={(c) => patch({ showServer: c })}
              label="Server"
              count={counts.type.server}
              dimmed={!lit(hovered?.deviceType === "server")}
            />
          </div>
        </div>

        <Separator />

        {/* Tags */}
        <div className="space-y-3">
          <h3 className="text-md font-medium">Tags</h3>
          {tags.length === 0 && counts.untagged === devices.length ? (
            <p className="text-sm text-muted-foreground">
              No tags on any node.
            </p>
          ) : (
            <div className="space-y-2">
              {tags.map((t) => (
                <FacetRow
                  key={t}
                  id={`node-filter-tag-${t}`}
                  checked={!filters.hiddenTags.includes(t)}
                  onChecked={() => toggleTag(t)}
                  label={shortTagName(t)}
                  count={counts.tag[t] ?? 0}
                  dimmed={!lit(hoverTags.has(t))}
                />
              ))}
              {counts.untagged > 0 && (
                <FacetRow
                  id="node-filter-tag-untagged"
                  checked={!filters.hiddenTags.includes(UNTAGGED)}
                  onChecked={() => toggleTag(UNTAGGED)}
                  label={
                    <span className="italic text-muted-foreground">
                      {UNTAGGED}
                    </span>
                  }
                  count={counts.untagged}
                  dimmed={!lit(hoverTags.size === 0)}
                />
              )}
            </div>
          )}
        </div>

        <Separator />

        {/* Connection type */}
        <div className="space-y-3">
          <h3 className="text-md font-medium">Connection</h3>
          {!hasPolicyData && (
            <p className="text-xs text-muted-foreground leading-snug">
              No ACL policy data — SSH and port filters are unavailable.
            </p>
          )}
          <RadioGroup
            value={conn.kind}
            onValueChange={(v) => {
              if (v === "all") patch({ connection: { kind: "all" } });
              else if (v === "ssh") patch({ connection: { kind: "ssh" } });
              else if (v === "port")
                patch({
                  connection: {
                    kind: "port",
                    proto:
                      conn.kind === "port" ? conn.proto : "tcp",
                    port: conn.kind === "port" ? conn.port : "",
                  },
                });
            }}
          >
            <div className="flex items-center space-x-2">
              <RadioGroupItem value="all" id="node-filter-conn-all" />
              <label
                htmlFor="node-filter-conn-all"
                className="text-sm cursor-pointer"
              >
                All connections
              </label>
            </div>
            <div
              className={`flex items-center space-x-2 ${sshDimmed ? "opacity-50" : ""}`}
            >
              <RadioGroupItem
                value="ssh"
                id="node-filter-conn-ssh"
                disabled={!hasPolicyData}
              />
              <label
                htmlFor="node-filter-conn-ssh"
                className="text-sm cursor-pointer"
              >
                Tailscale SSH enabled
              </label>
            </div>
            <div
              className={`flex items-center space-x-2 ${portDimmed ? "opacity-50" : ""}`}
            >
              <RadioGroupItem
                value="port"
                id="node-filter-conn-port"
                disabled={!hasPolicyData}
              />
              <label
                htmlFor="node-filter-conn-port"
                className="text-sm cursor-pointer"
              >
                TCP/UDP port
              </label>
            </div>
          </RadioGroup>
          {conn.kind === "port" && (
            <div className="flex items-center gap-2 pl-6">
              <Select
                value={conn.proto}
                onValueChange={(v) =>
                  patch({
                    connection: {
                      kind: "port",
                      proto: v as "tcp" | "udp",
                      port: conn.port,
                    },
                  })
                }
              >
                <SelectTrigger
                  aria-label="Port protocol"
                  className="w-24"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="tcp">TCP</SelectItem>
                  <SelectItem value="udp">UDP</SelectItem>
                </SelectContent>
              </Select>
              <Input
                value={conn.port}
                onChange={(e) =>
                  patch({
                    connection: {
                      kind: "port",
                      proto: conn.proto,
                      port: e.target.value.replace(/[^0-9]/g, "").slice(0, 5),
                    },
                  })
                }
                placeholder="443"
                inputMode="numeric"
                aria-label="Port number"
                className="w-24"
              />
            </div>
          )}
        </div>

        <p className="text-xs text-muted-foreground leading-snug">
          {visibleIds.size} of {devices.length} nodes in the graph.
        </p>
      </div>
    </div>
  );
}
