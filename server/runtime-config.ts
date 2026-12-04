// Runtime Tailscale credentials entered via the browser GUI.
//
// By default these live only in server memory (never written to disk) and
// take precedence over the environment variables. Clearing them reverts
// to the environment (or demo mode). Two credential styles are supported:
//
//   - API key:       TAILSCALE_API_KEY + TAILSCALE_TAILNET
//   - OAuth client:  TAILSCALE_OAUTH_CLIENT_ID + TAILSCALE_OAUTH_CLIENT_SECRET,
//     or a credentials file via TAILSCALE_OAUTH_FILE (KEY=VALUE lines or
//     the Client_ID/Client_Secret label format used by oauth_read_only.env).
//     When neither OAuth variable is set and a file named
//     oauth_read_only.env exists in the working directory, it is loaded
//     automatically — a convenience for local development.
//
// If both styles are configured in the environment, the API key wins
// (it was the original behavior and grants whatever scopes it was
// created with, versus a possibly read-only OAuth client).
//
// Opt-in persistence for local development: when PERSIST_BROWSER_CREDS=1
// (set by docker-compose.dev.yml, never by the production setup), the
// credentials are additionally mirrored to BROWSER_CREDS_FILE (default
// ./.data/browser-tailscale.json, mode 0600) and reloaded at startup.
// That way backend restarts and recreated dev containers don't log you
// out. Do NOT enable this on shared or production hosts.

import * as fs from "node:fs";
import * as path from "node:path";
import { parseTailnetInput } from "@shared/tailnet";
import { loadOAuthCredentialsFromFile, type OAuthClientCredentials } from "./oauth";
import {
  getTailscaleApiBaseUrl,
  getTailscaleApiDisplayHost,
  isTailscaleEmulatorUrl,
} from "./tailscale-base-url";

const PERSIST_BROWSER_CREDS = process.env.PERSIST_BROWSER_CREDS === "1";
const BROWSER_CREDS_FILE =
  process.env.BROWSER_CREDS_FILE ??
  path.join(process.cwd(), ".data", "browser-tailscale.json");

// Local-development convenience file (see header). Kept out of git —
// it holds a real client secret.
const DEFAULT_OAUTH_FILE = path.join(process.cwd(), "oauth_read_only.env");

/** One credential as entered in the browser and optionally persisted. */
export type BrowserTailscaleCredentials =
  | { type: "apiKey"; apiKey: string; tailnet: string }
  | { type: "oauth"; clientId: string; clientSecret: string; tailnet: string };

function readPersistedCredentials(): BrowserTailscaleCredentials | null {
  if (!PERSIST_BROWSER_CREDS) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(BROWSER_CREDS_FILE, "utf8")) as {
      type?: unknown;
      apiKey?: unknown;
      clientId?: unknown;
      clientSecret?: unknown;
      tailnet?: unknown;
    };
    if (typeof parsed.tailnet !== "string" || !parsed.tailnet.trim()) {
      return null;
    }
    // OAuth shape written by this version.
    if (
      parsed.type === "oauth" &&
      typeof parsed.clientId === "string" &&
      parsed.clientId.length >= 4 &&
      typeof parsed.clientSecret === "string" &&
      parsed.clientSecret.length >= 10
    ) {
      return {
        type: "oauth",
        clientId: parsed.clientId,
        clientSecret: parsed.clientSecret,
        tailnet: parsed.tailnet,
      };
    }
    // Legacy shape: a bare API key (also covers files written before the
    // `type` discriminator existed).
    if (
      typeof parsed.apiKey === "string" &&
      parsed.apiKey.length >= 10
    ) {
      return { type: "apiKey", apiKey: parsed.apiKey, tailnet: parsed.tailnet };
    }
  } catch {
    // Missing or corrupt file simply means no persisted credentials.
  }
  return null;
}

function writePersistedCredentials(
  credentials: BrowserTailscaleCredentials,
): void {
  if (!PERSIST_BROWSER_CREDS) return;
  try {
    fs.mkdirSync(path.dirname(BROWSER_CREDS_FILE), { recursive: true });
    fs.writeFileSync(
      BROWSER_CREDS_FILE,
      JSON.stringify(credentials),
      { mode: 0o600 },
    );
  } catch (error) {
    console.error(
      "Could not persist browser Tailscale credentials to %s: %s",
      BROWSER_CREDS_FILE,
      error instanceof Error ? error.message : String(error),
    );
  }
}

function clearPersistedCredentials(): void {
  if (!PERSIST_BROWSER_CREDS) return;
  try {
    fs.unlinkSync(BROWSER_CREDS_FILE);
  } catch {
    // Already gone is fine.
  }
}

export type TailscaleConfigSource = "browser" | "environment" | "none";
export type TailscaleCredentialType = "apiKey" | "oauth";

export type EffectiveTailscaleConfig =
  | {
      type: "apiKey";
      apiKey: string;
      tailnet: string;
      source: Exclude<TailscaleConfigSource, "none">;
    }
  | {
      type: "oauth";
      clientId: string;
      clientSecret: string;
      tailnet: string;
      source: Exclude<TailscaleConfigSource, "none">;
    };

let browserCredentials: BrowserTailscaleCredentials | null = null;

// Restore persisted dev credentials (if any) so restarts and recreated
// containers keep the previous browser session logged in.
const persistedAtBoot = readPersistedCredentials();
if (persistedAtBoot) {
  browserCredentials = persistedAtBoot;
  console.log(
    "Loaded persisted browser Tailscale credentials (use Forget in the settings dialog to clear them).",
  );
}

export function setBrowserTailscaleConfig(
  credentials: BrowserTailscaleCredentials,
): void {
  browserCredentials = credentials;
  writePersistedCredentials(credentials);
}

export function clearBrowserTailscaleConfig(): void {
  browserCredentials = null;
  clearPersistedCredentials();
}

/**
 * Resolve OAuth client credentials from the environment: the explicit
 * client-id/secret pair first, then TAILSCALE_OAUTH_FILE, then the
 * oauth_read_only.env development fallback.
 */
function getEnvironmentOAuthCredentials(): OAuthClientCredentials | null {
  const clientId = process.env.TAILSCALE_OAUTH_CLIENT_ID?.trim();
  const clientSecret = process.env.TAILSCALE_OAUTH_CLIENT_SECRET?.trim();
  if (clientId && clientSecret) {
    return { clientId, clientSecret };
  }
  const explicitFile = process.env.TAILSCALE_OAUTH_FILE?.trim();
  if (explicitFile) {
    return loadOAuthCredentialsFromFile(explicitFile);
  }
  if (fs.existsSync(DEFAULT_OAUTH_FILE)) {
    return loadOAuthCredentialsFromFile(DEFAULT_OAUTH_FILE);
  }
  return null;
}

export function getEffectiveTailscaleConfig(): EffectiveTailscaleConfig | null {
  if (browserCredentials) {
    if (browserCredentials.type === "oauth") {
      const { clientId, clientSecret, tailnet } = browserCredentials;
      return { type: "oauth", clientId, clientSecret, tailnet, source: "browser" };
    }
    const { apiKey, tailnet } = browserCredentials;
    return { type: "apiKey", apiKey, tailnet, source: "browser" };
  }

  // Tolerate a full device name in the env var too, same as the dialog.
  const rawTailnet = process.env.TAILSCALE_TAILNET?.trim();
  const tailnet = rawTailnet ? parseTailnetInput(rawTailnet) : undefined;

  const apiKey = process.env.TAILSCALE_API_KEY;
  if (apiKey && tailnet) {
    return { type: "apiKey", apiKey, tailnet, source: "environment" };
  }

  const oauth = getEnvironmentOAuthCredentials();
  if (oauth) {
    // OAuth works with the `-` tailnet shorthand (the token is already
    // scoped to one tailnet), so a missing TAILSCALE_TAILNET is fine.
    return {
      type: "oauth",
      ...oauth,
      tailnet: tailnet || "-",
      source: "environment",
    };
  }
  return null;
}

/** Public status for the GUI — never includes the secret itself. */
export function getTailscaleConfigStatus(): {
  configured: boolean;
  source: TailscaleConfigSource;
  credentialType: TailscaleCredentialType | null;
  hasApiKey: boolean;
  tailnet: string | null;
  keyLast4: string | null;
  apiBaseUrl: string;
  apiDisplayHost: string | null;
  isEmulator: boolean;
} {
  const apiBaseUrl = getTailscaleApiBaseUrl();
  const apiDisplayHost = getTailscaleApiDisplayHost(apiBaseUrl);
  const isEmulator = isTailscaleEmulatorUrl(apiBaseUrl);
  const effective = getEffectiveTailscaleConfig();
  if (!effective) {
    const rawTailnet = process.env.TAILSCALE_TAILNET?.trim();
    return {
      configured: false,
      source: "none",
      credentialType: null,
      hasApiKey: false,
      tailnet: rawTailnet ? parseTailnetInput(rawTailnet) : null,
      keyLast4: null,
      apiBaseUrl,
      apiDisplayHost,
      isEmulator,
    };
  }
  const credentialType: TailscaleCredentialType =
    effective.type === "oauth" ? "oauth" : "apiKey";
  // Suffix of whichever secret is in use (API key or OAuth client
  // secret) — enough to tell credentials apart, never enough to use one.
  const secret =
    effective.type === "oauth" ? effective.clientSecret : effective.apiKey;
  return {
    configured: true,
    source: effective.source,
    credentialType,
    hasApiKey: credentialType === "apiKey",
    tailnet: effective.tailnet,
    keyLast4: secret.slice(-4),
    apiBaseUrl,
    apiDisplayHost,
    isEmulator,
  };
}
