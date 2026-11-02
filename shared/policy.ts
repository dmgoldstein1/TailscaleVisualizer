/**
 * The contract between the visualizer and the Python policy engine.
 *
 * The engine is the Tailscale policy analyzer (`tailscale_access_controls/
 * tailscale-policy`). Keep these types in sync with `scripts/bridge.py`;
 * `PolicyAnalysis` mirrors the bridge's successful response one-for-one.
 */

export type PolicySeverity = "error" | "warn" | "info";

export interface PolicyFinding {
  rule: string;
  severity: PolicySeverity;
  message: string;
  line: number | null;
  /** JSON path into the policy, e.g. `grants[0].dst`. */
  path: string;
  hint: string;
}

export interface PolicyReachability {
  tag: string;
  reachable_from: string[];
  can_reach: string[];
  /** True when the tag never appears as a `src`, so it cannot initiate. */
  no_outbound: boolean;
  /** True when no rule's `dst` covers the tag. */
  unreachable: boolean;
}

export interface PolicyDeclarations {
  tags: string[];
  groups: string[];
  hosts: string[];
  ipsets: string[];
  postures: string[];
}

export interface PolicyReport {
  path: string;
  truncated_input: boolean;
  rule_count: number;
  counts: Record<PolicySeverity, number>;
  extraction_notes: string[];
  declarations: PolicyDeclarations;
  findings: PolicyFinding[];
  reachability: PolicyReachability[];
}

export interface PolicyComment {
  line: number;
  text: string;
  block: boolean;
}

export interface QuarantineReport {
  /** False when the policy does not declare `tag:quarantine`. */
  applicable: boolean;
  ok: boolean;
  errors: string[];
  messages: string[];
  inventory_checked: boolean;
}

export interface PolicyAnalysis {
  report: PolicyReport;
  /** Parsed policy value, used to expand ACL/grants into device edges. */
  policy: Record<string, unknown>;
  comments: PolicyComment[];
  quarantine: QuarantineReport;
}

export interface PolicyAnalysisResult extends Partial<PolicyAnalysis> {
  ok: boolean;
  error?: string;
  line?: number | null;
  contract?: number;
}

export type PolicyEngineMode = "local" | "http" | "unavailable";

export interface PolicyEngineStatus {
  mode: PolicyEngineMode;
  /** Human-readable location or reason, never a secret. */
  detail: string;
  /** Contract version understood by the local bridge, when known. */
  contract?: number;
}

export type PolicySource = "tailscale" | "demo" | "manual" | "none";

export interface PolicyState {
  /** True when a policy file (live or imported) is available. */
  available: boolean;
  source: PolicySource;
  updatedAt: string | null;
  /** ETag from the Tailscale API, for If-Match on apply. */
  etag: string | null;
  /** SHA-256 of the exact policy text, used to detect drafts. */
  hash: string | null;
  policyText: string | null;
  analysis: PolicyAnalysis | null;
  error: string | null;
  warnings: string[];
  engine: PolicyEngineStatus;
  /** True only when the server was started with ALLOW_POLICY_WRITE=true. */
  writable: boolean;
}

export interface PolicyCheckResponse {
  analysis: PolicyAnalysisResult;
  matchesLive: boolean;
  hash: string | null;
}

export interface PolicyValidateResponse {
  ok: boolean;
  message: string;
  details?: unknown;
}

export interface PolicyApplyResponse {
  ok: boolean;
  message: string;
}
