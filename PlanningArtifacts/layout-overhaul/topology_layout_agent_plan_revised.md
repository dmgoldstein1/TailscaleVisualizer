# Tailscale Visualizer — Graph Layout Engine Remediation Plan

**Version:** 2.3 (incorporates all product decisions D1–D9 confirmed on 2026-11-08; see §0.1 and Appendix B. Earlier review findings: Appendix A)  
**Purpose:** Give an autonomous software-engineering agent an executable specification for diagnosing, improving, and validating the two topology views of the application: **Network Topology** and **Tag Topology**.  
**Application:** `https://opencode-tailscale-visualizer.tail8658d.ts.net/visualizer` (accessible only if the agent's authorized browser has the appropriate tailnet connectivity).  
**Primary browser tool:** **Chrome DevTools MCP server**.  
**Working method:** A checkpointed, evidence-driven **Ralph loop**: inspect → hypothesize → change → build → measure → screenshot-review → interact → regress → retain/revert → repeat.

> **Core directive:** Make complex, potentially non-hierarchical topology diagrams as **elegant, legible**, simple, and compact as the relationships allow. Never misrepresent relationships or knowingly display a geometrically invalid diagram as valid. Edge crossings are acceptable **only when unavoidable**; avoidable crossings are failures. All hard constraints outrank aesthetic optimization.

## 0. Instructions to the implementing agent

You are responsible for **implementation and verification**, not for producing another speculative proposal. Begin by inspecting the repository, current renderer, existing layout/edge-routing code, available MCP tools, test infrastructure, application rules, and actual rendered views. Establish evidence about the current state before changing algorithms. Run the Chrome DevTools MCP server against the application, and use both programmatic inspection and screenshot-based visual analysis throughout.

Do not assume that modifying source code changes the live page. Record and verify the deployed or served commit/build identifier, actual loaded JavaScript assets, and current diagram data. If the provided application is inaccessible from the browser, clearly record that limitation; use an authorized local or staging instance for tests and do **not** claim the inaccessible live deployment was verified. Do not bypass tailnet authentication, widen permissions, copy credentials/cookies between browser profiles, or deploy to production without authorization. If the MCP server's default (isolated) browser profile cannot reach the tailnet application, use only the server's *documented* connection options (e.g. attaching to a browser the user has already authorized) or fall back to a local instance.

Work from generalized algorithms and reusable constraints, not hard-coded fixes for the named nodes or edges. Preserve the user's existing application functions and existing relevant rendering rules; discover and document those rules before claiming compliance.

Ship the new engine behind a **feature flag / engine switch** until it passes the acceptance criteria, so the legacy engine remains available for side-by-side comparison and rollback. (The user-facing top-down / left-right selectors are still removed; the flag is a developer control, not a user layout-mode selector.)

### 0.1 Product decisions (confirmed by the user, 2026-11-08)

These are requirements, not defaults. Do not reopen them without new evidence.

| ID | Decision | Confirmed answer | Consequences in this plan |
|---|---|---|---|
| D1 | Display of components that cannot be drawn crossing-free | Render all crossing-free components normally. For a non-planar component, render a drawing with crossings **minimized**, at **large, near-perpendicular angles**, **every crossing visibly indicated**, all other hard rules enforced, and a clear label stating the crossing count and that the component is non-planar. | §2 H1-X, H5 (`VALID_WITH_CROSSINGS`), §3, §6. Together with D2, such a drawing is **acceptable (a pass)** when every crossing is unavoidable as defined in H1-X. |
| D2 | Crossings and alternative representations | **Unavoidable crossings are acceptable; only avoidable crossings are unacceptable.** No alternative representations (line hops/gaps, edge bundling, split panels, edge filtering). | H1 gets a narrowly scoped crossing exemption with a rigorous, testable definition of "avoidable" (H1-X). Crossing count is minimized before any aesthetic objective. |
| D3 | Support matrix | Current stable desktop Chrome; viewports 1280×800 and 1920×1080; DPR 1 and 2; zoom range derived analytically (§2 "Zoom") and clamped in the UI. | §2 "Zoom", §5, §6. |
| D4 | Edge geometry | **No fixed geometry family.** Lines need not be straight or orthogonal; the goal is **elegant, legible** topology charts. | Straight lines, smooth curves (e.g. splines/arcs), and gentle polylines are all permitted; the engine chooses by elegance/legibility metrics and visual review (§1, §4 "Elegance", §5 rubric). Orthogonal routing is not required or preferred. |
| D5 | Visible cluster/group containers | **None, now or in future.** | Grouping is conveyed only by proximity and placement. Container rules and cluster-planarity are out of scope. Do not introduce containers. |
| D6 | Interaction states in validation scope | Yes: any state that changes geometry or stroke width of graph primitives (hover, selection, highlight) is validated. Tooltips, cursor, and the drag proxy (§7) are overlays. | §2 H2, §6. |
| D7 | Pins/locks and drag persistence | **Pins/locks do not exist and must not be added. User-dragged positions must be persisted.** | Persisted positions are **soft anchors** (strong stability preference), never locks (§3, §4, §7). Because nothing is locked and the canvas can grow, a valid layout always exists (§3). |
| D8 | Named views | Exactly two: **Network Topology** and **Tag Topology**. | Historical defect #3 ("Node Topology") is treated as Network Topology; confirm by reproduction in Phase 0 (§6). |
| D9 | Scope and storage of persisted drag positions; reset control | **Use the app's existing settings-persistence mechanism if one exists; otherwise per-browser `localStorage`, namespaced per view, keyed by stable node ID, with a versioned schema. Do not add a "reset layout" control without approval; recommend one in the Phase 0 report.** | §7 "Persistence of user-dragged positions" specifies the storage contract. If the existing mechanism is server-side, positions are shared across that mechanism's scope (users/devices); if `localStorage` is used, positions are private to one browser profile on this origin. Phase 0 records which applies. |

No product decisions remain open.

## 1. Preserve the user's design intent

The layout must faithfully show all applicable entities and directed or undirected relationships, including self-links, parallel/multiple edges, implicit clusters, cycles, nested structures, disconnected subgraphs, and many-to-many associations. Do **not** assume a tree, top-down flow, left-right flow, or a single root. Remove the existing **top-down flow** and **left-right flow** layout selectors, replacing them with an automatically topology-aware layout; migrate any persisted setting (URL parameter, `localStorage`, saved view) that references the removed modes so old values do not error or silently re-enable them. Do not use invisible edges, merged edges, omitted entities, or altered semantics to make a difficult graph appear simpler. Define "applicable" entities explicitly from the current app's rules (e.g. whether inactive/offline nodes are shown) and keep that rule unchanged unless the user requests otherwise.

The requirements split into **hard constraints** (pass/fail, never traded) and **soft objectives** (optimized only among hard-valid candidates):

**Hard (all mandatory; see §2 for exact definitions):**

- **H0** Semantic completeness.
- **H1** Absolute non-overlap / one logical object per pixel, except precisely defined intentional contacts. **Avoidable crossings are forbidden**; unavoidable crossings are permitted only under the strict conditions of **H1-X**.
- **H2** At least *three rendered line-widths of clear space* between distinct edge strokes (outside the immediate neighborhood of a permitted crossing).
- **H3** Clearance between edges and unrelated nodes/labels, and between nodes.
- **H4** Interaction safety; **H5** honest status.

**Optimization order among hard-valid candidates:**

0. **Fewest crossings** (integer; compared strictly, no tolerance band). For a planar component this is always zero.
1. **Elegant, direct routes:** an edge is straight when a straight line is the cleanest valid choice; otherwise a smooth curve or gentle polyline. No unnecessary turning, wiggles, kinks, S-bends, loops, or detours.
2. **Compactness:** avoid excessive node spacing, wasteful area, and unnecessarily long edges.
3. **Global clarity:** meaningful grouping by proximity; good angular spread of edges around nodes; large crossing angles; move nodes, resize them, choose ports, and reroute connections to reduce total complexity rather than optimizing each edge in isolation.
4. **Stability:** preserve the user's mental map and persisted drag positions across updates and drags.

**Reconciliation note:** A route that turns or curves in order to avoid an avoidable crossing, or to satisfy H2/H3, is **necessary**, not an improper sacrifice of directness, and is never counted as unnecessary turning.

## 2. Explicit definitions and hard invariants

Define a graph primitive's **visible geometry** as the pixels or geometric region it paints, accounting for stroke widths, arrowheads, line caps/joins (including miter extensions at sharp bends), curves, dashed segments, self-loops, labels, node shapes, crossing indicators, and any diagram-level visible decorations. Validate the finished **browser-rendered** geometry, not merely idealized centerlines produced by the optimizer.

### Object model

- **Logical node object:** a node together with its own shape, background, icon, and label (internal or attached external label).
- **Logical edge object:** an edge's shaft (straight, curved, or polyline), arrowhead(s), and own label/label background.
- **Crossing region:** for a permitted crossing (H1-X), the exemption disc around the crossing point and the crossing indicator drawn inside it (D1).
- **Overlay:** browser chrome, cursor, tooltips, context menus, transient accessibility UI, status banners outside the diagram area, and the active-drag proxy (§7). Overlays are not graph objects, but must never be used to hide a graph conflict, and must not persist over the diagram after the interaction ends.

There are no visible cluster/group containers (D5).

### H0 — Semantic completeness

For an accepted layout, each applicable graph node and each graph edge has an unambiguous, correct rendered representation. Directed edges retain their direction, labels and styles retain their meaning, parallel edges remain distinguishable, and self-links remain self-links. At a crossing, each edge's continuity and identity must remain obvious (it is clear which incoming stroke continues as which outgoing stroke). Never silently discard relationships or redefine the graph to improve scores.

### H1 — No unintended pixel overlap

No two **distinct** logical objects may paint the same device pixel in the tested rendering configuration. This prohibits node–node overlap, edge traversal through unrelated nodes, unintended label/arrowhead collisions, edge coincidence/shared segments, and every **avoidable** edge crossing. It also prohibits two nearby strokes whose actual painted footprints overlap even though their mathematical centerlines differ.

**Precisely scoped intentional contacts and internal composition (not loopholes):**

- Internal compositing within one logical node object or one logical edge object is allowed, provided it does not obscure meaning. This does not authorize overlap with any other logical object.
- An edge may meet **its own endpoint node** at the assigned attachment port; the permitted contact region is a narrow, testable **endpoint mask** (default: the port point dilated by the edge's painted half-width plus the anti-aliasing allowance, extended inward to the node boundary), not a broad exemption for the node's entire boundary.
- Segments belonging to the **same edge** meet at bends, and an arrowhead may meet its **own** shaft.
- A self-loop may contact its owner node only at its valid port(s).
- Two edges may share pixels **only inside the exemption disc of a crossing permitted by H1-X**.

Distinct edges may never overlap along their length or share a routed segment. Do not exempt distinct edges because they share a source or destination node; use separate ports and distinct corridors. A visual collision involving an edge's label or arrowhead and another logical object remains a collision.

### H1-X — Unavoidable crossings (the only edge–edge exemption)

A crossing is **avoidable**, and therefore a hard failure, if **any** of the following holds:

1. The two edges do not belong to the **same non-planar biconnected component**. (Crossings are only ever needed inside a non-planar block; there is always a crossing-minimal drawing in which edges of different blocks or components do not cross. In particular, every crossing in a planar graph is avoidable.)
2. The two edges share an endpoint (including parallel edges), or either edge is a **self-loop**. (A crossing-minimal drawing never needs these.)
3. The same pair of edges crosses **more than once**.
4. **Local reroute test:** one of the two edges can be rerouted, with all other objects fixed, so that the component's total crossing count decreases and all other hard rules still hold.
5. **Best-known test:** the component's crossing count exceeds a proven crossing number (for fixtures with known values), or exceeds the best count recorded for the same input (same graph revision and persisted anchors) by any candidate or earlier accepted engine version. A drawing that another valid candidate beats on crossings is demonstrably avoidable.

A crossing that passes all five tests is **accepted as unavoidable** for this drawing. It must additionally satisfy all of these geometric conditions:

- **Transversal and simple:** exactly two edges meet at the crossing point (no triple crossings); neither edge has a bend, kink, or tight curvature inside the exemption disc.
- **Large angle:** acute crossing angle θ ≥ **60°** (configurable hard minimum); angles closer to 90° are preferred (soft objective).
- **Bounded exemption disc:** H2 is waived only within radius `r_x = (3·max(wA, wB) + (wA + wB)/2) / sin θ + AA allowance` of the crossing point (the distance beyond which two strokes crossing at angle θ regain the H2 gap). Outside the disc, H2 applies in full.
- **Isolated:** no node, port, endpoint mask, label, arrowhead, other crossing disc, or third edge lies within the disc plus the H3 clearance.
- **Indicated (D1):** the crossing indicator lies entirely inside the disc and preserves both strokes' continuity, direction, and color identity.

**Certification and honesty:** Computing the exact crossing number is NP-hard in general, so "unavoidable" normally means *passes H1-X tests 1–5*, not *proven globally minimal*. Record per component: the crossing count; the best available lower bound (per non-planar block, summed): the known value for standard graphs (cr(K5)=1, cr(K6)=3, cr(K3,3)=1, cr(K3,4)=2, cr(K4,4)=4, Petersen=2), otherwise the Euler bound `cr ≥ m − 3n + 6` (`m − 2n + 4` for bipartite blocks) on the underlying simple graph, floored at 1 for a non-planar block; and whether the count is **certified minimal** (equals the lower bound) or **locally minimal** (passes tests 1–5 only). Never claim a crossing count is globally minimal unless certified.

### H2 — Three-line-width clear separation

For any two distinct visible edge strokes, the minimum **clear gap between their rendered outer boundaries** must be at least

`gap_min(A, B) = 3 × max(wA, wB)`

where `wA`, `wB` are the *actual rendered* stroke widths (after transforms and in the active interaction state, D6). The gap is additional to the stroke widths, so the minimum centerline distance of two straight parallel strokes is `3·max(wA, wB) + (wA + wB)/2`. Compute from rendered widths, not only from `stroke-width` attributes or model-space coordinates. The threshold applies everywhere outside endpoint masks and permitted crossing discs: close parallel or curved sections, near-misses, elbows, arrowheads, and endpoint approaches.

**Port spacing consequence:** adjacent attachment ports of different edges on the same node must be separated (center-to-center, measured along the boundary and in the plane) by at least `3·max(wA, wB) + hA + hB`, where `h` is the edge's painted half-width at the endpoint (the arrowhead half-width if that end has an arrowhead, otherwise `w/2`). This is necessary, not sufficient: the two routes must also not converge after leaving the ports. A node whose usable perimeter cannot host all required ports must grow, change port assignments, or trigger a different placement.

Apply the same rule to dashed edges using the full continuous route envelope, so dash gaps never permit visually merged lines or a collision at another dash phase.

### H3 — Node/edge/label obstacles

Nodes and labels are bounded obstacles for unrelated edges. Account for the actual visible occupied region, not just the model's nominal node rectangle. Defaults (configurable, but never zero):

- Edge ↔ unrelated node/label: clear gap ≥ `3 × w_edge` (same rule as H2, so a passing edge never looks attached).
- Node ↔ node: clear gap ≥ `3 × max stroke width in the diagram`, and in any case wide enough for every route that must pass between them to satisfy H2/H3.
- Edge labels: placed so that they obey H1 against every other object and remain readable (no text clipped or rotated past ±90°; not placed inside crossing discs).

There is no exception for curves or self-loops. Check arrowhead clearance and title readability.

### H4 — Interaction safety

An invalid drag destination (§7) is rejected and the dragged node **blinks red** at its last valid position (or another non-overlapping indicator is shown); never paint an overlapping ghost as part of the diagram. During interaction and async re-layout, either present a *validated* intermediate frame or keep the last valid frame until a new valid arrangement can be committed atomically. Keeping the last valid frame is permitted **only while it still represents the current graph revision**; if the graph itself has changed (e.g. a node was deactivated), show an explicit "updating" / `PENDING` status instead of presenting the stale topology as current (see §7). Reject stale layout results when the graph revision, persisted-position revision, or drag state changes.

### H5 — Honest status

Only label a diagram valid when H0–H4 pass for the current graph revision and supported rendering configuration. Never use an invalid fallback while reporting success. Use an explicit, enumerated status per connected component and for the whole diagram:

| Status | Meaning |
|---|---|
| `VALID` | H0–H4 pass with zero crossings. |
| `VALID_WITH_CROSSINGS` | Component is non-planar; H0–H4 pass and every crossing satisfies H1-X. Counts as a pass (D1 + D2). The UI label states the crossing count and that the component is non-planar; diagnostics state whether the count is *certified minimal* or *locally minimal*. |
| `PENDING` | Recomputation in progress for a newer graph revision. |
| `NO_FEASIBLE_LAYOUT_FOUND` | The search budget was exhausted without a hard-valid candidate. Because a valid layout always exists for these views (§3), this is always an **engine defect**, never an acceptable product outcome. Shown honestly if it occurs. |
| `ERROR` | Input or runtime failure. |

The whole diagram's status is the worst of its components' statuses (`VALID` < `VALID_WITH_CROSSINGS` < others). Status must be perceivable without color alone (text + icon) and announced to assistive technology (e.g. an `aria-live` region).

**Runtime versus test-time validation:** H5 requires the *running app* to know whether its layout is valid, but raster validation across every DPR cannot run in production. Therefore: (1) the runtime status is computed by a fast, deterministic **vector validator** using conservative margins (stroke envelopes inflated by the anti-aliasing allowance) and the H1-X tests that are cheap at runtime (1–4, plus 5 against the in-session best); (2) the test suite proves, via the raster validator across the support matrix, that a vector pass implies raster-clean, and checks H1-X test 5 against recorded best-known counts. If a user's configuration lies outside the support matrix, the status may say "valid (geometry)" but must not claim pixel verification for that configuration.

### Coordinate systems and rendering contract

During discovery, identify which layers use SVG, Canvas, WebGL, HTML, or a combination. For every geometric primitive, identify conversions among **graph/world coordinates**, **CSS pixels**, and **device pixels** (`devicePixelRatio`), including pan/zoom, SVG transforms, CSS transforms, `vector-effect: non-scaling-stroke`, and clipping. Choose and document a single canonical validation coordinate system (prefer final screen-space geometry plus device-pixel raster validation).

Known measurement pitfalls the exporter must handle explicitly:

- SVG `getBBox()` and `getBoundingClientRect()` do **not** include stroke width or markers (arrowheads); compute stroke envelopes and marker geometry yourself from the path data, `stroke-width`, `stroke-linejoin`/`stroke-miterlimit`, `stroke-linecap`, and marker definitions. Prefer round joins/caps for edges, or account for miter extension at sharp bends.
- Curves (which D4 makes common) must be flattened with an explicit error bound (default ≤ 0.1 device px); add that bound to every required distance so flattening can only produce false failures, never false passes. Compute crossing points and crossing angles from the curve tangents, not from the flattened chords.
- **Text metrics depend on loaded fonts.** Measure node/label sizes only after `document.fonts.ready` resolves (and re-layout if fonts change); otherwise a layout validated with fallback-font metrics can overlap once the web font loads.
- Broad-phase spatial indexing must inflate every object's bounds by the largest applicable required clearance before querying, so the broad phase cannot omit a possible violation.

### Zoom

Validate the declared support matrix (D3). Prefer a correctness argument over sampling continuous zoom:

- If strokes scale with zoom (no `non-scaling-stroke`), all geometry scales uniformly, so vector H1–H3 results (including crossing angles and disc radii) are zoom-invariant. Raster cleanliness additionally requires the smallest clear gap to exceed the anti-aliasing bleed of both neighbors: `g_min_world × zoom × DPR ≥ 2 device px + margin`. This yields an analytic `zoom_min`.
- If strokes are non-scaling, gaps shrink with zoom while widths do not; H2 then requires `g_world × zoom ≥ 3·w_screen` for every pair, which also yields an analytic `zoom_min`.
- Clamp interactive zoom to `[zoom_min, zoom_max]`, or below `zoom_min` show an explicit "overview — not validated" status. Validate empirically at `zoom_min`, nominal, and `zoom_max` to confirm the analytic bound and the measured anti-aliasing bleed.
- "Fit to view" on large graphs may require zoom below `zoom_min`; it must then either clamp (and allow panning) or carry the "overview — not validated" status. Never assert a guarantee across unlimited continuous zoom.

### Validators

Use two complementary validators: (1) high-precision vector/stroke-envelope geometry for all node, path, port, label, and crossing-disc pairs; and (2) independent, **owner-labeled raster masks** at representative actual Chrome pixel densities to catch visible pixel collisions. A composite screenshot cannot reveal which object contributed each pixel; visual screenshot inspection supplements, rather than replaces, object-aware validation.

Raster policy: a pixel is "painted" by an object if its alpha is > 0 in that object's isolated rendering (do not ignore low-alpha anti-aliased pixels and do not shrink strokes). A practical way to obtain owner masks for SVG is to rasterize each logical object in isolation at the target DPR in-page (e.g. clone the object with its computed styles and `defs`/markers into an otherwise empty SVG of identical viewBox/transform, draw it to a canvas, and read the alpha channel), then AND masks only for pairs returned by the inflated broad phase, subtracting declared endpoint masks and permitted crossing discs. For Canvas/WebGL, render with an owner-ID offscreen buffer or capture draw-command geometry. The vector validator used at runtime and the test-time validators must not share the solver's geometry code paths; test-time validators must derive geometry from the rendered output.

## 3. Feasibility and crossing minimization

**Mathematical facts that govern this plan:**

- A graph has a crossing-free drawing if and only if it is planar, and it is planar if and only if every biconnected component (block) is planar. Some graphs (e.g. `K5`, `K3,3`) are non-planar; no canvas size or port spacing can remove all their crossings.
- **A valid layout always exists for these views.** There are no pins or locks (D7), no containers (D5), node sizes are adjustable, and the canvas can grow (with panning when zoom is clamped). Under these conditions every graph has a drawing satisfying H0, H2, H3, and H1 with H1-X: planar graphs with zero crossings, non-planar graphs with only unavoidable crossings. Persisted drag positions are soft anchors, so they can bias but never block feasibility. Consequently, there is no "infeasible" product outcome: failure to produce a valid layout is always an engine defect (`NO_FEASIBLE_LAYOUT_FOUND`).
- Minimizing crossings in a non-planar graph is NP-hard in general. Use established heuristics plus local-optimality tests and lower bounds (H1-X), and be honest about certification.

Implement the analysis and crossing strategy:

1. Extract the graph's combinatorial structure. For planarity analysis, simplify only as legally appropriate (parallel edges and self-loops do not change planarity; direction is irrelevant); **preserve all original edges** in the layout input and final output.
2. Run a recognized linear-time **planarity test** (e.g. Boyer–Myrvold or Hopcroft–Tarjan via OGDF, the Edge-Addition Planarity Suite compiled to WASM, or another vetted implementation) **per biconnected component**. For planar blocks, obtain a combinatorial embedding to seed placement. For non-planar blocks, record a **Kuratowski subgraph witness** and compute the H1-X lower bound. Cross-check the runtime implementation against an independent oracle in tests (e.g. NetworkX `check_planarity`, which returns a counterexample).
3. For non-planar blocks, use a **planarization approach** as the baseline: compute a large (ideally maximal) planar subgraph, reinsert the remaining edges one at a time along routes that minimize crossings (optimal single-edge insertion with variable embedding where available), and treat each resulting crossing as a dummy vertex so the subsequent placement/routing can enforce H1-X's angle, isolation, and disc constraints. Compare against other candidates (e.g. stress/force placement followed by crossing-aware routing); keep the fewest-crossing hard-valid result.
4. Never let crossings leak across blocks or components, and never let self-loops or adjacent edges cross (H1-X tests 1–2): these are cheap structural checks and must be enforced during construction, not only detected afterwards.
5. Store the best crossing count achieved per input (graph revision + persisted anchors) for H1-X test 5 and for regression tracking.

A non-planar component is a property of the data, not a failed optimization iteration: do not spend Ralph-loop iterations trying to make it crossing-free. Do spend effort reducing its crossing count toward the lower bound and making its crossings clean.

## 4. Required engineering architecture

Use a modular pipeline with clear data contracts, so independent failures can be diagnosed. Stages A–B and G–H run once per revision; **Stages C–F form an iterative loop** (placement, sizing/ports, routing, and repair feed back into each other until a hard-valid candidate is found or the search budget is exhausted).

```mermaid
flowchart LR
  A["A Ingest"] --> B["B Analyze, planarity, crossing plan"]
  B --> C["C Placement"]
  C --> D["D Sizing and ports"]
  D --> E["E Joint routing"]
  E --> F["F Validate and repair"]
  F -- "violations" --> C
  F -- "violations" --> D
  F -- "violations" --> E
  F -- "hard-valid" --> G["G Commit and persist status"]
  F -- "budget exhausted" --> G
  G --> H["H Browser verification (tests)"]
```

**Stage A — Ingest and normalize.** Snapshot exact nodes, edges, properties, styles, labels, active/inactive statuses, stable IDs, arrow directions, multiplicities, and the **persisted user-dragged positions** for the view. Detect missing/duplicate IDs and invalid references. Make input snapshots reproducible and give each a content-hash **graph revision** plus a separate **anchor revision** for the persisted positions; the layout input is the pair.

**Stage B — Analyze graph structure.** Compute connected and biconnected components, degree distributions, cycles, bridges, communities/clusters where useful, multi-edges, self-loops, planarity per block (with witnesses), crossing lower bounds, and the planarization baseline for non-planar blocks (§3). These are data-driven clues, not a forced hierarchy.

**Stage C — Generate candidate node arrangements.** Consider planar-embedding-seeded placement where applicable, force/stress or multilevel placement, clustering by proximity, and compact component packing. Use persisted drag positions as **soft anchors** with a strong stability weight: honor them exactly when that yields a hard-valid layout with no additional crossings; otherwise displace them minimally (and prefer moving un-dragged nodes first). Evaluate multiple deterministic candidates/seeds; use the previous committed layout to retain the user's mental map. No mandatory global flow direction.

**Stage D — Size nodes and allocate ports.** Derive minimum node sizes from (font-loaded) text metrics and the H2 port-spacing formula, reserve sufficient ports, distribute them around the usable perimeter, and choose port order consistent with the embedding's rotation system (a port order inconsistent with the embedding forces avoidable crossings). Ports may be continuous positions on the boundary (natural for curved edges) rather than fixed sides. High-degree nodes expand when needed rather than cramming attachments together.

**Stage E — Route all edges jointly.** No fixed geometry family (D4). Use a straight segment when it is valid and reads cleanly; otherwise route an obstacle-avoiding path through the free space and render it as a **smooth curve** (e.g. a spline fitted inside the obstacle-free corridor, as in the Graphviz general-purpose edge router) or a gentle polyline, whichever scores better on the elegance metrics. Include self-loop placement, parallel edges (e.g. symmetric arcs), arrowheads, line styles, crossing placement and angles (H1-X), and separation nudging. Keep a consistent visual language within a diagram (e.g. "straight when unobstructed, smooth curves otherwise"), rather than an arbitrary mixture. Treat existing paths as obstacles, but do not accept first-come-first-served pathological routes: rip up and reroute several routes (and positions) together as needed.

**Stage F — Geometry repair and validation.** Detect exact offending object IDs and conflict coordinates, run the H1-X avoidability tests, then locally or globally repair node positions, port assignments, node dimensions, and routes. Reject every candidate violating H0–H4; a soft-score improvement never outweighs a hard failure.

**Stage G — Stability, rendering, and commit.** Produce an immutable layout candidate tagged with graph revision, anchor revision, zoom/style configuration, engine version, and seed. Commit atomically only after validation. Cancel/discard obsolete work. Publish per-component status and crossing diagnostics (H5).

**Stage H — Browser verification.** Independently inspect actual rendered objects and pixels through Chrome, not just solver data. Compare final DOM/canvas state with candidate geometry and identify renderer-introduced discrepancies.

### Determinism and performance engineering

- **Determinism:** use a seeded PRNG (never `Math.random()`), stable ID-based ordering of all iteration (never object-insertion or hash order), and iteration-count termination rather than wall-clock cutoffs in test/fixture mode. Same input (graph + anchors) + seed + engine version ⇒ identical geometry. This also means nodes the user never dragged need not be persisted: they are reproduced deterministically from the graph and the persisted anchors. Wall-clock budgets are allowed interactively, but the chosen result must then be recorded with its seed/iteration count so it can be reproduced.
- **Off-main-thread work:** run layout/routing in a Web Worker (WASM where useful) so the UI stays responsive; tag every request with the graph revision, anchor revision, and drag-state token, and discard stale responses.
- **Incrementality:** for small changes (single drag, single node activation), prefer local repair seeded from the current layout over full recomputation, subject to the same validation.

### Search and scoring

Use **hard-constraint validity first** (including H1-X), then **crossing count** (strict integer comparison), then a *tiered* soft objective. Strict lexicographic ordering of continuous metrics is degenerate (exact ties almost never occur, so lower tiers would never matter); instead compare continuous tiers with documented **tolerance bands** (e.g. candidates within 5% on tier *k* are treated as tied and compared on tier *k+1*). Do not use an unconstrained weighted sum that can trade a hard violation for shorter paths.

Operational definitions (global bend/curvature minimization is NP-hard in general, so metrics must be locally computable):

- **Total turning** of a route: the sum of absolute turning angles at polyline vertices plus the integrated absolute curvature along curved parts (∫|κ| ds).
- **Unnecessary turning:** a route has unnecessary turning if it can be replaced — straightened, shortcut to a later point, or a curve flattened/simplified — by a route with less total turning that is still hard-valid with all other objects held fixed and adds no crossing.
- **Excess detour ratio:** route length ÷ the length of the shortest clearance-respecting route for that edge with all other objects held fixed (computed on the obstacle-inflated visibility/routing graph). Raw Euclidean distance alone is an inadequate baseline.

### Elegance metrics

Because D4 leaves geometry open, "elegant and legible" must be made measurable. Within hard-valid, crossing-minimal layouts, evaluate in tiers:

1. **Route quality:** unnecessary turning (count and amount); smoothness of curves (no kinks inside curved segments, G1 continuity, no unnecessary inflection/S-bends, no wiggles); total turning.
2. **Directness:** excess detour ratio (max and sum).
3. **Legibility:** crossing angles (closer to 90° is better); **angular resolution** at nodes (minimum angle between consecutive incident edges, relative to the ideal 360°/degree); crowding beyond the hard minimum (e.g. fraction of edge length within 1.5× `gap_min` of another stroke); parallel edges drawn as visually distinguishable, symmetric families; self-loop readability.
4. **Grouping and balance:** connected-node proximity, cluster cohesion by proximity, edge-length uniformity, visible symmetry where the graph has it.
5. **Compactness:** bounding-box area, aspect ratio relative to the viewport, unused whitespace, total edge length.
6. **Stability:** displacement of persisted anchors (should be ~0), mean/max displacement of other unaffected nodes under small graph changes and drags.
7. Computational cost and latency.

Tiers, tolerances, and weights may be tuned with measured evidence and visual review; record every change. **Never assert global aesthetic optimality** without a proof. The practical goal is repeatable, high-quality, non-regressing results against agreed metrics and visual review.

### Candidate open-source libraries (evaluate; do not blindly install)

- **OGDF (C++):** planarity testing with Kuratowski witnesses, embeddings, planarization and crossing minimization (planar subgraph + edge insertion), planar layouts. Assess WASM build cost, bundle size, maintenance, and license (GPL-family — verify compatibility with how this app is distributed before adopting).
- **Graphviz (`neato`/`fdp`/`sfdp` with `splines=true`, `overlap=false`) via WASM builds (e.g. `@hpcc-js/wasm`):** non-hierarchical placement with obstacle-avoiding **spline** edge routing — directly relevant to D4. Splines are not guaranteed to satisfy H2 or H1-X; validate rather than trust. License: EPL (verify).
- **Adaptagrams / libavoid (C++):** obstacle-aware polyline/orthogonal routing and nudging; polyline output can be smoothed into curves. Crossings and shared paths are **penalized, not forbidden** by default, and nudging cannot create separation where space is insufficient — validate rather than trust. Assess WASM builds (community ports such as `libavoid-js` exist; verify maintenance) and license (LGPL — verify obligations for a WASM bundle).
- **ELK / elkjs (EPL-2.0):** default `layered` is hierarchical (unsuitable as the default); `force`/`stress` place nodes with straight edges. Do not accept defaults or assume capabilities carry across algorithms.
- **Cytoscape.js fCoSE / CoSE-Bilkent (MIT):** non-hierarchical node placement only; evaluate separately from routing and validation.
- **Planarity testing:** OGDF, the Edge-Addition Planarity Suite (C, compile to WASM), or a vetted JS implementation; NetworkX as a test-time oracle only.

Select by a scored proof-of-concept against actual fixtures: non-hierarchical suitability, crossing counts versus lower bounds, curve/route quality, port control, self-loops, incremental edits, browser integration, bundle size, CPU/memory, determinism, license, and observed output. Combining a placement engine, an independent router, and a purpose-built validation/repair layer is permissible and likely. No library may be presumed to enforce H1/H1-X/H2.

## 5. Chrome DevTools MCP: mandatory two-channel evidence

Use the authorized browser to view both topology views. Verify the current commit/build/revision by an exposed build marker or another concrete method, and verify the relevant bundle was actually loaded; check network/caching if the appearance does not match the code. Use the MCP operations actually offered by the connected server (typically page navigation/listing, `take_snapshot`, `evaluate_script`, `take_screenshot`, input/drag, and viewport/emulation tools). **Inspect the available tool signatures rather than assuming a specific version.** If the server cannot emulate a required DPR, launch the test browser with Chrome's `--force-device-scale-factor` or record the limitation; never report an untested DPR as verified.

### Programmatic channel (exhaustive)

Implement a test-only, read-only geometry diagnostics adapter as necessary. A possible result schema:

```json
{
  "graphRevision": "...",
  "anchorRevision": "...",
  "engineRevision": "...",
  "buildId": "...",
  "view": "network|tag",
  "status": {
    "diagram": "VALID|VALID_WITH_CROSSINGS|PENDING|NO_FEASIBLE_LAYOUT_FOUND|ERROR",
    "components": [{ "id": "...", "status": "...", "planar": true, "crossings": 0, "lowerBound": 0, "certifiedMinimal": true, "kuratowskiWitness": [] }]
  },
  "viewport": { "cssWidth": 0, "cssHeight": 0, "zoom": 1, "dpr": 1, "interactionState": "idle|hover:<id>|selected:<id>" },
  "nodes": [{ "id": "...", "paintedOutline": "...", "ports": [], "persistedAnchor": null, "anchorDisplacement": 0 }],
  "edges": [{ "id": "...", "sourceId": "...", "targetId": "...", "path": "...", "renderedStrokeWidth": 0, "decorations": [] }],
  "crossings": [{ "edgeIds": ["...", "..."], "point": [0, 0], "angleDeg": 90, "discRadius": 0, "avoidabilityTests": { "sameNonPlanarBlock": true, "nonAdjacent": true, "single": true, "localReroute": "pass", "bestKnown": "pass" } }],
  "violations": [{ "rule": "H1|H1-X|H2|H3|...", "objectIds": [], "location": "...", "observed": 0, "required": 0 }]
}
```

The example is conceptual, not a mandate to expose sensitive topology contents on a public endpoint. Restrict instrumentation to tests or an authorized diagnostic mode and redact secrets from exported logs. DOM element bounds alone are not sufficient (see §2 pitfalls). Use an inflated-bounds spatial index so pairwise checks avoid naive all-pairs cost without omitting any possible collision.

After **every committed re-render and drag test**, enumerate **all nodes and all edges** in the target graph; assess *all possible conflicting pairs*, not just the last edited edge. Require exact offending IDs and geometry for failures. Record zero unintended overlaps, every crossing with its avoidability test results, measured minimum gaps, port clearances, route turning/lengths/detours, graph area, anchor displacements, status, and revision metadata. Run vector tests and per-object raster tests independently.

### Visual channel (independent)

Take Chrome-rendered screenshots after the same operations, inspect them with vision, and annotate residual problems. A fit-to-diagram screenshot is useful for global grouping/compactness but can hide close strokes, and may be below `zoom_min` (qualitative only); take tiled or zoomed detail screenshots at validated zoom so **every region, node, and edge** is included in visual coverage. Record the zoom/DPR/viewport of every screenshot. Do not claim that one downscaled image proves pixel-level separation.

Because D4 makes elegance the deciding criterion for edge geometry, apply a written **elegance rubric** to each reviewed screenshot and record findings per item: unexpectedly long or wandering routes; kinks, wiggles, and unnecessary S-curves; awkward or inconsistent mixing of straight and curved edges; tiny elbows; crossings that look avoidable, are shallow, or sit near nodes/labels; poor angular spread at nodes; needless node separation or cramped clusters; unreadable self-loops; indistinguishable parallel edges; obscured arrowheads; and visually unstable changes between frames. Screenshot judgment is a *qualitative independent check*; exhaustive machine geometry checking remains mandatory.

Keep browser screenshots and extracted topology data out of public repositories and shared CI artifacts unless sanitized/authorized; the diagrams may contain private infrastructure metadata. Store private artifacts in a git-ignored directory.

## 6. Deterministic regression and property-based tests

Create fixed graph fixtures with **stable IDs, seeds, and expected outcomes**. Every fixture's expected result is `VALID` or `VALID_WITH_CROSSINGS` (a valid layout always exists, §3); `NO_FEASIBLE_LAYOUT_FOUND` on any fixture is an engine failure.

| Fixture | What it tests | Expected result |
|---|---|---|
| Empty graph, single node, isolated nodes | Degenerate inputs | `VALID`; sensible compact packing; no errors |
| Single edge, triangle, path, cycle | Directness and basic spacing | `VALID`; short straight routes, zero turning |
| `K4` with flexible placement | Planar embedding | `VALID`; zero crossings despite tempting bad layouts |
| `K5 − e`, `K3,3 − e` | Planar near-misses | `VALID`, zero crossings (guards against accepting avoidable crossings) |
| `K5`, `K3,3` | Minimal non-planar graphs | `VALID_WITH_CROSSINGS`, **exactly 1** crossing, certified minimal, θ ≥ 60°, indicator shown, witness recorded |
| `K6`, `K3,4`, Petersen graph | Known crossing numbers | `VALID_WITH_CROSSINGS` with exactly 3, 2, and 2 crossings respectively (certified) |
| Planar component + `K5` component | Per-component status; no cross-component crossings | Planar component `VALID`; `K5` component 1 crossing; diagram `VALID_WITH_CROSSINGS` |
| Non-planar block attached via a bridge to a planar block | Crossings confined to the non-planar block | Zero crossings involving the bridge or planar block |
| Avoidable-crossing traps (non-planar graph seeded with a layout containing adjacent-edge, self-loop, double, and locally reroutable crossings) | H1-X tests 1–4 | All trap crossings removed; only unavoidable crossings remain |
| Dense planar mesh | Routing congestion | `VALID` with sufficient canvas/node flexibility |
| High-degree star | Port distribution, dynamic sizing, angular resolution | `VALID`; port spacing meets the H2 formula; even angular spread |
| Parallel edges and opposite directions | Edge identity and separation | All distinct, labeled, spaced; symmetric curves; never crossing each other |
| One or more self-loops | Self-loops as obstacles | No intersection or crossing with any other object |
| Curved-route corridors (obstacles forcing curves) | Curve smoothness and clearance | Smooth G1 routes; H2/H3 hold on the true curve, not only on flattened chords |
| Multiple clusters and components | Non-hierarchical structure, compactness | Visually grouped by proximity, compact |
| Mixed cycles / nested structures | Arbitrary topology | Clear representation; no forced global direction |
| Long / Unicode hostnames and tag names | Font-dependent sizing | No clipped or overlapping labels after fonts load |
| Hover/selection states (D6) | Interaction-state stroke widths | H2 holds in each validated state |
| Drag persistence | D7 / D9 | Dragged position restored exactly after reload; un-dragged nodes reproduced deterministically; Network and Tag Topology positions stored and restored independently |
| Storage unavailable (`localStorage` throws or quota exceeded) | D9 robustness | Diagram works; positions held in memory for the session; failure surfaced non-intrusively; no uncaught error |
| Persisted anchors + graph changes (node added, removed, re-added; label grows) | Soft-anchor handling | Valid layout; anchors honored or minimally displaced; re-added node returns to its persisted position |
| Invalid drags (onto a node; into a position forcing an avoidable crossing) | H4 / §7 | Rejected with red blink; nothing persisted |
| Corrupt or stale persisted-position data (unknown schema version, unknown node IDs) | Robustness | No error; invalid entries ignored; valid entries used |
| Active/inactive node mutations | Incremental layout | Correct updated graph, stable placement, no stale frame shown as current |
| Zoom extremes and fit-to-view | Zoom contract | Valid in `[zoom_min, zoom_max]`; "not validated" status below |
| Increasing size/density | Performance and crossing quality | Statuses correct; crossings vs. lower bound and time/memory tracked |

Add **real sanitized application snapshots** from both views, retaining the conditions that produced the named historical defects. Do not invent missing topology state; record exact input snapshots and revisions when they become available. For each real snapshot record the best crossing count achieved; later engine versions must not exceed it (H1-X test 5).

Include property/metamorphic tests: node/edge order permutations must not alter graph meaning, validity, or crossing count; randomized deterministic seeds must never produce a false pass; the planarity verdict must agree with the independent oracle; no crossing ever appears in a planar component; save/reopen, pan/zoom, window resize, CSS/style changes, topology mutations, drag sequences, and reloads with persisted positions must be revalidated. Test invalid inputs explicitly. Run the matrix at the declared viewports, DPRs, and zoom extremes plus nominal zoom (D3).

Assert primarily on **geometry and metrics**, not pixel-identical golden screenshots, which are brittle across Chrome versions, fonts, and GPUs. If screenshot goldens are kept, pin the browser version and fonts and use them only as review aids.

**Set acceptance limits for speed and layout stability after measuring current workloads.** Do not invent a performance promise before establishing baseline hardware and fixture size. Track median and p95 latency for initial layout, updates, and drag interactions, with a documented regression budget.

### Historical regressions that must be demonstrated

1. Dashed blue edge emerging from `daniels-macbook-pro-3b`: investigate an excessive loop that appeared reducible to a short downward route. Fix its underlying detour mechanism, not a hard-coded node name.
2. Distinct lines whose centerlines did not overlap but remained too tightly crowded: enforce the full three-stroke clear gap, even after changing connection counts.
3. Unnecessarily sparse "Node Topology" — treated as the **Network Topology** view (D8; confirm by reproduction) — with avoidable bends: improve joint placement/routing and overall compaction without sacrificing clearance.
4. Purple edge `tag:my-hardware` → `tag:esxi-credential-broker` intersecting the self-access curve for `tag:dads-infra-upstream` (Tag Topology): a crossing involving a self-loop is **always avoidable** (H1-X test 2), regardless of the graph's planarity. Test self-loop obstacles and port assignment together.
5. Deactivating two nodes: reproduce the resulting graph revision and confirm both topology views re-layout correctly without stale-data or stale-build effects, and that persisted positions of remaining nodes are honored.

## 7. Dragging, persistence, animations, and async races

Dragging is a constraint-aware edit, not an instruction to force a node into an invalid position. There are no pins or locks (D7); a drag records the user's **preferred position** for that node.

- **During an active drag**, the diagram itself stays valid: either (a) the dragged node moves live and affected edges are rerouted and incrementally vector-validated each frame, or (b) the committed diagram stays put and a lightweight **drag proxy** (outline/cursor badge) follows the pointer. The drag proxy is an overlay (§2 object model): it exists only while the pointer is down and is never persisted or counted as a node. The proxy should indicate in advance (e.g. turn red) when the current position would be rejected. Prefer snapping to the nearest legal position.
- **On drop, a destination is invalid** if the node would overlap another node or its clearance, or if every valid arrangement at that position would require an avoidable crossing (e.g. dropping a node inside a cycle of an unrelated block). An invalid drop is rejected: the node returns to (or stays at) its last valid position, blinks red, and **nothing is persisted**. A destination that only conflicts with edge routes is valid if edges can be rerouted validly; reject only if no valid arrangement is found within the interactive budget.
- Reassign ports and reroute affected edges; if wider improvement is necessary, permit other nodes to move, preferring un-dragged nodes and minimizing displacement of other persisted anchors. Prefer localized, visually stable adjustments; do not randomly rearrange the entire graph after every drag or node activation.
- Validate **the whole graph after each committed placement** (full vector validation at runtime; raster validation in tests). Avoid invalid intermediate animation frames: use a validated interpolation strategy or suspend animation and switch atomically.
- The red blink must be accessible: at most 3 flashes per second, a non-color cue as well (e.g. a shake or an icon plus a brief text message in an `aria-live` region), and a static indication under `prefers-reduced-motion`.
- Use graph-revision, anchor-revision, and drag-state tokens with cancellation so stale workers cannot overwrite newer layouts.
- Keep the previous valid frame during recomputation **only if it still represents the current graph revision**; otherwise show an explicit `PENDING` state rather than misleading stale topology (consistent with H4).
- Check pointer/keyboard interactions, invalid move feedback, repeated dragging, rapid topology edits, and browser resize/zoom during work.

### Persistence of user-dragged positions (D7, D9)

- **What is stored:** only positions the user explicitly dragged and that were **committed as valid**, per view (Network and Tag Topology are independent), keyed by stable node ID, in world coordinates, with a schema version. Engine-chosen positions of un-dragged nodes are not stored (they are reproduced deterministically, §4).
- **When:** write after each committed valid drop (debounced); never during a drag and never for a rejected drop. A persistence failure (quota, storage unavailable) must not break the diagram; surface it non-intrusively and log it.
- **Semantics:** persisted positions are **soft anchors**, not locks. On load and after graph changes, honor each anchor exactly if the result is hard-valid with no additional crossings; otherwise displace it minimally and keep the stored intent unchanged (so it is restored once the conflict disappears). Record anchor displacement in diagnostics.
- **Lifecycle:** keep entries for nodes that are currently absent or inactive so a re-activated node returns to its position; bound total storage size and prune the oldest absent-node entries beyond the bound. Ignore entries with unknown schema versions or malformed data without failing.
- **Storage mechanism (D9, confirmed):**
  1. **If the app already has a settings-persistence mechanism** (server-side settings, a config store, or an existing client-side store), store drag positions through it, following its conventions for namespacing, versioning, auth, and error handling. Do not introduce a second, parallel persistence system. Document the resulting scope (per user, per device, or shared) in the Phase 0 report.
  2. **Otherwise use `localStorage`** on the app's own origin, with **one key per view** (e.g. `<app-namespace>:layout-positions:v1:network` and `<app-namespace>:layout-positions:v1:tag`). Each value is a JSON document such as `{ "schemaVersion": 1, "positions": { "<stableNodeId>": { "x": 0, "y": 0, "updatedAt": "<ISO-8601>" } } }`, with world coordinates. The `updatedAt` field drives pruning of absent-node entries. Access storage only through a small adapter module (read/validate/write/migrate) so the backend can be swapped and unit-tested. Guard every access: `localStorage` can throw (private browsing, quota, disabled storage); then fall back to in-memory positions for the session.
  3. **Schema evolution:** a schema change bumps `schemaVersion` (and the key suffix if needed) and ships a migration from the previous version. Unknown or newer versions are ignored without being overwritten.
  4. **Multiple tabs:** last committed write wins. Optionally listen for the `storage` event to pick up positions dragged in another tab, but never apply them mid-drag.
- **No reset control (D9):** do not add a "reset layout" or "clear saved positions" control without explicit approval. Recommend one in the Phase 0 report, with its expected behavior: clear the view's stored positions and re-layout deterministically.
- **Privacy:** stored data contains node IDs (hostnames/tags). Keep it on the app's own origin or backend, never in third-party storage, analytics, or exported logs/CI artifacts.

## 8. Execution phases and Ralph-loop contract

### Phase 0 — Audit, reproduce, and classify

Read code/tests/dependencies; discover existing application rules (including which entities are "applicable," how inactive nodes are handled, and any existing settings-persistence mechanism relevant to D9); confirm the two views (D8) and map historical defect #3; identify the rendering technology and coordinate transforms; connect Chrome DevTools MCP; verify build identity; collect real snapshots/screenshots from **both** views; reproduce historical failures; and **run planarity classification per block, crossing lower bounds, and the planarization baseline on every real snapshot**. Measure the legacy engine's crossing counts on the same snapshots. Produce a short architecture/defect map, a baseline metrics report, and the measured anti-aliasing bleed at each supported DPR.

**Phase 0 report (informational checkpoint, not a blocker):** for each real view, state whether it is planar, the number of non-planar blocks, the crossing lower bound, and the legacy engine's crossing count; state which D9 storage mechanism applies (existing mechanism found, or `localStorage` fallback) and its resulting scope (private per browser vs. shared); and give the recommendation on a reset-layout control.

### Phase 1 — Make validation authoritative

Before wholesale layout rewrites, build the geometry exporter and independent vector/raster validators (including H1-X avoidability tests and crossing-disc geometry); add planarity classification with oracle cross-checks; create the fixture library and screenshot capture harness. Run the validators against the **legacy** engine to produce the baseline violation report. Verify that the harness *fails*: deliberately overlapping edges; crowded edges (gap just under `3·w`); invalid ports; missing relationships; arrowhead/marker collisions excluded by naive `getBBox()`; low-alpha anti-aliasing contacts; any crossing in a planar graph; crossings between adjacent edges, with self-loops, or across blocks; double crossings; shallow (< 60°) crossings; crossings near nodes or labels; a 2-crossing drawing of `K5`; and curve clearance violations hidden by coarse flattening. A test harness that has not demonstrated its ability to catch regressions is not trustworthy.

### Phase 2 — Research and benchmark candidates

Compare existing code and relevant open-source candidates against the same fixtures, including crossing counts versus lower bounds and curve quality. Choose a modular architecture from evidence. Record rejected options and tradeoffs, especially if a candidate assumes hierarchy, cannot produce clean curved routes, cannot respect ports/interactive geometry, is non-deterministic, or has license constraints.

### Phase 3 — Implement the constrained pipeline

Behind the engine flag, integrate graph analysis/planarization, placement with soft anchors, node sizing, port assignment, routing, validation/repair, atomic commit, per-component status with crossing labels and indicators (D1), and drag-position persistence (§7). Remove the hierarchical-flow selectors and migrate persisted settings. Make graphs hard-valid with minimal crossings before optimizing aesthetics.

### Phase 4 — Optimize elegance and interaction

Reduce unnecessary turning, detours, crowding, and whitespace on hard-valid candidates; improve curve quality, crossing angles, angular resolution, grouping, and self-loops; preserve layout stability; implement correct rejected-drag feedback and dynamic mutation handling. Keep the previously passing regression suite green and never increase a fixture's best-known crossing count.

### Phase 5 — Verify actual application

Test both real views and the sanitized fixtures in Chrome. Audit every object programmatically and every visual region via screenshots with the elegance rubric. Exercise drag/persistence/reload/mutation/zoom/resize/hover. Verify final build identity. Prepare final before/after reports and reproducible commands. Make the new engine the default only after acceptance (and with authorization for any deployment).

### Required loop record and safety controls

For **each meaningful iteration**, save a machine-readable (JSON) and human-readable checkpoint in a git-ignored private directory (e.g. `.layout-remediation/checkpoints/`), plus a single resumable `PROGRESS.md`:

```
iteration ID; git commit/build hash; engine flag state; graph fixture, graph revision, anchor revision; seed;
hypothesis; code changes; tests run; hard-rule failures with object IDs;
crossing counts vs. lower bound / best known; soft metrics before/after;
screenshots or private screenshot references; elegance-rubric findings;
performance; accepted or reverted; next investigation
```

Maintain repeatable commands, regression fixtures, best-known crossing counts, and the current best **hard-valid** implementation (commit each accepted iteration so reverts are a `git` operation, not manual undo). Revert regressions; never keep a prettier but invalid candidate. Run short focused test cycles during development and the full suite at milestones. Resume after interruption from the recorded checkpoint, not a vague recollection.

**Stopping/blocked policy:** Run the loop until all acceptance criteria pass. Do not try to make a non-planar component crossing-free; instead stop reducing its crossings once the count equals the certified lower bound, or once a documented crossing-minimization budget yields no further improvement (then record the result as *locally minimal*). If the optimizer stalls, crashes, lacks browser access, or produces `NO_FEASIBLE_LAYOUT_FOUND` after a documented search budget (suggested default: three successive non-improving substantial iterations before diagnosis and explicit escalation rather than blind repetition), record `BLOCKED` with evidence; do **not** call the task done. Resume once there is a justified new hypothesis or the blocker changes. A Ralph loop is a method of improvement, not a license for infinite unproductive retries.

## 9. Definition of Done: evidence-based, not a claim of mathematical beauty

A **successful delivery** requires:

1. Both **Network Topology** and **Tag Topology** use topology-aware layout without the two global hierarchical-flow selectors, and persisted references to the removed modes are migrated.
2. Every fixture and every real snapshot reaches `VALID` (planar) or `VALID_WITH_CROSSINGS` (non-planar) and passes H0–H4 across the declared viewport/zoom/DPR/interaction-state matrix, with **zero unintended collisions and at least three rendered stroke-widths of clear edge separation** outside permitted crossing discs. `NO_FEASIBLE_LAYOUT_FOUND` anywhere is a failure.
3. **No avoidable crossings:** zero crossings in every planar component; in non-planar components every crossing passes H1-X tests 1–5 and the geometric conditions (θ ≥ 60°, isolated, indicated); fixtures with known crossing numbers hit them exactly; real snapshots never exceed their best-known counts; each component's crossing count is labeled in the UI and its certification (certified vs. locally minimal) is reported honestly.
4. Every accepted graph's **full** set of nodes/edges is geometrically validated, including arrowheads, labels, self-loops, ports, curves, and crossing discs, with object-ID diagnostics for any failure; the runtime vector status is shown (by the raster suite) to agree with pixel reality in the support matrix.
5. Screenshots of the actual browser application, reviewed against the elegance rubric, show elegant, legible charts: no unexplained congestion, absurd detours, unnecessary turning or wiggles, inconsistent edge styling, self-loop collisions, or egregious whitespace; documented visual review spans the whole graph and difficult details.
6. All named historical failures are reproduced (or explicitly recorded as unreproducible due to missing initial state) and converted to generalized regression tests, with passing outcomes.
7. User-dragged positions persist per view across reloads and graph changes per §7 (soft anchors, minimal displacement, rejected drops never persisted), and no pin/lock feature exists.
8. Dragging, invalid-drag red blinking, activation/deactivation, repeated layout, resize/zoom, hover, and async updates never *commit* an invalid layout or present a stale graph revision as current.
9. Existing application functions and semantics remain intact; code has test coverage, meaningful error handling, deterministic reproducible builds and layouts, and documented performance budgets.
10. The browser has been positively verified to load the commit/build tested; any staging-versus-production verification difference is disclosed.
11. The delivery report shows **before/after measurements** (legacy-engine baseline vs. new engine on the same fixtures and snapshots, including crossing counts), evidence-linked screenshot findings, the D9 storage mechanism used and its scope, remaining limitations, and exact validation commands. Do not claim a proof of global visual optimality or global crossing minimality unless certified.

**If any required case still violates a hard rule, contains an avoidable crossing, or fails to reach a valid status, the implementation is incomplete.**

## 10. Final instructions

Do not stop at a library swap, a passed unit test, a cleaner-looking single screenshot, or a locally repaired named edge. Build a repeatable engine that **classifies planarity**, **minimizes crossings to the unavoidable**, **places nodes**, **allocates space and ports**, **routes complete, elegant visible edges**, **validates rendered geometry**, **preserves meaning and the user's dragged positions**, **reports status honestly**, and **retests actual browser behavior**.

For every accepted layout ask: *Can the same relationships be shown with fewer crossings, less unnecessary turning, smoother and shorter routes, clearer grouping, better angular spread and port spacing, and less wasted canvas area while preserving all hard invariants, persisted positions, and interactive stability?* Make measurable improvements where supported by evidence. If not, document the passing evidence and stop rather than asserting unprovable perfect optimality.

---

### Research pointers (candidate tools; not guarantees)

- Chrome DevTools MCP tool reference: <https://github.com/ChromeDevTools/chrome-devtools-mcp/blob/main/docs/tool-reference.md>
- OGDF graph drawing: <https://ogdf.github.io/doc/ogdf/group__graph-drawing.html>
- OGDF planarity and planarization: <https://ogdf.github.io/doc/ogdf/group__ga-planarity.html>
- Edge-Addition Planarity Suite (Boyer–Myrvold): <https://github.com/graph-algorithms/edge-addition-planarity-suite>
- NetworkX `check_planarity` (test oracle): <https://networkx.org/documentation/stable/reference/algorithms/generated/networkx.algorithms.planarity.check_planarity.html>
- Graphviz layout engines and spline routing: <https://graphviz.org/docs/layouts/> ; D. Dobkin, E. Gansner, E. Koutsofios, S. North, "Implementing a General-Purpose Edge Router," *Graph Drawing* (1997).
- Adaptagrams libavoid: <https://www.adaptagrams.org/documentation/libavoid>
- Adaptagrams connector nudging settings: <https://www.adaptagrams.org/documentation/namespaceAvoid.html>
- Cytoscape CoSE-Bilkent: <https://github.com/cytoscape/cytoscape.js-cose-bilkent>
- Cytoscape fCoSE: <https://github.com/iVis-at-Bilkent/cytoscape.js-fcose>
- ELK algorithm comparison: <https://docs.jointjs.com/learn/features/automatic-layouts/elk/>
- Crossing-angle legibility (motivation for large crossing angles): W. Huang, P. Eades, S.-H. Hong, "Larger crossing angles make graphs easier to read," *Journal of Visual Languages & Computing* (2014).

---

## Appendix A — Review findings addressed in v2.1

(Historical record. Where v2.1 used provisional defaults, §0.1 of v2.2 now governs; in particular, `PROVEN_INFEASIBLE` and container rules were removed in v2.2.)

| # | Issue in v2.0 | Type | Resolution |
|---|---|---|---|
| 1 | Priority list placed "no crossings" (4) below "straightness" (3) and limited compactness to "constraints 1–2," contradicting the statement that crossings are hard failures. | Inconsistency | §1 separates hard constraints from ordered soft objectives. |
| 2 | Real tag/ACL graphs are likely non-planar, yet planarity of real data was not checked until late and the UI for infeasible graphs was undefined. | Major product risk / ambiguity | Decision D1; per-component status; Phase 0 planarity classification. |
| 3 | DoD #3 accepted `NO_FEASIBLE_LAYOUT_FOUND` as a correct outcome, letting an implementation "pass" hard cases by giving up. | Acceptance loophole | Fixtures and real snapshots must reach a valid status; `NO_FEASIBLE_LAYOUT_FOUND` is a failure. |
| 4 | H5 requires the running app to know validity, but raster validation across DPRs is test-only. | Logical gap | Runtime vector validator with conservative margins; raster suite proves agreement. |
| 5 | H1 forbade any pixel sharing, which contradicted visible cluster containers. | Inconsistency | Resolved in v2.2 by D5 (no containers). |
| 6 | H4 allowed keeping the last valid frame, while §7 said a stale frame must not represent a changed graph. | Inconsistency | H4 aligned with §7 (`PENDING` when the revision changed). |
| 7 | Drag behavior required no overlapping ghost and per-frame validation without saying how a node can follow the pointer. | Under-specified | Drag proxy as a transient overlay; live-reroute alternative; full validation on commit. |
| 8 | Strict lexicographic ordering of continuous metrics is degenerate; "unnecessary bend" and "shortest feasible route" were undefined. | Technical flaw | Tolerance-banded tiers; locally computable definitions. |
| 9 | Pins were implied to commonly cause infeasibility. | Technical inaccuracy | Resolved in v2.2 by D7 (no pins). |
| 10 | No concrete zoom correctness argument; fit-to-view could silently fall below the valid zoom. | Gap | Analytic `zoom_min`; "overview — not validated" status. |
| 11 | Measurement pitfalls omitted (`getBBox` excludes stroke/markers; miter joins; curve flattening; font loading; broad-phase inflation). | Technical gaps | Added to §2 rendering contract. |
| 12 | Port spacing and node–node / edge–node clearances were unquantified. | Under-specified | Explicit formulas and nonzero defaults in H2/H3. |
| 13 | Hover/selection states can widen strokes but were outside scope. | Gap | D6; fixture added. |
| 14 | Pipeline presented linearly although ports/positions/routes must be chosen jointly. | Inconsistency | C–F iterative loop and diagram. |
| 15 | No determinism rules; golden screenshots are brittle. | Gap | Determinism rules; metric-based assertions. |
| 16 | No rollback path, settings migration, or legacy baseline. | Gap | Engine flag; settings migration; Phase 1 legacy baseline. |
| 17 | Library notes omitted libavoid crossing penalties, ELK algorithm-specific features, and license families. | Accuracy | Library section updated. |
| 18 | Red blink was color-only flashing feedback. | Accessibility | Flash-rate limit, non-color cue, reduced-motion behavior, `aria-live`. |
| 19 | Fixture set lacked degenerate graphs, planar near-misses, mixed components, long labels, zoom extremes. | Coverage gap | Fixtures added. |
| 20 | "Node Topology" undefined; MCP profile may lack tailnet access; DPR emulation unknown. | Ambiguity / environment risk | D8; documented connection options; `--force-device-scale-factor` fallback. |

## Appendix B — Changes in v2.2–v2.3 from confirmed product decisions

| Decision | Change to the plan |
|---|---|
| D1 + D2 (unavoidable crossings acceptable; only avoidable crossings unacceptable) | New **H1-X** with five testable avoidability criteria and strict geometry for permitted crossings (θ ≥ 60°, bounded exemption disc, isolation, indicator). New status `VALID_WITH_CROSSINGS`, which counts as a pass; `PROVEN_INFEASIBLE` removed as a status (non-planarity is now a recorded classification). Crossing count becomes the first optimization criterion; crossing lower bounds, certification reporting, planarization baseline, best-known-count regression tracking, and new fixtures (`K6`, `K3,4`, Petersen, avoidable-crossing traps, bridge-attached blocks). |
| D3 | Support matrix confirmed as stated. |
| D4 (no fixed geometry; elegance and legibility) | Straightness is no longer privileged: straight, smooth curves, and gentle polylines are all allowed. "Bends" generalized to **total turning** (including curvature); new **elegance metrics** (curve smoothness, angular resolution, crossing angles, consistency) and a screenshot **elegance rubric**; Graphviz spline routing added as a candidate; curve-specific validation (tangent-based crossing angles, flattening bounds). |
| D5 (no containers, ever) | Container object rules, cluster-planarity, and container fixtures removed; grouping by proximity only. |
| D6 | Interaction states confirmed in scope. |
| D7 (no pins/locks; persist dragged positions) | Pins removed everywhere and forbidden. Persisted positions are **soft anchors** with an anchor revision in every layout input; new §7 persistence subsection (what/when/semantics/lifecycle/privacy); invalid-drop rules extended to positions forcing avoidable crossings; new persistence fixtures and DoD item. Because nothing is locked and the canvas can grow, a valid layout always exists, so `NO_FEASIBLE_LAYOUT_FOUND` is always an engine defect. |
| D8 (two views) | Plan scoped to Network Topology and Tag Topology; historical defect #3 mapped to Network Topology (to be confirmed by reproduction). |
| D9 (confirmed in v2.3) | Existing settings-persistence mechanism if present, else per-view `localStorage` with a versioned schema behind a storage adapter; in-memory fallback when storage is unavailable; no reset control without approval (recommended in the Phase 0 report). New storage fixtures; §7, Phase 0, and DoD updated. |
