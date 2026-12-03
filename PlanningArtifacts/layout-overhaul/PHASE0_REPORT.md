# Phase 0 Audit, Planarity Classification & Baseline Report

- **Date:** 2026-11-27
- **Repository:** `/Users/danielgoldstein/Documents/VibeCoding/TailscaleManagement/TailscaleVisualizer`
- **Live target:** Local dev container `tailscalevisualizer-main-app-1` (`http://127.0.0.1:5002`, reachable from Chrome container at `http://tailscalevisualizer-main-app-1:5000/`) backed by `TailscaleAPIEmulator` (`http://tailscale-snapshot-emulator:8080/api/v2`)
- **Automated browser:** `NoVncChromeDevTools` (`default`, Chrome for Testing `158.0.8127.88`, Kasm `http://127.0.0.1:6080/`)

## 1. Architecture & Rendering Contract

- **Current renderer:** `@maxgraph/core` (SVG-backed draw.io engine) inside `client/src/components/NetworkTopology.tsx`, shared by `TagTopology.tsx`.
- **Coordinate systems:**
  - World/model space: vertex `(x, y, width, height)` and edge waypoints `(x, y)` in maxGraph model coordinates.
  - View transform: `view.scale` (`s`) and `view.translate` (`tx, ty`), mapping world `(wx, wy)` to SVG/CSS pixel `(wx * s + tx * s, wy * s + ty * s)`.
  - Device pixels: CSS px × `window.devicePixelRatio` (DPR 1 or 2).
  - Strokes in maxGraph scale linearly with `view.scale` (no `vector-effect: non-scaling-stroke`), so vector clearances scale proportionally and analytic `zoom_min` is determined by AA bleed: `g_min_world * zoom * DPR >= 2 dev px + margin`.
- **Measured Chrome 158 AA bleed:**
  - DPR 1 (`1.5px` stroke at fractional `y=20.3`): painted `3` dev px vs nominal `1.5` dev px (`+1.5` dev px total, `0.75` dev px/side).
  - DPR 2 (`1.5px` stroke): painted `3` dev px vs nominal `3.0` dev px (`+0`–`1` dev px depending on subpixel phase).
  - Conservative validation AA allowance: `1.0` dev px per side (`2.0` dev px total between neighboring painted outer boundaries).
- **Applicable entities rule (`nodeFilters.ts`, `dashboard.tsx`, `tagTopology.ts`):**
  - Network Topology shows all devices passing active sidebar filters (`status`, `deviceType`, `hiddenIds`, `hiddenTags`, `connection`). By default all 15 devices (12 connected, 3 disconnected) are shown.
  - Tag Topology collapses filtered devices/connections/ACL links into one node per distinct tag plus all `definedTags` from the policy (`tagOwners`), including 0-device tags. Self-access rules render as the in-box circular arrow (`SelfLoopRectangleShape`) per user directive.

## 2. Planarity Classification & Legacy Baseline

| View | Nodes | Simple Edges | Rendered Multi-Edges | Components | Non-Planar Blocks | Certified / Euler Lower Bound | Legacy Engine Crossings |
|---|---|---|---|---|---|---|---|
| **Network Topology** (live emulator) | 15 | 75 | 184 (66 mesh + 118 ACL) | 1 | 1 (`n=15, m=75`) | Euler LB = 36 (simple); non-planar | **7,467** (5,049 pairs) |
| **Tag Topology** (live emulator) | 15 | 17 | 49 (mesh + ACL) | 5 (sizes 11,1,1,1,1) | 1 (`n=5, m=10 = K5`) | **Certified LB = 1** (simple $K_5$); **1 total multi-edge crossing** achievable by crossing two weight-1 edges | **407** (324 pairs) |

### Key Tag Topology Insight
Inside the main 11-node component of Tag Topology:
- Block 0 (`n=3, m=3`: `tag:my-hardware`, `tag:upscaler-downstream`, `tag:upscaler-upstream`) is **planar** (`LB = 0`).
- Block 1 (`n=5, m=10`: `tag:dads-infra-downstream`, `tag:dads-infra-upstream`, `tag:esxi-credential-broker`, `tag:limit-test`, `tag:my-hardware`) is **$K_5$** (`certified LB = 1`).
- Crucially, two non-adjacent pairs in $K_5$ have multiplicity 1 (`dads-infra-downstream ↔ esxi-credential-broker` and `dads-infra-upstream ↔ limit-test`), so weighted planarization can achieve **literally 1 total crossing** across the entire Tag Topology!

### Legacy Visual Defects Observed in Chrome Screenshots
- `phase0-legacy-network-1280x800.png`: Severe hairball in center (7,467 crossings), edges overlapping/crowding well below `3×w`, edges passing behind/through node boxes, truncated hostnames on fixed 150px boxes, huge unused horizontal margins.
- `phase0-legacy-tag-1280x800.png`: Edges passing straight through unrelated node boxes (`tag:upscaler-downstream`, `tag:upscaler-upstream`, `tag:vultr`, `tag:quarantine`, `tag:aws`, `tag:blue-green-deploy-dev`, `tag:agent`), huge orthogonal detours above `tag:my-hardware`, `tag:talos1` clipped off right edge, 407 crossings vs LB=1, crowded parallel lines.

## 3. D9 Persistence Scope & Reset Control

- **Existing persistence audit:** Server `PATCH /api/devices/:id { x, y }` only updates in-memory `MemStorage` (ephemeral across restarts, does not support synthetic Tag Topology nodes). Client already uses `localStorage` for `maxgraph-layout-*`, `maxgraph-edge-waypoints-v3`, and `tailscale-viz-sidebar-collapsed`.
- **D9 decision applied:** Persist user-dragged soft anchors in per-origin `localStorage` via a dedicated versioned adapter (`client/src/lib/layoutEngine/positionStore.ts`) using keys `tailscale-viz:layout-positions:v1:network` (keyed by `device.tailscaleId`) and `tailscale-viz:layout-positions:v1:tag` (keyed by canonical tag name), with schema version `1`, `updatedAt` timestamps, bounded pruning of absent nodes, and automatic in-memory fallback when `localStorage` is unavailable. Scope: private per browser profile on this origin.
- **Reset control:** Existing `Redraft` toolbar button already clears persisted positions/waypoints and re-runs layout; user confirmed keeping `Redraft`, `.drawio` export/import, `Labels` toggle, and manual edge-waypoint dragging, while removing the 8-mode layout dropdown when the new engine is active.
