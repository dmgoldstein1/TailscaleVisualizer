/**
 * Bridge to the Python Tailscale policy engine.
 *
 * The analyzer in `tailscale_access_controls/tailscale-policy` remains the
 * source of truth for policy grammar, the 59 lint rules, reachability, and the
 * quarantine guard. This module only adapts it to the web server:
 *
 *   - local mode: spawn `python3 scripts/bridge.py` and speak JSON over stdio
 *   - http mode: POST the same JSON to POLICY_ENGINE_URL (the sidecar)
 *
 * The parser and rule set are deliberately not reimplemented in TypeScript.
 * One contract, one implementation, one test suite.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  PolicyAnalysisResult,
  PolicyEngineStatus,
} from "@shared/policy";

const CONTRACT_VERSION = 1;
const ANALYZE_TIMEOUT_MS = 15_000;
const FORMAT_TIMEOUT_MS = 15_000;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX_ENTRIES = 16;

type EngineLocation =
  | { mode: "http"; url: string; python: string }
  | {
      mode: "local";
      root: string;
      bridge: string;
      cli: string;
      python: string;
    };

interface CachedAnalysis {
  value: PolicyAnalysisResult;
  expires: number;
}

const cache = new Map<string, CachedAnalysis>();

export function hashPolicy(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function firstExisting(candidates: (string | undefined)[]): string | null {
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end--;
  }
  return value.slice(0, end);
}

function parseHttpUrl(raw: string | undefined): string | null {
  const trimmed = raw ? trimTrailingSlashes(raw.trim()) : "";
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return trimmed;
    }
  } catch {
    // Ignore malformed POLICY_ENGINE_URL and fall back to local python bridge.
  }
  return null;
}

/**
 * Locate the analyzer. `TAILSCALE_POLICY_ROOT` wins; otherwise look next to
 * the web app (vendored `policy-engine/`) and then at the sibling checkout.
 */
function locateEngine(): EngineLocation | null {
  const url = parseHttpUrl(process.env.POLICY_ENGINE_URL);
  const rawPython = process.env.TAILSCALE_POLICY_PYTHON?.trim();
  const python = rawPython && rawPython.length > 0 ? rawPython : "python3";
  if (url) {
    return { mode: "http", url, python };
  }

  const cwd = process.cwd();
  const root = firstExisting([
    process.env.TAILSCALE_POLICY_ROOT,
    path.resolve(cwd, "policy-engine"),
    path.resolve(cwd, "../tailscale_access_controls/tailscale-policy"),
    path.resolve(cwd, "tailscale_access_controls/tailscale-policy"),
    path.resolve(cwd, "../policy-engine"),
  ]);
  if (!root) return null;

  const bridge = path.join(root, "scripts", "bridge.py");
  const cli = path.join(root, "scripts", "tspolicy.py");
  if (!fs.existsSync(bridge)) return null;
  return { mode: "local", root, bridge, cli, python };
}

export function getPolicyEngineStatus(): PolicyEngineStatus {
  const engine = locateEngine();
  if (!engine) {
    return {
      mode: "unavailable",
      detail:
        "Policy engine not found. Set TAILSCALE_POLICY_ROOT to the tailscale-policy skill, " +
        "place it at ./policy-engine, or set POLICY_ENGINE_URL to a sidecar.",
    };
  }
  if (engine.mode === "http") {
    return { mode: "http", detail: engine.url, contract: CONTRACT_VERSION };
  }
  return {
    mode: "local",
    detail: `${engine.python} ${engine.bridge} (root: ${engine.root})`,
    contract: CONTRACT_VERSION,
  };
}

function cacheKey(text: string, inventory: unknown): string {
  let inventoryKey = "null";
  try {
    inventoryKey = hashPolicy(JSON.stringify(inventory ?? null));
  } catch {
    inventoryKey = "unserializable";
  }
  return `${hashPolicy(text)}:${inventoryKey}`;
}

function readCache(key: string): PolicyAnalysisResult | null {
  const hit = cache.get(key);
  if (!hit) return null;
  if (hit.expires < Date.now()) {
    cache.delete(key);
    return null;
  }
  return hit.value;
}

function writeCache(key: string, value: PolicyAnalysisResult): void {
  if (cache.size >= CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { value, expires: Date.now() + CACHE_TTL_MS });
}

interface ProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runProcess(
  command: string,
  args: string[],
  input: string,
  cwd: string,
  timeoutMs: number,
): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let outputBytes = 0;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      fn();
    };

    timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(() => {
        reject(new Error(`policy engine timed out after ${timeoutMs}ms`));
      });
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      outputBytes += Buffer.byteLength(chunk);
      if (outputBytes > MAX_OUTPUT_BYTES) {
        child.kill("SIGKILL");
        finish(() => {
          reject(new Error("policy engine output exceeded 8 MB"));
        });
        return;
      }
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 200_000) stderr += chunk;
    });
    child.on("error", (error) => {
      finish(() => {
        reject(
          new Error(
            `could not run ${command}: ${error.message}. ` +
              "Install Python 3 or set TAILSCALE_POLICY_PYTHON.",
          ),
        );
      });
    });
    child.on("close", (code) => {
      finish(() => {
        resolve({ code, stdout, stderr });
      });
    });

    child.stdin.on("error", (err: NodeJS.ErrnoException) => {
      // The child may exit before reading stdin (EPIPE); the close handler reports it.
      if (err.code !== "EPIPE" && stderr.length < 200_000) {
        stderr += err.message;
      }
    });
    child.stdin.end(input);
  });
}

function normalizeResponse(raw: string): PolicyAnalysisResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("policy engine returned non-JSON output");
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("policy engine returned an invalid response");
  }
  const value = parsed as PolicyAnalysisResult;
  if (typeof value.ok !== "boolean") {
    throw new Error("policy engine response is missing `ok`");
  }
  if (value.contract !== undefined && value.contract !== CONTRACT_VERSION) {
    throw new Error(
      `policy engine contract ${value.contract} is not supported (expected ${CONTRACT_VERSION})`,
    );
  }
  return value;
}

async function analyzeOverHttp(
  url: string,
  payload: string,
): Promise<PolicyAnalysisResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, ANALYZE_TIMEOUT_MS);
  try {
    const response = await fetch(`${url}/analyze`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payload,
      signal: controller.signal,
    });
    const body = await response.text();
    if (body.length > MAX_OUTPUT_BYTES) {
      throw new Error("policy engine HTTP response exceeded 8 MB");
    }
    if (!response.ok) {
      throw new Error(
        `policy engine HTTP ${response.status}: ${body.slice(0, 500)}`,
      );
    }
    return normalizeResponse(body);
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new Error(`policy engine timed out after ${ANALYZE_TIMEOUT_MS}ms`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export interface AnalyzeOptions {
  /** Tailscale device inventory, used by the quarantine guard. */
  inventory?: unknown;
  /** Bypass the in-process cache (used by an explicit Re-check). */
  fresh?: boolean;
}

/**
 * Analyze a policy exactly as sent. Never throws for policy errors: a parse
 * failure comes back as `{ok: false, error, line}`. Throws only for engine
 * transport/configuration failures, which callers surface as engine errors.
 */
export async function analyzePolicy(
  policyText: string,
  options: AnalyzeOptions = {},
): Promise<PolicyAnalysisResult> {
  const engine = locateEngine();
  if (!engine) {
    return { ok: false, error: getPolicyEngineStatus().detail };
  }

  const key = cacheKey(policyText, options.inventory);
  if (!options.fresh) {
    const hit = readCache(key);
    if (hit) return hit;
  }

  const payload = JSON.stringify({
    policy: policyText,
    inventory: options.inventory ?? null,
  });

  let result: PolicyAnalysisResult;
  if (engine.mode === "http") {
    result = await analyzeOverHttp(engine.url, payload);
  } else {
    const process = await runProcess(
      engine.python,
      [engine.bridge],
      payload,
      engine.root,
      ANALYZE_TIMEOUT_MS,
    );
    if (!process.stdout.trim()) {
      throw new Error(
        `policy engine produced no output (exit ${process.code}): ${
          process.stderr.trim().slice(0, 500) || "no stderr"
        }`,
      );
    }
    result = normalizeResponse(process.stdout);
    if (process.code !== 0 && result.ok) {
      throw new Error(
        `policy engine exited ${process.code}: ${process.stderr.trim().slice(0, 500)}`,
      );
    }
  }

  writeCache(key, result);
  return result;
}

export interface FormatResult {
  ok: boolean;
  text?: string;
  error?: string;
}

/**
 * Reformat HuJSON without losing comments. This shells out to the upstream
 * `hujsonfmt`, which must be on PATH; refusing is better than a silent
 * comment-destroying rewrite.
 */
export async function formatPolicy(policyText: string): Promise<FormatResult> {
  const engine = locateEngine();
  if (!engine) return { ok: false, error: getPolicyEngineStatus().detail };
  if (engine.mode !== "local") {
    return {
      ok: false,
      error: "Formatting requires local mode; the HTTP sidecar has no formatter.",
    };
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-policy-"));
  const file = path.join(dir, "policy.hujson");
  try {
    fs.writeFileSync(file, policyText, "utf8");
    const result = await runProcess(
      engine.python,
      [engine.cli, "format", file, "--stdout"],
      "",
      engine.root,
      FORMAT_TIMEOUT_MS,
    );
    if (result.code !== 0) {
      return {
        ok: false,
        error:
          result.stderr.trim() ||
          result.stdout.trim() ||
          `format failed with exit ${result.code}`,
      };
    }
    return { ok: true, text: result.stdout };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Test hook: drop the analysis cache. */
export function clearPolicyCache(): void {
  cache.clear();
}
