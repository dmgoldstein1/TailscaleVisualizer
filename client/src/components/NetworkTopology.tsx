import { memo } from "react";
import type { Device, Connection, AclLink } from "@shared/schema";
import { ConstrainedTopologyCanvas } from "./ConstrainedTopologyCanvas";
import type { ViewKind } from "@/lib/layoutEngine";

/**
 * Per-node self-access loop descriptor (Tag Topology intra-tag permissions).
 * Rendered as an in-box circular self-referencing arrow on the tag node.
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

export interface NetworkTopologyProps {
  /** Which named view this canvas represents ("network" or "tag"). */
  viewKind?: ViewKind;
  devices: Device[];
  connections: Connection[];
  /** Directed permitted pairs from the tailnet ACL policy (empty if none). */
  aclLinks: AclLink[];
  /** Human-readable ACL caveats for the empty-state note. */
  aclWarnings: string[];
  /** ISO timestamp of the last successful ACL fetch, or null. */
  aclUpdatedAt: string | null;
  onDeviceClick: (device: Device) => void;
  /** Optional policy-wide ACL spec keys so protocol colors stay identical across views. */
  globalSpecKeys?: string[];
  /**
   * Self-access loops per node id (Tag Topology intra-tag permissions).
   * Rendered as a circular arrow inside the node box; absent/empty in the
   * device graph.
   */
  nodeLoops?: Map<number, NodeLoopLine[]>;
}

export const NetworkTopology = memo(function NetworkTopology({
  viewKind = "network",
  devices,
  connections,
  aclLinks,
  aclWarnings,
  aclUpdatedAt,
  onDeviceClick,
  globalSpecKeys,
  nodeLoops,
}: NetworkTopologyProps) {
  return (
    <ConstrainedTopologyCanvas
      viewKind={viewKind}
      devices={devices}
      connections={connections}
      aclLinks={aclLinks}
      aclWarnings={aclWarnings}
      aclUpdatedAt={aclUpdatedAt}
      onDeviceClick={onDeviceClick}
      globalSpecKeys={globalSpecKeys}
      nodeLoops={nodeLoops}
    />
  );
});
