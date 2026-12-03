# Graph Legibility Contract

Standing instructions for anyone (human or agent) working on the network
topology visualizations in `client/src/components/NetworkTopology.tsx`,
`client/src/components/AdjacencyMatrix.tsx`, and
`client/src/lib/graphLayouts.ts`.

## The invariant

**No rendered text may overlap any other rendered text, or any node body,
in any visualization, at any zoom level, in any theme, in any browser we
test.** Text that lives *inside* its own node body or badge pill is exempt
(it is opaque-backed and placed by measurement, not by chance).

Corollaries:

- Device names live *inside* rounded-rectangle node bodies (see
  `wrapNodeName` / `measureNodeBox`). Never render free-floating node
  captions — they are what used to collide.
- Anything that cannot be placed without overlap is *hidden*, never
  overlapped. Hidden content must remain reachable (native `<title>`
  tooltip and/or the click-to-inspect modal).
- Badge pills, group pills, and supernode captions are opaque-backed.
  Thin lines may pass under text only where the text carries the
  `.svg-text-halo` outline.
- Layouts must be size-aware: any algorithm that positions nodes must
  account for measured node-body heights (`NodeMeasurer`), keep the
  first row clear of the constraint headers (viewBox y ≥ 64), and never
  push nodes outside the 800×600 viewBox.
- The default view of every visualization auto-fits all node bodies
  (with padding): on load, on method switch, on tailnet membership
  change, and on window resize. User pan/zoom/drag disables auto-fit
  until the next switch, membership change, or view reset — automation
  never fights the user. Switching methods also clears manual drag
  offsets, since those belonged to a different arrangement.
- **Presence is not topology**: a device going online/offline changes
  only its color and edge line style — never any node position. Layout
  solves are cached in `NetworkTopology` against a
  `layoutInputKey` (mode + device identity + edge topology + collapse
  state) that deliberately excludes status, so status-only payload
  refreshes cannot re-solve. When genuine inputs do change (a device
  reconnecting grows the mesh), the force layout seeds from the
  previous arrangement (incremental relaxation: fewer iterations,
  lower temperature, and clique slots ordered by the previous solve's
  positions with a phase anchor), and rendered node motion is tweened
  (~450 ms ease-out) via `smoothPositions` instead of teleporting.
  Gestures snap the tween so dragging stays 1:1 under the pointer.
  `scripts/verify-layout-stability.mjs` asserts the solver-level
  guarantees (order-independence, zero drift on identical inputs,
  incremental results stay valid).

## How it is enforced

- `graphLayouts.placeLabels` (greedy slot search), `nudgeBadgeCenter`
  (spiral grid search), hull-tag candidate slots: all treat node bodies,
  pills, and already-placed labels as obstacles.
- Summary lines connect representative member nodes port-to-port
  (`portFor`), never region-border to region-border, so a thick line
  always visibly touches real nodes.
- Edges terminate at node-body borders (`trimLineToNodes`), never at
  node centers, so arrowheads stay visible instead of buried under the
  opaque node bodies.
- **Every arrowhead is visible — a hard invariant.** Termination alone
  is not enough: an anchor that lands on a face the line does not press
  into (e.g. after an anti-overlap walk slides it around a corner)
  wraps its marker triangle into the opaque node body and the head
  disappears behind it. Straight-line modes therefore run a
  face-aware repair on the final geometry: `allocateAnchorFaces`
  re-slots any violating end along its node's border to a face its
  rendered head presses into (tip-tuck ≤ ~1 stroke unit is the design
  allowance), keeping ≥ `EDGE_END_MIN_SEP` chord distance from every
  sibling end and treating chord shortfall ("unnecessarily close"
  anchors after tip-relaxation walks) as a violation too;
  `reconcilePairLanes` / `resolveSharedCrossings` swaps are gated on
  the same probe so lane repair can never bury a head, and
  `separateHeadTips` walks reject candidates that would. Ends that
  still cannot find an on-border seat (rare geometric extremes) float
  a hair off the border via `floatHiddenHeads` rather than hide.
  `scripts/verify-head-visibility.mts` asserts the invariant, including
  the live two-node opposite-direction bundle geometry that exposed
  this.
- **Same-pair bundles never cross.** `reconcilePairLanes` lane order
  was previously derived from signed perpendicular offsets only, which
  mis-sorts lanes whose two anchors wrap the same corner (their
  along-axis contamination says "consistent order" while the segments
  still cross — the live my-hardware ↔ limit-test pair case). It now
  verifies the bundle with true segment crossings and repairs by
  swapping whole feet (a permutation, so minimum separation survives),
  keeping the swap only when it uncrosses.
- ACL edge encoding (when a tailnet policy is loaded): a pair with any
  **unrestricted** rule renders as the standard gray mesh line ("all
  traffic permitted" — further specific rules add nothing). A pair
  permitted only for **specific traffic** gets NO gray line; instead
  one colored parallel line per distinct `proto|ports` spec
  (`aclSpecKey`), fanned around the center line
  (`parallelEdgeOffset` / `shiftPairPerpendicular`) so e.g. tcp:2222
  and tcp:2223 read as two lines. When an unrestricted pair also has
  spec lines (Tailscale SSH always keeps its own), the gray — or blue
  idle — line takes slot 0 of the same fan (slots 1..N for the specs),
  so parallel lines never stack exactly on top of each other. Same-pair
  bundles additionally get a consistent lane order at both ends
  (`reconcilePairLanes`) and residual shared-endpoint crossings are
  swapped out (`resolveSharedCrossings`). Every rendered arrowhead is
  additionally painted as a filled polygon on top of all lines, so a
  head can never hide under a neighbor's body no matter how crowded
  the hub. Solid = active mesh link;
  dashed = permitted but idle. Colors come from `ACL_SPEC_PALETTE` (never gray,
  blue, green, yellow, or red — those already carry meaning),
  deterministically assigned by sorted spec key, and listed in the
  legend. Beyond 6 distinct specs the palette cycles and the legend
  says "+N more (hover a line for its rule)".
- Force-directed layout snaps complete subgraphs (mutual-connection
  cliques of 3+) onto geometrically regular n-gons sized to the member
  bodies; oversized polygons that cannot fit stay unlocked and
  de-overlap symmetrically instead, so regularity never breaks the
  no-overlap invariant.
- Automated proof: `scripts/verify-layouts.mjs` (headless Chrome) and
  `scripts/verify-layouts-waterfox.mjs` (headless Waterfox via
  geckodriver) assert zero text/text and zero text/node overlap plus
  working pan/zoom for **every** layout, including aggregation
  variants, and zero intersecting arrowheads (any two heads, or the
  two heads of one short double-headed line) for every graph layout
  except radial/bundled — those two pack node bodies on top of each
  other for dense tailnets, so head clearance is unachievable there
  until their layouts learn node separation. Graph-mode measurement uses `getBBox()` mapped through the
  svg CTM — never `getBoundingClientRect()` on SVG text, which Firefox
  misreports after view transforms.
- Additional offline suites: `scripts/verify-edge-spread.mjs`
  (endpoint spreading + marker budgets), `verify-lane-crossings.mjs`
  (lane order/swap repair), and `verify-head-visibility.mts`
  (arrowheads always visible, same-pair bundles uncrossed, no diving
  tails — including the live pair geometry that exposed the defects).

## Checklist for any visualization change

1. `npx tsc --noEmit` must pass.
2. Rebuild and run **both** suites against the running app. If a real
   tailnet key is available (settings dialog → in-memory only; a rebuild
   wipes it), prefer the real tailnet — dense, long hostnames are what
   expose collisions. Otherwise the 7-device sample set still gates
   regressions.
3. If either suite reports violations, fix the layout/placement code —
   never weaken the epsilons or the assertions.
4. Review the per-layout screenshots in the shots dir by eye; the scans
   check geometry, not taste.
5. Keep `?layout=<id>` working: it is how every view is deep-linked and
   how the suites address each visualization.
