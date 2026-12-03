# Tailscale Network Topology Dashboard

Real-time web app that visualizes your Tailscale network: interactive topology map, live device status over WebSocket, device details, and Prometheus metrics for Grafana.

## Container image

Production image is built from a **Docker Hardened Image**:

- Base: `dhi.io/node:24-alpine` (runtime), built with `dhi.io/node:24-alpine-dev`
- Runs as non-root `node` (uid 1000), no shell in the final image
- `docker scout`: **0 critical / 0 high** vulnerabilities

> First pull may ask you to authenticate once: `docker login dhi.io` (any Docker ID works; the image has a public entitlement).

## Prerequisites

- Docker with Compose v2 (`docker compose version`)
- A Tailscale API key + tailnet name (optional — without them the app runs in **demo mode** with sample data)

Get a key: [Tailscale Admin Console](https://login.tailscale.com/admin) → **Settings → Keys** → Generate API key with `devices:read` (add `devices:write`, `network:read` if you want write operations). Your tailnet name is the `{tailnet}` in `https://login.tailscale.com/admin/machines/{tailnet}` (or the suffix in `device.{tailnet}.ts.net`).

## Start the container

### Option A — Compose (recommended)

```bash
cp .env.example .env   # fill in TAILSCALE_API_KEY / TAILSCALE_TAILNET
./docker-start.sh      # builds, picks a free host port (5000+), and starts
```

The start script checks whether port 5000 is occupied and increments until it finds a free one, then prints the actual URL (e.g. `http://localhost:5001`). Override the starting port with `HOST_PORT=6000 ./docker-start.sh`. The container itself always listens on `PORT` (default 5000); only the host-side mapping moves.

Open the printed URL (default <http://localhost:5000>).

| Variable | Required | Default | What it does |
|---|---|---|---|
| `TAILSCALE_API_KEY` | No (demo mode without it) | — | Tailscale API key (wins if OAuth is also set) |
| `TAILSCALE_TAILNET` | No (demo mode without it) | — | Your tailnet name (OAuth can omit it — `-` is used) |
| `TAILSCALE_OAUTH_CLIENT_ID` | No | — | Tailscale OAuth client ID (alternative to an API key) |
| `TAILSCALE_OAUTH_CLIENT_SECRET` | No | — | Tailscale OAuth client secret (`tskey-client-…`) |
| `TAILSCALE_OAUTH_FILE` | No | `oauth_read_only.env` if present | Credentials file: `KEY=VALUE` lines or the `Client_ID`/`Client_Secret` label format |
| `PORT` | No | `5000` | Port the server listens on inside the container |
| `DATABASE_URL` | No | in-memory | Postgres URL (unused by default; storage is in-memory) |
| `ALLOWED_ORIGINS` | No | same-origin | Comma-separated CORS origins |
| `NODE_ENV` | No | `production` | Set by Compose/Dockerfile |

### Using an OAuth client instead of an API key

An OAuth client (admin console → **Trust credentials** → **OAuth**) is a long-lived `Client_ID` + `Client_Secret` pair with scoped permissions; the server exchanges them for short-lived access tokens at `/api/v2/oauth/token` (cached ~1h, refreshed automatically, re-exchanged once on a 401). A read-only client (`all:read`, like the example below) covers the entire dashboard.

```bash
# Option 1 — env vars
TAILSCALE_OAUTH_CLIENT_ID=… TAILSCALE_OAUTH_CLIENT_SECRET=… npm run dev

# Option 2 — credentials file (either format works)
cat > oauth_read_only.env <<'EOF'
Client_ID
your-oauth-client-id

Client_Secret
tskey-client-…
EOF
npm run dev   # picked up automatically when no API key is configured
```

`*.env` files are git-ignored so a real secret can never be committed; `.env.example` documents the format. If both an API key and OAuth credentials are configured, the API key is used.

### Option B — Plain `docker run`

```bash
docker build -t tailscale-visualizer .
docker run -d --name tailscale-viz -p 5000:5000 \
  -e TAILSCALE_API_KEY=your_key \
  -e TAILSCALE_TAILNET=your_tailnet \
  tailscale-visualizer
```

Without credentials it still works (demo data):

```bash
docker run -d --name tailscale-viz -p 5000:5000 tailscale-visualizer
```

### Check it's healthy

```bash
curl http://localhost:5000/api/network/stats   # JSON stats, 200 = up
curl http://localhost:5000/metrics              # Prometheus metrics
docker inspect --format='{{.State.Health.Status}}' tailscale-viz  # healthy
docker logs tailscale-viz | tail
```

### Stop / update

```bash
docker compose down            # or: docker stop tailscale-viz && docker rm tailscale-viz
docker compose up --build -d   # rebuild after pulling new code
```

> Note: `docker-start.sh` and `docker-compose.grafana.yml` in this repo still reference the old `6000:3000` port mapping and are **not** the supported path — use `docker-compose.yml` (5000:5000) above. The Grafana stack is optional/legacy; the app's own `/metrics` endpoint is what you scrape (see below).

## Using the dashboard

Open <http://localhost:5000>:

### Entering credentials in the browser

Click the **gear icon** in the header to open the Tailscale connection dialog — no need to edit `.env` or restart the container:

- **Credential type** — switch between **API key** and **OAuth client** (client ID + secret; the server exchanges it for short-lived tokens and verifies them live before storing).
- **API key** field masks every character (`••••`) like a password. Tick **“Make secret visible”** to reveal it while typing.
- **Tailnet name** is a plain text field (pre-filled with the current value when known; optional for OAuth — blank means the token’s tailnet).
- **Save & connect** verifies the credentials against the live Tailscale API first — a typo returns an error and nothing is stored — then refreshes the dashboard.
- **Forget** removes the browser-entered credentials and reverts to environment variables (or demo mode).
- The status badge shows where credentials come from and which type (“Configured in browser · OAuth ••••last4”, “Configured via environment”, or demo mode). The full secret is never sent back to the browser.

Browser-entered credentials live in server memory only — a container restart clears them (use `.env`/Compose environment for persistence).

### Views

- **Network Topology** tab — interactive constrained topology canvas (`@maxgraph/core`) supporting smooth curved and orthogonal (90°) edge routing, crossing gap indicators, ACL rule color/legend filtering, `.drawio` XML export/import, manual node dragging with persistent anchors, zoom/pan, and device click-through.
- **Tag Topology** tab — policy-centric view collapsing devices into their assigned and policy-defined tags, with shared protocol color parity and member device inspection on click.
- **Device Chart** tab — per-tag and per-type device breakdowns (live, follows search/filters), plus a compact device list; click a row for details.
- **Header** — live connection dot (green = WebSocket connected), tailnet name (coordinator hostname, device domain, or configured tailnet — never the demo fallback with real data), device search (name/hostname/IP), **policy shield button (opens the analyzer)**, refresh button (re-pulls from the Tailscale API), **settings (gear) button for entering Tailscale API key or OAuth client credentials in the browser**, dark/light toggle, notifications bell (static count).
- **Sidebar** — device-type and tag filters, device visibility toggles, and live recent-activity feed (seeded from current devices, appended on every WebSocket device update).
- **Device modal** — click any device: hostname, IP, OS, tags, and last seen.
- **Policy panel** (shield icon) — analyzes the live HuJSON policy with the sibling `tailscale_access_controls` engine: findings by severity, tag reachability, every comment with line numbers, the quarantine guard checked against the live device inventory, and a comment-preserving editor with local analyze / Tailscale validate / optional apply.

## Historical planning & verification artifacts

Historical design specifications, graph-drawing and OAuth research notes, phase reports, verification snapshots, and screenshots are archived under [`PlanningArtifacts/`](PlanningArtifacts/README.md). They are excluded from production Docker builds via `.dockerignore`.

## Policy analysis

The visualizer embeds the Python policy analyzer from
`tailscale_access_controls/tailscale-policy` instead of reimplementing its
grammar and 59 rules in TypeScript. The analyzer is the single source of truth;
`server/policy-engine.ts` adapts it to the web server.

- **Live policy is fetched as raw HuJSON** (`Accept: application/hujson`), not
  normalized JSON, so comments survive and findings point at real line numbers.
  The same parsed value expands ACL/grants into topology edges.
- **Local mode (default)** — the server spawns
  `python3 scripts/bridge.py` and speaks JSON over stdio. It looks for the
  analyzer at `TAILSCALE_POLICY_ROOT`, `./policy-engine`, or the sibling
  `../tailscale_access_controls/tailscale-policy`. Override the interpreter with
  `TAILSCALE_POLICY_PYTHON`.
- **HTTP sidecar mode** — set `POLICY_ENGINE_URL` (e.g.
  `http://policy-engine:8787`) and run the stdlib service
  (`scripts/policy_service.py`). This is how the Python-free DHI web image gets
  analysis:

  ```bash
  POLICY_ENGINE_URL=http://policy-engine:8787 \
    docker compose --profile policy up --build
  ```

  `./docker-start.sh` enables this profile automatically when the sibling
  analyzer checkout is present, and the dev Compose file always starts the
  sidecar.

  The sidecar build uses the sibling analyzer checkout as its context
  (`../tailscale_access_controls`), so the web image stays Python-free and the
  engine image contains no Node. Formatting stays local-only because it needs
  `hujsonfmt`.
- **Quarantine** — the guard runs with the live device inventory on every policy
  refresh, so tag-exclusivity violations appear in the panel and in metrics.
- **Writes are off by default.** Validation and local analysis are read-only.
  Applying requires `ALLOW_POLICY_WRITE=true`, an explicit confirmation, and
  sends `If-Match` with the fetched ETag so a concurrent edit returns `412`
  instead of overwriting it.

If Python (or the sidecar) is unavailable, the dashboard still renders the
policy and ACL edges; the panel reports that analysis is unavailable rather
than silently pretending the policy is clean.

The policy file contains user, group, tag, and host identifiers. Treat the
dashboard as an admin surface: it is not a public status page, and the policy
endpoints return the raw file to any client that can reach the server. Keep the
policy-engine sidecar on the internal Compose network too: it has no
authentication and accepts policy text from any caller that can reach it.

### Policy API

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/policy` | Raw policy, analysis, comments, quarantine, engine status, ETag, write flag |
| `POST` | `/api/policy/check` | Analyze the live policy or a draft (`{text}`); never writes |
| `POST` | `/api/policy/format` | Reformat HuJSON via `hujsonfmt`, preserving comments |
| `POST` | `/api/policy/validate` | Validate + run policy tests through Tailscale (no change) |
| `POST` | `/api/policy/apply` | Replace the live policy (requires `ALLOW_POLICY_WRITE=true` and `confirm:true`) |

```bash
curl http://localhost:5000/api/policy | python3 -m json.tool | head -40
curl -X POST http://localhost:5000/api/policy/check \
  -H 'Content-Type: application/json' \
  -d '{"text":"{\"tagOwners\":{\"tag:a\":[\"autogroup:admin\"]},\"grants\":[{\"src\":[\"tag:a\"],\"dst\":[\"tag:a\"],\"ip\":[\"*\"]}]}"}'
```

## API reference

Base URL `http://localhost:5000`. All responses are JSON unless noted.

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/network/topology` | `{ devices, connections, stats }` |
| `GET` | `/api/devices` | List all devices |
| `GET` | `/api/devices/:id` | One device (`400` bad id, `404` unknown) |
| `POST` | `/api/devices` | Create device (body validated with Zod; `400` + `details` on error) |
| `PATCH` | `/api/devices/:id` | Partial update, e.g. `{"status":"unstable"}` |
| `DELETE` | `/api/devices/:id` | Delete device (`204`, cascades its connections) |
| `GET` | `/api/network/stats` | `{ totalDevices, onlineDevices, offlineDevices, unstableDevices, … }` — also the health probe |
| `POST` | `/api/network/simulate` | Randomly flips one device's status (demo mode only; `404` when empty) |
| `POST` | `/api/network/refresh` | Re-sync from Tailscale API (falls back to `tailscale-devices.json`, then sample data) |
| `GET` | `/api/debug/tailscale` | `not_configured` / `success` (device count + `credentialType`) / `error` (`permission_denied`, `unauthorized`) — safe to expose, never returns the key |
| `POST` | `/api/devices/import` | Bulk import from a Tailscale export payload (replaces all devices) |
| `PUT` | `/api/config/tailscale` | Save browser-entered credentials — `{type:"apiKey", apiKey, tailnet}` or `{type:"oauth", clientId, clientSecret, tailnet?}` (verified live first; `400` invalid, `502` unverifiable). Never echoes the secret |
| `DELETE` | `/api/config/tailscale` | Forget browser credentials, revert to env/demo |
| `GET` | `/api/config/tailscale` | Credential status (`configured`, `source`, `credentialType`, `tailnet`, `keyLast4`) — no secret |
| `GET` | `/metrics` | Prometheus text format (`text/plain`) |

Examples:

```bash
# topology + stats
curl http://localhost:5000/api/network/topology | head -c 300; echo
curl http://localhost:5000/api/network/stats

# create → update → delete
curl -X POST http://localhost:5000/api/devices -H 'Content-Type: application/json' -d \
  '{"name":"demo-1","hostname":"demo-1.ts.net","tailscaleId":"demo-1","ipAddress":"100.64.0.50","deviceType":"server","os":"Linux","status":"connected","tags":[],"isCoordinator":false}'
curl -X PATCH http://localhost:5000/api/devices/1 -H 'Content-Type: application/json' -d '{"status":"unstable"}'
curl -X DELETE http://localhost:5000/api/devices/8 -w 'HTTP:%{http_code}\n'

# bulk import from a Tailscale status export (replaces everything)
curl -X POST http://localhost:5000/api/devices/import -H 'Content-Type: application/json' -d @tailscale-export.json
```

### Real-time updates (`/ws`)

Connect to `ws://localhost:5000/ws` (or `wss://` behind TLS). The server sends `{ type, data }`:

- `initial_topology` on connect (full `{ devices, connections, stats }`)
- `device_status`, `device_connected`, `device_disconnected`, `stats_updated`
- `policy_updated` after a policy refresh or apply (full policy state)

### Prometheus + Grafana

Scrape `http://<host>:5000/metrics`. Series exported:

- `tailscale_total_devices`, `tailscale_online_devices`, `tailscale_offline_devices`, `tailscale_unstable_devices`
- `tailscale_devices_by_status{status="connected|disconnected|unstable"}`
- `tailscale_device_info{name,hostname,type,os,status}` (value `1` per device; label values are Prometheus-escaped)
- `tailscale_policy_loaded`, `tailscale_policy_engine_available`
- `tailscale_policy_findings{severity="error|warn|info"}`
- `tailscale_policy_quarantine_violations`

Minimal `prometheus.yml` job:

```yaml
scrape_configs:
  - job_name: tailscale
    static_configs:
      - targets: ['tailscale-viz:5000']
```

## Local development (no Docker)

```bash
npm install
cp .env.example .env   # fill in credentials for live data, or skip for demo mode
npm run dev            # NODE_ENV=development tsx server/index.ts → http://localhost:5000
                       # (OAuth alternative: drop oauth_read_only.env in the repo root)
npm run check          # tsc --noEmit (also runs as part of build)
npm run build && npm start
```

Stack: React 19 + Vite 8 + Tailwind 4 frontend; Express 5 + `ws` backend; in-memory storage (`server/storage.ts`); shared Zod/Drizzle schema (`shared/schema.ts`); rate-limited (`/api/`, 300 req/15 min), `helmet` headers, CORS via `ALLOWED_ORIGINS`.

## Secrets policy — nothing secret is ever committed or shipped

- **Git**: real credentials live only in `.env` (or an `*.env` credentials file such as `oauth_read_only.env`), which is git-ignored (along with `*.pem`, `*.key`, `secrets/`). Only `*.example` placeholder files are tracked. Run `npm run setup:hooks` once per clone to block secret-bearing commits locally (pre-commit hook → `npm run check:secrets`, which fails on anything resembling a real key/token), and CI (`.github/workflows/secret-scan.yml`) enforces the same check on every push/PR.
- **Browser-entered keys**: the settings dialog stores the API key or OAuth client secret in server memory only, never writes it to disk, never logs it, and the status API exposes at most its last 4 characters.
- **Docker image**: `.dockerignore` excludes all `.env*` files, the `Dockerfile` sets no secret `ARG`/`ENV`, and the final image contains only `dist/`, `node_modules/`, and `package.json` (verified — no `.env` in `/app`, no secrets in image config).

## Troubleshooting

- **Empty dashboard / demo data**: normal without any credential (`TAILSCALE_API_KEY`, OAuth env vars/`TAILSCALE_OAUTH_FILE`, or browser-entered). Check `GET /api/debug/tailscale` — `permission_denied` means the credential lacks `devices:read` (a read-only OAuth client has it); `unauthorized` means bad key/secret/tailnet.
- **Container unhealthy**: the probe hits `/api/network/stats` inside the container. Check `docker logs`, and confirm nothing else occupies host port 5000.
- **`dhi.io` pull fails**: run `docker login dhi.io` once, then retry the build.
- **WebSocket shows disconnected**: the UI connects to `/ws` on the same host — serve the frontend from the container (don't open `dist/public` files directly) and check for proxies stripping Upgrade headers.
