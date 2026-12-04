import type { Device } from "@shared/schema";

export function getDeviceIcon(
  deviceType: string,
  isCoordinator: boolean,
): string {
  if (isCoordinator) return "🔗";
  switch (deviceType) {
    case "desktop":
      return "💻";
    case "mobile":
      return "📱";
    case "server":
      return "🖥️";
    default:
      return "📟";
  }
}

/**
 * Short display name for a node: strips the tailnet suffix from FQDN
 * device names (`laptop.tail8658d.ts.net` → `laptop`). Short hostnames
 * and non-tailnet FQDNs pass through untouched.
 */
export function shortDeviceName(name: string): string {
  const short = name
    .replace(/\.[^.]+\.ts\.net$/i, "")
    .replace(/\.ts\.net$/i, "");
  return short || name;
}

/**
 * Short display form of a Tailscale tag (`tag:prod` → `prod`).
 * Non-tag strings pass through untouched.
 */
export function shortTagName(tag: string): string {
  const short = tag.replace(/^tag:/i, "");
  return short || tag;
}

/**
 * Tailnet name shown in the header. Prefers the coordinator hostname,
 * then the parent domain of any device hostname *or* name (the real API
 * returns short hostnames like "laptop" but FQDN names like
 * "laptop.my-tailnet.ts.net"), then the configured tailnet name, and
 * only then the demo fallback — so real tailnets never display
 * "demo-tailnet.ts.net".
 */
export function getTailnetDisplay(
  devices: Pick<Device, "hostname" | "name" | "isCoordinator">[],
  configuredTailnet?: string | null,
): string {
  const coordinator = devices.find((d) => d.isCoordinator)?.hostname;
  if (coordinator) return coordinator;

  const dotted = devices
    .flatMap((d) => [d.hostname, d.name])
    .find((h) => h.includes("."));
  if (dotted) return dotted.split(".").slice(1).join(".");

  if (configuredTailnet) {
    return configuredTailnet.includes(".")
      ? configuredTailnet
      : `${configuredTailnet}.ts.net`;
  }
  return "demo-tailnet.ts.net";
}
