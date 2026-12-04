import { memo, useMemo, useState } from "react";
import { Tags, X } from "lucide-react";
import { NetworkTopology, type NodeLoopLine } from "@/components/NetworkTopology";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { buildTagTopology, TAG_NODE_ID_BASE } from "@/lib/tagTopology";
import { aclSpecLabel } from "@/lib/aclSpecs";
import { shortDeviceName, shortTagName } from "@/lib/networkUtils";
import type { AclLink, Connection, Device, TagLink } from "@shared/schema";

interface TagTopologyProps {
  devices: Device[];
  connections: Connection[];
  /** Directed permitted pairs from the tailnet ACL policy (empty if none). */
  aclLinks: AclLink[];
  /** Human-readable ACL caveats for the empty-state note. */
  aclWarnings: string[];
  /** ISO timestamp of the last successful ACL fetch, or null. */
  aclUpdatedAt: string | null;
  /**
   * Tags defined by the tailnet policy (`tagOwners`), whether or not any
   * device carries them. Unused ones still get a node.
   */
  definedTags: string[];
  /**
   * Rule-resolved tag pairs from the server (empty tags included).
   * Unioned with the device aggregation; null on older servers.
   */
  serverTagLinks?: TagLink[] | null;
  /** Optional policy-wide ACL spec keys so protocol colors stay identical across views. */
  globalSpecKeys?: string[];
  /** Open the device inspector for a member of a tag. */
  onDeviceClick: (device: Device) => void;
}

/**
 * Tag Topology: the same access-rule graph as Network Topology, but with
 * one node per tag instead of one node per device. Mesh sessions and
 * ACL-permitted pairs collapse to tag↔tag edges (see lib/tagTopology),
 * so every layout, edge color, tooltip, and interaction behaves exactly
 * like the device graph. Tags defined by the tailnet policy always get
 * a node, even when no device carries them. A small circular arrow inside
 * a tag node shows the tag can communicate with itself (all traffic,
 * specific ports, and/or Tailscale SSH). Clicking a tag lists its member
 * devices.
 */
export const TagTopology = memo(function TagTopology({
  devices,
  connections,
  aclLinks,
  aclWarnings,
  aclUpdatedAt,
  definedTags,
  serverTagLinks = null,
  globalSpecKeys,
  onDeviceClick,
}: TagTopologyProps) {
  const hasAclData = aclUpdatedAt !== null;
  const { tagDevices, tagConnections, tagAclLinks, tagMembers, tagLoopbacks } =
    useMemo(
      () =>
        buildTagTopology(
          devices,
          connections,
          aclLinks,
          hasAclData,
          definedTags,
          serverTagLinks,
        ),
      [devices, connections, aclLinks, hasAclData, definedTags, serverTagLinks],
    );

  // Per-node self-access loops for the graph renderer.
  const nodeLoops = useMemo(() => {
    const m = new Map<number, NodeLoopLine[]>();
    for (const d of tagDevices) {
      const lb = tagLoopbacks.get(d.name);
      if (!lb || lb.loops.length === 0) continue;
      m.set(
        d.id,
        lb.loops.map((l) => ({
          specKey: l.specKey,
          title: l.title,
          inMesh: lb.intraMesh,
          inMeshActive: lb.intraMeshActive,
        })),
      );
    }
    return m;
  }, [tagDevices, tagLoopbacks]);

  // Synthetic device id → tag it stands for.
  const [selectedTag, setSelectedTag] = useState<string | null>(null);
  const selectedMembers = selectedTag
    ? (tagMembers.get(selectedTag) ?? [])
    : [];
  const selectedLoopback = selectedTag
    ? tagLoopbacks.get(selectedTag)
    : undefined;

  if (tagDevices.length === 0) {
    return (
      <div className="w-full h-full flex items-center justify-center text-sm text-muted-foreground">
        No tags to display — no devices in the current view.
      </div>
    );
  }

  return (
    <>
      <NetworkTopology
        viewKind="tag"
        devices={tagDevices}
        connections={tagConnections}
        aclLinks={tagAclLinks}
        aclWarnings={aclWarnings}
        aclUpdatedAt={aclUpdatedAt}
        globalSpecKeys={globalSpecKeys}
        nodeLoops={nodeLoops}
        onDeviceClick={(synthetic) => {
          const idx = synthetic.id - TAG_NODE_ID_BASE;
          const tag = tagDevices[idx]?.name;
          if (tag !== undefined) setSelectedTag(tag);
        }}
      />

      <Dialog
        open={selectedTag !== null}
        onOpenChange={() => {
          setSelectedTag(null);
        }}
      >
        <DialogContent className="sm:max-w-md" showCloseButton={false}>
          <DialogHeader>
            <DialogTitle className="flex items-center justify-between">
              <span className="flex items-center gap-2 min-w-0">
                <Tags className="h-4 w-4 shrink-0" />
                <span className="truncate">
                  {selectedTag === "(untagged)"
                    ? "Untagged devices"
                    : shortTagName(selectedTag ?? "")}
                </span>
                <Badge variant="secondary" className="shrink-0">
                  {selectedMembers.length}
                </Badge>
              </span>
              <Button
                variant="ghost"
                size="icon"
                onClick={() => {
                  setSelectedTag(null);
                }}
              >
                <X className="h-4 w-4" />
              </Button>
            </DialogTitle>
          </DialogHeader>

          <div className="space-y-4">
            {/* Self-access: can members of this tag reach each other? */}
            <div className="space-y-2">
              <label className="text-sm font-medium text-muted-foreground">
                Self-access
              </label>
              {!selectedLoopback || selectedLoopback.loops.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  {selectedMembers.length === 0
                    ? "No devices in the current view carry this tag."
                    : hasAclData
                      ? "Members of this tag cannot reach each other under the current policy."
                      : "No ACL policy loaded — self-access unknown."}
                </p>
              ) : (
                <div className="rounded-lg border divide-y">
                  {selectedLoopback.loops.map((loop) => (
                    <div
                      key={loop.specKey ?? "all"}
                      className="px-4 py-2.5"
                      title={loop.title}
                    >
                      <p className="text-sm font-medium">
                        {loop.specKey ? aclSpecLabel(loop.specKey) : "all traffic"}
                      </p>
                      <p className="text-xs text-muted-foreground leading-snug">
                        {loop.title}
                      </p>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="space-y-2">
              <p className="text-xs text-muted-foreground leading-snug">
                Devices carrying this tag in the current view. Select one to
                inspect it.
              </p>
              {selectedMembers.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  No devices carry this tag.
                </p>
              ) : (
                <div className="rounded-lg border divide-y max-h-80 overflow-y-auto">
                  {selectedMembers.map((device) => (
                    <button
                      key={device.id}
                      type="button"
                      onClick={() => {
                        onDeviceClick(device);
                      }}
                      className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-muted/50 transition-colors"
                    >
                      <span className="flex-1 min-w-0">
                        <span className="block text-sm font-medium truncate">
                          {shortDeviceName(device.name)}
                        </span>
                        <span className="block text-xs text-muted-foreground truncate">
                          {device.hostname}
                        </span>
                      </span>
                      <span className="hidden md:block text-xs font-mono text-muted-foreground">
                        {device.ipAddress}
                      </span>
                      <Badge variant="outline" className="capitalize shrink-0">
                        {device.deviceType}
                      </Badge>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
});
