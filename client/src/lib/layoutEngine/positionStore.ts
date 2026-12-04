/**
 * D9 versioned persistence adapter for user-dragged soft anchors,
 * plus migration of removed legacy layout-mode settings.
 *
 * Storage contract (§7):
 *  - Per-origin localStorage with one key per view:
 *      `tailscale-viz:layout-positions:v1:network`
 *      `tailscale-viz:layout-positions:v1:tag`
 *  - Keyed by stable node ID (`device.tailscaleId` or canonical tag name).
 *  - World coordinates `{ x, y, updatedAt }`, schemaVersion: 1.
 *  - Only explicitly user-dragged, valid committed drops are persisted.
 *  - Automatic in-memory session fallback if localStorage throws (quota,
 *    private browsing, disabled storage), surfaced via optional callback.
 *  - Unknown or newer schema versions are ignored without overwriting.
 *  - Bounded entry count with oldest absent-node pruning.
 */

import type { Point2D, ViewKind } from "./types";

export const POSITION_SCHEMA_VERSION = 1;
export const MAX_STORED_ANCHORS = 500;

export interface StoredAnchorEntry {
  x: number;
  y: number;
  updatedAt: string;
}

export interface StoredAnchorDocument {
  schemaVersion: number;
  positions: Record<string, StoredAnchorEntry>;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface AnchorLoadResult {
  anchors: Map<string, StoredAnchorEntry>;
  degraded: boolean;
  warning?: string;
}

export interface AnchorSaveResult {
  ok: boolean;
  degraded: boolean;
  warning?: string;
}

export function anchorStorageKey(view: ViewKind): string {
  return `tailscale-viz:layout-positions:v${POSITION_SCHEMA_VERSION}:${view}`;
}

/** Session-only fallback store used whenever browser storage throws. */
const memoryFallback = new Map<string, Map<string, StoredAnchorEntry>>();

function getMemoryMap(view: ViewKind): Map<string, StoredAnchorEntry> {
  const key = anchorStorageKey(view);
  let m = memoryFallback.get(key);
  if (!m) {
    m = new Map();
    memoryFallback.set(key, m);
  }
  return m;
}

function defaultStorage(): StorageLike | null {
  try {
    if (typeof globalThis !== "undefined" && "localStorage" in globalThis) {
      return (globalThis as unknown as { localStorage: StorageLike }).localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

function isValidEntry(v: unknown): v is StoredAnchorEntry {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.x === "number" &&
    Number.isFinite(o.x) &&
    typeof o.y === "number" &&
    Number.isFinite(o.y) &&
    typeof o.updatedAt === "string"
  );
}

function syncMemoryCache(
  view: ViewKind,
  anchors: Map<string, StoredAnchorEntry>,
): void {
  const mem = getMemoryMap(view);
  mem.clear();
  for (const [k, v] of anchors) {
    mem.set(k, v);
  }
}

function parseAnchorDocument(raw: string): AnchorLoadResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return {
      anchors: new Map(),
      degraded: false,
      warning: "Ignored corrupt persisted layout positions.",
    };
  }
  if (!parsed || typeof parsed !== "object") {
    return {
      anchors: new Map(),
      degraded: false,
      warning: "Ignored malformed persisted layout positions.",
    };
  }
  const doc = parsed as Partial<StoredAnchorDocument>;
  if (doc.schemaVersion !== POSITION_SCHEMA_VERSION) {
    // Unknown or newer schema version: ignore without overwriting.
    return {
      anchors: new Map(),
      degraded: false,
      warning: `Ignored persisted layout positions with unsupported schemaVersion=${String(doc.schemaVersion)}.`,
    };
  }
  const map = new Map<string, StoredAnchorEntry>();
  if (doc.positions && typeof doc.positions === "object") {
    for (const [id, entry] of Object.entries(doc.positions)) {
      if (typeof id === "string" && id.length > 0 && isValidEntry(entry)) {
        map.set(id, { x: entry.x, y: entry.y, updatedAt: entry.updatedAt });
      }
    }
  }
  return { anchors: map, degraded: false };
}

/** Read and validate persisted anchors for a view. Never throws. */
export function loadPersistedAnchors(
  view: ViewKind,
  storage: StorageLike | null = defaultStorage(),
): AnchorLoadResult {
  const key = anchorStorageKey(view);
  if (!storage) {
    return {
      anchors: new Map(getMemoryMap(view)),
      degraded: true,
      warning: "Browser storage unavailable; using session memory for node positions.",
    };
  }
  let raw: string | null = null;
  try {
    raw = storage.getItem(key);
  } catch (err) {
    return {
      anchors: new Map(getMemoryMap(view)),
      degraded: true,
      warning: `Storage read failed (${err instanceof Error ? err.message : "unknown"}); using session memory.`,
    };
  }
  if (!raw) {
    return { anchors: new Map(getMemoryMap(view)), degraded: false };
  }
  const result = parseAnchorDocument(raw);
  if (!result.warning) {
    syncMemoryCache(view, result.anchors);
  }
  return result;
}

function pruneExcessAnchors(
  map: Map<string, StoredAnchorEntry>,
  presentNodeIds?: Set<string>,
): void {
  if (map.size <= MAX_STORED_ANCHORS) return;
  const entries = [...map.entries()];
  entries.sort((a, b) => {
    const aPresent = presentNodeIds?.has(a[0]) ? 1 : 0;
    const bPresent = presentNodeIds?.has(b[0]) ? 1 : 0;
    if (aPresent !== bPresent) return aPresent - bPresent;
    return a[1].updatedAt.localeCompare(b[1].updatedAt);
  });
  const toDrop = map.size - MAX_STORED_ANCHORS;
  for (let i = 0; i < toDrop; i++) {
    map.delete(entries[i][0]);
  }
}

function hasNewerStoredSchema(storage: StorageLike, key: string): boolean {
  try {
    const existingRaw = storage.getItem(key);
    if (!existingRaw) return false;
    const parsed = JSON.parse(existingRaw) as { schemaVersion?: unknown };
    return (
      typeof parsed?.schemaVersion === "number" &&
      parsed.schemaVersion > POSITION_SCHEMA_VERSION
    );
  } catch {
    return false;
  }
}

/**
 * Save a single committed valid user drag anchor (merged with existing anchors,
 * pruning oldest absent entries if total exceeds MAX_STORED_ANCHORS).
 */
export function savePersistedAnchor(
  view: ViewKind,
  nodeId: string,
  pos: Point2D,
  presentNodeIds?: Set<string>,
  storage: StorageLike | null = defaultStorage(),
  nowIso = new Date().toISOString(),
): AnchorSaveResult {
  if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y)) {
    return { ok: false, degraded: false, warning: "Invalid anchor coordinates" };
  }
  const loaded = loadPersistedAnchors(view, storage);
  const map = new Map(loaded.anchors);
  map.set(nodeId, { x: pos.x, y: pos.y, updatedAt: nowIso });
  pruneExcessAnchors(map, presentNodeIds);
  syncMemoryCache(view, map);

  if (!storage) {
    return {
      ok: true,
      degraded: true,
      warning: "Browser storage unavailable; position kept in session memory only.",
    };
  }

  const key = anchorStorageKey(view);
  if (hasNewerStoredSchema(storage, key)) {
    return {
      ok: true,
      degraded: true,
      warning: "Newer layout schema exists in storage; kept drag in session memory.",
    };
  }

  const doc: StoredAnchorDocument = {
    schemaVersion: POSITION_SCHEMA_VERSION,
    positions: Object.fromEntries(map.entries()),
  };
  try {
    storage.setItem(key, JSON.stringify(doc));
    return { ok: true, degraded: false };
  } catch (err) {
    return {
      ok: true,
      degraded: true,
      warning: `Could not persist node position (${err instanceof Error ? err.message : "quota"}); kept in session memory.`,
    };
  }
}

/** Replace all persisted anchors for a view (used by Undo). */
export function replacePersistedAnchors(
  view: ViewKind,
  anchors: Map<string, StoredAnchorEntry>,
  storage: StorageLike | null = defaultStorage(),
): AnchorSaveResult {
  const mem = getMemoryMap(view);
  mem.clear();
  for (const [k, v] of anchors) mem.set(k, { ...v });

  if (!storage) {
    return { ok: true, degraded: true };
  }
  const key = anchorStorageKey(view);
  try {
    if (anchors.size === 0) {
      storage.removeItem(key);
    } else {
      const doc: StoredAnchorDocument = {
        schemaVersion: POSITION_SCHEMA_VERSION,
        positions: Object.fromEntries(anchors.entries()),
      };
      storage.setItem(key, JSON.stringify(doc));
    }
    return { ok: true, degraded: false };
  } catch (err) {
    return {
      ok: true,
      degraded: true,
      warning: `Could not update persisted positions (${err instanceof Error ? err.message : "quota"}).`,
    };
  }
}

/** Clear all persisted anchors for a view (used by Redraft). */
export function clearPersistedAnchors(
  view: ViewKind,
  storage: StorageLike | null = defaultStorage(),
): void {
  getMemoryMap(view).clear();
  if (!storage) return;
  try {
    storage.removeItem(anchorStorageKey(view));
  } catch {
    // Non-fatal
  }
}

/** Reset session memory fallback (for unit tests). */
export function resetAnchorMemoryFallback(): void {
  memoryFallback.clear();
}

/** Deterministic content hash of persisted anchor set (anchorRevision). */
export function computeAnchorRevision(
  anchors: Map<string, { x: number; y: number }>,
): string {
  const sorted = [...anchors.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  let h = 2166136261;
  for (const [id, p] of sorted) {
    const token = `${id}:${Math.round(p.x * 10)},${Math.round(p.y * 10)};`;
    for (let i = 0; i < token.length; i++) {
      h ^= token.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
  }
  return `anc-${(h >>> 0).toString(16).padStart(8, "0")}-${sorted.length}`;
}

/**
 * Migrate any legacy persisted settings referencing removed flow / layout modes
 * (e.g. `maxgraph-layout-*`, `tailscale-viz-layout-mode`, URL `?layout=hierarchical`).
 * Safe to call on app boot; never throws.
 */
export function migrateLegacyLayoutSettings(
  storage: StorageLike | null = defaultStorage(),
): string[] {
  const migrated: string[] = [];
  if (!storage) return migrated;
  const legacyKeys = [
    "maxgraph-layout-tailscale-viz-tag-layout-presets-v1",
    "maxgraph-layout-default",
    "tailscale-viz-layout-mode",
    "tailscale-viz-flow-direction",
    "tailscale-viz:engine",
  ];
  for (const k of legacyKeys) {
    try {
      const val = storage.getItem(k);
      if (val !== null) {
        storage.removeItem(k);
        migrated.push(`${k}=${val}`);
      }
    } catch {
      // Ignore inaccessible storage
    }
  }
  return migrated;
}
