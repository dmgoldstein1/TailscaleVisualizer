# Server

This folder holds the Express 5 + `ws` backend. It fetches tailnet device inventory and HuJSON policy data, expands ACL/grant rules into topology links, serves the REST API and Prometheus `/metrics`, and broadcasts real-time updates over `/ws`.

## Modules

- **`tailscale.ts`, `oauth.ts`, `tailscale-base-url.ts`, `runtime-config.ts`**: Tailscale API client supporting API keys, OAuth client credentials (`oauth_read_only.env` / env vars / browser-entered memory-only config), base URL validation, and retry/backoff polling.
- **`tailscale-manual.ts` & `storage.ts`**: In-memory storage (`MemStorage`), `tailscale-devices.json` fallback import, demo mode simulation, and state synchronization.
- **`acl.ts`**: Expands Tailscale `acls`, `grants`, and `ssh` policy rules into device-level `AclLink` and tag-level `TagLink` topology edges.
- **`policy-engine.ts`**: Adapter to the sibling `tailscale_access_controls` Python analyzer (local `stdio` bridge or HTTP sidecar via `POLICY_ENGINE_URL`) plus quarantine compliance checks.
- **`routes.ts` & `vite.ts`**: Zod-validated API routes (`/api/network/*`, `/api/devices/*`, `/api/policy/*`, `/api/config/tailscale`), WebSocket push updates, and Vite/static frontend serving.

Start the server in development with `npm run dev` or build the production bundle with `npm run build` from the repository root.
