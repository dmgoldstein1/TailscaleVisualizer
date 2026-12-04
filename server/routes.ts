import { randomInt } from "node:crypto";
import type {
  Express,
  NextFunction,
  Request,
  RequestHandler,
  Response,
} from "express";
import { createServer, type Server } from "http";
import { WebSocketServer, WebSocket } from "ws";
import { storage } from "./storage";
import {
  insertDeviceSchema,
  type DeviceUpdate,
} from "@shared/schema";
import { parseTailnetInput } from "@shared/tailnet";
import { z } from "zod";
import {
  computePollDelayMs,
  getTailscaleClient,
  getTailscaleConfigStatus,
  getTailscaleDeviceStatus,
  isTailscaleConfigured,
  resetTailscaleClient,
  TailscaleApiError,
  TailscaleClient,
  type TailscaleAuth,
} from "./tailscale";
import { importFromTailscaleExport } from "./tailscale-manual";
import { formatPolicy } from "./policy-engine";
import {
  clearBrowserTailscaleConfig,
  setBrowserTailscaleConfig,
} from "./runtime-config";

const idParamSchema = z.object({
  id: z.coerce.number().int().positive(),
});

// Credentials entered via the browser GUI (validated, never echoed back).
// Two styles: an API key, or an OAuth client (client ID + secret that
// the server exchanges for short-lived access tokens). OAuth's tailnet
// is optional — the `-` shorthand works for token-scoped requests.
const tailscaleCredentialsSchema = z.union([
  z.object({
    type: z.literal("oauth"),
    clientId: z.string().trim().min(4).max(200),
    clientSecret: z.string().trim().min(10).max(300),
    tailnet: z.string().trim().max(255).optional(),
  }),
  z.object({
    type: z.literal("apiKey").optional(),
    apiKey: z.string().trim().min(10).max(200),
    tailnet: z.string().trim().min(1).max(255),
  }),
]);

// Only allow updating mutable device fields via PATCH.
// insertDeviceSchema omits id/lastSeen/x/y; .partial() makes the rest
// optional. x/y are re-added so the draw.io (maxGraph) canvas can persist
// user-arranged node positions.
const updateDeviceSchema = insertDeviceSchema.partial().extend({
  x: z.number().int().min(0).max(10000).optional(),
  y: z.number().int().min(0).max(10000).optional(),
});

// Policy bodies are bounded by the 100kb JSON parser limit. The analyzer
// rejects anything that is not a policy object; these only reject malformed
// requests before spawning the engine.
const policyTextSchema = z.object({
  text: z.string().min(1).max(100_000),
});

const policyCheckSchema = z.object({
  text: z.string().min(1).max(100_000).optional(),
  fresh: z.boolean().optional(),
});

const policyApplySchema = z.object({
  text: z.string().min(1).max(100_000),
  etag: z.string().max(500).nullable().optional(),
  confirm: z.boolean(),
});

function parseId(req: Request, res: Response): number | null {
  const parsed = idParamSchema.safeParse(req.params);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid device id" });
    return null;
  }
  return parsed.data.id;
}

function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<void>,
): RequestHandler {
  return (req, res, next) => {
    void fn(req, res, next).catch((err: unknown) => {
      next(err);
    });
  };
}

/** Escape Prometheus label values per exposition format. */
function escapePromLabel(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

export function registerRoutes(app: Express): Server {
  const httpServer = createServer(app);

  // WebSocket server for real-time updates. Uses noServer mode with an
  // explicit upgrade router so it only ever claims `/ws`: other upgrade
  // listeners on this server (notably Vite's HMR socket in development)
  // must be left alone — claiming every upgrade path here breaks them
  // with a 400 response.
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 1024 * 1024, // 1MB — mitigates ws memory-exhaustion DoS (GHSA-96hv-2xvq-fx4p)
  });
  httpServer.on("upgrade", (req, socket, head) => {
    let pathname = "";
    try {
      pathname = new URL(req.url ?? "", "http://localhost").pathname;
    } catch {
      socket.destroy();
      return;
    }
    if (pathname !== "/ws") {
      return; // Not ours — leave the socket for other upgrade handlers.
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  // Store connected WebSocket clients
  const clients = new Set<WebSocket>();

  wss.on("connection", (ws) => {
    clients.add(ws);

    // Send initial network topology (handle rejection — no floating promise)
    storage
      .getNetworkTopology()
      .then((topology) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({ type: "initial_topology", data: topology }),
          );
        }
      })
      .catch((error: unknown) => {
        console.error("Failed to send initial topology:", error);
      });

    ws.on("close", () => {
      clients.delete(ws);
    });

    ws.on("error", (error) => {
      console.error("WebSocket error:", error);
      clients.delete(ws);
    });
  });

  // Broadcast updates to all connected clients
  function broadcastUpdate(update: DeviceUpdate) {
    const message = JSON.stringify(update);
    for (const ws of clients) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(message);
      }
    }
  }

  // API Routes

  // Get network topology
  app.get("/api/network/topology", asyncHandler(async (_req, res) => {
    try {
      const topology = await storage.getNetworkTopology();
      res.json(topology);
    } catch (error) {
      console.error("Failed to fetch topology:", error);
      res.status(500).json({ error: "Failed to fetch network topology" });
    }
  }));

  // Get ACL-permitted device links (directed pairs from the tailnet
  // policy file). Empty with an explanatory warning when no policy is
  // available (demo data, manual imports, or fetch failures).
  app.get("/api/network/acl", asyncHandler(async (_req, res) => {
    try {
      res.json(await storage.getAclState());
    } catch (error) {
      console.error("Failed to fetch ACL links:", error);
      res.status(500).json({ error: "Failed to fetch ACL links" });
    }
  }));

  // Live policy state: raw HuJSON, analysis, comments, quarantine, engine.
  app.get("/api/policy", asyncHandler(async (_req, res) => {
    try {
      res.json(await storage.getPolicyState());
    } catch (error) {
      console.error("Failed to fetch policy state:", error);
      res.status(500).json({ error: "Failed to fetch policy state" });
    }
  }));

  // Analyze the live policy or a draft (body.text). Pure local analysis;
  // never writes to Tailscale. `fresh` bypasses the in-process cache.
  app.post("/api/policy/check", asyncHandler(async (req, res) => {
    try {
      const parsed = policyCheckSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: "Invalid policy check request",
          details: parsed.error.issues,
        });
        return;
      }

      let text = parsed.data.text;
      if (text === undefined) {
        const state = await storage.getPolicyState();
        if (!state.policyText) {
          res.status(404).json({
            error: "No policy loaded",
            detail:
              "Connect to Tailscale or pass { text } with a HuJSON policy to analyze.",
          });
          return;
        }
        text = state.policyText;
      }

      const result = await storage.analyzePolicyText(text, parsed.data.fresh);
      res.json(result);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("Failed to analyze policy:", message);
      res.status(500).json({ error: "Failed to analyze policy", detail: message });
    }
  }));

  // Reformat HuJSON in place (returned as text), preserving comments via
  // the upstream hujsonfmt. Refuses rather than dropping comments.
  app.post("/api/policy/format", asyncHandler(async (req, res) => {
    try {
      const parsed = policyTextSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: "Invalid policy format request" });
        return;
      }
      const result = await formatPolicy(parsed.data.text);
      if (!result.ok) {
        res.status(422).json({ error: result.error ?? "Format failed" });
        return;
      }
      res.json({ text: result.text });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      res.status(500).json({ error: "Failed to format policy", detail: message });
    }
  }));

  // Validate + run policy tests against Tailscale without changing the
  // live policy. Requires a credential with policy_file read access.
  app.post("/api/policy/validate", asyncHandler(async (req, res) => {
    try {
      const parsed = policyTextSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: "Invalid policy validate request" });
        return;
      }
      const client = getTailscaleClient();
      if (!client) {
        res.status(400).json({ error: "Tailscale API is not configured" });
        return;
      }
      res.json(await client.validateAclPolicy(parsed.data.text));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      res.status(502).json({ ok: false, message });
    }
  }));

  // Apply a policy. Deliberately gated: requires ALLOW_POLICY_WRITE=true
  // and an explicit `confirm: true`, and sends If-Match when an ETag is
  // supplied so a concurrent edit becomes a 412 instead of a silent overwrite.
  app.post("/api/policy/apply", asyncHandler(async (req, res) => {
    try {
      if (process.env.ALLOW_POLICY_WRITE !== "true") {
        res.status(403).json({
          error: "Policy writes are disabled",
          detail:
            "Start the server with ALLOW_POLICY_WRITE=true to enable applying policies.",
        });
        return;
      }
      const parsed = policyApplySchema.safeParse(req.body ?? {});
      if (!parsed.success || !parsed.data.confirm) {
        res.status(400).json({
          error: "Invalid apply request",
          detail: "Body must include the policy text and confirm: true.",
        });
        return;
      }
      const client = getTailscaleClient();
      if (!client) {
        res.status(400).json({ error: "Tailscale API is not configured" });
        return;
      }

      await client.setAclPolicyHuJson(parsed.data.text, parsed.data.etag);
      await storage.refreshAclFromTailscale();

      const state = await storage.getPolicyState();
      broadcastUpdate({ type: "policy_updated", data: state });
      await storage.getNetworkTopology().then((topology) => {
        broadcastUpdate({ type: "initial_topology", data: topology });
      });

      res.json({ ok: true, message: "Policy applied and re-analyzed." });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status =
        error instanceof TailscaleApiError && error.status === 412 ? 412 : 502;
      res.status(status).json({ ok: false, message });
    }
  }));

  // Get all devices
  app.get("/api/devices", asyncHandler(async (_req, res) => {
    try {
      const devices = await storage.getDevices();
      res.json(devices);
    } catch (error) {
      console.error("Failed to fetch devices:", error);
      res.status(500).json({ error: "Failed to fetch devices" });
    }
  }));

  // Get specific device
  app.get("/api/devices/:id", asyncHandler(async (req, res) => {
    try {
      const id = parseId(req, res);
      if (id === null) return;
      const device = await storage.getDevice(id);
      if (!device) {
        res.status(404).json({ error: "Device not found" });
        return;
      }
      res.json(device);
    } catch (error) {
      console.error("Failed to fetch device:", error);
      res.status(500).json({ error: "Failed to fetch device" });
    }
  }));

  // Update device status
  app.patch("/api/devices/:id", asyncHandler(async (req, res) => {
    try {
      const id = parseId(req, res);
      if (id === null) return;

      const parsed = updateDeviceSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: "Invalid device update",
          details: parsed.error.issues,
        });
        return;
      }

      const device = await storage.updateDevice(id, parsed.data);

      // Position-only updates (canvas drags) must not fan out as
      // device_status broadcasts — every drag would spam notifications
      // and trigger a topology refetch for zero data change.
      const keys = Object.keys(parsed.data);
      const positionOnly =
        keys.length > 0 && keys.every((k) => k === "x" || k === "y");
      if (!positionOnly) {
        // Update network stats
        await storage.updateNetworkStats({});
        const stats = await storage.getNetworkStats();

        // Broadcast updates
        broadcastUpdate({ type: "device_status", data: device });
        broadcastUpdate({ type: "stats_updated", data: stats });
      }

      res.json(device);
    } catch (error) {
      if (error instanceof Error && error.message.includes("not found")) {
        res.status(404).json({ error: "Device not found" });
        return;
      }
      console.error("Failed to update device:", error);
      res.status(500).json({ error: "Failed to update device" });
    }
  }));

  // Create new device
  app.post("/api/devices", asyncHandler(async (req, res) => {
    try {
      const parsed = insertDeviceSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: "Invalid device data",
          details: parsed.error.issues,
        });
        return;
      }
      const device = await storage.createDevice(parsed.data);

      // Update network stats
      await storage.updateNetworkStats({});
      const stats = await storage.getNetworkStats();

      // Broadcast updates
      broadcastUpdate({ type: "device_connected", data: device });
      broadcastUpdate({ type: "stats_updated", data: stats });

      res.status(201).json(device);
    } catch (error) {
      if (error instanceof z.ZodError) {
        res.status(400).json({
          error: "Invalid device data",
          details: error.issues,
        });
      } else {
        console.error("Failed to create device:", error);
        res.status(500).json({ error: "Failed to create device" });
      }
    }
  }));

  // Delete device
  app.delete("/api/devices/:id", asyncHandler(async (req, res) => {
    try {
      const id = parseId(req, res);
      if (id === null) return;
      const device = await storage.getDevice(id);

      if (!device) {
        res.status(404).json({ error: "Device not found" });
        return;
      }

      await storage.deleteDevice(id);

      // Update network stats
      await storage.updateNetworkStats({});
      const stats = await storage.getNetworkStats();

      // Broadcast updates
      broadcastUpdate({ type: "device_disconnected", data: device });
      broadcastUpdate({ type: "stats_updated", data: stats });

      res.status(204).send();
    } catch (error) {
      console.error("Failed to delete device:", error);
      res.status(500).json({ error: "Failed to delete device" });
    }
  }));

  // Get network stats
  app.get("/api/network/stats", asyncHandler(async (_req, res) => {
    try {
      const stats = await storage.getNetworkStats();
      res.json(stats);
    } catch (error) {
      console.error("Failed to fetch stats:", error);
      res.status(500).json({ error: "Failed to fetch network stats" });
    }
  }));

  // Simulate device status changes (for demo purposes)
  app.post("/api/network/simulate", asyncHandler(async (_req, res) => {
    try {
      const devices = await storage.getDevices();
      if (devices.length === 0) {
        res.status(404).json({ error: "No devices to simulate" });
        return;
      }
      const randomDevice =
        devices[randomInt(0, devices.length)];
      if (!randomDevice) {
        res.status(404).json({ error: "No devices to simulate" });
        return;
      }

      const statuses = ["connected", "disconnected", "unstable"];
      const currentStatus = randomDevice.status;
      const alternatives = statuses.filter((s) => s !== currentStatus);
      const newStatus =
        alternatives[randomInt(0, alternatives.length)] ??
        "connected";

      const updatedDevice = await storage.updateDevice(randomDevice.id, {
        status: newStatus,
      });

      // Update network stats
      await storage.updateNetworkStats({});
      const stats = await storage.getNetworkStats();

      // Broadcast updates
      broadcastUpdate({ type: "device_status", data: updatedDevice });
      broadcastUpdate({ type: "stats_updated", data: stats });

      res.json({
        message: `Device ${randomDevice.name} status changed to ${newStatus}`,
      });
    } catch (error) {
      console.error("Failed to simulate device change:", error);
      res.status(500).json({ error: "Failed to simulate device change" });
    }
  }));

  // Refresh data from Tailscale API
  app.post("/api/network/refresh", asyncHandler(async (_req, res) => {
    try {
      await storage.refreshFromTailscale();

      // Get updated topology
      const topology = await storage.getNetworkTopology();

      // Broadcast updates to all clients
      broadcastUpdate({ type: "initial_topology", data: topology });

      res.json({ message: "Network data refreshed successfully", topology });
    } catch (error) {
      console.error("Failed to refresh from Tailscale:", error);
      res.status(500).json({
        error: "Failed to refresh network data",
        details: error instanceof Error ? error.message : "Unknown error",
      });
    }
  }));

  // Debug endpoint to test API key permissions
  app.get("/api/debug/tailscale", asyncHandler(async (_req, res) => {
    try {
      const client = getTailscaleClient();

      if (!client) {
        const status = getTailscaleConfigStatus();
        res.json({
          status: "not_configured",
          message: "Tailscale API not configured",
          hasApiKey: status.hasApiKey,
          credentialType: status.credentialType,
          hasTailnet: status.tailnet !== null,
          tailnet: status.tailnet ?? "not set",
          source: status.source,
        });
        return;
      }

      // Test API call
      const devices = await client.getDevices();
      const status = getTailscaleConfigStatus();
      res.json({
        status: "success",
        message:
          status.credentialType === "oauth"
            ? "OAuth credentials working correctly"
            : "API key working correctly",
        credentialType: status.credentialType,
        deviceCount: devices.length,
        devices: devices.map((d) => ({
          name: d.name,
          os: d.os,
          status: getTailscaleDeviceStatus(d),
          connectedToControl: d.connectedToControl ?? null,
        })),
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : "Unknown error";
      res.json({
        status: "error",
        message,
        type: message.includes("403")
          ? "permission_denied"
          : message.includes("401")
            ? "unauthorized"
            : "unknown",
      });
    }
  }));

  // Current credential status for the GUI settings dialog.
  // The secret itself is never returned — only its last 4 characters.
  app.get("/api/config/tailscale", (_req, res) => {
    res.json(getTailscaleConfigStatus());
  });

  // Save credentials entered in the browser GUI. They are verified
  // against the live Tailscale API (OAuth clients via a real token
  // exchange) before they are stored.
  app.put("/api/config/tailscale", asyncHandler(async (req, res) => {
    const parsed = tailscaleCredentialsSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: "Invalid credentials",
        details: parsed.error.issues,
      });
      return;
    }
    const data = parsed.data;
    // Accept a pasted full device name (device.tailnet.ts.net) — the
    // API probe and stored config both use the extracted tailnet.
    // OAuth may omit the tailnet entirely: `-` asks the API for the
    // tailnet the token already belongs to.
    const tailnet = data.tailnet ? parseTailnetInput(data.tailnet) : "";
    const effectiveTailnet =
      data.type === "oauth" ? tailnet || "-" : tailnet;
    const auth: TailscaleAuth =
      data.type === "oauth"
        ? { type: "oauth", clientId: data.clientId, clientSecret: data.clientSecret }
        : { type: "apiKey", apiKey: data.apiKey };

    try {
      // Verify before storing so a typo can't lock the dashboard
      // into a broken state.
      const probe = new TailscaleClient(auth, effectiveTailnet);
      const devices = await probe.getDevices();

      setBrowserTailscaleConfig(
        data.type === "oauth"
          ? {
              type: "oauth",
              clientId: data.clientId,
              clientSecret: data.clientSecret,
              tailnet: effectiveTailnet,
            }
          : { type: "apiKey", apiKey: data.apiKey, tailnet: effectiveTailnet },
      );
      resetTailscaleClient();
      await storage.refreshFromTailscale();

      const topology = await storage.getNetworkTopology();
      broadcastUpdate({ type: "initial_topology", data: topology });

      res.json({
        message: "Tailscale credentials saved",
        deviceCount: devices.length,
        ...getTailscaleConfigStatus(),
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : "Unknown error";
      console.error("Failed to save Tailscale credentials:", message);
      res.status(502).json({
        error: "Could not verify credentials against the Tailscale API",
        details: message,
      });
    }
  }));

  // Forget browser-entered credentials and revert to environment/demo mode.
  app.delete("/api/config/tailscale", asyncHandler(async (_req, res) => {
    try {
      clearBrowserTailscaleConfig();
      resetTailscaleClient();
      await storage.refreshFromTailscale();

      const topology = await storage.getNetworkTopology();
      broadcastUpdate({ type: "initial_topology", data: topology });

      res.json({
        message: "Browser credentials cleared",
        ...getTailscaleConfigStatus(),
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : "Unknown error";
      console.error("Failed to clear Tailscale credentials:", message);
      res.status(500).json({
        error: "Failed to clear credentials",
        details: message,
      });
    }
  }));

  // Manual device import endpoint
  app.post("/api/devices/import", asyncHandler(async (req, res) => {
    try {
      const devices = await importFromTailscaleExport(
        JSON.stringify(req.body),
      );

      // Clear existing devices (await each delete — no fire-and-forget)
      const existing = await storage.getDevices();
      await Promise.all(existing.map((d) => storage.deleteDevice(d.id)));

      // Import new devices
      for (const device of devices) {
        await storage.createDevice(device);
      }

      const topology = await storage.getNetworkTopology();
      broadcastUpdate({ type: "initial_topology", data: topology });

      res.json({
        message: "Successfully imported devices",
        deviceCount: devices.length,
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : "Unknown error";
      res.status(400).json({
        error: "Failed to import devices",
        details: message,
      });
    }
  }));

  // Metrics endpoint for Prometheus/Grafana
  app.get("/metrics", asyncHandler(async (_req, res) => {
    try {
      const stats = await storage.getNetworkStats();
      const devices = await storage.getDevices();
      const policy = await storage.getPolicyState();
      const policyCounts = policy.analysis?.report.counts;
      const quarantine = policy.analysis?.quarantine;
      const quarantineViolations =
        quarantine?.applicable === true ? quarantine.errors.length : 0;

      // Generate Prometheus metrics format (label values escaped)
      const metrics = [
        `# HELP tailscale_total_devices Total number of devices in the network`,
        `# TYPE tailscale_total_devices gauge`,
        `tailscale_total_devices ${stats.totalDevices}`,
        ``,
        `# HELP tailscale_online_devices Number of online devices`,
        `# TYPE tailscale_online_devices gauge`,
        `tailscale_online_devices ${stats.onlineDevices}`,
        ``,
        `# HELP tailscale_offline_devices Number of offline devices`,
        `# TYPE tailscale_offline_devices gauge`,
        `tailscale_offline_devices ${stats.offlineDevices}`,
        ``,
        `# HELP tailscale_unstable_devices Number of unstable devices`,
        `# TYPE tailscale_unstable_devices gauge`,
        `tailscale_unstable_devices ${stats.unstableDevices}`,
        ``,
        `# HELP tailscale_devices_by_status Number of devices by status`,
        `# TYPE tailscale_devices_by_status gauge`,
        `tailscale_devices_by_status{status="connected"} ${stats.onlineDevices}`,
        `tailscale_devices_by_status{status="disconnected"} ${stats.offlineDevices}`,
        `tailscale_devices_by_status{status="unstable"} ${stats.unstableDevices}`,
        ``,
        `# HELP tailscale_device_info Device information`,
        `# TYPE tailscale_device_info gauge`,
        ...devices.map(
          (device) =>
            `tailscale_device_info{name="${escapePromLabel(device.name)}",hostname="${escapePromLabel(device.hostname)}",type="${escapePromLabel(device.deviceType)}",os="${escapePromLabel(device.os)}",status="${escapePromLabel(device.status)}"} 1`,
        ),
        ``,
        `# HELP tailscale_policy_loaded Whether a tailnet policy is available for analysis`,
        `# TYPE tailscale_policy_loaded gauge`,
        `tailscale_policy_loaded ${policy.available ? 1 : 0}`,
        ``,
        `# HELP tailscale_policy_engine_available Whether the local policy analyzer is reachable`,
        `# TYPE tailscale_policy_engine_available gauge`,
        `tailscale_policy_engine_available ${policy.engine.mode === "unavailable" ? 0 : 1}`,
        ``,
        `# HELP tailscale_policy_findings Policy findings by severity`,
        `# TYPE tailscale_policy_findings gauge`,
        `tailscale_policy_findings{severity="error"} ${policyCounts?.error ?? 0}`,
        `tailscale_policy_findings{severity="warn"} ${policyCounts?.warn ?? 0}`,
        `tailscale_policy_findings{severity="info"} ${policyCounts?.info ?? 0}`,
        ``,
        `# HELP tailscale_policy_quarantine_violations Quarantine guard errors; 0 when the guard does not apply`,
        `# TYPE tailscale_policy_quarantine_violations gauge`,
        `tailscale_policy_quarantine_violations ${quarantineViolations}`,
      ];

      res.set("Content-Type", "text/plain");
      res.send(metrics.join("\n"));
    } catch (error) {
      console.error("Error generating metrics:", error);
      res.status(500).json({ error: "Failed to generate metrics" });
    }
  }));

  // Periodic simulation of network changes (demo mode only — skipped with real data).
  // Stored so it doesn't keep the process alive in tests; cleared on server close.
  // setInterval takes a void callback: run the async body explicitly voided.
  const simulationTimer = setInterval(() => {
    void (async () => {
      try {
        const devices = await storage.getDevices();
        if (devices.length === 0) return;

        // Only simulate on generated sample data — never touch a real
        // tailnet (browser-entered credentials leave no env trace, so the
        // data source itself is the check, not the environment).
        if (!storage.isDemoMode()) {
          return;
        }

        // Randomly change device status
        if (randomInt(0, 10) < 3) {
          // 30% chance
          const randomDevice =
            devices[randomInt(0, devices.length)];
          if (!randomDevice) return;

          const statuses = ["connected", "disconnected", "unstable"];
          const currentStatus = randomDevice.status;
          const alternatives = statuses.filter((s) => s !== currentStatus);
          const newStatus =
            alternatives[randomInt(0, alternatives.length)] ??
            "connected";

          const updatedDevice = await storage.updateDevice(randomDevice.id, {
            status: newStatus,
          });

          // Update network stats
          await storage.updateNetworkStats({});
          const stats = await storage.getNetworkStats();

          // Broadcast updates
          broadcastUpdate({ type: "device_status", data: updatedDevice });
          broadcastUpdate({ type: "stats_updated", data: stats });
        }
      } catch (error) {
        console.error("Error in periodic simulation:", error);
      }
    })();
  }, 10000); // Every 10 seconds
  // Don't hold the event loop open for this background timer.
  if (typeof simulationTimer.unref === "function") {
    simulationTimer.unref();
  }

  // Periodic re-sync from the live Tailscale API (real data only).
  // Without this, device status goes stale the moment it is loaded: the
  // UI would keep showing yesterday's presence until someone hits
  // Refresh. Broadcasts only when something actually changed, so an idle
  // tailnet costs quiet API calls and zero UI churn. Responses are never
  // cached — every poll reads live presence straight from the API.
  //
  // Failures back off exponentially with equal jitter (half deterministic
  // growth, half random spread, so hammering clients don't retry in
  // lockstep) and always honor a server-provided Retry-After. The loop
  // re-arms itself after each attempt completes, so slow responses can
  // never overlap into concurrent syncs.
  const POLL_BASE_DELAY_MS = 500;
  const POLL_MAX_DELAY_MS = 60_000;
  let pollFailures = 0;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let runPoll: (() => Promise<void>) | null = null;

  const scheduleNextPoll = (delayMs: number): void => {
    if (pollTimer !== undefined) clearTimeout(pollTimer);
    pollTimer = setTimeout(() => {
      void runPoll?.();
    }, delayMs);
    if (typeof pollTimer.unref === "function") pollTimer.unref();
  };

  const pollDelayAfterFailure = (retryAfterMs: number | null): number =>
    computePollDelayMs(pollFailures, retryAfterMs, POLL_BASE_DELAY_MS, POLL_MAX_DELAY_MS);

    const pollOnce = async (): Promise<void> => {
      try {
        if (storage.isDemoMode() || !isTailscaleConfigured()) {
          pollFailures = 0;
          scheduleNextPoll(POLL_BASE_DELAY_MS);
          return;
        }
        const before = new Map(
          (await storage.getDevices()).map((d) => [
            d.tailscaleId,
            `${d.status}|${d.name}|${d.ipAddress}`,
          ]),
        );
        await storage.refreshFromTailscaleApiOnly();
        const after = await storage.getDevices();
        const membershipChanged =
          after.length !== before.size ||
          after.some((d) => !before.has(d.tailscaleId));
        const changed =
          membershipChanged ||
          after.some(
            (d) =>
              before.get(d.tailscaleId) !==
              `${d.status}|${d.name}|${d.ipAddress}`,
          );
        pollFailures = 0;
        if (membershipChanged) {
          // New or gone devices can change which ACL edges apply, so
          // re-resolve the permitted links (best effort, never throws).
          await storage.refreshAclFromTailscale();
        }
        if (!changed) {
          scheduleNextPoll(POLL_BASE_DELAY_MS);
          return;
        }
        const topology = await storage.getNetworkTopology();
        broadcastUpdate({ type: "initial_topology", data: topology });
      } catch (error) {
      pollFailures += 1;
      const retryAfterMs =
        error instanceof TailscaleApiError ? error.retryAfterMs : null;
      const delayMs = pollDelayAfterFailure(retryAfterMs);
      console.error(
        "Periodic Tailscale refresh failed (retry in %ss): %s",
        (delayMs / 1000).toFixed(1),
        error instanceof Error ? error.message : String(error),
      );
      scheduleNextPoll(delayMs);
      return;
    }
    scheduleNextPoll(POLL_BASE_DELAY_MS);
  };
  runPoll = pollOnce;

  scheduleNextPoll(POLL_BASE_DELAY_MS);
  httpServer.on("close", () => {
    clearInterval(simulationTimer);
    if (pollTimer !== undefined) clearTimeout(pollTimer);
  });

  return httpServer;
}
