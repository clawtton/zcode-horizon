import { describe, expect, it } from "vitest";
import path from "node:path";
import { loadConfig, makeTestConfig } from "../src/config.ts";
import { parseStreamJson } from "../src/models/zcode.ts";
import {
  billedCredits,
  multipliersFor,
  peakEquivalentCredits,
  standardCredits,
  UsageLedger,
  type CallUsage,
} from "../src/budget/credits.ts";
import { parseQuotaLimitResponse, probeUsage, calibratedEstimateFallback, QuotaProbeError } from "../src/budget/quota-probe.ts";
import { BudgetGovernor, YieldLedger, nextAntiIdleRung, fairShareAllocations } from "../src/budget/governor.ts";
import { CalendarLearner, bucketOf } from "../src/budget/calendar.ts";
import { OffpeakScheduler } from "../src/budget/offpeak-scheduler.ts";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");
const calendar = loadConfig(PROJECT_ROOT).rateCalendar;

const GLM54: CallUsage = { model: "glm-5.4", input_tokens: 100_000, cached_tokens: 50_000, output_tokens: 20_000 };
const MON_PEAK = new Date("2026-11-30T06:00:00Z"); // 14:00 SGT Monday
const MON_OFFPEAK = new Date("2026-11-30T11:00:00Z"); // 19:00 SGT Monday

describe("credit model (goal §6.2)", () => {
  it("computes credits from the plan's published multipliers", () => {
    // docs.bigmodel.cn/cn/coding-plan/overview, 2026-11-24: (100000*4.6 + 50000*1.1 + 20000*16)/10000 = 83.5
    expect(standardCredits(GLM54, multipliersFor(calendar, "glm-5.4"))).toBeCloseTo(83.5, 6);
    // On this plan GLM-5.3 is the DEARER model, not the cheaper one the runbook assumed.
    expect(standardCredits({ ...GLM54, model: "glm-5.3" }, multipliersFor(calendar, "glm-5.3"))).toBeCloseTo(125.5, 6);
    // GLM-5.3-Flash at its standard rate (a 2026-11-24..12-24 promotion halves it; promotions are not hardcoded).
    expect(standardCredits({ ...GLM54, model: "glm-5.3-flash" }, multipliersFor(calendar, "glm-5.3-flash"))).toBeCloseTo(41.8, 6);
  });

  it("bills at 0.5x off-peak and 1.0x peak on credit plans", () => {
    expect(peakEquivalentCredits(GLM54, calendar)).toBeCloseTo(83.5, 6);
    expect(billedCredits(GLM54, calendar, MON_PEAK)).toBeCloseTo(83.5, 6);
    expect(billedCredits(GLM54, calendar, MON_OFFPEAK)).toBeCloseTo(41.75, 6);
  });

  it("applies legacy V2 multipliers (2x peak / 0.67x off-peak for GLM-5.4)", () => {
    const legacy = { ...calendar, plan_generation: "legacy_v2" as const };
    expect(billedCredits(GLM54, legacy, MON_PEAK)).toBeCloseTo(167, 6);
    expect(billedCredits(GLM54, legacy, MON_OFFPEAK)).toBeCloseTo(83.5 * 0.67, 6);
  });

  it("ledger tags entries with source and computes PEC per call", () => {
    const ledger = new UsageLedger();
    const entry = ledger.record(
      { ts: MON_OFFPEAK.toISOString(), run_id: "r-1", model: "glm-5.4", role: "executor", input_tokens: 100_000, cached_tokens: 50_000, output_tokens: 20_000, billed_credits: 0, pec: 0, time_multiplier: 1 },
      calendar,
    );
    expect(entry.source).toBe("proxy-ledger");
    expect(entry.pec).toBeCloseTo(83.5, 6);
    expect(entry.billed_credits).toBeCloseTo(41.75, 6);
    expect(entry.time_multiplier).toBeCloseTo(0.5, 6);
  });

  it("prices the model the CLI actually ran, whatever the casing of its id", () => {
    // The stream reports `GLM-5.4`; the calendar is keyed `glm-5.4`. An exact-only
    // lookup would price every real call as an unknown model at 2x.
    expect(multipliersFor(calendar, "GLM-5.4")).toEqual(multipliersFor(calendar, "glm-5.4"));
    expect(billedCredits({ ...GLM54, model: "GLM-5.4" }, calendar, MON_PEAK)).toBeCloseTo(83.5, 6);
    // The per-generation tables are keyed the same way.
    const team = { ...calendar, plan_generation: "team" as const };
    expect(billedCredits({ ...GLM54, model: "GLM-5.3" }, team, MON_PEAK)).toBeCloseTo(125.5 * 3, 6); // GLM-5.3 peaks at 3x
    // A model the calendar really does not know still gets the conservative fallback.
    expect(multipliersFor(calendar, "glm-x.y").m_in).toBeCloseTo(9.2, 6);
  });

  it("prices a real coding-plan call once per token class — cached tokens are not also billed as input", () => {
    // Observed stream (zcode 0.18.0, GLM-5.4): inputTokens INCLUDES cacheReadTokens
    // (hitRate = 448/10593), and turn.completed is the record that carries the split.
    const stream = [
      '{"type":"session.updated","payload":{"messageCount":5,"providerId":"account:bigmodel-individual-coding-plan","modelId":"GLM-5.4","toolCount":22,"iteration":0}}',
      '{"type":"turn.completed","payload":{"response":"OK","tokenCount":10658,"usage":{"source":"provider","modelRequestCount":1,"inputTokens":10593,"outputTokens":65,"totalTokens":10658,"cacheReadTokens":448,"cacheWriteTokens":0}}}',
      '{"type":"result","sessionId":"s","response":"OK","usage":{"inputTokens":10593,"outputTokens":65,"totalTokens":10658},"eventCount":79,"projection":{"contextWindow":200000}}',
    ].join("\n");
    const parsed = parseStreamJson(stream);
    expect(parsed.model).toBe("GLM-5.4");
    expect(parsed.providerId).toBe("account:bigmodel-individual-coding-plan");
    expect(parsed.usageSource).toBe("turn.completed");
    // Disjoint classes: 10,593 prompt tokens of which 448 came from the cache.
    expect(parsed.usage).toMatchObject({ input_tokens: 10145, cached_tokens: 448, output_tokens: 65, model: "GLM-5.4" });
    const call: CallUsage = { model: parsed.model!, input_tokens: 10145, cached_tokens: 448, output_tokens: 65 };
    // (10145*4.6 + 448*1.1 + 65*16)/10000 — not (10593*4.6 + 448*1.1 + 65*16)/10000 = 4.886
    expect(billedCredits(call, calendar, MON_PEAK)).toBeCloseTo(4.81998, 5);
    expect(billedCredits(call, calendar, MON_OFFPEAK)).toBeCloseTo(2.40999, 5);
    // What the old boundary did: it handed the CLI's inclusive 100,000 to a formula that then added the
    // cached 95,000 again. At a 95% hit rate that bills input 4.4x too high (2x on this output-heavy mix).
    const m = multipliersFor(calendar, "GLM-5.4");
    const inputNow = (5_000 * m.m_in + 95_000 * m.m_cached) / 10_000;
    const inputBefore = (100_000 * m.m_in + 95_000 * m.m_cached) / 10_000;
    expect(inputBefore / inputNow).toBeCloseTo(4.43, 2);
  });
});

describe("a plan's time ceiling (found live, 2026-11-29)", () => {
  it("a quota failure that names a reset lifts by itself when that instant has passed", () => {
    const horizon = makeTestConfig(PROJECT_ROOT).horizon;
    const gov = new BudgetGovernor(horizon, calendar, { capPec: 5000 });
    gov.markQuotaFailure("2026-11-29T10:22:56.000Z"); // "2026-11-29 18:22:56 重置", Beijing time
    const before = gov.snapshot(new Date("2026-11-29T10:00:00Z"), null);
    expect(before.state).toBe("EXHAUSTED");
    expect(before.state_source).toBe("estimate-fallback");
    expect(before.quota_resets_at).toBe("2026-11-29T10:22:56.000Z");
    const after = gov.snapshot(new Date("2026-11-29T10:23:00Z"), null);
    expect(after.state).not.toBe("EXHAUSTED");
    expect(after.quota_resets_at).toBeNull();
  });

  it("without a reset time it stays exhausted until a quota reading says otherwise", () => {
    const horizon = makeTestConfig(PROJECT_ROOT).horizon;
    const gov = new BudgetGovernor(horizon, calendar, { capPec: 5000 });
    gov.markQuotaFailure();
    expect(gov.snapshot(new Date("2027-01-01T00:00:00Z"), null).state).toBe("EXHAUSTED");
    gov.markReading({ window: "5h", unit: 3, limit_type: "CREDIT_LIMIT", remaining: 100, used: null, total: 200, reset_at: null, source: "quota_endpoint", confidence: "medium" });
    expect(gov.snapshot(new Date("2027-01-01T00:00:00Z"), null).state).not.toBe("EXHAUSTED");
  });
});

describe("quota endpoint parsing (goal §6.1; fixture-verified)", () => {
  it("parses TOKENS_LIMIT rows by unit (3 = rolling 5h, 6 = weekly)", () => {
    const readings = parseQuotaLimitResponse({
      success: true,
      data: {
        limits: [
          { unit: 3, limitType: "TOKENS_LIMIT", remaining: 1_234_567, usage: 555_000, total: 1_789_567, nextResetTime: 1_764_529_200_000 },
          { unit: 6, limitType: "TOKENS_LIMIT", remaining: 9_000_000, usage: 1_000_000, total: 10_000_000, nextResetTime: 1_764_920_400_000 },
        ],
      },
    });
    expect(readings).toHaveLength(2);
    expect(readings[0]).toMatchObject({ window: "5h", unit: 3, remaining: 1_234_567, confidence: "medium" });
    expect(readings[1]).toMatchObject({ window: "weekly", unit: 6, remaining: 9_000_000 });
    expect(readings[0]!.reset_at).toBe(new Date(1_764_529_200_000).toISOString());
  });

  it("parses CREDIT_LIMIT rows: usage is the total, currentValue the amount used", () => {
    const readings = parseQuotaLimitResponse({
      success: true,
      data: { limits: [{ unit: 3, limitType: "CREDIT_LIMIT", usage: 5000, currentValue: 1250, nextResetTime: 1_764_529_200_000 }] },
    });
    expect(readings[0]).toMatchObject({ window: "5h", limit_type: "CREDIT_LIMIT", total: 5000, used: 1250, remaining: 3750 });
  });

  it("keeps unknown units and row types but never interprets them", () => {
    const readings = parseQuotaLimitResponse({
      success: true,
      data: { limits: [{ unit: 42, limitType: "MYSTERY_LIMIT", wibble: 1 }] },
    });
    expect(readings[0]).toMatchObject({ window: "unknown", limit_type: "MYSTERY_LIMIT", confidence: "low" });
    expect(Number.isNaN(readings[0]!.remaining)).toBe(true);
  });

  it("treats HTTP-200-with-success:false as failure and rejects missing limits", async () => {
    expect(() => parseQuotaLimitResponse({ success: false })).toThrow(QuotaProbeError);
    expect(() => parseQuotaLimitResponse({ success: true, data: {} })).toThrow(QuotaProbeError);
    // Unknown-only rows are kept by the parser but the probe chain treats them
    // as unusable and falls through to the next source.
    const probe = await probeUsage({
      quotaEndpointFetch: async () => ({ success: true, data: { limits: [{ unit: 9, limitType: "ODD" }] } }),
      logTail: () => ({ window: "5h", remaining: 7, reset_at: null }),
    });
    expect(probe.source).toBe("log_tail");
  });
});

describe("usage probe chain (goal §6.1 order)", () => {
  it("proxy ledger wins (high confidence)", async () => {
    const result = await probeUsage({
      proxyLedgerRemaining: () => ({ window: "5h", remaining: 800, reset_at: "2026-12-01T00:00:00Z" }),
      quotaEndpointFetch: async () => ({ success: false }),
    });
    expect(result.source).toBe("proxy_ledger");
    expect(result.confidence).toBe("high");
  });

  it("falls to the quota endpoint, then per-call, then log tail", async () => {
    const viaEndpoint = await probeUsage({ quotaEndpointFetch: async () => ({ success: true, data: { limits: [{ unit: 3, limitType: "TOKENS_LIMIT", remaining: 500 }] } }) });
    expect(viaEndpoint.source).toBe("quota_endpoint");
    const viaPerCall = await probeUsage({ perCallUsage: () => [GLM54] });
    expect(viaPerCall.source).toBe("per_call_usage");
    const viaLogTail = await probeUsage({ logTail: () => ({ window: "5h", remaining: 10, reset_at: null }) });
    expect(viaLogTail.source).toBe("log_tail");
  });

  it("all sources failing ⇒ failed result (USAGE_PROBE_FAIL) and conservative estimate", async () => {
    const result = await probeUsage({});
    expect(result.failed).toBe(true);
    expect(result.failure).toBeTruthy();
    expect(calibratedEstimateFallback("AMPLE")).toBe("TIGHT");
    expect(calibratedEstimateFallback("EXHAUSTED")).toBe("EXHAUSTED");
  });
});

describe("budget governor states (goal §6.3; gate 4 walk)", () => {
  const cfg = makeTestConfig(PROJECT_ROOT).horizon;
  const cap = 100;

  function makeGovernor(): BudgetGovernor {
    const gov = new BudgetGovernor(cfg, calendar, { capPec: cap });
    gov.markReading({ window: "5h", unit: 3, limit_type: "CREDIT_LIMIT", remaining: 100, used: 0, total: 100, reset_at: new Date("2026-12-30T00:00:00Z").toISOString(), source: "quota_endpoint", confidence: "medium" });
    return gov;
  }

  it("AMPLE with light burn far from the cap", () => {
    const gov = makeGovernor();
    const now = new Date("2026-12-01T00:00:00Z");
    // ~0.46 PEC nine minutes ago: exhaustion far beyond any window horizon.
    const tiny: CallUsage = { model: "glm-5.4", input_tokens: 1_000, cached_tokens: 0, output_tokens: 0 };
    gov.recordCall("r", "glm-5.4", "executor", tiny, new Date(now.getTime() - 9 * 60_000));
    const snap = gov.snapshot(now, new Date(now.getTime() + 5 * 3_600_000));
    expect(snap.state).toBe("AMPLE");
  });

  it("TIGHT when projected exhaustion lands inside the window", () => {
    const gov = makeGovernor();
    const now = new Date("2026-12-01T00:00:00Z");
    // 88.3 PEC spent of 100 → 11.7 left; burn ~78/10min ⇒ exhaustion in ~1.5 min < reset horizon.
    gov.recordCall("r", "glm-5.4", "executor", GLM54, new Date(now.getTime() - 10 * 60_000));
    const reset = new Date(now.getTime() + 4 * 3_600_000);
    const snap = gov.snapshot(now, reset);
    expect(snap.state).toBe("CRITICAL"); // exhaustion inside the 120s flush horizon
  });

  it("TIGHT when exhaustion is inside the reset but outside the flush horizon", () => {
    const gov = makeGovernor();
    const now = new Date("2026-12-01T00:00:00Z");
    // ~35 PEC in one minute of burn: exhaustion in ~1.85 min… use slower burn.
    const small: CallUsage = { model: "glm-5.4", input_tokens: 40_000, cached_tokens: 0, output_tokens: 0 };
    gov.recordCall("r", "glm-5.4", "executor", small, new Date(now.getTime() - 1 * 60_000)); // 18.4 PEC/min
    // remaining ≈ 100-18.4 = 81.6 → 4.4 min to cap; reset in 10 min ⇒ TIGHT
    const reset = new Date(now.getTime() + 10 * 60_000);
    expect(gov.snapshot(now, reset).state).toBe("TIGHT");
  });

  it("EXHAUSTED at the cap and on quota failure (estimate fallback)", () => {
    const gov = makeGovernor();
    const now = new Date("2026-12-01T00:00:00Z");
    for (let i = 0; i < 2; i++) gov.recordCall("r", "glm-5.4", "executor", GLM54, new Date(now.getTime() - (60 - i) * 60_000));
    expect(gov.snapshot(now, new Date(now.getTime() + 3_600_000)).state).toBe("EXHAUSTED");

    const failed = makeGovernor();
    failed.markQuotaFailure();
    const snap = failed.snapshot(now, null);
    expect(snap.state).toBe("EXHAUSTED");
    expect(snap.state_source).toBe("estimate-fallback");
  });

  it("effective cap honours target_utilization against remaining quota", () => {
    const gov = makeGovernor();
    gov.markReading({ window: "5h", unit: 3, limit_type: "CREDIT_LIMIT", remaining: 500, used: null, total: null, reset_at: null, source: "quota_endpoint", confidence: "medium" });
    expect(gov.effectiveCap()).toBe(Math.min(cap, 500 * 0.9));
  });

  it("abandon_spend_fraction trips only with zero adjudicated results (goal §3.3)", () => {
    const gov = makeGovernor();
    const now = new Date("2026-12-01T00:00:00Z");
    gov.recordCall("r", "glm-5.4", "executor", GLM54, now); // 88.3 of 100 ≥ 0.4
    expect(gov.abandonSpendFractionTripped(0, 0.4)).toBe(true);
    expect(gov.abandonSpendFractionTripped(1, 0.4)).toBe(false);
  });
});

describe("yield accounting (goal §6.5)", () => {
  it("computes adjudicated results per 1,000 PEC (refutations count)", () => {
    const ledger = new YieldLedger();
    ledger.record({ probe_class: "standard", branch: "b1", verdict: "SUPPORTED", pec: 10, ts: "t" });
    ledger.record({ probe_class: "standard", branch: "b1", verdict: "REFUTED", pec: 10, ts: "t" });
    ledger.record({ probe_class: "standard", branch: "b1", verdict: "INCONCLUSIVE", pec: 10, ts: "t" });
    expect(ledger.yieldPer1000Pec({ branch: "b1" })).toBeCloseTo(66.67, 1);
  });

  it("prunes after 2 consecutive zero-yield probes on a branch", () => {
    const ledger = new YieldLedger();
    ledger.record({ probe_class: "standard", branch: "b1", verdict: "SUPPORTED", pec: 10, ts: "t" });
    ledger.record({ probe_class: "standard", branch: "b1", verdict: "INCONCLUSIVE", pec: 10, ts: "t" });
    expect(ledger.zeroYieldStreak("b1", 2)).toBe(false);
    ledger.record({ probe_class: "standard", branch: "b1", verdict: "INCONCLUSIVE", pec: 10, ts: "t" });
    expect(ledger.zeroYieldStreak("b1", 2)).toBe(true);
  });
});

describe("anti-idle ladder (goal §6.4)", () => {
  const ctx = {
    state: "AMPLE" as const,
    isPeak: false,
    unverifiedResults: [{ id: "u1", title: "x" }],
    lowConfidenceAssumptions: [{ id: "a1", text: "y", confidence: 0.2 }],
    rederivableResults: [{ id: "r1", title: "z" }],
    untriedSourceClasses: ["papers"],
    contractSelfCritiqueAvailable: true,
    partialWriteUpAvailable: true,
    alreadyRun: [],
  };

  it("descends in order off-peak", () => {
    expect(nextAntiIdleRung(ctx)).toBe("replicate_unverified_result");
    expect(nextAntiIdleRung({ ...ctx, alreadyRun: ["replicate_unverified_result"] })).toBe("attack_lowest_confidence_assumption");
    expect(
      nextAntiIdleRung({
        ...ctx,
        alreadyRun: ["replicate_unverified_result", "attack_lowest_confidence_assumption", "rederive_from_scratch_and_diff", "try_new_source_class", "self_critique_contract"],
      }),
    ).toBe("synthesize_partial_writeup");
  });

  it("at peak only the write-up rung runs (goal §6.4/§6.8)", () => {
    expect(nextAntiIdleRung({ ...ctx, isPeak: true })).toBe("synthesize_partial_writeup");
  });

  it("never descends in CRITICAL or EXHAUSTED; exhausts to IDLE_EXHAUSTED", () => {
    expect(nextAntiIdleRung({ ...ctx, state: "CRITICAL" })).toBe("IDLE_EXHAUSTED");
    expect(nextAntiIdleRung({ ...ctx, state: "EXHAUSTED" })).toBe("IDLE_EXHAUSTED");
    expect(
      nextAntiIdleRung({
        ...ctx,
        alreadyRun: ["replicate_unverified_result", "attack_lowest_confidence_assumption", "rederive_from_scratch_and_diff", "try_new_source_class", "self_critique_contract", "synthesize_partial_writeup"],
      }),
    ).toBe("IDLE_EXHAUSTED");
  });
});

describe("shared budget (goal §6.7)", () => {
  it("weights by recent yield per PEC without letting one run starve the other", () => {
    const shares = fairShareAllocations(
      [
        { run_id: "r-1", pec_requested: 1000, recent_yield_per_1000_pec: 30, pec_spent: 100 },
        { run_id: "r-2", pec_requested: 1000, recent_yield_per_1000_pec: 0, pec_spent: 100 },
      ],
      2000,
      200,
    );
    const total = shares.reduce((s, x) => s + x.allotted_pec, 0);
    expect(total).toBeLessThanOrEqual(1800 + 0.001);
    expect(shares[0]!.weight).toBeGreaterThan(shares[1]!.weight);
    // r-2 still gets a fair slice — no starvation.
    expect(shares[1]!.allotted_pec).toBeGreaterThan(0);
    expect(shares[0]!.allotted_pec / shares[1]!.allotted_pec).toBeLessThanOrEqual(2.5);
  });
});

describe("calendar learning (goal §6.8; gate 5b drift)", () => {
  const cfg = makeTestConfig(PROJECT_ROOT).horizon.calendar;

  it("re-labels a drifted hour bucket after calendar_min_samples calls", () => {
    const learner = new CalendarLearner(calendar, cfg);
    const hour = new Date("2026-12-07T03:00:00Z"); // Mon 11:00 SGT, off-peak (seed 0.5)
    let update = null;
    for (let i = 0; i < cfg.calendar_min_samples; i++) {
      // Observed billing at 0.9× standard ⇒ drift (0.9 vs 0.5) beyond 25%.
      const usage = GLM54;
      update = learner.observe({ ts: hour, model: "glm-5.4", usage, billed_credits: standardCredits(usage, multipliersFor(calendar, "glm-5.4")) * 0.9 });
    }
    expect(update).not.toBeNull();
    expect(update!.type).toBe("RATE_CALENDAR_UPDATED");
    expect(update!.observed_multiplier).toBeCloseTo(0.9, 6);
    expect(update!.deviation).toBeGreaterThan(cfg.calendar_tolerance);
    const label = learner.labelFor(hour, "glm-5.4");
    expect(label.source).toBe("learned");
    expect(label.multiplier).toBeCloseTo(0.9, 6);
    expect(label.confidence).toBe("low");
  });

  it("keeps the seed when observations agree", () => {
    const learner = new CalendarLearner(calendar, cfg);
    const hour = new Date("2026-12-07T03:00:00Z");
    const usage = GLM54;
    const std = standardCredits(usage, multipliersFor(calendar, "glm-5.4"));
    for (let i = 0; i < cfg.calendar_min_samples; i++) {
      expect(learner.observe({ ts: hour, model: "glm-5.4", usage, billed_credits: std * 0.5 })).toBeNull();
    }
    expect(learner.labelFor(hour, "glm-5.4").source).toBe("seed");
  });

  it("learned labels expire after calendar_ttl_days and fall back to the seed", () => {
    const learner = new CalendarLearner(calendar, cfg);
    const hour = new Date("2026-12-07T03:00:00Z");
    const usage = GLM54;
    for (let i = 0; i < cfg.calendar_min_samples; i++) {
      learner.observe({ ts: hour, model: "glm-5.4", usage, billed_credits: standardCredits(usage, multipliersFor(calendar, "glm-5.4")) * 0.9 });
    }
    const later = new Date(hour.getTime() + (cfg.calendar_ttl_days + 1) * 24 * 3_600_000);
    expect(learner.expireStaleLabels(later)).toHaveLength(1);
    expect(learner.labelFor(hour, "glm-5.4").source).toBe("seed");
  });

  it("buckets by Asia/Singapore wall clock", () => {
    expect(bucketOf(new Date("2026-11-30T06:30:00Z"))).toEqual({ hour: 14, day_of_week: 1 });
    // 17:00 UTC Saturday = 01:00 SGT Sunday (UTC+8 rolls the day).
    expect(bucketOf(new Date("2026-11-28T17:00:00Z"))).toEqual({ hour: 1, day_of_week: 0 });
    expect(bucketOf(new Date("2026-11-28T01:00:00Z"))).toEqual({ hour: 9, day_of_week: 6 });
  });
});

describe("off-peak scheduler (goal §6.8; gate 4 peak walk)", () => {
  const cfg = makeTestConfig(PROJECT_ROOT).horizon;
  const scheduler = new OffpeakScheduler(cfg, calendar);
  const idle = { runningByClass: { critical: 0, cheap: 0, standard: 0, deferrable: 0 } as Record<string, number>, runOtherwiseIdle: false, deferredOldestTs: null };

  it("critical and cheap run as normal at peak", () => {
    expect(scheduler.decide("critical", MON_PEAK, { ...idle, runningByClass: { critical: 0, cheap: 0, standard: 4, deferrable: 0 } }).action).toBe("dispatch");
    expect(scheduler.decide("cheap", MON_PEAK, idle).action).toBe("dispatch");
  });

  it("standard runs at peak_parallel=1 and defers beyond it", () => {
    expect(scheduler.decide("standard", MON_PEAK, idle).action).toBe("dispatch");
    expect(
      scheduler.decide("standard", MON_PEAK, { ...idle, runningByClass: { critical: 0, cheap: 0, standard: 1, deferrable: 0 } }).action,
    ).toBe("defer");
  });

  it("deferrable is deferred at peak (OFFPEAK_DEFERRED)", () => {
    const decision = scheduler.decide("deferrable", MON_PEAK, idle);
    expect(decision.action).toBe("defer");
    expect(decision.reason).toContain("OFFPEAK_DEFERRED");
  });

  it("peak-idle promotion (allow_standard) promotes the single highest-yield deferred item", async () => {
    const sched = new OffpeakScheduler(cfg, calendar);
    await sched.defer({ probe_id: "p-1", probe_class: "deferrable", est_pec: 5, reason: "peak" }, MON_PEAK);
    const decision = sched.decide("deferrable", MON_PEAK, { ...idle, runOtherwiseIdle: true });
    expect(decision.action).toBe("promote");
    expect(decision.reason).toContain("p-1");
  });

  it("a deferral that would exceed max_defer_min is promoted (§6.8/§12.3)", async () => {
    const sched = new OffpeakScheduler(cfg, calendar);
    await sched.defer({ probe_id: "p-old", probe_class: "deferrable", est_pec: 5, reason: "peak" }, new Date(MON_PEAK.getTime() - (cfg.budget.max_defer_min + 5) * 60_000));
    const decision = sched.decide("deferrable", MON_PEAK, { ...idle, deferredOldestTs: sched.items()[0]!.ts });
    expect(decision.action).toBe("promote");
    expect(sched.overdue(MON_PEAK)).toHaveLength(1);
  });

  it("dispatches everything off-peak up to max_parallel", () => {
    expect(scheduler.decide("deferrable", MON_OFFPEAK, idle).action).toBe("dispatch");
    expect(
      scheduler.decide("deferrable", MON_OFFPEAK, { ...idle, runningByClass: { critical: 2, cheap: 0, standard: 1, deferrable: 0 } }).action,
    ).toBe("dispatch");
    expect(
      scheduler.decide("deferrable", MON_OFFPEAK, { ...idle, runningByClass: { critical: 2, cheap: 1, standard: 1, deferrable: 0 } }).reason,
    ).toContain("max_parallel");
  });

  it("prestages prestage_lead_min before the off-peak window opens", () => {
    // Peak ends at 10:00 UTC (18:00 SGT). 09:35 UTC is inside the 30-min lead.
    expect(scheduler.prestageDue(new Date("2026-11-30T09:35:00Z"))).toBe(true);
    expect(scheduler.prestageDue(new Date("2026-11-30T09:10:00Z"))).toBe(false);
    expect(scheduler.prestageDue(new Date("2026-11-30T10:05:00Z"))).toBe(false); // already off-peak
  });

  it("keeps peak_reserve_fraction of the cap free at peak start", () => {
    expect(scheduler.reservePec(1000)).toBeCloseTo(200, 6);
  });
});
