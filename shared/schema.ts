import {
  pgTable,
  text,
  serial,
  integer,
  boolean,
  timestamp,
} from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod";
import type { PolicyState } from "./policy";

export * from "./policy";

export const devices = pgTable("devices", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  hostname: text("hostname").notNull(),
  tailscaleId: text("tailscale_id").notNull().unique(),
  ipAddress: text("ip_address").notNull(),
  deviceType: text("device_type").notNull(), // desktop, mobile, server
  os: text("os").notNull(),
  status: text("status").notNull(), // connected, disconnected, unstable
  lastSeen: timestamp("last_seen").notNull(),
  tags: text("tags").array().notNull().default([]),
  isCoordinator: boolean("is_coordinator").notNull().default(false),
  x: integer("x").notNull().default(0),
  y: integer("y").notNull().default(0),
});

export const connections = pgTable("connections", {
  id: serial("id").primaryKey(),
  fromDeviceId: integer("from_device_id").notNull(),
  toDeviceId: integer("to_device_id").notNull(),
  status: text("status").notNull(), // active, inactive
  lastUpdated: timestamp("last_updated").notNull(),
});

export const networkStats = pgTable("network_stats", {
  id: serial("id").primaryKey(),
  totalDevices: integer("total_devices").notNull(),
  onlineDevices: integer("online_devices").notNull(),
  offlineDevices: integer("offline_devices").notNull(),
  unstableDevices: integer("unstable_devices").notNull(),
  lastUpdated: timestamp("last_updated").notNull(),
});

export const insertDeviceSchema = createInsertSchema(devices).omit({
  id: true,
  lastSeen: true,
  x: true,
  y: true,
});

export const insertConnectionSchema = createInsertSchema(connections).omit({
  id: true,
  lastUpdated: true,
});

export type Device = typeof devices.$inferSelect;
export type InsertDevice = z.infer<typeof insertDeviceSchema>;
export type Connection = typeof connections.$inferSelect;
export type InsertConnection = z.infer<typeof insertConnectionSchema>;
export type NetworkStats = typeof networkStats.$inferSelect;

export interface NetworkTopology {
  devices: Device[];
  connections: Connection[];
  stats: NetworkStats;
}

/**
 * A directed "permitted by tailnet ACL policy" edge between two devices,
 * keyed by stable Tailscale device ids. `via` names the source rule
 * (e.g. `acls[2]`), `ports` the destination port spec (`*` if unrestricted).
 */
export interface AclLink {
  fromTailscaleId: string;
  toTailscaleId: string;
  via: string;
  ports: string;
  /** Transport/app protocol (`tcp`, `udp`→normalized, `*`, or `ssh`). */
  proto: string;
  /** Extra qualifier, e.g. SSH local users (`as root, ubuntu`). */
  detail?: string;
}

export interface AclState {
  links: AclLink[];
  /** Human-readable caveats (unresolvable selectors, fetch failures). */
  warnings: string[];
  /** ISO timestamp of the last successful policy fetch, or null. */
  updatedAt: string | null;
  /**
   * Tags defined by the tailnet policy (`tagOwners`), whether or not any
   * device currently carries them. Sorted, lowercased. Empty when no
   * policy is available.
   */
  definedTags: string[];
  /**
   * Tag-level permitted pairs resolved straight from the policy rules
   * (`src`/`dst` selectors → tags), so relationships naming tags with
   * no current devices survive — device-level expansion drops those.
   * Empty when no policy is available. Absent on older servers (the
   * client then falls back to aggregating device links).
   */
  tagLinks: TagLink[];
}

/**
 * A directed "permitted by tailnet ACL policy" edge between two tags,
 * resolved from rule selectors rather than device membership: either
 * endpoint may name a tag no device currently carries. `via` names the
 * source rule (e.g. `grants[2]`), `ports`/`proto`/`detail` match AclLink.
 */
export interface TagLink {
  fromTag: string;
  toTag: string;
  via: string;
  ports: string;
  /** Transport/app protocol (`tcp`, `udp`→normalized, `*`, or `ssh`). */
  proto: string;
  /** Extra qualifier, e.g. SSH local users (`as root, ubuntu`). */
  detail?: string;
}

export interface DeviceUpdate {
  type:
    | "device_status"
    | "device_connected"
    | "device_disconnected"
    | "stats_updated"
    | "initial_topology"
    | "policy_updated";
  data: Device | NetworkStats | NetworkTopology | PolicyState;
}
