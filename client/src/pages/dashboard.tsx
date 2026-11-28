import { useState, useEffect, useCallback, useMemo } from "react";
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
import { DeviceModal } from "@/components/DeviceModal";
import { DeviceChart } from "@/components/DeviceChart";
import { TailscaleSettingsDialog } from "@/components/TailscaleSettingsDialog";
import { PolicyPanel } from "@/components/PolicyPanel";
import type { TailscaleConfigStatus } from "@/components/TailscaleSettingsDialog";
import { useWebSocket } from "@/hooks/useWebSocket";
import { useTheme } from "@/components/ThemeProvider";
import { getTailnetDisplay, shortDeviceName } from "@/lib/networkUtils";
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
  Device,
  NetworkTopology as NetworkTopologyType,
  AclState,
  PolicyState,
} from "@shared/schema";

interface Notification {
  id: string;
  title: string;
  description?: string;
  time: string;
  read: boolean;
  variant: "info" | "success" | "destructive";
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
            id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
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

  const { isConnected, lastMessage } = useWebSocket();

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
    <div className="h-screen flex flex-col overflow-hidden bg-background">
      {/* Header */}
      <header className="shrink-0 border-b bg-card/50 backdrop-blur supports-[backdrop-filter]:bg-card/50">
        <div className="flex h-16 items-center px-6">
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
              <div
                className={`w-2 h-2 rounded-full ${isConnected ? "bg-connected-green" : "bg-error-red"}`}
              />
              <span>{isConnected ? "Connected" : "Disconnected"}</span>
            </div>
          </div>

          <div className="flex items-center space-x-4 ml-auto">
            <Button
              variant="outline"
              size="icon"
              className="relative"
              onClick={() => setPolicyOpen(true)}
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
              onClick={() => refreshMutation.mutate()}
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
              onClick={() => setSettingsOpen(true)}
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
            aclLinks={aclState?.links ?? []}
            filters={nodeFilters}
            onChange={setNodeFilters}
            visibleIds={visibleIds}
            definedTags={aclState?.definedTags ?? []}
            onCollapse={toggleSidebar}
          />
        )}

        {/* Main Content */}
        <main className="flex-1 flex flex-col min-h-0">
          <Tabs
            defaultValue="topology"
            className="w-full flex-1 min-h-0 flex flex-col"
          >
            {/* Tab Navigation */}
            <div className="shrink-0 border-b bg-card/50 backdrop-blur supports-[backdrop-filter]:bg-card/50">
              <div className="px-6 py-4">
                <TabsList className="grid w-full grid-cols-3">
                  <TabsTrigger
                    value="topology"
                    className="flex items-center space-x-2"
                  >
                    <Network className="h-4 w-4" />
                    <span>Network Topology</span>
                  </TabsTrigger>
                  <TabsTrigger
                    value="tags"
                    className="flex items-center space-x-2"
                  >
                    <Tags className="h-4 w-4" />
                    <span>Tag Topology</span>
                  </TabsTrigger>
                  <TabsTrigger
                    value="chart"
                    className="flex items-center space-x-2"
                  >
                    <ChartColumn className="h-4 w-4" />
                    <span>Device Chart</span>
                  </TabsTrigger>
                </TabsList>
              </div>
            </div>

            <TabsContent value="topology" className="mt-6 px-6 flex-1 min-h-0">
              <div className="h-full">
                <NetworkTopology
                  devices={visibleDevices}
                  connections={visibleConnections}
                  aclLinks={aclState?.links ?? []}
                  aclWarnings={aclState?.warnings ?? []}
                  aclUpdatedAt={aclState?.updatedAt ?? null}
                  onDeviceClick={setSelectedDevice}
                />
              </div>
            </TabsContent>

            <TabsContent value="tags" className="mt-6 px-6 flex-1 min-h-0">
              <div className="h-full">
                <TagTopology
                  devices={visibleDevices}
                  connections={visibleConnections}
                  aclLinks={aclState?.links ?? []}
                  aclWarnings={aclState?.warnings ?? []}
                  aclUpdatedAt={aclState?.updatedAt ?? null}
                  definedTags={visibleDefinedTags}
                  serverTagLinks={aclState?.tagLinks ?? null}
                  onDeviceClick={setSelectedDevice}
                />
              </div>
            </TabsContent>

            <TabsContent value="chart" className="mt-6 px-6 flex-1 min-h-0">
              <div className="p-6 space-y-4 h-full overflow-y-auto">
                <DeviceChart devices={visibleDevices} />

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
                          onClick={() => setSelectedDevice(device)}
                          className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-muted/50 transition-colors"
                        >
                          <span
                            className={`h-2.5 w-2.5 rounded-full shrink-0 ${
                              device.status === "connected"
                                ? "bg-connected-green"
                                : device.status === "unstable"
                                  ? "bg-warning-yellow"
                                  : "bg-muted-foreground"
                            }`}
                          />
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
                          <Badge
                            variant={
                              device.status === "connected"
                                ? "default"
                                : device.status === "unstable"
                                  ? "destructive"
                                  : "secondary"
                            }
                            className="capitalize"
                          >
                            {device.status}
                          </Badge>
                          <ChevronRight className="h-4 w-4 text-muted-foreground shrink-0" />
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </TabsContent>
          </Tabs>
        </main>
      </div>

      {/* Device Details Modal */}
      {selectedDevice ? (
        <DeviceModal
          device={selectedDevice}
          isOpen={true}
          onClose={() => setSelectedDevice(null)}
        />
      ) : null}

      {/* Tailscale connection settings */}
      <TailscaleSettingsDialog
        isOpen={settingsOpen}
        onClose={() => setSettingsOpen(false)}
      />

      {/* Tailnet policy analysis */}
      <PolicyPanel
        isOpen={policyOpen}
        onClose={() => setPolicyOpen(false)}
        state={policyState}
      />
    </div>
  );
}
