import { useEffect, useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { KeyRound, Eye, EyeOff } from "lucide-react";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { parseTailnetInput } from "@shared/tailnet";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";

interface TailscaleConfigStatus {
  configured: boolean;
  source: "browser" | "environment" | "none";
  credentialType: "apiKey" | "oauth" | null;
  hasApiKey: boolean;
  tailnet: string | null;
  keyLast4: string | null;
  apiBaseUrl: string;
  apiDisplayHost: string | null;
  isEmulator: boolean;
}

export type { TailscaleConfigStatus };

interface TailscaleSettingsDialogProps {
  isOpen: boolean;
  onClose: () => void;
}

export function TailscaleSettingsDialog({
  isOpen,
  onClose,
}: TailscaleSettingsDialogProps) {
  const { toast } = useToast();
  const [authType, setAuthType] = useState<"apiKey" | "oauth">("apiKey");
  const [apiKey, setApiKey] = useState("");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [tailnet, setTailnet] = useState("");
  const [showSecret, setShowSecret] = useState(false);

  const { data: status, refetch } = useQuery<TailscaleConfigStatus>({
    queryKey: ["/api/config/tailscale"],
  });

  // Prefill the tailnet and credential style when the dialog opens; the
  // secret itself is never sent back to the browser, so credential fields
  // always start empty. A stored "-" tailnet means "auto" (OAuth shorthand)
  // and is shown as blank.
  useEffect(() => {
    if (isOpen) {
      setApiKey("");
      setClientId("");
      setClientSecret("");
      setShowSecret(false);
      if (status?.credentialType === "oauth") {
        setAuthType("oauth");
      } else if (status?.credentialType === "apiKey") {
        setAuthType("apiKey");
      }
      if (status?.tailnet && status.tailnet !== "-") {
        setTailnet(status.tailnet);
      } else {
        setTailnet("");
      }
      void refetch();
    }
  }, [isOpen, status?.tailnet, status?.credentialType, refetch]);

  const saveMutation = useMutation({
    // The server normalizes again, but send the parsed tailnet so the
    // success path and error messages already reflect what is stored.
    mutationFn: () => {
      const normalizedTailnet = parseTailnetInput(tailnet);
      const body =
        authType === "oauth"
          ? {
              type: "oauth" as const,
              clientId: clientId.trim(),
              clientSecret: clientSecret.trim(),
              // Tailnet is optional for OAuth: omit it to use the `-`
              // shorthand (the token already belongs to one tailnet).
              ...(normalizedTailnet ? { tailnet: normalizedTailnet } : {}),
            }
          : {
              type: "apiKey" as const,
              apiKey,
              tailnet: normalizedTailnet,
            };
      return apiRequest("PUT", "/api/config/tailscale", body);
    },
    onSuccess: async () => {
      toast({
        title: "Credentials saved",
        description:
          authType === "oauth"
            ? "Tailscale OAuth client verified and network refreshed."
            : "Tailscale API key verified and network refreshed.",
      });
      setApiKey("");
      setClientId("");
      setClientSecret("");
      await queryClient.invalidateQueries({
        queryKey: ["/api/network/topology"],
      });
      await queryClient.invalidateQueries({
        queryKey: ["/api/config/tailscale"],
      });
      onClose();
    },
    onError: (error: Error) => {
      toast({
        title: "Could not save credentials",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const clearMutation = useMutation({
    mutationFn: () => apiRequest("DELETE", "/api/config/tailscale"),
    onSuccess: async () => {
      toast({
        title: "Credentials cleared",
        description: "Reverted to environment variables (or demo mode).",
      });
      setApiKey("");
      await queryClient.invalidateQueries({
        queryKey: ["/api/network/topology"],
      });
      await queryClient.invalidateQueries({
        queryKey: ["/api/config/tailscale"],
      });
      onClose();
    },
    onError: (error: Error) => {
      toast({
        title: "Could not clear credentials",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const canSave =
    (authType === "oauth"
      ? clientId.trim().length >= 4 && clientSecret.trim().length >= 10
      : apiKey.trim().length >= 10 &&
        parseTailnetInput(tailnet).length > 0) &&
    !saveMutation.isPending;

  // Live feedback when a full device name was detected and shortened.
  const parsedTailnet = parseTailnetInput(tailnet);
  const showParsedNote =
    tailnet.trim().length > 0 && parsedTailnet !== tailnet.trim();

  return (
    <Dialog open={isOpen} onOpenChange={onClose}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <KeyRound className="h-4 w-4" />
            Tailscale connection
          </DialogTitle>
          <DialogDescription>
            Connect with a Tailscale API key or a scoped OAuth client.
            Credentials are kept in server memory only and never stored
            on disk.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="flex items-center gap-2 text-sm">
            <span className="text-muted-foreground">Status:</span>
            {status?.configured ? (
              <Badge variant="default">
                {status.isEmulator
                  ? `Emulator @ ${status.apiDisplayHost ?? "localhost"}`
                  : status.source === "browser"
                    ? "Configured in browser"
                    : "Configured via environment"}
                {status.credentialType === "oauth" ? " · OAuth" : ""}
                {status.keyLast4 ? ` ••••${status.keyLast4}` : ""}
              </Badge>
            ) : (
              <Badge variant="secondary">Demo mode (not configured)</Badge>
            )}
          </div>

          <div
            className="flex gap-2"
            role="radiogroup"
            aria-label="Credential type"
          >
            <Button
              type="button"
              size="sm"
              variant={authType === "apiKey" ? "default" : "outline"}
              className="flex-1"
              aria-checked={authType === "apiKey"}
              role="radio"
              onClick={() => {
                setAuthType("apiKey");
              }}
            >
              API key
            </Button>
            <Button
              type="button"
              size="sm"
              variant={authType === "oauth" ? "default" : "outline"}
              className="flex-1"
              aria-checked={authType === "oauth"}
              role="radio"
              onClick={() => {
                setAuthType("oauth");
              }}
            >
              OAuth client
            </Button>
          </div>

          {authType === "apiKey" ? (
            <div className="space-y-2">
              <Label htmlFor="tailscale-api-key">API key</Label>
              <Input
                id="tailscale-api-key"
                type={showSecret ? "text" : "password"}
                value={apiKey}
                onChange={(e) => {
                  setApiKey(e.target.value);
                }}
                placeholder="tskey-api-…"
                autoComplete="off"
                spellCheck={false}
              />
              <div className="flex items-center space-x-2">
                <Checkbox
                  id="show-tailscale-secret"
                  checked={showSecret}
                  onCheckedChange={(checked) => {
                    setShowSecret(checked === true);
                  }}
                />
                <label htmlFor="show-tailscale-secret" className="text-sm">
                  Make secret visible
                </label>
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              <div className="space-y-2">
                <Label htmlFor="tailscale-oauth-client-id">Client ID</Label>
                <Input
                  id="tailscale-oauth-client-id"
                  type="text"
                  value={clientId}
                  onChange={(e) => {
                    setClientId(e.target.value);
                  }}
                  placeholder="your-oauth-client-id"
                  autoComplete="off"
                  spellCheck={false}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="tailscale-oauth-client-secret">
                  Client secret
                </Label>
                <Input
                  id="tailscale-oauth-client-secret"
                  type={showSecret ? "text" : "password"}
                  value={clientSecret}
                  onChange={(e) => {
                    setClientSecret(e.target.value);
                  }}
                  placeholder="tskey-client-…"
                  autoComplete="off"
                  spellCheck={false}
                />
                <div className="flex items-center space-x-2">
                  <Checkbox
                    id="show-tailscale-secret"
                    checked={showSecret}
                    onCheckedChange={(checked) => {
                      setShowSecret(checked === true);
                    }}
                  />
                  <label htmlFor="show-tailscale-secret" className="text-sm">
                    Make secret visible
                  </label>
                </div>
                <p className="text-xs text-muted-foreground">
                  Admin console → Trust credentials → OAuth. The server
                  exchanges these for short-lived access tokens (a
                  read-only client covers the whole dashboard).
                </p>
              </div>
            </div>
          )}

          <div className="space-y-2">
            <Label htmlFor="tailscale-tailnet">Tailnet name</Label>
            <Input
              id="tailscale-tailnet"
              type="text"
              value={tailnet}
              onChange={(e) => {
                setTailnet(e.target.value);
              }}
              placeholder={
                authType === "oauth"
                  ? "optional for OAuth (defaults to the token's tailnet)"
                  : "your-tailnet or device.your-tailnet.ts.net"
              }
              autoComplete="off"
              spellCheck={false}
            />
            {showParsedNote ? (
              <p
                className="text-xs text-muted-foreground"
                data-testid="tailnet-parsed-note"
              >
                Full device name detected — will connect to tailnet:{" "}
                <span className="font-mono font-medium text-foreground">
                  {parsedTailnet}
                </span>
              </p>
            ) : authType === "oauth" ? (
              <p className="text-xs text-muted-foreground">
                Leave blank to use the tailnet the OAuth token belongs to.
              </p>
            ) : (
              <p className="text-xs text-muted-foreground">
                Found in the admin console URL or your device hostnames
                (device.your-tailnet.ts.net).
              </p>
            )}
          </div>

          <div className="flex items-center gap-2 pt-2">
            <Button
              className="flex-1"
              disabled={!canSave}
              onClick={() => {
                saveMutation.mutate();
              }}
            >
              {showSecret ? (
                <Eye className="h-4 w-4 mr-2" />
              ) : (
                <EyeOff className="h-4 w-4 mr-2" />
              )}
              {saveMutation.isPending ? "Verifying…" : "Save & connect"}
            </Button>
            {status?.source === "browser" && (
              <Button
                variant="outline"
                disabled={clearMutation.isPending}
                onClick={() => {
                  clearMutation.mutate();
                }}
              >
                Forget
              </Button>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
