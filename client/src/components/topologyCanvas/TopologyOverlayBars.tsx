import { AlertTriangle, CheckCircle2, Info, Loader2, RotateCcw } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import type { AclSpecVisual } from "@/lib/aclSpecStyles";
import type { LayoutResult } from "@/lib/layoutEngine";
import { BUNDLED_MULTI_RULE_COLOR, type EdgeRoutingMode } from "./canvasPreferences";

export function TopologyStatusBadge(props: {
  isPending: boolean;
  committedResult: LayoutResult | null;
  activeScene: LayoutResult | null;
  routingMode: EdgeRoutingMode;
  orthoCrossingCount: number | null;
  isOverviewZoom: boolean;
}) {
  const { isPending, committedResult, activeScene, routingMode, orthoCrossingCount, isOverviewZoom } = props;
  const val = activeScene?.validation;
  const allCertified = val?.components.every((c) => c.certifiedMinimal) ?? false;
  const hasNonPlanarComp = activeScene?.analysis.components.some((c) => !c.isPlanar) ?? false;
  const orthoHardViolationCount =
    routingMode === "orthogonal" && activeScene?.orthogonalMetrics
      ? activeScene.orthogonalMetrics.nonOrthoSegs +
        activeScene.orthogonalMetrics.selfIntersections +
        activeScene.orthogonalMetrics.hairpins +
        activeScene.orthogonalMetrics.collinearOverlaps +
        activeScene.orthogonalMetrics.nodePenetrations +
        activeScene.orthogonalMetrics.samePairCrossings
      : 0;
  const orthoClearanceViolationCount =
    routingMode === "orthogonal" && val
      ? val.violations.filter((v) => v.rule === "H2" || v.rule === "H3").length
      : 0;

  if (isPending) {
    return (
      <Badge variant="secondary" className="gap-1.5 font-normal">
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
        <span>Updating layout…</span>
      </Badge>
    );
  }
  if (val?.diagramStatus === "VALID") {
    return (
      <Badge variant="outline" className="gap-1.5 border-green-600/40 text-green-700 dark:text-green-400 font-normal">
        <CheckCircle2 className="h-3.5 w-3.5" />
        <span>Valid · 0 crossings{isOverviewZoom ? " · Overview (zoom in to validate)" : ""}</span>
      </Badge>
    );
  }
  if (val?.diagramStatus === "VALID_WITH_CROSSINGS") {
    const label = allCertified ? "certified minimal" : hasNonPlanarComp ? "locally minimal" : "avoidable";
    return (
      <Badge variant="outline" className="gap-1.5 border-amber-500/50 text-amber-700 dark:text-amber-300 font-normal">
        <Info className="h-3.5 w-3.5" />
        <span>
          {hasNonPlanarComp ? "Non-planar" : "Planar"} · {val.crossings.length} crossing
          {val.crossings.length === 1 ? "" : "s"} ({label})
          {isOverviewZoom ? " · Overview (not pixel-validated)" : ""}
        </span>
      </Badge>
    );
  }
  if (committedResult?.nodes.some((n) => n.persistedAnchor != null)) {
    const xc =
      routingMode === "orthogonal" && orthoCrossingCount !== null
        ? orthoCrossingCount
        : (val?.crossings.length ?? 0);
    return (
      <Badge variant="outline" className="gap-1.5 border-sky-500/50 text-sky-700 dark:text-sky-300 font-normal">
        <Info className="h-3.5 w-3.5" />
        <span>Custom layout{xc > 0 ? ` · ${xc} crossing${xc === 1 ? "" : "s"}` : ""}</span>
      </Badge>
    );
  }
  if (routingMode === "orthogonal" && orthoHardViolationCount === 0 && hasNonPlanarComp) {
    return (
      <Badge
        variant="outline"
        className="gap-1.5 border-amber-500/50 text-amber-700 dark:text-amber-300 font-normal"
        title={
          orthoClearanceViolationCount > 0
            ? `${orthoClearanceViolationCount} parallel/node clearance warning(s) below H2/H3 threshold`
            : undefined
        }
      >
        <Info className="h-3.5 w-3.5" />
        <span>
          Non-planar
          {orthoCrossingCount !== null ? ` · ${orthoCrossingCount} crossing${orthoCrossingCount === 1 ? "" : "s"}` : ""}
          {orthoClearanceViolationCount > 0 ? ` · ${orthoClearanceViolationCount} tight` : ""}
        </span>
      </Badge>
    );
  }
  return (
    <Badge variant="destructive" className="gap-1.5 font-normal">
      <AlertTriangle className="h-3.5 w-3.5" />
      <span>
        Layout constraint violation (
        {orthoHardViolationCount > 0 ? `${orthoHardViolationCount} hard` : (val?.violations.length ?? 0)})
      </span>
    </Badge>
  );
}

export function TopologyLegendBar(props: {
  aclLegend: AclSpecVisual[];
  pinnedLegendSpec: string | null;
  bundledMultiRuleCount: number;
  hasSelfLoopBadges: boolean;
  routingMode: EdgeRoutingMode;
  activeScene: LayoutResult | null;
  aclUpdatedAt: string | null;
  aclWarnings: string[];
  onHoverSpec: (specKey: string | null) => void;
  onTogglePinSpec: (specKey: string) => void;
  onClearPinned: () => void;
}) {
  const {
    aclLegend,
    pinnedLegendSpec,
    bundledMultiRuleCount,
    hasSelfLoopBadges,
    routingMode,
    activeScene,
    aclUpdatedAt,
    aclWarnings,
    onHoverSpec,
    onTogglePinSpec,
    onClearPinned,
  } = props;
  const val = activeScene?.validation;

  return (
    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-muted-foreground">
      {aclLegend.length > 0 && (
        <>
          <span className="font-medium text-foreground/80">Permitted:</span>
          {aclLegend.map((spec) => {
            const scaledDash =
              spec.dashed && spec.dashPattern
                ? spec.dashPattern.split(" ").map((n) => (Number(n) * 1.5).toFixed(1)).join(" ")
                : undefined;
            const isPinned = pinnedLegendSpec === spec.specKey;
            return (
              <button
                key={spec.specKey}
                type="button"
                data-legend-spec={spec.specKey}
                onMouseEnter={() => {
                  onHoverSpec(spec.specKey);
                }}
                onMouseLeave={() => {
                  onHoverSpec(null);
                }}
                onClick={() => {
                  onTogglePinSpec(spec.specKey);
                }}
                className={`inline-flex items-center gap-1.5 rounded px-1.5 py-0.5 transition-colors hover:bg-muted/60 ${
                  isPinned ? "bg-muted text-foreground ring-1 ring-border font-medium" : ""
                }`}
                title={`Hover or click to highlight "${spec.label}" connections (${spec.count})`}
              >
                <svg width="26" height="10" viewBox="0 0 26 10" aria-hidden="true" className="shrink-0">
                  <line
                    x1="1" y1="5" x2="19" y2="5"
                    stroke={spec.color}
                    strokeWidth={Math.min(3.2, Math.max(1.8, spec.strokeWidth))}
                    strokeDasharray={scaledDash}
                  />
                  <polygon points="25,5 18,2 18,8" fill={spec.color} />
                </svg>
                <span>{spec.label}</span>
              </button>
            );
          })}
          {bundledMultiRuleCount > 0 && (
            <button
              type="button"
              data-legend-spec="bundle"
              onMouseEnter={() => {
                onHoverSpec("bundle");
              }}
              onMouseLeave={() => {
                onHoverSpec(null);
              }}
              onClick={() => {
                onTogglePinSpec("bundle");
              }}
              className={`inline-flex items-center gap-1.5 rounded px-1.5 py-0.5 transition-colors hover:bg-muted/60 ${
                pinnedLegendSpec === "bundle" ? "bg-muted text-foreground ring-1 ring-border font-medium" : ""
              }`}
              title={`Hover or click to highlight bundled multi-rule connections (${bundledMultiRuleCount})`}
            >
              <svg width="26" height="10" viewBox="0 0 26 10" aria-hidden="true" className="shrink-0">
                <line x1="1" y1="5" x2="19" y2="5" stroke={BUNDLED_MULTI_RULE_COLOR} strokeWidth={2.6} />
                <polygon points="25,5 18,2 18,8" fill={BUNDLED_MULTI_RULE_COLOR} />
              </svg>
              <span>Multiple rules ({bundledMultiRuleCount})</span>
            </button>
          )}
          {pinnedLegendSpec && (
            <button
              type="button"
              onClick={onClearPinned}
              className="text-[11px] underline text-muted-foreground hover:text-foreground ml-0.5"
            >
              Clear highlight
            </button>
          )}
        </>
      )}
      {hasSelfLoopBadges && (
        <span
          className="inline-flex items-center gap-1 ml-1 text-muted-foreground"
          title="In-box circular arrow indicates permitted self-access; icon color matches the rule"
        >
          <RotateCcw className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span>Self-access</span>
        </span>
      )}
      {routingMode !== "orthogonal" && val && val.crossings.length > 0 && (
        <span className="flex items-center gap-1 ml-1">
          <span
            className="inline-block h-2.5 w-2.5 rounded-full"
            style={{ background: "rgba(245, 158, 11, 0.25)", border: "1.2px solid #f59e0b" }}
          />
          Crossing
        </span>
      )}
      {aclUpdatedAt && <span className="ml-auto">Policy {new Date(aclUpdatedAt).toLocaleString()}</span>}
      {aclWarnings.length > 0 && (
        <span className="text-warning-yellow">
          {aclWarnings.length} policy warning{aclWarnings.length === 1 ? "" : "s"}
        </span>
      )}
    </div>
  );
}
