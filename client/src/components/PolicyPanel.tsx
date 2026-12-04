import { useEffect, useMemo, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import {
  AlertTriangle,
  Beaker,
  CheckCircle2,
  FileCode2,
  Info,
  MessageSquare,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Upload,
  XCircle,
} from "lucide-react";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import type {
  PolicyAnalysisResult,
  PolicyCheckResponse,
  PolicyFinding,
  PolicyReachability,
  PolicySeverity,
  PolicyState,
  PolicyValidateResponse,
} from "@shared/policy";

interface PolicyPanelProps {
  isOpen: boolean;
  onClose: () => void;
  state: PolicyState | undefined;
}

const SEVERITY_ORDER: PolicySeverity[] = ["error", "warn", "info"];

const SEVERITY_STYLES: Record<
  PolicySeverity,
  { badge: "destructive" | "default" | "secondary"; icon: typeof XCircle; label: string }
> = {
  error: { badge: "destructive", icon: XCircle, label: "error" },
  warn: { badge: "default", icon: AlertTriangle, label: "warn" },
  info: { badge: "secondary", icon: Info, label: "info" },
};

function severityLabel(counts: Record<PolicySeverity, number> | undefined) {
  if (!counts) return "No analysis";
  const parts = SEVERITY_ORDER.filter((s) => counts[s] > 0).map(
    (s) => `${counts[s]} ${s}`,
  );
  return parts.length > 0 ? parts.join(" · ") : "clean";
}

function FindingRow({ finding }: { finding: PolicyFinding }) {
  const style = Object.prototype.hasOwnProperty.call(
    SEVERITY_STYLES,
    finding.severity,
  )
    ? SEVERITY_STYLES[finding.severity]
    : SEVERITY_STYLES.info;
  const Icon = style.icon;
  return (
    <div className="rounded-md border bg-card p-3">
      <div className="flex items-start gap-2">
        <Icon
          className={cn(
            "mt-0.5 h-4 w-4 shrink-0",
            finding.severity === "error"
              ? "text-destructive"
              : finding.severity === "warn"
                ? "text-warning-yellow"
                : "text-muted-foreground",
          )}
        />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <code className="rounded bg-muted px-1.5 py-0.5 text-xs font-medium">
              {finding.rule}
            </code>
            {finding.line ? (
              <span className="text-xs text-muted-foreground">
                line {finding.line}
              </span>
            ) : null}
            {finding.path ? (
              <span className="truncate font-mono text-xs text-muted-foreground">
                {finding.path}
              </span>
            ) : null}
          </div>
          <p className="text-sm">{finding.message}</p>
          {finding.hint ? (
            <p className="text-xs text-muted-foreground">→ {finding.hint}</p>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function ReachabilityRow({ row }: { row: PolicyReachability }) {
  return (
    <div className="rounded-md border bg-card p-3 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <code className="text-sm font-medium">{row.tag}</code>
        {row.no_outbound ? (
          <Badge variant="secondary" className="text-xs">
            no outbound
          </Badge>
        ) : null}
        {row.unreachable ? (
          <Badge variant="destructive" className="text-xs">
            unreachable
          </Badge>
        ) : null}
      </div>
      <div className="grid gap-1 text-xs sm:grid-cols-2">
        <div>
          <span className="text-muted-foreground">Can reach: </span>
          {row.can_reach.length > 0 ? row.can_reach.join(", ") : "nothing"}
        </div>
        <div>
          <span className="text-muted-foreground">Reachable from: </span>
          {row.reachable_from.length > 0 ? row.reachable_from.join(", ") : "nothing"}
        </div>
      </div>
    </div>
  );
}

function EmptyAnalysis({ state }: { state: PolicyState | undefined }) {
  return (
    <div className="rounded-md border bg-card p-6">
      <div className="flex items-start gap-3">
        <Info className="mt-0.5 h-5 w-5 text-muted-foreground" />
        <div className="space-y-1 text-sm">
          <p className="font-medium">No policy analysis yet</p>
          <p className="text-muted-foreground">
            {state?.available
              ? "The live policy was loaded but the analyzer did not produce a report."
              : "Connect with Tailscale credentials to load the live policy, or paste a policy in the Policy tab and choose Analyze draft."}
          </p>
          {state?.error ? (
            <p className="text-destructive">{state.error}</p>
          ) : null}
          {state?.warnings?.length ? (
            <ul className="list-disc pl-4 text-xs text-muted-foreground">
              {state.warnings.map((warning, index) => (
                <li key={index}>{warning}</li>
              ))}
            </ul>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export function PolicyPanel({ isOpen, onClose, state }: PolicyPanelProps) {
  const { toast } = useToast();
  const [draft, setDraft] = useState("");
  const [draftAnalysis, setDraftAnalysis] =
    useState<PolicyAnalysisResult | null>(null);
  const [draftHash, setDraftHash] = useState<string | null>(null);
  const [loadedHash, setLoadedHash] = useState<string | null>(null);
  const [loadedText, setLoadedText] = useState("");
  const [notice, setNotice] = useState<{
    kind: "ok" | "error" | "info";
    text: string;
    details?: unknown;
  } | null>(null);

  // Load the live policy once per live revision. A refresh that arrives
  // while a draft is being edited does not clobber the editor.
  useEffect(() => {
    if (!state) return;
    if (state.hash === loadedHash) return;
    const liveText = state.policyText ?? "";
    const pristine = draft === loadedText || draft.trim() === "";
    setLoadedHash(state.hash);
    setLoadedText(liveText);
    if (!pristine) return;
    setDraft(liveText);
    setDraftAnalysis(null);
    setDraftHash(state.hash);
    setNotice(null);
  }, [state, loadedHash, draft, loadedText]);

  const analysis = useMemo<PolicyAnalysisResult | null>(
    () =>
      draftAnalysis ??
      (state?.analysis ? { ok: true, ...state.analysis } : null),
    [draftAnalysis, state?.analysis],
  );
  const isDraft = draftAnalysis !== null && draftHash !== state?.hash;
  const findings = useMemo(() => {
    if (!analysis || analysis.ok === false) return [];
    const list = analysis.report?.findings ?? [];
    return [...list].sort((a, b) => {
      const sev =
        SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity);
      if (sev !== 0) return sev;
      return (a.line ?? 0) - (b.line ?? 0);
    });
  }, [analysis]);

  const checkMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/policy/check", {
        text: draft,
        fresh: true,
      });
      return (await res.json()) as PolicyCheckResponse;
    },
    onSuccess: (result) => {
      setDraftAnalysis(result.analysis);
      setDraftHash(result.hash);
      if (!result.analysis.ok) {
        setNotice({
          kind: "error",
          text:
            result.analysis.error ??
            "The policy could not be parsed as a tailnet policy file.",
        });
        return;
      }
      setNotice({
        kind: "ok",
        text: result.matchesLive
          ? "Analysis matches the live policy."
          : "Draft analyzed locally. Nothing has been sent to Tailscale.",
      });
    },
    onError: (error: Error) => {
      setNotice({ kind: "error", text: error.message });
    },
  });

  const formatMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/policy/format", {
        text: draft,
      });
      return (await res.json()) as { text: string };
    },
    onSuccess: (result) => {
      setDraft(result.text);
      setNotice({
        kind: "info",
        text: "Formatted with hujsonfmt; comments preserved. Re-analyze to refresh findings.",
      });
    },
    onError: (error: Error) => {
      setNotice({ kind: "error", text: error.message });
    },
  });

  const validateMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/policy/validate", {
        text: draft,
      });
      return (await res.json()) as PolicyValidateResponse;
    },
    onSuccess: (result) => {
      setNotice({
        kind: result.ok ? "ok" : "error",
        text: result.message,
        details: result.details,
      });
    },
    onError: (error: Error) => {
      setNotice({ kind: "error", text: error.message });
    },
  });

  const applyMutation = useMutation({
    mutationFn: async () => {
      if (
        !window.confirm(
          "Apply this policy to the live tailnet? Tailscale runs your policy tests and rejects invalid policies, but this changes real access.",
        )
      ) {
        return null;
      }
      const res = await apiRequest("POST", "/api/policy/apply", {
        text: draft,
        etag: state?.etag ?? undefined,
        confirm: true,
      });
      return (await res.json()) as { ok: boolean; message: string };
    },
    onSuccess: (result) => {
      if (!result) return;
      setNotice({ kind: result.ok ? "ok" : "error", text: result.message });
      void queryClient.invalidateQueries({ queryKey: ["/api/policy"] });
      void queryClient.invalidateQueries({ queryKey: ["/api/network/acl"] });
      void queryClient.invalidateQueries({ queryKey: ["/api/network/topology"] });
      toast({
        title: result.ok ? "Policy applied" : "Policy not applied",
        description: result.message,
        variant: result.ok ? "default" : "destructive",
      });
    },
    onError: (error: Error) => {
      setNotice({ kind: "error", text: error.message });
    },
  });

  const resetDraft = () => {
    setDraft(state?.policyText ?? "");
    setDraftAnalysis(null);
    setDraftHash(state?.hash ?? null);
    setNotice(null);
  };

  const busy =
    checkMutation.isPending ||
    formatMutation.isPending ||
    validateMutation.isPending ||
    applyMutation.isPending;

  return (
    <Sheet
      open={isOpen}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <SheetContent
        side="right"
        className="flex w-full flex-col gap-0 p-0 sm:max-w-2xl lg:max-w-4xl"
      >
        <SheetHeader className="border-b px-6 py-4 text-left">
          <div className="flex items-center gap-2 pr-8">
            <ShieldCheck className="h-5 w-5 text-primary" />
            <SheetTitle>Tailnet policy</SheetTitle>
            {isDraft ? (
              <Badge variant="secondary" className="text-xs">
                draft
              </Badge>
            ) : null}
            <div className="ml-auto flex items-center gap-1.5">
              {SEVERITY_ORDER.map((severity) => {
                const count = analysis?.report?.counts?.[severity] ?? 0;
                if (count === 0) return null;
                return (
                  <Badge
                    key={severity}
                    variant={SEVERITY_STYLES[severity].badge}
                    className="text-xs"
                  >
                    {count} {severity}
                  </Badge>
                );
              })}
              {analysis?.report && severityLabel(analysis.report.counts) === "clean" ? (
                <Badge variant="secondary" className="text-xs">
                  clean
                </Badge>
              ) : null}
            </div>
          </div>
          <SheetDescription className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span>
              {state?.available
                ? `Source: ${state.source}${state.updatedAt ? ` · ${new Date(state.updatedAt).toLocaleString()}` : ""}`
                : "No live policy loaded"}
            </span>
            <span>Engine: {state?.engine.mode ?? "unknown"}</span>
            {state?.engine.mode === "unavailable" ? (
              <span className="text-destructive">{state.engine.detail}</span>
            ) : null}
          </SheetDescription>
        </SheetHeader>

        <Tabs defaultValue="findings" className="flex min-h-0 flex-1 flex-col">
          <div className="border-b px-6 py-3">
            <TabsList className="grid w-full grid-cols-5">
              <TabsTrigger value="findings" className="gap-1.5">
                <ShieldAlert className="h-3.5 w-3.5" />
                Findings
              </TabsTrigger>
              <TabsTrigger value="reach" className="gap-1.5">
                <Beaker className="h-3.5 w-3.5" />
                Reach
              </TabsTrigger>
              <TabsTrigger value="comments" className="gap-1.5">
                <MessageSquare className="h-3.5 w-3.5" />
                Comments
              </TabsTrigger>
              <TabsTrigger value="quarantine" className="gap-1.5">
                <ShieldCheck className="h-3.5 w-3.5" />
                Quarantine
              </TabsTrigger>
              <TabsTrigger value="policy" className="gap-1.5">
                <FileCode2 className="h-3.5 w-3.5" />
                Policy
              </TabsTrigger>
            </TabsList>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
            <TabsContent value="findings" className="mt-0 space-y-4">
              {!analysis ? (
                <EmptyAnalysis state={state} />
              ) : analysis.ok === false ? (
                <div className="rounded-md border border-destructive/40 bg-destructive/5 p-4">
                  <div className="flex items-start gap-2">
                    <XCircle className="mt-0.5 h-4 w-4 text-destructive" />
                    <div>
                      <p className="text-sm font-medium">
                        The policy could not be parsed.
                      </p>
                      <p className="mt-1 text-sm text-muted-foreground">
                        {analysis.error}
                        {analysis.line ? ` (line ${analysis.line})` : ""}
                      </p>
                    </div>
                  </div>
                </div>
              ) : findings.length === 0 ? (
                <div className="rounded-md border bg-card p-6 text-center">
                  <CheckCircle2 className="mx-auto h-8 w-8 text-connected-green" />
                  <p className="mt-2 text-sm font-medium">No findings</p>
                  <p className="text-xs text-muted-foreground">
                    {analysis.report?.rule_count ?? 0} rule(s) analyzed.
                  </p>
                </div>
              ) : (
                <>
                  {isDraft ? (
                    <p className="text-xs text-muted-foreground">
                      Showing findings for the draft, not the live policy.
                    </p>
                  ) : null}
                  {SEVERITY_ORDER.map((severity) => {
                    const group = findings.filter(
                      (finding) => finding.severity === severity,
                    );
                    if (group.length === 0) return null;
                    return (
                      <div key={severity} className="space-y-2">
                        <h3 className="flex items-center gap-2 text-sm font-medium capitalize">
                          {SEVERITY_STYLES[severity].label}
                          <span className="text-muted-foreground">
                            ({group.length})
                          </span>
                        </h3>
                        {group.map((finding, index) => (
                          <FindingRow
                            key={`${finding.rule}-${finding.line}-${index}`}
                            finding={finding}
                          />
                        ))}
                      </div>
                    );
                  })}
                </>
              )}
              {analysis?.ok !== false && analysis?.report?.extraction_notes?.length ? (
                <div className="rounded-md border bg-muted/40 p-3">
                  <p className="text-xs font-medium">Input recovery notes</p>
                  <ul className="mt-1 list-disc space-y-1 pl-4 text-xs text-muted-foreground">
                    {analysis.report.extraction_notes.map((note, index) => (
                      <li key={index}>{note}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </TabsContent>

            <TabsContent value="reach" className="mt-0 space-y-3">
              {!analysis?.report?.reachability?.length ? (
                <p className="text-sm text-muted-foreground">
                  No tags found in any rule, so there is no reachability to
                  show.
                </p>
              ) : (
                <>
                  <p className="text-xs text-muted-foreground">
                    Selector-level reachability computed from grants and ACLs.
                    Sink tags are reached by having no <code>src</code> rule;
                    there is no deny rule in Tailscale.
                  </p>
                  {analysis.report.reachability.map((row) => (
                    <ReachabilityRow key={row.tag} row={row} />
                  ))}
                </>
              )}
            </TabsContent>

            <TabsContent value="comments" className="mt-0 space-y-2">
              {!analysis?.comments?.length ? (
                <p className="text-sm text-muted-foreground">
                  No comments in this policy.
                </p>
              ) : (
                analysis.comments.map((comment, index) => (
                  <div
                    key={`${comment.line}-${index}`}
                    className="flex gap-3 rounded-md border bg-card p-2 text-xs"
                  >
                    <span className="w-10 shrink-0 text-right font-mono text-muted-foreground">
                      {comment.line}
                    </span>
                    <code className="whitespace-pre-wrap break-words">
                      {comment.block ? "/*" : "//"} {comment.text}
                    </code>
                  </div>
                ))
              )}
            </TabsContent>

            <TabsContent value="quarantine" className="mt-0 space-y-3">
              {!analysis?.quarantine ? (
                <p className="text-sm text-muted-foreground">
                  No quarantine result. Analyze a policy to run the guard.
                </p>
              ) : !analysis.quarantine.applicable ? (
                <div className="rounded-md border bg-card p-4">
                  <p className="flex items-center gap-2 text-sm font-medium">
                    <Info className="h-4 w-4" />
                    Quarantine guard not applicable
                  </p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    The policy does not declare <code>tag:quarantine</code>, so
                    there is nothing for this guard to enforce.
                  </p>
                </div>
              ) : (
                <div
                  className={cn(
                    "rounded-md border p-4",
                    analysis.quarantine.ok
                      ? "border-connected-green/40 bg-connected-green/5"
                      : "border-destructive/40 bg-destructive/5",
                  )}
                >
                  <p className="flex items-center gap-2 text-sm font-medium">
                    {analysis.quarantine.ok ? (
                      <CheckCircle2 className="h-4 w-4 text-connected-green" />
                    ) : (
                      <XCircle className="h-4 w-4 text-destructive" />
                    )}
                    {analysis.quarantine.ok
                      ? "Quarantine isolation holds"
                      : `${analysis.quarantine.errors.length} quarantine violation(s)`}
                  </p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    Checks grants and SSH rules, independent of port and
                    protocol.
                    {analysis.quarantine.inventory_checked
                      ? " Device tag exclusivity was checked against the last inventory snapshot."
                      : " Live tag exclusivity was not checked."}
                  </p>
                  {analysis.quarantine.errors.length > 0 ? (
                    <ul className="mt-3 list-disc space-y-1 pl-5 text-xs">
                      {analysis.quarantine.errors.map((error, index) => (
                        <li key={index}>{error}</li>
                      ))}
                    </ul>
                  ) : (
                    <ul className="mt-3 list-disc space-y-1 pl-5 text-xs text-muted-foreground">
                      {analysis.quarantine.messages.map((message, index) => (
                        <li key={index}>{message}</li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </TabsContent>

            <TabsContent value="policy" className="mt-0 flex h-full flex-col gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  onClick={() => {
                    checkMutation.mutate();
                  }}
                  disabled={busy || !draft.trim()}
                >
                  <RefreshCw
                    className={cn(
                      "mr-1.5 h-3.5 w-3.5",
                      checkMutation.isPending && "animate-spin",
                    )}
                  />
                  Analyze draft
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    formatMutation.mutate();
                  }}
                  disabled={busy || !draft.trim()}
                >
                  <Sparkles className="mr-1.5 h-3.5 w-3.5" />
                  Format
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={resetDraft}
                  disabled={busy}
                >
                  <RotateCcw className="mr-1.5 h-3.5 w-3.5" />
                  Reset
                </Button>
                <div className="ml-auto flex items-center gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      validateMutation.mutate();
                    }}
                    disabled={busy || !draft.trim()}
                  >
                    <ShieldCheck className="mr-1.5 h-3.5 w-3.5" />
                    Validate with Tailscale
                  </Button>
                  <Button
                    size="sm"
                    onClick={() => {
                      applyMutation.mutate();
                    }}
                    disabled={busy || !draft.trim() || !state?.writable}
                    title={
                      state?.writable
                        ? "Apply this policy to the live tailnet"
                        : "Set ALLOW_POLICY_WRITE=true to enable writes"
                    }
                  >
                    <Upload className="mr-1.5 h-3.5 w-3.5" />
                    Apply
                  </Button>
                </div>
              </div>

              {!state?.writable ? (
                <p className="text-xs text-muted-foreground">
                  Applying is disabled. The server permits validation and local
                  analysis only unless started with{" "}
                  <code>ALLOW_POLICY_WRITE=true</code>.
                </p>
              ) : null}

              {notice ? (
                <div
                  className={cn(
                    "rounded-md border p-3 text-xs",
                    notice.kind === "error"
                      ? "border-destructive/40 bg-destructive/5"
                      : notice.kind === "ok"
                        ? "border-connected-green/40 bg-connected-green/5"
                        : "bg-muted/40",
                  )}
                >
                  <p>{notice.text}</p>
                  {notice.details ? (
                    <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px]">
                      {JSON.stringify(notice.details, null, 2)}
                    </pre>
                  ) : null}
                </div>
              ) : null}

              <Textarea
                value={draft}
                onChange={(event) => {
                  setDraft(event.target.value);
                  setDraftHash(null);
                }}
                spellCheck={false}
                placeholder={
                  "// Paste a tailnet policy (HuJSON) here.\n{\n  \"tagOwners\": {},\n  \"grants\": []\n}"
                }
                className="min-h-[360px] flex-1 resize-none font-mono text-xs leading-relaxed"
              />

              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                <span>
                  {state?.policyText
                    ? `${state.policyText.split("\n").length} lines loaded`
                    : "No live policy"}
                </span>
                {state?.etag ? (
                  <span className="font-mono">
                    ETag {state.etag.replace(/"/g, "").slice(0, 12)}…
                  </span>
                ) : null}
                {isDraft ? (
                  <span className="text-warning-yellow">
                    Draft differs from the live policy.
                  </span>
                ) : null}
              </div>
            </TabsContent>
          </div>
        </Tabs>
      </SheetContent>
    </Sheet>
  );
}
