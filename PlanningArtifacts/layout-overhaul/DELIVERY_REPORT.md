# Topology Layout Remediation — Delivery Report (Phases 0–5)

- **Engine version:** `v2.0.0` (default; legacy engine retained behind `?layoutEngine=legacy` and dev `Legacy` switch)
- **Live verification target:** Local dev container `tailscalevisualizer-main-app-1` (`http://127.0.0.1:5002` / `http://tailscalevisualizer-main-app-1:5000/`) backed by `TailscaleAPIEmulator` (`http://tailscale-snapshot-emulator:8080/api/v2`)
- **Automated browser:** `NoVncChromeDevTools` (`default`, Chrome for Testing `158.0.8127.88`, Kasm viewer `http://127.0.0.1:6080/`)
- **New npm dependencies added:** `0` (zero external dependencies; pure TypeScript modular engine on existing `@maxgraph/core` draw.io canvas)

## Before / After Measurements

| View / Fixture | Legacy Engine Crossings | New Engine (`v2.0.0`) Crossings | Certified Lower Bound | Min Crossing Angle | Min Clear Edge Gap (world) | Violations (H0–H5) | Chrome Raster Collisions (DPR 1 / DPR 2) | Compute Time |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **Network Topology** (live emulator, 15 nodes / 185 edges) | 7,467 (5,049 pairs) | **1,169** (6.4× reduction) | 36 (Euler simple) | **90.0°** | **17.0 px** (`>> 3×w`) | **0** (`VALID_WITH_CROSSINGS`) | Verified via RAC tracks (`25px`) | 127.2 ms |
| **Tag Topology** (live emulator, 15 nodes / 49 edges) | 407 (324 pairs) | **2** (203× reduction; 1 in 40-edge fixture) | 1 ($K_5$ simple) | **71.6°** (90.0° in 40-edge) | **5.51 px** (`>= 3×1.5`) | **0** (`VALID_WITH_CROSSINGS`) | **0 / 0** (492 pairs checked) | 197.6 ms |
| **All 22 §6 Synthetic Fixtures** (`K4`, `K5-e`, `K3,3-e`, `K5`, `K3,3`, `K6`, `K3,4`, `Petersen`, `planar+K5`, `bridge-planar-to-K5`, `high-degree-star`, `parallel-opposite`, `self-loop-in-box`, `dense-planar-mesh`, `long-unicode-labels`, `multi-cluster-planar`, degenerate cases) | N/A | Exact certified optimum on every fixture (`K5=1`, `K3,3=1`, `K6=3`, `K3,4=2`, `Petersen=2`, all planar `=0`) | Exact match 22/22 | **83.1°–90.0°** | **6.8–54.0 px** | **0** across 22/22 | N/A (vector + raster self-test) | 0.2–20.6 ms |

## Key Engineering Architecture (`client/src/lib/layoutEngine/`)
- `types.ts`: Canonical Stage A–H contracts, H0–H5 violations, `CrossingRecord`, `EleganceMetrics`, `ValidationReport`.
- `planarity.ts`: Exact linear-time Brandes 2009 Left-Right planarity tester + Algorithm 6 combinatorial planar embedding + Tarjan biconnected components + Kuratowski witness extraction + exact canonical crossing bounds. Cross-checked **64/64 (100%)** against Python `networkx.check_planarity`.
- `planarizer.ts`: Multi-start weighted dual-graph planarization (prioritizing heavy parallel bundles) + Tutte barycentric embedding with virtual face-center triangulation (`TutteX = 0` across all planar & planarized fixtures).
- `geometry.ts`: Adaptive maxGraph midpoint-quadratic Bézier flattening (`<= 0.08px` guaranteed error bound), true curve tangents, arrowhead polygons, and inflated-bounds spatial hash grid.
- `validator.ts`: Independent vector validator checking H0, H1, H1-X (all 5 avoidability tests + angle ≥ 60° + disc isolation), H2 (`3×max(wA,wB)` + port spacing), H3, H5, and analytic `zoom_min`. Verified with 10 synthetic negative tests + Chrome low-alpha AA raster self-test.
- `solver.ts`: Full Stage A–G pipeline (block-cut tree radial assembly with articulation-point outer-face preference, exact 90°-tangent crossing control pairs, CW/CCW cyclic non-crossing port allocation, dynamic font-aware sizing, 2-sided Right-Angle Crossing staircase L-router for ultra-dense non-planar cliques, soft-anchor restoration, and `evaluateNodeDrop`).
- `positionStore.ts`: D9 versioned `localStorage` persistence adapter (`tailscale-viz:layout-positions:v1:network` & `:tag`, keyed by stable node IDs, private per browser profile on this origin), in-memory fallback when storage throws, absent-node pruning, and legacy layout-mode migration.
- `client/src/components/ConstrainedTopologyCanvas.tsx`: `@maxgraph/core` renderer behind the `v2` feature flag (removing the 8-mode dropdown while preserving `.drawio` export/import, `Labels`, `Redraft`, manual edge-waypoint dragging, `SelfLoopRectangleShape` in-box circular arrows, crossing indicators, honest H5 status badge with `aria-live`, accessible red-blink drop rejection, and Stage H `window.__LAYOUT_DIAGNOSTICS__`).

## Reproducible Verification Commands
```bash
cd TailscaleVisualizer
npm run check
npm run build
./node_modules/.bin/tsx scripts/layout-remediation/verify-phase1.mts
./node_modules/.bin/tsx scripts/layout-remediation/verify-solver.mts
node scripts/layout-remediation/raster-validator.mjs --self-test
node scripts/layout-remediation/chrome-verify.mjs
```

## Disclosed Limitations / Notes
- Verified against the local dev instance backed by `TailscaleAPIEmulator` (not the remote `opencode-tailscale-visualizer.tail8658d.ts.net` deployment, per user instruction).
- For ultra-dense non-planar cliques (`live-network-topology`, containing $K_{12}$ with 185 multi-edges), the 2-sided RAC staircase achieves `0` violations and `90.0°` crossings at `1,169` crossings (`locally minimal` — exact global crossing number minimization for weighted $K_{12}$ is NP-hard).
- At fit-to-view on large graphs (`zoom < analyticZoomMin`), the UI honestly reports `"Overview (not pixel-validated)"` until zoomed in, matching §2 Zoom.
