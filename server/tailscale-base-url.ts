/**
 * Single source of truth for which Tailscale API to talk to.
 *
 * Defaults to the live API. Setting TAILSCALE_API_BASE_URL points the
 * server at the local snapshot emulator instead, e.g.
 * http://tailscale-snapshot-emulator:8080/api/v2 (inside Docker) which is
 * published to the host as http://localhost:8080/api/v2.
 *
 * Kept in its own module (no imports) so server/runtime-config.ts,
 * server/tailscale.ts and server/oauth.ts can all share it without
 * import cycles.
 */

export const LIVE_TAILSCALE_API_BASE_URL = "https://api.tailscale.com/api/v2";

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end--;
  }
  return value.slice(0, end);
}

function normalizeBaseUrl(raw: string | undefined | null): string {
  const trimmed = raw ? trimTrailingSlashes(raw.trim()) : "";
  if (!trimmed) return LIVE_TAILSCALE_API_BASE_URL;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return trimmed;
    }
  } catch {
    // Invalid URL falls back to default live Tailscale API base URL.
  }
  return LIVE_TAILSCALE_API_BASE_URL;
}

/** Effective base URL the server uses for Tailscale API calls. */
export function getTailscaleApiBaseUrl(): string {
  return normalizeBaseUrl(process.env.TAILSCALE_API_BASE_URL);
}

/** True when the effective base URL is anything other than the live API. */
export function isTailscaleEmulatorUrl(url?: string): boolean {
  return normalizeBaseUrl(url ?? process.env.TAILSCALE_API_BASE_URL) !==
    LIVE_TAILSCALE_API_BASE_URL;
}

/**
 * Host (plus port) to show in the UI. Inside Docker the emulator is
 * reached via its service name (e.g. tailscale-snapshot-emulator:8080),
 * but from the browser it is the host-published localhost:8080 — which is
 * what the user actually needs to see.
 */
export function getTailscaleApiDisplayHost(
  url?: string,
): string | null {
  const base = normalizeBaseUrl(url ?? process.env.TAILSCALE_API_BASE_URL);
  try {
    const parsed = new URL(base);
    const dockerInternal = new Set([
      "tailscale-snapshot-emulator",
      "emulator",
      "host.docker.internal",
      "host.containers.internal",
    ]);
    const host = dockerInternal.has(parsed.hostname.toLowerCase())
      ? "localhost"
      : parsed.hostname;
    return parsed.port ? `${host}:${parsed.port}` : host;
  } catch {
    return null;
  }
}
