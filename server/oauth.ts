/**
 * Tailscale OAuth client-credentials support.
 *
 * An OAuth client (admin console → Trust credentials → OAuth) is a
 * long-lived `Client_ID` + `Client_Secret` pair (secret looks like
 * `tskey-client-…`). Neither is a usable API bearer token on its own:
 * they must be exchanged at the token endpoint for a short-lived
 * access token, which is then sent as `Authorization: Bearer …`.
 *
 *   POST https://api.tailscale.com/api/v2/oauth/token
 *   client_id=…&client_secret=…   (form-encoded)
 *   -> { access_token, token_type, expires_in, scope }
 *
 * Access tokens expire after one hour, so {@link OAuthTokenSource}
 * caches the token, refreshes it shortly before expiry, deduplicates
 * concurrent exchanges, and can be force-invalidated (e.g. after a 401
 * from a revoked token) so the next request re-exchanges.
 *
 * Credentials files come in two shapes (both parsed here):
 *  1. The label/value format used by `oauth_read_only.env`:
 *
 *       Client_ID
 *       kYEz7Y2xua11CNTRL
 *
 *       Client_Secret
 *       tskey-client-…
 *
 *  2. Standard `KEY=VALUE` lines (`TAILSCALE_OAUTH_CLIENT_ID=…` etc.).
 */

import * as fs from "node:fs";
import { getTailscaleApiBaseUrl } from "./tailscale-base-url";

export interface OAuthClientCredentials {
  clientId: string;
  clientSecret: string;
}

const TOKEN_ENDPOINT = `${getTailscaleApiBaseUrl()}/oauth/token`;
const TOKEN_TIMEOUT_MS = 10_000;
// Refresh this long before the server-reported expiry so an in-flight
// request never races a token that just died.
const EXPIRY_SAFETY_MARGIN_MS = 60_000;

function assignField(
  normalizedKey: string,
  value: string,
  target: { clientId: string | null; clientSecret: string | null },
): void {
  if (normalizedKey.includes("clientsecret")) {
    target.clientSecret = value;
  } else if (normalizedKey.includes("clientid")) {
    target.clientId = value;
  }
}

/**
 * Parse OAuth client credentials out of a credentials file. Returns
 * null when no complete pair is present — a partial or foreign file
 * must never half-configure the app.
 */
export function parseOAuthCredentialsFile(
  content: string,
): OAuthClientCredentials | null {
  const found: { clientId: string | null; clientSecret: string | null } = {
    clientId: null,
    clientSecret: null,
  };
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw || raw.startsWith("#") || raw.startsWith(";")) continue;

    // Shape 2: KEY=VALUE (standard env-file line).
    const eq = raw.indexOf("=");
    if (eq > 0) {
      const key = raw
        .slice(0, eq)
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]/g, "");
      const value = raw
        .slice(eq + 1)
        .trim()
        .replace(/^["']|["']$/g, "");
      if (value) assignField(key, value, found);
      continue;
    }

    // Shape 1: a bare label line whose value is the next non-empty line.
    const label = raw.toLowerCase().replace(/[^a-z0-9]/g, "");
    const nextLine = i + 1 < lines.length ? lines[i + 1] : undefined;
    const value =
      nextLine === undefined
        ? ""
        : nextLine.trim().replace(/^["']|["']$/g, "");
    if (value && !value.startsWith("#") && !value.startsWith(";")) {
      assignField(label, value, found);
      i++; // consume the value line
    }
  }

  if (
    found.clientId &&
    found.clientId.length >= 4 &&
    found.clientSecret &&
    found.clientSecret.length >= 10
  ) {
    return { clientId: found.clientId, clientSecret: found.clientSecret };
  }
  return null;
}

/** Read + parse a credentials file; any I/O or format problem yields null. */
export function loadOAuthCredentialsFromFile(
  filePath: string,
): OAuthClientCredentials | null {
  try {
    return parseOAuthCredentialsFile(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Caching OAuth token holder for one client-credentials pair.
 *
 * Concurrent callers share a single in-flight exchange; the cached
 * token is reused until `expires_in` minus a safety margin, so the
 * app's multi-second polling loop costs one token request per hour.
 */
export class OAuthTokenSource {
  private accessToken: string | null = null;
  private expiresAtMs = 0;
  private inflight: Promise<string> | null = null;

  constructor(private readonly credentials: OAuthClientCredentials) {}

  /**
   * Return a valid access token, exchanging client credentials when
   * the cache is empty or within the expiry safety margin.
   */
  async getAccessToken(): Promise<string> {
    if (
      this.accessToken &&
      Date.now() + EXPIRY_SAFETY_MARGIN_MS < this.expiresAtMs
    ) {
      return this.accessToken;
    }
    if (!this.inflight) {
      this.inflight = this.fetchToken().finally(() => {
        this.inflight = null;
      });
    }
    return this.inflight;
  }

  /** Drop the cached token (e.g. after a 401) so the next call re-exchanges. */
  invalidate(): void {
    this.accessToken = null;
    this.expiresAtMs = 0;
  }

  private async fetchToken(): Promise<string> {
    const controller = new AbortController();
    const timeout = setTimeout(() => {
      controller.abort();
    }, TOKEN_TIMEOUT_MS);
    try {
      const response = await fetch(TOKEN_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: this.credentials.clientId,
          client_secret: this.credentials.clientSecret,
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        let detail = "";
        try {
          detail = (await response.text()).slice(0, 300);
        } catch {
          // Body is optional context; status alone still explains the failure.
        }
        throw new Error(
          `Tailscale OAuth token request failed: ${response.status} ${response.statusText}${detail ? ` - ${detail}` : ""}`,
        );
      }

      const payload = (await response.json()) as {
        access_token?: unknown;
        expires_in?: unknown;
      };
      if (typeof payload.access_token !== "string" || !payload.access_token) {
        throw new Error("Tailscale OAuth token response missing access_token");
      }

      const expiresInSec =
        typeof payload.expires_in === "number" && payload.expires_in > 0
          ? payload.expires_in
          : 3600;
      this.accessToken = payload.access_token;
      this.expiresAtMs = Date.now() + expiresInSec * 1000;
      return payload.access_token;
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        throw new Error("Tailscale OAuth token request timed out");
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }
}
