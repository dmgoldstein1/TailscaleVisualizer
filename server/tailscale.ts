import { randomBytes } from "node:crypto";
import type { InsertDevice, NetworkStats } from "@shared/schema";
import type { AclPolicyFile } from "./acl";
import {
  getEffectiveTailscaleConfig,
  getTailscaleConfigStatus,
} from "./runtime-config";
import { getTailscaleApiBaseUrl } from "./tailscale-base-url";
import { OAuthTokenSource } from "./oauth";

/**
 * How a {@link TailscaleClient} authenticates. An API key is sent
 * verbatim as the bearer token; an OAuth client must first exchange its
 * client credentials for a short-lived access token (see ./oauth.ts).
 */
export type TailscaleAuth =
  | { type: "apiKey"; apiKey: string }
  | { type: "oauth"; clientId: string; clientSecret: string };

/**
 * Error raised for unsuccessful Tailscale API responses. Carries the
 * HTTP status plus the server's `Retry-After` hint (in milliseconds)
 * when one was provided, so callers can honor it instead of guessing.
 */
export class TailscaleApiError extends Error {
  readonly status: number | null;
  readonly retryAfterMs: number | null;

  constructor(message: string, status: number | null = null, retryAfterMs: number | null = null) {
    super(message);
    this.name = "TailscaleApiError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * Equal-jitter exponential backoff delay for API polling.
 *
 * Half deterministic exponential growth (`baseMs * 2 ** (failures - 1)`,
 * capped), half uniform random spread over the same range, so hammering
 * clients don't retry in lockstep. A server-provided `Retry-After` always
 * wins (we wait *at least* that long) since it reflects the server's
 * actual load shedding.
 */
export function computePollDelayMs(
  failures: number,
  retryAfterMs: number | null,
  baseMs = 500,
  capMs = 60_000,
): number {
  const growth = Math.min(capMs, baseMs * 2 ** Math.max(0, failures - 1));
  const unitRandom = randomBytes(4).readUInt32BE(0) / 0x100000000;
  const jittered = growth / 2 + unitRandom * (growth / 2);
  return retryAfterMs == null ? jittered : Math.max(jittered, retryAfterMs);
}

/**
 * Parse a `Retry-After` header value into milliseconds. Accepts both
 * forms from RFC 9110: delay seconds ("120") and an HTTP date
 * ("Fri, 31 Dec 1999 23:59:59 GMT"). Returns null when the value is
 * missing or unparseable.
 */
export function parseRetryAfterMs(value: string | null | undefined): number | null {
  if (value == null) return null;
  const text = value.trim();
  if (!text) return null;
  const asSeconds = Number(text);
  if (Number.isFinite(asSeconds)) {
    return asSeconds < 0 ? null : asSeconds * 1000;
  }
  const asDate = Date.parse(text);
  if (!Number.isNaN(asDate)) {
    return Math.max(0, asDate - Date.now());
  }
  return null;
}

export interface TailscaleDevice {
  id: string;
  name: string;
  hostname: string;
  clientVersion: string;
  os: string;
  addresses?: string[];
  machineKey: string;
  nodeKey: string;
  created: string;
  // NOTE: the real API has no `online` field. Presence is signalled by
  // `connectedToControl` (Oct 2025+), and `lastSeen` is only included
  // when `connectedToControl` is false. `online` is kept optional for
  // older/alternate payload shapes (e.g. `tailscale status` peers).
  lastSeen?: string | null;
  online?: boolean;
  connectedToControl?: boolean;
  isExternal: boolean;
  updateAvailable: boolean;
  tags?: string[];
  expires: string;
  keyExpiryDisabled: boolean;
  authorized: boolean;
  user: string;
  tailnetLockKey: string;
  tailnetLockError: string;
  enabledServices: string[];
  advertiseExitNode: boolean;
  advertiseRoutes: string[];
  blocksIncomingConnections: boolean;
}

export type DevicePresence = "connected" | "disconnected" | "unstable";

const CONNECTED_RECENCY_MINUTES = 5;
const UNSTABLE_RECENCY_MINUTES = 30;

function statusFromLastSeen(lastSeen?: string | null): DevicePresence {
  if (!lastSeen) return "disconnected";
  const seenAt = new Date(lastSeen).getTime();
  if (Number.isNaN(seenAt)) return "disconnected";
  const minutesSinceSeen = (Date.now() - seenAt) / (1000 * 60);
  if (minutesSinceSeen <= CONNECTED_RECENCY_MINUTES) return "connected";
  if (minutesSinceSeen <= UNSTABLE_RECENCY_MINUTES) return "unstable";
  return "disconnected";
}

/**
 * Derive presence from whatever shape the data arrives in.
 * Prefer the explicit control-plane flag; fall back to an explicit
 * `online` boolean; otherwise use `lastSeen` recency. Missing or
 * unparseable timestamps count as disconnected, never silently online.
 */
export function getTailscaleDeviceStatus(device: {
  connectedToControl?: boolean;
  online?: boolean;
  lastSeen?: string | null;
}): DevicePresence {
  if (device.connectedToControl === true) return "connected";
  // Shapes with an explicit online flag but no timestamp
  // (e.g. `tailscale status --json` peers): trust the flag.
  if (device.online === true && !device.lastSeen) return "connected";
  if (device.online === false) return "disconnected";
  return statusFromLastSeen(device.lastSeen);
}

export interface TailscaleApiResponse {
  devices: TailscaleDevice[];
}

export class TailscaleClient {
  private readonly auth: TailscaleAuth;
  private readonly tokenSource: OAuthTokenSource | null;
  private tailnet: string;
  // Overridable for local development against the Tailscale API emulator
  // (e.g. TAILSCALE_API_BASE_URL=http://tailscale-snapshot-emulator:8080/api/v2).
  // Defaults to the live Tailscale API. See ./tailscale-base-url.ts.
  private baseUrl = getTailscaleApiBaseUrl();

  constructor(auth: TailscaleAuth, tailnet: string) {
    this.auth = auth;
    this.tailnet = tailnet;
    this.tokenSource =
      auth.type === "oauth"
        ? new OAuthTokenSource({
            clientId: auth.clientId,
            clientSecret: auth.clientSecret,
          })
        : null;
  }

  /** Resolve the bearer token for this request (exchanges OAuth client credentials on demand). */
  private async authorizationHeader(): Promise<string> {
    if (this.auth.type === "apiKey") {
      return `Bearer ${this.auth.apiKey}`;
    }
    const source = this.tokenSource;
    if (!source) {
      throw new Error("OAuth token source not initialized");
    }
    return `Bearer ${await source.getAccessToken()}`;
  }

  private async request(
    endpoint: string,
    options: RequestInit = {},
    retriedAuth = false,
  ): Promise<globalThis.Response> {
    const url = `${this.baseUrl}${endpoint}`;

    // Timeout guard — Tailscale API should respond quickly; don't hang event loop
    const controller = new AbortController();
    const timeout = setTimeout(() => {
      controller.abort();
    }, 10_000);

    let response: globalThis.Response;
    try {
      response = await fetch(url, {
        ...options,
        signal: controller.signal,
        headers: {
          Authorization: await this.authorizationHeader(),
          "Content-Type": "application/json",
          ...options.headers,
        },
      });
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        throw new Error("Tailscale API request timed out");
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }

    // A cached OAuth access token can die early (revocation, clock skew).
    // Re-exchange once and retry before treating it as a real failure.
    if (
      response.status === 401 &&
      this.auth.type === "oauth" &&
      !retriedAuth
    ) {
      this.tokenSource?.invalidate();
      return this.request(endpoint, options, true);
    }

    if (!response.ok) {
      // Get detailed error information
      let errorDetails = '';
      try {
        const errorBody = await response.text();
        errorDetails = errorBody;
        console.error(`Error Response Body: ${errorBody}`);
      } catch (e) {
        console.error('Could not read error response body');
      }

      throw new TailscaleApiError(
        `Tailscale API error: ${response.status} ${response.statusText}${errorDetails ? ` - ${errorDetails}` : ''}`,
        response.status,
        parseRetryAfterMs(response.headers.get("retry-after")),
      );
    }

    // NOTE: responses are intentionally never cached — every poll reads
    // live presence straight from the API.
    return response;
  }

  private async makeRequest<T>(
    endpoint: string,
    options: RequestInit = {},
    retriedAuth = false,
  ): Promise<T> {
    const response = await this.request(endpoint, options, retriedAuth);
    return (await response.json()) as T;
  }

  async getDevices(): Promise<TailscaleDevice[]> {
    try {
      const response = await this.makeRequest<TailscaleApiResponse>(
        `/tailnet/${encodeURIComponent(this.tailnet)}/devices`,
      );
      return response.devices;
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      // Try alternative endpoint formats
      if (message.includes('403')) {
        // Try without .ts.net suffix
        const simpleTailnet = this.tailnet.replace('.ts.net', '');

        try {
          const response = await this.makeRequest<TailscaleApiResponse>(
            `/tailnet/${encodeURIComponent(simpleTailnet)}/devices`,
          );
          return response.devices;
        } catch {
          // Fall through to original error
        }
      }

      throw error;
    }
  }

  async getDevice(deviceId: string): Promise<TailscaleDevice> {
    return this.makeRequest<TailscaleDevice>(`/device/${deviceId}`);
  }

  /**
   * Fetch the tailnet policy file (ACLs + grants) as JSON. The caller
   * expands it into permitted device pairs; HTTP/API errors propagate
   * as TailscaleApiError so callers can honor Retry-After.
   */
  async getAclPolicy(): Promise<AclPolicyFile> {
    return this.makeRequest<AclPolicyFile>(
      `/tailnet/${encodeURIComponent(this.tailnet)}/acl`,
      { headers: { Accept: "application/json" } },
    );
  }

  /**
   * Fetch the policy file as raw HuJSON, preserving comments and formatting.
   * The policy analyzer needs the exact source text; requesting JSON would
   * throw that provenance away. The ETag supports optimistic-concurrency
   * writes via `If-Match`.
   */
  async getAclPolicyRaw(): Promise<{ text: string; etag: string | null }> {
    const response = await this.request(
      `/tailnet/${encodeURIComponent(this.tailnet)}/acl`,
      { headers: { Accept: "application/hujson" } },
    );
    return {
      text: await response.text(),
      etag: response.headers.get("etag"),
    };
  }

  /**
   * Ask Tailscale to validate and test a hypothetical policy. This never
   * changes the live policy. The API returns 200 with an empty body on
   * success, and 200 with a `{message, data}` body on a policy/test failure.
   */
  async validateAclPolicy(
    huJson: string,
  ): Promise<{ ok: boolean; message: string; details?: unknown }> {
    const response = await this.request(
      `/tailnet/${encodeURIComponent(this.tailnet)}/acl/validate`,
      {
        method: "POST",
        headers: { "Content-Type": "application/hujson" },
        body: huJson,
      },
    );
    const body = await response.text();
    if (!body.trim() || body.trim() === "{}") {
      return { ok: true, message: "Tailscale validation passed." };
    }
    try {
      const parsed = JSON.parse(body) as {
        message?: unknown;
        data?: unknown;
      };
      if (typeof parsed.message === "string" && parsed.message.trim()) {
        return {
          ok: false,
          message: parsed.message,
          details: parsed.data,
        };
      }
      return { ok: true, message: "Tailscale validation passed.", details: parsed };
    } catch {
      return { ok: false, message: body.trim().slice(0, 2000) };
    }
  }

  /**
   * Replace the live policy. HuJSON is sent verbatim so comments survive.
   * When an ETag is supplied it is sent as `If-Match`, turning a concurrent
   * edit into a 412 instead of silently overwriting someone else's change.
   */
  async setAclPolicyHuJson(
    huJson: string,
    etag?: string | null,
  ): Promise<{ etag: string | null }> {
    const headers: Record<string, string> = {
      "Content-Type": "application/hujson",
    };
    if (etag) headers["If-Match"] = etag;
    const response = await this.request(
      `/tailnet/${encodeURIComponent(this.tailnet)}/acl`,
      { method: "POST", headers, body: huJson },
    );
    return { etag: response.headers.get("etag") };
  }

  async updateDevice(
    deviceId: string,
    updates: Partial<TailscaleDevice>,
  ): Promise<TailscaleDevice> {
    return this.makeRequest<TailscaleDevice>(`/device/${deviceId}`, {
      method: "PATCH",
      body: JSON.stringify(updates),
    });
  }

  async authorizeDevice(deviceId: string): Promise<void> {
    await this.makeRequest(`/device/${deviceId}/authorized`, {
      method: "POST",
      body: JSON.stringify({ authorized: true }),
    });
  }

  async deauthorizeDevice(deviceId: string): Promise<void> {
    await this.makeRequest(`/device/${deviceId}/authorized`, {
      method: "POST",
      body: JSON.stringify({ authorized: false }),
    });
  }

  async deleteDevice(deviceId: string): Promise<void> {
    await this.makeRequest(`/device/${deviceId}`, {
      method: "DELETE",
    });
  }

  // Convert Tailscale device to our internal format
  convertToInternalDevice(tailscaleDevice: TailscaleDevice): InsertDevice {
    const deviceType = this.getDeviceType(tailscaleDevice.os);
    const status = getTailscaleDeviceStatus(tailscaleDevice);

    return {
      name: tailscaleDevice.name,
      hostname: tailscaleDevice.hostname,
      tailscaleId: tailscaleDevice.id,
      ipAddress: tailscaleDevice.addresses?.[0] ?? "Unknown",
      deviceType,
      os: tailscaleDevice.os,
      status,
      tags: tailscaleDevice.tags ?? [],
      isCoordinator: false, // No coordinator designation needed with full access
    };
  }

  private getDeviceType(os: string): string {
    const osLower = os.toLowerCase();
    if (osLower.includes("ios") || osLower.includes("android")) {
      return "mobile";
    }
    if (
      osLower.includes("linux") ||
      osLower.includes("ubuntu") ||
      osLower.includes("debian")
    ) {
      return "server";
    }
    return "desktop";
  }

  // Generate network statistics from devices
  generateNetworkStats(devices: TailscaleDevice[]): NetworkStats {
    const totalDevices = devices.length;
    let onlineDevices = 0;
    let unstableDevices = 0;
    for (const device of devices) {
      const status = getTailscaleDeviceStatus(device);
      if (status === "connected") onlineDevices++;
      else if (status === "unstable") unstableDevices++;
    }
    const offlineDevices = totalDevices - onlineDevices - unstableDevices;

    return {
      id: 1,
      totalDevices,
      onlineDevices,
      offlineDevices,
      unstableDevices,
      lastUpdated: new Date(),
    };
  }
}

// Create singleton instance
let tailscaleClient: TailscaleClient | null = null;

export function getTailscaleClient(): TailscaleClient | null {
  if (!tailscaleClient) {
    const effective = getEffectiveTailscaleConfig();

    if (!effective) {
      return null;
    }

    const auth: TailscaleAuth =
      effective.type === "oauth"
        ? {
            type: "oauth",
            clientId: effective.clientId,
            clientSecret: effective.clientSecret,
          }
        : { type: "apiKey", apiKey: effective.apiKey };

    tailscaleClient = new TailscaleClient(auth, effective.tailnet);
  }

  return tailscaleClient;
}

/** Drop the cached client so the next call picks up new credentials. */
export function resetTailscaleClient(): void {
  tailscaleClient = null;
}

export function isTailscaleConfigured(): boolean {
  return getEffectiveTailscaleConfig() !== null;
}

export { getTailscaleConfigStatus };