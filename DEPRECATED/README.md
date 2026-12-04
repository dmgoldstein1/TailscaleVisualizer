# Deprecated Files

This directory archives retired legacy files from `TailscaleVisualizer`. Nothing under `DEPRECATED/` is compiled, bundled, or copied into production Docker images (excluded via `.dockerignore`).

## Subdirectories

- **`legacy-layout/`** — Legacy 8-mode SVG graph layout engine (`graphLayouts.ts`, after extracting active ACL-spec helpers into `client/src/lib/aclSpecs.ts`), the unused `AdjacencyMatrix.tsx` component, and obsolete layout/visual verification scripts under `scripts/` (`headed-check.mjs`, `verify-layouts.mjs`, `verify-layouts-waterfox.mjs`, `verify-edge-spread.mjs`, `verify-head-visibility.mts`, `verify-lane-crossings.mjs`, `verify-layout-stability.mjs`).
- **`legacy-server/`** — Unused server prototypes (`tailscale-oauth.ts`, `api-test.ts`). The active server uses `server/tailscale.ts` and `server/routes.ts`.
- **`grafana/`** — Legacy Grafana / InfluxDB / Prometheus monitoring stack (`docker-compose.grafana.yml`, `.env.grafana.example`, `GRAFANA_SETUP.md`, `setup-grafana.sh`, `grafana/`, and `prometheus/`).
- **`replit-and-legacy-docs/`** — Original Replit scaffold metadata (`.replit`, `replit.md`), Replit prompt/chat attachments (`attached_assets/`), legacy setup scripts (`setup.sh`, `git-override.sh`, `GIT_OVERRIDE_INSTRUCTIONS.md`), and superseded root Tailscale setup/deployment markdown & sample ACL docs (`DOCKER_DEPLOYMENT.md`, `TAILSCALE_API_SETUP.md`, `TAILSCALE_ACL_EXAMPLES.md`, `MANUAL_DATA_IMPORT.md`, `YOUR_TAILNET_ACL.json`).
