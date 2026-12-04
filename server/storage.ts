import { randomInt } from "node:crypto";
import type {
  AclLink,
  AclState,
  Device,
  InsertDevice,
  Connection,
  InsertConnection,
  NetworkStats,
  NetworkTopology,
  TagLink,
} from "@shared/schema";
import type {
  PolicyAnalysis,
  PolicyAnalysisResult,
  PolicySource,
  PolicyState,
} from "@shared/policy";
import { getTailscaleClient, isTailscaleConfigured } from "./tailscale";
import type { TailscaleDevice } from "./tailscale";
import { expandAclToLinks, definedPolicyTags, type AclPolicyFile } from "./acl";
import {
  analyzePolicy,
  getPolicyEngineStatus,
  hashPolicy,
} from "./policy-engine";

export interface IStorage {
  // Device operations
  getDevices(): Promise<Device[]>;
  getDevice(id: number): Promise<Device | undefined>;
  getDeviceByTailscaleId(tailscaleId: string): Promise<Device | undefined>;
  createDevice(device: InsertDevice): Promise<Device>;
  updateDevice(id: number, updates: Partial<Device>): Promise<Device>;
  deleteDevice(id: number): Promise<void>;

  // Connection operations
  getConnections(): Promise<Connection[]>;
  createConnection(connection: InsertConnection): Promise<Connection>;
  updateConnection(
    id: number,
    updates: Partial<Connection>,
  ): Promise<Connection>;
  deleteConnection(id: number): Promise<void>;

  // Network stats
  getNetworkStats(): Promise<NetworkStats>;
  updateNetworkStats(stats: Partial<NetworkStats>): Promise<NetworkStats>;

  // Combined operations
  getNetworkTopology(): Promise<NetworkTopology>;

  // ACL-permitted links (directed device pairs from the tailnet policy)
  getAclState(): Promise<AclState>;
  refreshAclFromTailscale(): Promise<void>;

  // Policy analysis (findings, reachability, comments, quarantine)
  getPolicyState(): Promise<PolicyState>;
  analyzePolicyText(
    text: string,
    fresh?: boolean,
  ): Promise<{
    analysis: PolicyAnalysisResult;
    matchesLive: boolean;
    hash: string;
  }>;
}

export class MemStorage implements IStorage {
  private devices = new Map<number, Device>();
  private connections = new Map<number, Connection>();
  private networkStats: NetworkStats;
  private currentDeviceId = 1;
  private currentConnectionId = 1;
  private aclLinks: AclLink[] = [];
  private aclWarnings: string[] = [];
  private aclUpdatedAt: Date | null = null;
  /** Tags declared by the tailnet policy (`tagOwners`), used or not. */
  private definedTags: string[] = [];
  /** Tag-level permitted pairs (survive tags with no devices). */
  private tagLinks: TagLink[] = [];

  // The live policy is kept as raw HuJSON, not normalized JSON: comments are
  // part of what the analyzer reviews, and they must survive a write-back.
  private policyText: string | null = null;
  private policyEtag: string | null = null;
  private policyHash: string | null = null;
  private policySource: PolicySource = "none";
  private policyAnalysis: PolicyAnalysis | null = null;
  private policyError: string | null = null;
  private policyWarnings: string[] = [];
  private policyUpdatedAt: Date | null = null;
  private policyRetry: NodeJS.Timeout | null = null;
  private policyRetryAttempts = 0;
  // True while the store holds generated sample data. Flips to false as
  // soon as real data arrives (API sync or manual import) and back to true
  // only if sample data is (re)loaded. Guards demo-only behaviors like
  // the random status simulator.
  private demoMode = true;

  /** Whether the store currently holds generated sample data. */
  isDemoMode(): boolean {
    return this.demoMode;
  }

  constructor() {
    this.networkStats = {
      id: 1,
      totalDevices: 0,
      onlineDevices: 0,
      offlineDevices: 0,
      unstableDevices: 0,
      lastUpdated: new Date(),
    };

    // Initialize with sample network topology.
    // Constructor can't be async, so track readiness via `ready` instead of
    // a floating promise (prevents race: requests before init see empty state).
    this.ready = this.initializeSampleData().catch((error: unknown) => {
      console.error("Failed to initialize storage:", error);
    });
  }

  /** Resolves when initial data load completes. Await before serving traffic in tests. */
  readonly ready: Promise<void>;

  private async initializeSampleData() {
    // Try to load from Tailscale API first
    if (isTailscaleConfigured()) {
      try {
        await this.syncWithTailscale();
        console.log("Successfully synchronized with Tailscale API");
        return;
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes('403')) {
          console.error("\n🔐 TAILSCALE API ERROR: 403 Forbidden");
          console.error("Your credentials lack required permissions.");
          console.error("\n✅ SOLUTION:");
          console.error("1. Visit: https://login.tailscale.com/admin/settings/keys");
          console.error("2. Delete your current API key");
          console.error("3. Create new API key with these scopes:");
          console.error("   - devices:read");
          console.error("   - devices:write"); 
          console.error("   - network:read");
          console.error("   (or an OAuth client with the matching scopes)");
          console.error("4. Update your TAILSCALE_API_KEY / OAuth credentials");
          console.error("5. Restart the application\n");
        } else if (message.includes('401')) {
          console.error("\n🔑 TAILSCALE API ERROR: 401 Unauthorized");
          console.error("Invalid API key, OAuth client, or tailnet name.");
          console.error("\n✅ SOLUTION:");
          console.error("1. Check TAILSCALE_API_KEY or OAuth client credentials are correct");
          console.error("2. Check TAILSCALE_TAILNET matches your organization name");
          console.error("3. Verify the credential is not expired\n");
        } else {
          console.error("Failed to sync with Tailscale API:", error);
        }
        console.log("Falling back to sample data for development");
      }
    } else {
      console.log(
        "Tailscale API not configured. Using sample data for development.",
      );
    }

    // Fallback to sample data if Tailscale API is not available
    await this.loadSampleData();
  }

  private async syncWithTailscale(): Promise<void> {
    const tailscaleDevices = await this.syncDevicesFromTailscale();

    // Pull the ACL policy alongside the device sync (best effort: a
    // policy failure must never break the device sync).
    await this.refreshAclFromTailscale(tailscaleDevices);
  }

  /**
   * Sync devices/connections/stats from the API only (no ACL fetch).
   * Used by the high-frequency presence poller; the ACL policy changes
   * rarely, so it is refreshed on full syncs and on membership changes.
   */
  async refreshFromTailscaleApiOnly(): Promise<void> {
    await this.syncDevicesFromTailscale();
  }

  private async syncDevicesFromTailscale(): Promise<TailscaleDevice[]> {
    const client = getTailscaleClient();
    if (!client) {
      throw new Error("Tailscale client not available");
    }

    const tailscaleDevices = await client.getDevices();
    const stats = client.generateNetworkStats(tailscaleDevices);

    // The fetch succeeded: this is real data from here on. (Clearing
    // happens after the fetch on purpose, so a failed API call never
    // wipes the last good snapshot.)
    this.demoMode = false;

    // Clear existing data
    this.devices.clear();
    this.connections.clear();
    this.currentDeviceId = 1;
    this.currentConnectionId = 1;

    // Convert and store all devices
    const devices: Device[] = [];
    for (const tailscaleDevice of tailscaleDevices) {
      const deviceData = client.convertToInternalDevice(tailscaleDevice);
      const device = await this.createDevice(deviceData);
      devices.push(device);
    }

    // Create mesh-style connections between all devices
    for (let i = 0; i < devices.length; i++) {
      for (let j = i + 1; j < devices.length; j++) {
        const device1 = devices[i];
        const device2 = devices[j];
        
        // Only create connections for online devices
        if (device1.status === "connected" && device2.status === "connected") {
          await this.createConnection({
            fromDeviceId: device1.id,
            toDeviceId: device2.id,
            status: "active",
          });
        }
      }
    }

    // Update network stats
    this.networkStats = stats;

    return tailscaleDevices;
  }

  /**
   * Best-effort tailnet policy fetch: raw HuJSON for the analyzer, parsed
   * value for ACL edge expansion, plus findings/reachability for the UI.
   *
   * Never throws: failures are recorded in the warning arrays and any
   * previously computed links are kept. If raw HuJSON or the analyzer is
   * unavailable, the JSON policy endpoint still supplies edges.
   */
  async refreshAclFromTailscale(
    tailscaleDevices?: TailscaleDevice[]
  ): Promise<void> {
    try {
      const client = getTailscaleClient();
      if (!client) {
        this.aclLinks = [];
        this.aclWarnings = [
          "Tailscale API is not configured: no permitted-link data.",
        ];
        this.aclUpdatedAt = null;
        this.definedTags = [];
        this.tagLinks = [];
        this.resetPolicyState(
          "none",
          "Tailscale API is not configured: no policy to analyze.",
        );
        return;
      }

      const devices = tailscaleDevices ?? (await client.getDevices());
      const inventory = {
        devices: devices.map((device) => ({
          name: device.name,
          tags: device.tags ?? [],
        })),
      };

      let policy: AclPolicyFile | null = null;
      let rawFetched = false;

      try {
        const raw = await client.getAclPolicyRaw();
        rawFetched = true;
        this.policyText = raw.text;
        this.policyEtag = raw.etag;
        this.policyHash = hashPolicy(raw.text);
        this.policySource = "tailscale";
        this.policyUpdatedAt = new Date();
        this.policyWarnings = [];

        const analysis = await analyzePolicy(raw.text, { inventory });
        if (analysis.ok && analysis.report && analysis.policy) {
          this.policyAnalysis = {
            report: analysis.report,
            policy: analysis.policy,
            comments: analysis.comments ?? [],
            quarantine: analysis.quarantine ?? {
              applicable: false,
              ok: true,
              errors: [],
              messages: [],
              inventory_checked: false,
            },
          };
          this.policyError = null;
          policy = analysis.policy as unknown as AclPolicyFile;
          this.clearPolicyRetry();
          if (analysis.report.truncated_input) {
            this.policyWarnings.push(
              "Policy input was recovered from a console paste or truncation; the analysis may be incomplete.",
            );
          }
          if (analysis.report.extraction_notes.length > 0) {
            this.policyWarnings.push(...analysis.report.extraction_notes);
          }
        } else {
          this.policyAnalysis = null;
          this.policyError =
            analysis.error ?? "Policy analysis did not return a report.";
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        this.policyError = `Could not analyze tailnet policy: ${msg}`;
        // The sidecar may still be starting (Compose brings services up in
        // parallel). Retry once the transport is likely ready; parse errors
        // take the `ok:false` path above and are not retried.
        this.schedulePolicyRetry();
      }

      // Fallback: when raw HuJSON or the analyzer failed, the parsed JSON
      // endpoint still lets the topology render permitted edges.
      if (!policy) {
        try {
          policy = await client.getAclPolicy();
          if (!rawFetched) {
            this.policySource = "tailscale";
            this.policyUpdatedAt = new Date();
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          this.policyWarnings.push(
            `Could not load the parsed ACL policy for edge expansion: ${msg}`,
          );
        }
      }

      if (policy) {
        const { links, warnings, tagLinks } = expandAclToLinks(policy, devices);
        this.aclLinks = links;
        this.aclWarnings = warnings;
        this.aclUpdatedAt = new Date();
        this.definedTags = definedPolicyTags(policy);
        this.tagLinks = tagLinks;
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.aclWarnings = [`Could not load tailnet ACL policy: ${msg}`];
    }
  }

  getAclState(): Promise<AclState> {
    return Promise.resolve({
      links: [...this.aclLinks],
      warnings: [...this.aclWarnings],
      updatedAt: this.aclUpdatedAt ? this.aclUpdatedAt.toISOString() : null,
      definedTags: [...this.definedTags],
      tagLinks: this.tagLinks.map((l) => ({ ...l })),
    });
  }

  getPolicyState(): Promise<PolicyState> {
    const engine = getPolicyEngineStatus();
    return Promise.resolve({
      available: this.policyText !== null,
      source: this.policySource,
      updatedAt: this.policyUpdatedAt
        ? this.policyUpdatedAt.toISOString()
        : null,
      etag: this.policyEtag,
      hash: this.policyHash,
      policyText: this.policyText,
      analysis: this.policyAnalysis,
      error: this.policyError,
      warnings: [...this.policyWarnings],
      engine,
      writable: process.env.ALLOW_POLICY_WRITE === "true",
    });
  }

  async analyzePolicyText(
    text: string,
    fresh = false,
  ): Promise<{
    analysis: PolicyAnalysisResult;
    matchesLive: boolean;
    hash: string;
  }> {
    const devices = await this.getDevices();
    const inventory = {
      devices: devices.map((device) => ({
        name: device.name,
        tags: device.tags,
      })),
    };
    const analysis = await analyzePolicy(text, { inventory, fresh });
    const hash = hashPolicy(text);
    return {
      analysis,
      matchesLive: this.policyHash !== null && this.policyHash === hash,
      hash,
    };
  }

  private resetPolicyState(source: PolicySource, warning: string): void {
    this.clearPolicyRetry();
    this.policyText = null;
    this.policyEtag = null;
    this.policyHash = null;
    this.policySource = source;
    this.policyAnalysis = null;
    this.policyError = null;
    this.policyWarnings = warning ? [warning] : [];
    this.policyUpdatedAt = null;
  }

  private schedulePolicyRetry(): void {
    if (this.policyRetry) return;
    // A sidecar that is still starting is the common case. Two retries cover
    // it without hammering the API (each retry refetches the device list)
    // when the engine is genuinely down or misconfigured.
    if (this.policyRetryAttempts >= 2) return;
    this.policyRetryAttempts += 1;
    this.policyRetry = setTimeout(() => {
      this.policyRetry = null;
      void this.refreshAclFromTailscale();
    }, 5_000);
    // Never keep the process alive for a retry (tests, CLI tools).
    this.policyRetry.unref();
  }

  private clearPolicyRetry(): void {
    this.policyRetryAttempts = 0;
    if (!this.policyRetry) return;
    clearTimeout(this.policyRetry);
    this.policyRetry = null;
  }

  private async loadSampleData(): Promise<void> {
    // Generated demo content — demo-only behaviors stay enabled.
    this.demoMode = true;
    this.aclLinks = [];
    this.aclWarnings = [
      "No tailnet ACL policy loaded: connect with a Tailscale API key to see permitted links.",
    ];
    this.aclUpdatedAt = null;
    this.definedTags = [];
    this.tagLinks = [];
    this.resetPolicyState(
      "demo",
      "No tailnet policy loaded. Paste a policy in the Policy panel to analyze it locally.",
    );
    // Create coordinator device
    const coordinator = await this.createDevice({
      name: "coordinator",
      hostname: "coordinator.ts.net",
      tailscaleId: "coord-01",
      ipAddress: "100.64.0.1",
      deviceType: "server",
      os: "Linux",
      status: "connected",
      tags: ["coordinator", "critical"],
      isCoordinator: true,
    });

    // Create sample devices
    const devices = [
      {
        name: "john-macbook",
        hostname: "john-macbook.ts.net",
        tailscaleId: "desktop-01",
        ipAddress: "100.64.0.10",
        deviceType: "desktop",
        os: "macOS",
        status: "connected",
        tags: ["production", "developer"],
        isCoordinator: false,
      },
      {
        name: "jane-laptop",
        hostname: "jane-laptop.ts.net",
        tailscaleId: "desktop-02",
        ipAddress: "100.64.0.11",
        deviceType: "desktop",
        os: "Windows",
        status: "connected",
        tags: ["production"],
        isCoordinator: false,
      },
      {
        name: "john-iphone",
        hostname: "john-iphone.ts.net",
        tailscaleId: "mobile-01",
        ipAddress: "100.64.0.20",
        deviceType: "mobile",
        os: "iOS",
        status: "connected",
        tags: ["mobile"],
        isCoordinator: false,
      },
      {
        name: "jane-iphone",
        hostname: "jane-iphone.ts.net",
        tailscaleId: "mobile-02",
        ipAddress: "100.64.0.21",
        deviceType: "mobile",
        os: "iOS",
        status: "unstable",
        tags: ["mobile"],
        isCoordinator: false,
      },
      {
        name: "prod-server",
        hostname: "prod-server.ts.net",
        tailscaleId: "server-01",
        ipAddress: "100.64.0.100",
        deviceType: "server",
        os: "Linux",
        status: "connected",
        tags: ["production", "server"],
        isCoordinator: false,
      },
      {
        name: "backup-server",
        hostname: "backup-server.ts.net",
        tailscaleId: "server-02",
        ipAddress: "100.64.0.101",
        deviceType: "server",
        os: "Linux",
        status: "disconnected",
        tags: ["backup", "server"],
        isCoordinator: false,
      },
    ];

    const createdDevices = [];
    for (const device of devices) {
      createdDevices.push(await this.createDevice(device));
    }

    // Create connections (all devices connect to coordinator)
    for (const device of createdDevices) {
      await this.createConnection({
        fromDeviceId: coordinator.id,
        toDeviceId: device.id,
        status: device.status === "connected" ? "active" : "inactive",
      });
    }

    // Create some peer-to-peer connections
    if (createdDevices.length >= 2) {
      await this.createConnection({
        fromDeviceId: createdDevices[0].id,
        toDeviceId: createdDevices[1].id,
        status: "active",
      });

      await this.createConnection({
        fromDeviceId: createdDevices[2].id,
        toDeviceId: createdDevices[4].id,
        status: "active",
      });
    }

    await this.updateNetworkStats({});
  }

  getDevices(): Promise<Device[]> {
    return Promise.resolve(Array.from(this.devices.values()));
  }

  getDevice(id: number): Promise<Device | undefined> {
    return Promise.resolve(this.devices.get(id));
  }

  getDeviceByTailscaleId(
    tailscaleId: string,
  ): Promise<Device | undefined> {
    return Promise.resolve(
      Array.from(this.devices.values()).find(
        (d) => d.tailscaleId === tailscaleId,
      ),
    );
  }

  createDevice(insertDevice: InsertDevice): Promise<Device> {
    const id = this.currentDeviceId++;
    const device: Device = {
      id,
      name: insertDevice.name,
      hostname: insertDevice.hostname,
      tailscaleId: insertDevice.tailscaleId,
      ipAddress: insertDevice.ipAddress,
      deviceType: insertDevice.deviceType,
      os: insertDevice.os,
      status: insertDevice.status,
      lastSeen: new Date(),
      tags: insertDevice.tags || [],
      isCoordinator: insertDevice.isCoordinator || false,
      x: randomInt(100, 901),
      y: randomInt(100, 701),
    };
    this.devices.set(id, device);
    return Promise.resolve(device);
  }

  updateDevice(id: number, updates: Partial<Device>): Promise<Device> {
    const device = this.devices.get(id);
    if (!device) {
      return Promise.reject(new Error(`Device with id ${id} not found`));
    }

    const updatedDevice = { ...device, ...updates, lastSeen: new Date() };
    this.devices.set(id, updatedDevice);
    return Promise.resolve(updatedDevice);
  }

  deleteDevice(id: number): Promise<void> {
    this.devices.delete(id);
    // Also delete related connections
    const connectionsToDelete: number[] = [];
    for (const [connId, conn] of this.connections) {
      if (conn.fromDeviceId === id || conn.toDeviceId === id) {
        connectionsToDelete.push(connId);
      }
    }
    for (const connId of connectionsToDelete) {
      this.connections.delete(connId);
    }
    return Promise.resolve();
  }

  getConnections(): Promise<Connection[]> {
    return Promise.resolve(Array.from(this.connections.values()));
  }

  createConnection(
    insertConnection: InsertConnection,
  ): Promise<Connection> {
    const id = this.currentConnectionId++;
    const connection: Connection = {
      ...insertConnection,
      id,
      lastUpdated: new Date(),
    };
    this.connections.set(id, connection);
    return Promise.resolve(connection);
  }

  updateConnection(
    id: number,
    updates: Partial<Connection>,
  ): Promise<Connection> {
    const connection = this.connections.get(id);
    if (!connection) {
      return Promise.reject(new Error(`Connection with id ${id} not found`));
    }

    const updatedConnection = {
      ...connection,
      ...updates,
      lastUpdated: new Date(),
    };
    this.connections.set(id, updatedConnection);
    return Promise.resolve(updatedConnection);
  }

  deleteConnection(id: number): Promise<void> {
    this.connections.delete(id);
    return Promise.resolve();
  }

  getNetworkStats(): Promise<NetworkStats> {
    return Promise.resolve(this.networkStats);
  }

  async updateNetworkStats(
    updates: Partial<NetworkStats>,
  ): Promise<NetworkStats> {
    const devices = await this.getDevices();
    const totalDevices = devices.length;
    const onlineDevices = devices.filter(
      (d) => d.status === "connected",
    ).length;
    const offlineDevices = devices.filter(
      (d) => d.status === "disconnected",
    ).length;
    const unstableDevices = devices.filter(
      (d) => d.status === "unstable",
    ).length;

    this.networkStats = {
      ...this.networkStats,
      ...updates,
      totalDevices,
      onlineDevices,
      offlineDevices,
      unstableDevices,
      lastUpdated: new Date(),
    };

    return this.networkStats;
  }

  async getNetworkTopology(): Promise<NetworkTopology> {
    const devices = await this.getDevices();
    const connections = await this.getConnections();
    const stats = await this.getNetworkStats();

    return { devices, connections, stats };
  }

  // Add method to refresh data from Tailscale API
  async refreshFromTailscale(): Promise<void> {
    // Try API first if configured
    if (isTailscaleConfigured()) {
      try {
        await this.syncWithTailscale();
        return;
      } catch (error) {
        // Never wipe a live tailnet on a transient failure: only fall
        // through to manual/sample data when the store is empty.
        if (this.devices.size > 0) throw error;
        console.log("API refresh failed, trying manual import...");
      }
    }

    // Try manual import as fallback
    const { TailscaleManualImporter } = await import("./tailscale-manual");
    const importer = new TailscaleManualImporter();
    const manualDevices = await importer.loadDevicesFromFile();
    
    if (manualDevices.length > 0) {
      console.log(`Refreshing from manual configuration (${manualDevices.length} devices)`);
      this.demoMode = false;
      this.aclLinks = [];
      this.aclWarnings = [
        "Manual device lists carry no tailnet ACL policy: no permitted links.",
      ];
      this.aclUpdatedAt = null;
      this.definedTags = [];
      this.tagLinks = [];
      this.resetPolicyState(
        "manual",
        "Manual device imports carry no tailnet policy. Paste one in the Policy panel to analyze it locally.",
      );
      
      this.devices.clear();
      this.connections.clear();
      this.currentDeviceId = 1;
      this.currentConnectionId = 1;
      
      for (const device of manualDevices) {
        await this.createDevice(device);
      }
      
      await this.updateNetworkStats({});
      
      // Create connections
      const deviceList = Array.from(this.devices.values());
      if (deviceList.length > 1) {
        const coordinator = deviceList[0];
        for (let i = 1; i < deviceList.length; i++) {
          await this.createConnection({
            fromDeviceId: coordinator.id,
            toDeviceId: deviceList[i].id,
            status: deviceList[i].status === "connected" ? "active" : "inactive",
          });
        }
      }
      
      return;
    }

    throw new Error("No data source available - create tailscale-devices.json or configure API");
  }
}

export const storage = new MemStorage();
