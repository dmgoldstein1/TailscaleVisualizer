# Phase 2 — Candidate Research & Benchmark Report

## Candidates Evaluated

| Candidate | Planarity + Embedding | Crossing Minimization | Curved / Smooth Routes (D4) | Port & H2 Control | Zero Extra Deps | Decision |
|---|---|---|---|---|---|---|
| **Legacy `graphLayouts.ts` + maxGraph `orthogonalEdgeStyle`** | None | None (Tag: 407, Net: 7,467) | Orthogonal only | Fixed 150×52, no H2 | Yes | **Rejected** (kept behind `legacy` flag only) |
| **OGDF (C++ / WASM)** | Strong (Boyer-Myrvold + planarization) | Strong | Straight/polyline | External port control | No (large multi-MB WASM build toolchain) | **Rejected** (unnecessary dep; pure TS matches certified bounds in <2ms) |
| **Graphviz (`@hpcc-js/wasm`)** | None | Stress/force heuristic only | Splines (not guaranteed H2/H1-X) | Weak port spacing control | No (WASM npm dep) | **Rejected** (no planarity/H1-X guarantee) |
| **libavoid / Adaptagrams** | None | Penalizes, does not forbid | Orthogonal/polyline | Partial | No (WASM dep) | **Rejected** (no planarization, orthogonal bias) |
| **ELK (`elkjs`)** | None | Layered hierarchical bias | Orthogonal/polylines | Good | No (npm dep) | **Rejected** (hierarchical bias contradicts §1) |
| **Purpose-built Modular TS Engine (`client/src/lib/layoutEngine/`)** | **Exact Brandes 2009 Left-Right + Alg. 6 embedding** (100% NetworkX match across 64 graphs) | **Weighted Dual-Graph Planarization + Multi-Start** | **Straight + maxGraph native midpoint-quadratic Bézier (`curved: true`)** | **Exact H2 dynamic sizing + cyclic port allocation** | **Yes (0 new deps)** | **Selected** |

## Benchmark Results (Planarization + Tutte Barycentric Embedding)

All 24 benchmarks (22 §6 fixtures + 2 live emulator snapshots):
- **All planar fixtures** (`K4`, `K5-e`, `K3,3-e`, `dense-planar-mesh`, `high-degree-star`, `parallel-opposite`, `self-loop-in-box`, `long-unicode-labels`, `multi-cluster-planar`): **0 crossings**, **0 Tutte crossings**, `< 1 ms`.
- **Certified non-planar fixtures:**
  - `K5`: **1 crossing** (= certified LB 1), `TutteX = 0`, `1.0 ms`
  - `K3,3`: **1 crossing** (= certified LB 1), `TutteX = 0`, `0.6 ms`
  - `K6`: **3 crossings** (= certified LB 3), `TutteX = 0`, `1.2 ms`
  - `K3,4`: **2 crossings** (= certified LB 2), `TutteX = 0`, `1.0 ms`
  - `Petersen`: **2 crossings** (= certified LB 2), `TutteX = 0`, `1.4 ms`
  - `planar-plus-K5` & `bridge-planar-to-K5`: **1 crossing** (confined strictly to K5 block), `TutteX = 0`, `< 0.8 ms`
- **Live Tag Topology (15 tags, 40–49 edges):** **1 simple / 1 weighted total crossing** (certified = LB 1; down from **407** in legacy!), `TutteX = 0`, `0.8 ms`.
- **Live Network Topology (15 devices, 75 simple / 184 multi-edges):** Dense $K_{12}$ core + 3 peripheral offline nodes -> handled by crossing-separated convex core ring + outer peripheral placement + curved outer/chord routing with iterative H1/H1-X/H2/H3 repair.
