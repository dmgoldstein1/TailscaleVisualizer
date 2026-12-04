import { Suspense, lazy, useState, useEffect, useCallback, useMemo } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Bell, Sun, Moon, Network, RefreshCw, Settings, ChartColumn, ChevronRight, ShieldCheck, Tags, PanelLeftOpen } from "lucide-react";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { NetworkTopology } from "@/components/NetworkTopology";
import { TagTopology } from "@/components/TagTopology";
import { Sidebar } from "@/components/Sidebar";
import type { TailscaleConfigStatus } from "@/components/TailscaleSettingsDialog";
import { useWebSocket } from "@/hooks/useWebSocket";
import { useTheme } from "@/hooks/use-theme";
import { getTailnetDisplay, shortDeviceName, shortTagName } from "@/lib/networkUtils";
import { aclSpecKey } from "@/lib/aclSpecs";
import { formatDistanceToNow } from "date-fns";
import {
  activityFromUpdate,
} from "@/lib/activity";
import {
  applyNodeFilters,
  defaultNodeFilters,
  filterConnections,
} from "@/lib/nodeFilters";
import type {
  AclLink,
  Device,
  NetworkTopology as NetworkTopologyType,
  AclState,
  PolicyState,
} from "@shared/schema";

const DeviceModal = lazy(() =>
  import("@/components/DeviceModal").then((m) => ({ default: m.DeviceModal })),
);
const DeviceChart = lazy(() =>
  import("@/components/DeviceChart").then((m) => ({ default: m.DeviceChart })),
);
const TailscaleSettingsDialog = lazy(() =>
  import("@/components/TailscaleSettingsDialog").then((m) => ({
    default: m.TailscaleSettingsDialog,
  })),
);
const PolicyPanel = lazy(() =>
  import("@/components/PolicyPanel").then((m) => ({ default: m.PolicyPanel })),
);

const EMPTY_ACL_LINKS: AclLink[] = [];
const EMPTY_WARNINGS: string[] = [];
const EMPTY_TAGS: string[] = [];

interface Notification {
  id: string;
  title: string;
  description?: string;
  time: string;
  read: boolean;
  variant: "info" | "success" | "destructive";
}

function randomHexId(): string {
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export default function Dashboard() {
  const { theme, toggleTheme } = useTheme();
  const [selectedDevice, setSelectedDevice] = useState<Device | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [policyOpen, setPolicyOpen] = useState(false);
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const [nodeFilters, setNodeFilters] = useState(defaultNodeFilters);
  // Sidebar collapse: a slim rail replaces the filter panel. Persisted
  // so the choice survives reloads, like the other view preferences.
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(
    () => localStorage.getItem("tailscale-viz-sidebar-collapsed") === "1",
  );
  const { toast } = useToast();

  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem("tailscale-viz-sidebar-collapsed", next ? "1" : "0");
      } catch {
        // Storage full/blocked: keep the in-memory state only.
      }
      return next;
    });
  }, []);

  const unreadCount = notifications.filter((n) => !n.read).length;

  const pushNotification = useCallback(
    (n: Omit<Notification, "id" | "time" | "read">) => {
      setNotifications((prev) =>
        [
          {
            ...n,
            id: `${Date.now()}-${randomHexId()}`,
            time: new Date().toISOString(),
            read: false,
          },
          ...prev,
        ].slice(0, 20),
      );
    },
    [],
  );

  const markAllNotificationsRead = useCallback(() => {
    setNotifications((prev) => prev.map((n) => ({ ...n, read: true })));
  }, []);

  const clearNotifications = useCallback(() => {
    setNotifications([]);
  }, []);

  const { data: topology, refetch } = useQuery<NetworkTopologyType>({
    queryKey: ["/api/network/topology"],
    // Backstop for missed real-time pushes: re-read server state every
    // minute. Cheap (no Tailscale API call); the server polls the API
    // itself and broadcasts immediately when anything changes.
    refetchInterval: 60000,
  });

  const { data: configStatus } = useQuery<TailscaleConfigStatus>({
    queryKey: ["/api/config/tailscale"],
  });

  // ACL-permitted links (directed pairs from the tailnet policy file).
  // Refreshed on demand and whenever the topology snapshot changes.
  const { data: aclState } = useQuery<AclState>({
    queryKey: ["/api/network/acl"],
  });

  // Tailnet policy analysis: findings, reachability, comments, quarantine.
  const { data: policyState } = useQuery<PolicyState>({
    queryKey: ["/api/policy"],
  });
  const policyErrorCount = policyState?.analysis?.report?.counts?.error ?? 0;

  const refreshMutation = useMutation({
    mutationFn: () => apiRequest("POST", "/api/network/refresh"),
    onSuccess: () => {
      toast({
        title: "Network Refreshed",
        description: "Successfully updated network data from Tailscale API",
      });
      pushNotification({
        title: "Network refreshed",
        description: "Successfully updated network data from Tailscale API",
        variant: "success",
      });
      void queryClient.invalidateQueries({ queryKey: ["/api/network/topology"] });
    },
    onError: (error: Error) => {
      toast({
        title: "Refresh Failed",
        description: error.message || "Failed to refresh network data",
        variant: "destructive",
      });
      pushNotification({
        title: "Refresh failed",
        description: error.message || "Failed to refresh network data",
        variant: "destructive",
      });
    },
  });

  const { lastMessage } = useWebSocket();

  // Handle real-time updates
  useEffect(() => {
    if (!lastMessage) return;
    try {
      const message = JSON.parse(lastMessage) as { type?: string; data?: unknown };

      if (
        message.type === "device_status" ||
        message.type === "stats_updated" ||
        message.type === "initial_topology"
      ) {
        void refetch();
        // Membership changes can alter which ACL edges apply.
        if (message.type === "initial_topology") {
          void queryClient.invalidateQueries({ queryKey: ["/api/network/acl"] });
          void queryClient.invalidateQueries({ queryKey: ["/api/policy"] });
        }
      }

      if (message.type === "policy_updated") {
        void queryClient.invalidateQueries({ queryKey: ["/api/policy"] });
        void queryClient.invalidateQueries({ queryKey: ["/api/network/acl"] });
        pushNotification({
          title: "Policy updated",
          description: "Tailnet policy refreshed and re-analyzed",
          variant: "info",
        });
      }

      const entry = activityFromUpdate(message);
      if (entry) {
        pushNotification({
          title: entry.message,
          variant: entry.type === "disconnected" ? "destructive" : "info",
        });
      }
    } catch {
      // Ignore malformed WebSocket payloads
    }
  }, [lastMessage, refetch, pushNotification]);

  // Node membership for the graph: the left panel's facets (status,
  // device type, tags, connection kind, per-node toggles) AND together.
  // Connections touching a removed node are dropped as well so no edge
  // ever dangles off a missing endpoint.
  const visibleDevices = useMemo(
    () =>
      topology
        ? applyNodeFilters(topology.devices, aclState?.links ?? [], nodeFilters)
        : [],
    [topology, aclState, nodeFilters],
  );
  const visibleIds = useMemo(
    () => new Set(visibleDevices.map((d) => d.id)),
    [visibleDevices],
  );
  const visibleConnections = useMemo(
    () => (topology ? filterConnections(topology.connections, visibleIds) : []),
    [topology, visibleIds],
  );

  // Policy-defined tags minus the hidden facet entries (compared
  // case-insensitively — a hidden device-reported spelling also hides
  // the same policy-declared tag node).
  const visibleDefinedTags = useMemo(() => {
    const hidden = new Set(nodeFilters.hiddenTags.map((t) => t.toLowerCase()));
    return (aclState?.definedTags ?? []).filter(
      (t) => !hidden.has(t.toLowerCase()),
    );
  }, [aclState, nodeFilters.hiddenTags]);

  // Union of all ACL spec keys across device links and tag links so every
  // protocol/port keeps identical colors between Network and Tag Topology.
  const globalAclSpecKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const l of aclState?.links ?? []) {
      keys.add(aclSpecKey(l.proto, l.ports));
    }
    for (const l of aclState?.tagLinks ?? []) {
      keys.add(aclSpecKey(l.proto, l.ports));
    }
    return [...keys];
  }, [aclState]);

  if (!topology) {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center">
        <div className="text-center">
          <Network className="h-12 w-12 text-primary mx-auto mb-4" />
          <p className="text-muted-foreground">Loading network topology...</p>
        </div>
      </div>
    );
  }

  return (
    <Tabs
      defaultValue="topology"
      className="h-screen flex flex-col gap-0 overflow-hidden bg-background"
    >
      {/* Header */}
      <header className="shrink-0 border-b bg-card/95">
        <div className="flex h-16 items-center px-6 gap-6">
            <div className="flex items-center space-x-4">
              <h1 className="text-xl font-semibold">Tailscale Network</h1>
              <div className="flex items-center space-x-2 text-sm text-muted-foreground">
              <span title={configStatus?.apiBaseUrl}>
                {configStatus?.isEmulator
                  ? `Emulator @ ${configStatus.apiDisplayHost ?? "localhost"} · ${getTailnetDisplay(
                      topology.devices,
                      configStatus?.tailnet,
                    )}`
                  : getTailnetDisplay(
                      topology.devices,
                      configStatus?.tailnet,
                    )}
              </span>
            </div>
          </div>

          {/* View tabs share the header row to leave more room for the chart */}
          <TabsList className="inline-flex shrink-0 items-center w-fit">
            <TabsTrigger value="topology" className="flex items-center justify-center space-x-2 px-3 whitespace-nowrap">
              <Network className="h-4 w-4 shrink-0" />
              <span>Network Topology</span>
            </TabsTrigger>
            <TabsTrigger value="tags" className="flex items-center justify-center space-x-2 px-3 whitespace-nowrap">
              <Tags className="h-4 w-4 shrink-0" />
              <span>Tag Topology</span>
            </TabsTrigger>
            <TabsTrigger value="chart" className="flex items-center justify-center space-x-2 px-3 whitespace-nowrap">
              <ChartColumn className="h-4 w-4 shrink-0" />
              <span>Device Chart</span>
            </TabsTrigger>
          </TabsList>

          <div className="flex items-center space-x-4 ml-auto">
            <Button
              variant="outline"
              size="icon"
              className="relative"
              onClick={() => {
                setPolicyOpen(true);
              }}
              title="Tailnet policy analysis"
            >
              <ShieldCheck className="h-4 w-4" />
              {policyErrorCount > 0 && (
                <Badge
                  variant="destructive"
                  className="absolute -top-2 -right-2 h-5 min-w-5 rounded-full px-1 flex items-center justify-center text-xs"
                >
                  {policyErrorCount}
                </Badge>
              )}
            </Button>

            <Button
              variant="outline"
              size="icon"
              onClick={() => {
                refreshMutation.mutate();
              }}
              disabled={refreshMutation.isPending}
              title="Refresh from Tailscale API"
            >
              <RefreshCw
                className={`h-4 w-4 ${refreshMutation.isPending ? "animate-spin" : ""}`}
              />
            </Button>

            <Button
              variant="outline"
              size="icon"
              onClick={() => {
                setSettingsOpen(true);
              }}
              title="Tailscale connection settings"
            >
              <Settings className="h-4 w-4" />
            </Button>

            <Button variant="outline" size="icon" onClick={toggleTheme}>
              {theme === "dark" ? (
                <Sun className="h-4 w-4" />
              ) : (
                <Moon className="h-4 w-4" />
              )}
            </Button>

            <DropdownMenu
              onOpenChange={(open) => {
                if (open) markAllNotificationsRead();
              }}
            >
              <DropdownMenuTrigger asChild>
                <Button
                  variant="outline"
                  size="icon"
                  className="relative"
                  title="Notifications"
                >
                  <Bell className="h-4 w-4" />
                  {unreadCount > 0 && (
                    <Badge className="absolute -top-2 -right-2 h-5 w-5 rounded-full p-0 flex items-center justify-center text-xs">
                      {unreadCount}
                    </Badge>
                  )}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-80">
                <DropdownMenuLabel className="flex items-center justify-between">
                  <span>Notifications</span>
                  {notifications.length > 0 && (
                    <button
                      type="button"
                      onClick={clearNotifications}
                      className="text-xs font-normal text-muted-foreground hover:text-foreground"
                    >
                      Clear
                    </button>
                  )}
                </DropdownMenuLabel>
                <DropdownMenuSeparator />
                {notifications.length === 0 ? (
                  <p className="px-2 py-4 text-sm text-muted-foreground">
                    No notifications yet. Device changes and refresh results
                    will appear here.
                  </p>
                ) : (
                  <div className="max-h-80 overflow-y-auto">
                    {notifications.map((n) => (
                      <div
                        key={n.id}
                        className="flex items-start gap-2 px-2 py-2"
                      >
                        <span
                          className={`mt-1.5 h-2 w-2 rounded-full shrink-0 ${
                            n.variant === "destructive"
                              ? "bg-error-red"
                              : n.variant === "success"
                                ? "bg-connected-green"
                                : "bg-warning-yellow"
                          }`}
                        />
                        <div className="flex-1 min-w-0">
                          <p className="text-sm font-medium leading-tight">
                            {n.title}
                          </p>
                          {n.description && (
                            <p className="text-xs text-muted-foreground truncate">
                              {n.description}
                            </p>
                          )}
                          <p className="text-xs text-muted-foreground">
                            {formatDistanceToNow(new Date(n.time), {
                              addSuffix: true,
                            })}
                          </p>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
      </header>

      <div className="flex flex-1 min-h-0 items-stretch">
        {/* Node filter panel: collapsible, scrolls independently */}
        {sidebarCollapsed ? (
          <div className="w-11 shrink-0 bg-card border-r flex flex-col items-center pt-3">
            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8"
              onClick={toggleSidebar}
              aria-label="Expand node filters panel"
              title="Expand node filters panel"
            >
              <PanelLeftOpen className="h-4 w-4" />
            </Button>
          </div>
        ) : (
          <Sidebar
            devices={topology.devices}
            aclLinks={aclState?.links ?? EMPTY_ACL_LINKS}
            filters={nodeFilters}
            onChange={setNodeFilters}
            visibleIds={visibleIds}
            definedTags={aclState?.definedTags ?? EMPTY_TAGS}
            onCollapse={toggleSidebar}
          />
        )}

        {/* Main Content */}
        <main className="flex-1 flex flex-col min-h-0 min-w-0 overflow-hidden">
          <div className="w-full flex-1 min-h-0 min-w-0 flex flex-col">
            <TabsContent value="topology" className="mt-3 px-6 pb-3 flex-1 min-h-0">
              <div className="h-full">
                <NetworkTopology
                  devices={visibleDevices}
                  connections={visibleConnections}
                  aclLinks={aclState?.links ?? EMPTY_ACL_LINKS}
                  aclWarnings={aclState?.warnings ?? EMPTY_WARNINGS}
                  aclUpdatedAt={aclState?.updatedAt ?? null}
                  globalSpecKeys={globalAclSpecKeys}
                  onDeviceClick={setSelectedDevice}
                />
              </div>
            </TabsContent>

            <TabsContent value="tags" className="mt-3 px-6 pb-3 flex-1 min-h-0">
              <div className="h-full">
                <TagTopology
                  devices={visibleDevices}
                  connections={visibleConnections}
                  aclLinks={aclState?.links ?? EMPTY_ACL_LINKS}
                  aclWarnings={aclState?.warnings ?? EMPTY_WARNINGS}
                  aclUpdatedAt={aclState?.updatedAt ?? null}
                  definedTags={visibleDefinedTags}
                  serverTagLinks={aclState?.tagLinks ?? null}
                  globalSpecKeys={globalAclSpecKeys}
                  onDeviceClick={setSelectedDevice}
                />
              </div>
            </TabsContent>

            <TabsContent value="chart" className="mt-3 px-6 pb-3 flex-1 min-h-0">
              <div className="p-6 space-y-4 h-full overflow-y-auto">
                <Suspense
                  fallback={
                    <div className="h-[240px] flex items-center justify-center text-sm text-muted-foreground">
                      Loading charts…
                    </div>
                  }
                >
                  <DeviceChart devices={visibleDevices} />
                </Suspense>

                <div className="space-y-2">
                  <h3 className="text-md font-medium">
                    Devices ({visibleDevices.length})
                  </h3>
                  {visibleDevices.length === 0 ? (
                    <p className="text-sm text-muted-foreground">
                      No devices match the current filters.
                    </p>
                  ) : (
                    <div className="rounded-lg border divide-y">
                      {visibleDevices.map((device) => (
                        <button
                          key={device.id}
                          type="button"
                          onClick={() => {
                            setSelectedDevice(device);
                          }}
                          className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-muted/50 transition-colors"
                        >
                          <span className="flex-1 min-w-0">
                            <span className="block text-sm font-medium truncate">
                              {shortDeviceName(device.name)}
                            </span>
                            <span className="block text-xs text-muted-foreground truncate">
                              {device.hostname}
                            </span>
                          </span>
                          <span className="hidden md:block text-xs font-mono text-muted-foreground">
                            {device.ipAddress}
                          </span>
                          <span className="hidden sm:block text-xs text-muted-foreground capitalize">
                            {device.deviceType} • {device.os}
                          </span>
                          <span className="hidden lg:flex flex-wrap gap-1 justify-end max-w-[220px]">
                            {(device.tags ?? []).map((t) => (
                              <Badge key={t} variant="outline" className="text-[11px]">
                                {shortTagName(t)}
                              </Badge>
                            ))}
                          </span>
                          <ChevronRight className="h-4 w-4 text-muted-foreground shrink-0" />
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </TabsContent>
          </div>
        </main>
      </div>

      {/* Device Details Modal */}
      {selectedDevice ? (
        <Suspense fallback={null}>
          <DeviceModal
            device={selectedDevice}
            isOpen={true}
            onClose={() => {
              setSelectedDevice(null);
            }}
          />
        </Suspense>
      ) : null}

      {/* Tailscale connection settings */}
      {settingsOpen ? (
        <Suspense fallback={null}>
          <TailscaleSettingsDialog
            isOpen={true}
            onClose={() => {
              setSettingsOpen(false);
            }}
          />
        </Suspense>
      ) : null}

      {/* Tailnet policy analysis */}
      {policyOpen ? (
        <Suspense fallback={null}>
          <PolicyPanel
            isOpen={true}
            onClose={() => {
              setPolicyOpen(false);
            }}
            state={policyState}
          />
        </Suspense>
      ) : null}
    </Tabs>
  );
}
