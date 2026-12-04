# Client

This folder contains the React 19 + Vite 8 + Tailwind 4 front end. It renders the interactive tailnet topology and communicates with the Express backend over REST and WebSocket (`/ws`).

## Implemented Views & Components

- **Network Topology & Tag Topology (`ConstrainedTopologyCanvas`, `TagTopology`, `lib/layoutEngine/`)**: Constrained topology layout computed in a Web Worker, rendered with `@maxgraph/core`, supporting smooth curved and orthogonal routing, protocol color parity, `.drawio` XML export/import, persistent manual anchors, and zoom/pan.
- **Device Chart (`DeviceChart`)**: Live per-tag and per-status/type breakdowns synchronized with active search and filter state.
- **Sidebar & Header (`Sidebar`, `dashboard.tsx`)**: Device-type and tag visibility filters, live activity feed, theme toggle, and manual refresh.
- **Dialogs & Panels (`DeviceModal`, `PolicyPanel`, `TailscaleSettingsDialog`)**: Device inspection modal, HuJSON policy analysis/editor panel, and in-browser Tailscale API key / OAuth credential settings dialog.

Start the client and server together during development with `npm run dev` from the repository root.
