# Planning & Historical Artifacts

This directory collects historical design plans, research notes, credential-permission references, and layout-verification artifacts produced during the development of **TailscaleVisualizer**.

These files are kept for historical context and regression/snapshot reference (`layout-overhaul/snapshots/` is used as a fallback fixture source by `scripts/layout-verification/fixtures.ts`). They are **not required at runtime** and are excluded from production Docker builds via `.dockerignore`.

## Contents

- [`layout-overhaul/`](./layout-overhaul/) — Revised topology layout engine remediation plan (`topology_layout_agent_plan_revised.md`), phase reports (`PHASE0_REPORT.md`, `PHASE2_BENCHMARK.md`, `DELIVERY_REPORT.md`, `PROGRESS.md`), verification screenshots (`screenshots/`), and live emulator snapshots (`snapshots/`).
- [`research/`](./research/) — Graph-drawing research notes (`Graph-Drawing-Algorithms.md`) and the legacy legibility contract (`GRAPH_LEGIBILITY.md`).
- [`oauth-research/`](./oauth-research/) — Research notes and scope/permission matrices for Tailscale OAuth trust credentials (`create_oauth_credentials.md`, `New credential - Tailscale.pdf`, `Tailscale_OAuth_Trust_Credential_Permissions.ods`, `Tailscale_OAuth_Trust_Credential_Permissions.xlsx`).
- [`legacy-screenshots/`](./legacy-screenshots/) — Captured screenshots (`screenshots/`, `shots/`) from earlier topology layout iterations.
