// Usage probe chain — goal-v3 §6.1. Sources tried in order, each reading
// tagged with `source` and `confidence`:
//   1. loopback proxy ledger (high)
//   2. plan quota endpoint (medium; opt-in) — undocumented, community-observed
//   3. ZCode per-call `usage` records (medium-low)
//   4. ZCode usage subcommand (only if listed at install time; none today)
//   5. log-tail parse
// All fail ⇒ USAGE_PROBE_FAIL and the calibrated estimate, one state more
// conservative than computed.

export interface QuotaReading {
  window: "5h" | "weekly" | "unknown";
  /** unit 3 = rolling 5-hour, 6 = weekly; unknown units are kept, never interpreted */
  unit: number;
  limit_type: "TOKENS_LIMIT" | "CREDIT_LIMIT" | string;
  remaining: number;
  used: number | null;
  total: number | null;
  reset_at: string | null;
  source: string;
  confidence: "high" | "medium" | "medium-low" | "low";
}

export interface QuotaEndpointPayload {
  success?: boolean;
  data?: { limits?: unknown[] };
}

export class QuotaProbeError extends Error {}

/** Parse the community-observed `/api/monitor/usage/quota/limit` shape.
 * Rows are matched by `unit`, never by array position. On CREDIT_LIMIT rows,
 * `usage` is the total and `currentValue` the amount used. `nextResetTime` is
 * epoch ms. HTTP 200 with success:false is a failure (§6.1). */
export function parseQuotaLimitResponse(
  payload: QuotaEndpointPayload,
  opts: { now?: Date; source?: string } = {},
): QuotaReading[] {
  if (payload["success"] === false) {
    throw new QuotaProbeError("quota endpoint returned success:false");
  }
  const limits = payload["data"]?.["limits"];
  if (!Array.isArray(limits)) throw new QuotaProbeError("quota endpoint has no data.limits[]");
  const readings: QuotaReading[] = [];
  const source = opts.source ?? "quota_endpoint";
  for (const row of limits) {
    if (!row || typeof row !== "object") continue;
    const r = row as Record<string, unknown>;
    const unit = typeof r["unit"] === "number" ? r["unit"] : NaN;
    const limitType = typeof r["limitType"] === "string" ? r["limitType"] : (r["type"] as string | undefined) ?? "";
    const window: QuotaReading["window"] = unit === 3 ? "5h" : unit === 6 ? "weekly" : "unknown";
    let remaining: number | null = null;
    let used: number | null = null;
    let total: number | null = null;
    if (limitType === "CREDIT_LIMIT") {
      // usage is the total; currentValue is the amount used.
      total = typeof r["usage"] === "number" ? r["usage"] : null;
      used = typeof r["currentValue"] === "number" ? r["currentValue"] : null;
      remaining = total !== null && used !== null ? total - used : null;
    } else if (limitType === "TOKENS_LIMIT") {
      remaining = typeof r["remaining"] === "number" ? r["remaining"] : (typeof r["remain"] === "number" ? r["remain"] : null);
      used = typeof r["usage"] === "number" ? r["usage"] : null;
      total = typeof r["total"] === "number" ? r["total"] : null;
    } else {
      // Unknown row types are kept but not interpreted (§6.1).
      readings.push({
        window: "unknown",
        unit,
        limit_type: limitType || "unknown",
        remaining: NaN,
        used: null,
        total: null,
        reset_at: null,
        source,
        confidence: "low",
      });
      continue;
    }
    const resetRaw = r["nextResetTime"];
    const resetAt = typeof resetRaw === "number" && Number.isFinite(resetRaw) ? new Date(resetRaw).toISOString() : null;
    readings.push({
      window,
      unit,
      limit_type: limitType,
      remaining: remaining ?? NaN,
      used,
      total,
      reset_at: resetAt,
      source,
      confidence: "medium",
    });
  }
  if (readings.length === 0) {
    throw new QuotaProbeError("quota endpoint had no limit rows");
  }
  return readings;
}

export interface ProbeSources {
  /** 1 — exact per-call tokens observed by the harness proxy. */
  proxyLedgerRemaining?: () => { window: "5h" | "weekly"; remaining: number; reset_at: string | null } | null;
  /** 2 — opt-in quota endpoint fetch (goal §6.1; usage_probe.quota_endpoint). */
  quotaEndpointFetch?: () => Promise<QuotaEndpointPayload>;
  /** 3 — per-call usage from --output-format json|stream-json result records. */
  perCallUsage?: () => { model: string; input_tokens: number; cached_tokens: number; output_tokens: number }[];
  /** 5 — log-tail parse, last resort. */
  logTail?: () => { window: "5h" | "weekly"; remaining: number; reset_at: string | null } | null;
}

export interface ProbeResult {
  readings: QuotaReading[];
  source: string;
  confidence: QuotaReading["confidence"];
  failed: boolean;
  failure?: string;
}

/** Run the probe chain in order; first successful source wins. Never throws:
 * total failure yields `failed: true` (caller logs USAGE_PROBE_FAIL and falls
 * back to the calibrated estimate, one state more conservative — §6.1). */
export async function probeUsage(sources: ProbeSources): Promise<ProbeResult> {
  const r = (readings: QuotaReading[], source: string, confidence: QuotaReading["confidence"]): ProbeResult => ({
    readings,
    source,
    confidence,
    failed: false,
  });

  if (sources.proxyLedgerRemaining) {
    const led = sources.proxyLedgerRemaining();
    if (led) {
      return r(
        [{ window: led.window, unit: -1, limit_type: "PROXY_LEDGER", remaining: led.remaining, used: null, total: null, reset_at: led.reset_at, source: "proxy_ledger", confidence: "high" }],
        "proxy_ledger",
        "high",
      );
    }
  }
  if (sources.quotaEndpointFetch) {
    try {
      const readings = parseQuotaLimitResponse(await sources.quotaEndpointFetch());
      // Unknown-unit-only payloads yield no usable reading: fall through
      // (unknown rows are kept but not interpreted, goal §6.1).
      if (readings.some((r) => r.window !== "unknown")) {
        return r(readings, "quota_endpoint", "medium");
      }
      const failure = "quota endpoint had no TOKENS_LIMIT or CREDIT_LIMIT rows";
      const next = await tryRest(sources);
      if (next) return next;
      return { readings, source: "none", confidence: "low", failed: true, failure };
    } catch (err) {
      const failure = err instanceof Error ? err.message : String(err);
      // Fall through to the next source but keep the failure for diagnostics.
      const next = await tryRest(sources);
      if (next) return next;
      return { readings: [], source: "none", confidence: "low", failed: true, failure };
    }
  }
  const rest = await tryRest(sources);
  if (rest) return rest;
  return { readings: [], source: "none", confidence: "low", failed: true, failure: "all usage probe sources failed" };
}

async function tryRest(sources: ProbeSources): Promise<ProbeResult | null> {
  if (sources.perCallUsage) {
    const calls = sources.perCallUsage();
    if (calls.length > 0) {
      const totalTokens = calls.reduce((s, c) => s + c.input_tokens + c.cached_tokens + c.output_tokens, 0);
      return {
        readings: [{ window: "5h", unit: -1, limit_type: "PER_CALL_USAGE", remaining: NaN, used: totalTokens, total: null, reset_at: null, source: "per_call_usage", confidence: "medium-low" }],
        source: "per_call_usage",
        confidence: "medium-low",
        failed: false,
      };
    }
  }
  if (sources.logTail) {
    const tail = sources.logTail();
    if (tail) {
      return {
        readings: [{ window: tail.window, unit: -1, limit_type: "LOG_TAIL", remaining: tail.remaining, used: null, total: null, reset_at: tail.reset_at, source: "log_tail", confidence: "low" }],
        source: "log_tail",
        confidence: "low",
        failed: false,
      };
    }
  }
  return null;
}

/** §6.1 fallback: calibrated estimate with allocation one state more
 * conservative than computed. */
export function calibratedEstimateFallback(computedState: BudgetStateName): BudgetStateName {
  const order: BudgetStateName[] = ["AMPLE", "TIGHT", "CRITICAL", "EXHAUSTED"];
  const idx = order.indexOf(computedState);
  return order[Math.min(idx + 1, order.length - 1)]!;
}

export type BudgetStateName = "AMPLE" | "TIGHT" | "CRITICAL" | "EXHAUSTED";
