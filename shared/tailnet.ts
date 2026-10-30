/**
 * Tailnet-name parsing, shared by the browser settings dialog and the
 * server-side credential handler.
 *
 * Users often paste a full MagicDNS device name
 * (`device.your-tailnet.ts.net`) instead of the bare tailnet. The
 * Tailscale API's `{tailnet}` path segment wants the tailnet itself, so
 * the leading device label is stripped:
 *
 *   device.your-tailnet.ts.net -> your-tailnet.ts.net
 *   your-tailnet.ts.net         -> your-tailnet.ts.net (unchanged)
 *   your-tailnet                -> your-tailnet (unchanged)
 */
export function parseTailnetInput(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/[./\s]+$/, "");
  if (!cleaned) return "";
  const TS_NET_SUFFIX = ".ts.net";
  if (!cleaned.endsWith(TS_NET_SUFFIX)) return cleaned;
  const labels = cleaned.split(".");
  // your-tailnet.ts.net is exactly 3 labels; anything longer starts with
  // a device hostname label — drop exactly that first label.
  if (labels.length > 3) return labels.slice(1).join(".");
  return cleaned;
}
