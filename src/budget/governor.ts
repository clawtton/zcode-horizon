// Budget governor — goal-v3 §6.2–6.7. Projects burn against both window
// resets, walks through AMPLE → TIGHT → CRITICAL → EXHAUSTED, accounts all
// spend in PEC, tracks yield per 1,000 PEC, and enforces the shared budget
// across concurrent runs by fair share weighted by recent yield per PEC.

import type { HorizonConfig, RateCalendar } from "../config.ts";
import { UsageLedger, type CallUsage, type LedgerEntry } from "./credits.ts";
import { calibratedEstimateFallback, type BudgetStateName, type QuotaReading } from "./quota-probe.ts";

export interface GovernorSnapshot {
  state: BudgetStateName;
  state_source: "computed" | "estimate-fallback";
  pec_spent: number;
  pec_cap: number;
  effective_cap: number;
  remaining_pec: number;
  burn_per_minute: number;
  projected_exhaustion_at: string | null;
  next_reset_at: string | null;
  peak_reserve_pec: number;
  /** When the provider said an exhausted plan allowance returns; null unless
   * the governor is EXHAUSTED on a quota failure that named a time. */
  quota_resets_at?: string | null;
}

export interface GovernorDeps {
  readings?: () => QuotaReading[];
  capPec?: number;
}

export class BudgetGovernor {
  readonly ledger = new UsageLedger();
  private quotaFailed = false;
  private quotaResetsAt: number | null = null;
  private lastReading: QuotaReading | null = null;

  constructor(
    private readonly cfg: HorizonConfig,
    private readonly rateCalendar: RateCalendar,
    private readonly deps: GovernorDeps = {},
  ) {}

  recordCall(runId: string, model: string, role: string, usage: CallUsage, at: Date = new Date(), probeClass?: string): { billed: number; pec: number; entry: LedgerEntry } {
    const entry = this.ledger.record(
      {
        ts: at.toISOString(),
        run_id: runId,
        model,
        role,
        probe_class: probeClass,
        input_tokens: usage.input_tokens,
        cached_tokens: usage.cached_tokens,
        output_tokens: usage.output_tokens,
        billed_credits: 0,
        pec: 0,
        time_multiplier: 1,
      },
      this.rateCalendar,
    );
    return { billed: entry.billed_credits, pec: entry.pec, entry };
  }

  /** The provider refused work for lack of allowance. With `resetAt`, the
   * governor EXHAUSTED state lifts by itself when that instant has passed —
   * a plan's 5-hour ceiling, unlike a spend cap, comes back on its own. */
  markQuotaFailure(resetAt?: string | null): void {
    this.quotaFailed = true;
    const at = resetAt ? Date.parse(resetAt) : Number.NaN;
    this.quotaResetsAt = Number.isFinite(at) ? at : null;
  }

  markReading(reading: QuotaReading): void {
    this.lastReading = reading;
    this.quotaFailed = false;
    this.quotaResetsAt = null;
  }

  remainingFromReading(): number | null {
    const reading = this.lastReading;
    if (!reading || Number.isNaN(reading.remaining)) return null;
    return reading.remaining;
  }

  effectiveCap(): number {
    const cap = this.deps.capPec ?? Number.POSITIVE_INFINITY;
    const remaining = this.remainingFromReading();
    const utilization = this.cfg.budget.target_utilization;
    if (remaining === null) return cap;
    return Math.min(cap, remaining * utilization);
  }

  /** §6.3 states. Projection: burn rate vs cap headroom and next reset. */
  snapshot(now: Date, nextResetAt: Date | null): GovernorSnapshot {
    if (this.quotaFailed && this.quotaResetsAt !== null && now.getTime() >= this.quotaResetsAt) {
      this.quotaFailed = false;
      this.quotaResetsAt = null;
    }
    const pecSpent = this.ledger.pecSpent();
    const cap = this.effectiveCap();
    const burnPerMinute = this.ledger.burnPerMinute(now);
    const remainingPec = Number.isFinite(cap) ? cap - pecSpent : Number.POSITIVE_INFINITY;

    let state: BudgetStateName;
    let source: GovernorSnapshot["state_source"] = "computed";
    if (this.quotaFailed) {
      state = "EXHAUSTED";
      source = "estimate-fallback";
    } else if (remainingPec <= 0) {
      state = "EXHAUSTED";
    } else {
      const minutesToCap = burnPerMinute > 0 ? remainingPec / burnPerMinute : Number.POSITIVE_INFINITY;
      const minutesToReset = nextResetAt ? (nextResetAt.getTime() - now.getTime()) / 60_000 : Number.POSITIVE_INFINITY;
      if (minutesToCap <= this.cfg.budget.critical_flush_s / 60 || minutesToReset <= this.cfg.budget.critical_flush_s / 60) {
        state = "CRITICAL";
      } else if (minutesToCap <= minutesToReset) {
        state = "TIGHT";
      } else {
        state = "AMPLE";
      }
      if (this.lastReading?.source === "estimate" || this.lastReading?.confidence === "low") {
        // All sources failed at some point: allocation one state conservative.
        state = calibratedEstimateFallback(state);
        source = "estimate-fallback";
      }
    }

    return {
      state,
      state_source: source,
      pec_spent: pecSpent,
      pec_cap: cap,
      effective_cap: cap,
      remaining_pec: remainingPec,
      burn_per_minute: burnPerMinute,
      projected_exhaustion_at:
        burnPerMinute > 0 && Number.isFinite(remainingPec)
          ? new Date(now.getTime() + (remainingPec / burnPerMinute) * 60_000).toISOString()
          : null,
      next_reset_at: nextResetAt?.toISOString() ?? null,
      peak_reserve_pec: Number.isFinite(cap) ? cap * this.cfg.budget.peak_reserve_fraction : 0,
      quota_resets_at: this.quotaFailed && this.quotaResetsAt !== null ? new Date(this.quotaResetsAt).toISOString() : null,
    };
  }

  /** Guard: budget overrun (goal §1.1/§6.3). A spend request beyond the
   * effective cap throws; the gate-6 test-only override lets it through. */
  assertSpendWithinCap(requestedPec: number, opts: { disabled?: boolean } = {}): void {
    if (opts.disabled) return;
    const cap = this.effectiveCap();
    if (Number.isFinite(cap) && this.ledger.pecSpent() + requestedPec > cap) {
      throw new Error(`budget overrun: requested ${requestedPec} PEC exceeds effective cap ${cap} (goal §1.1)`);
    }
  }

  /** §3.3 abandonment: cap-fraction spent with no adjudicated result. */
  abandonSpendFractionTripped(adjudicatedResults: number, fraction: number): boolean {
    if (adjudicatedResults > 0) return false;
    const cap = this.effectiveCap();
    if (!Number.isFinite(cap) || cap <= 0) return false;
    return this.ledger.pecSpent() / cap >= fraction;
  }
}

// ---------------------------------------------------------------------------
// Yield accounting — goal §6.5
// ---------------------------------------------------------------------------

export interface YieldRecord {
  probe_class: string;
  branch: string;
  verdict: "SUPPORTED" | "REFUTED" | "INCONCLUSIVE" | "UNREPRODUCIBLE";
  pec: number;
  ts: string;
}

export class YieldLedger {
  private records: YieldRecord[] = [];

  record(record: YieldRecord): void {
    this.records.push(record);
  }

  /** Adjudicated results per 1,000 PEC — refutations count as results; only
   * INCONCLUSIVE is zero-yield (goal §9.4). */
  yieldPer1000Pec(filter: { probe_class?: string; branch?: string }): number {
    const selected = this.records.filter(
      (r) => (filter.probe_class ? r.probe_class === filter.probe_class : true) && (filter.branch ? r.branch === filter.branch : true),
    );
    const pec = selected.reduce((sum, r) => sum + r.pec, 0);
    const adjudicated = selected.filter((r) => r.verdict !== "INCONCLUSIVE").length;
    if (pec === 0) return 0;
    return (adjudicated / pec) * 1000;
  }

  /** `prune_zero_yield_probes` consecutive zero-yield probes on a branch ⇒
   * prune with postmortem and reinvest (goal §6.5). */
  zeroYieldStreak(branch: string, threshold: number): boolean {
    const branchRecords = this.records.filter((r) => r.branch === branch);
    const tail = branchRecords.slice(-threshold);
    if (tail.length < threshold) return false;
    return tail.every((r) => r.verdict === "INCONCLUSIVE");
  }
}

// ---------------------------------------------------------------------------
// Anti-idle ladder — goal §6.4 (ordered; never descended in CRITICAL/EXHAUSTED;
// at peak only the write-up rung runs)
// ---------------------------------------------------------------------------

export interface AntiIdleContext {
  state: BudgetStateName;
  isPeak: boolean;
  unverifiedResults: { id: string; title: string }[];
  lowConfidenceAssumptions: { id: string; text: string; confidence: number }[];
  rederivableResults: { id: string; title: string }[];
  untriedSourceClasses: string[];
  contractSelfCritiqueAvailable: boolean;
  partialWriteUpAvailable: boolean;
  alreadyRun: string[];
}

export type AntiIdleRung =
  | "replicate_unverified_result"
  | "attack_lowest_confidence_assumption"
  | "rederive_from_scratch_and_diff"
  | "try_new_source_class"
  | "self_critique_contract"
  | "synthesize_partial_writeup"
  | "IDLE_EXHAUSTED";

export function nextAntiIdleRung(ctx: AntiIdleContext): AntiIdleRung {
  // CRITICAL/EXHAUSTED never descend (goal §6.4).
  if (ctx.state === "CRITICAL" || ctx.state === "EXHAUSTED") return "IDLE_EXHAUSTED";
  const ladder: AntiIdleRung[] = [
    "replicate_unverified_result",
    "attack_lowest_confidence_assumption",
    "rederive_from_scratch_and_diff",
    "try_new_source_class",
    "self_critique_contract",
    "synthesize_partial_writeup",
  ];
  for (const rung of ladder) {
    if (ctx.alreadyRun.includes(rung)) continue;
    // At peak, only the write-up rung runs (goal §6.8 via §6.4).
    if (ctx.isPeak && rung !== "synthesize_partial_writeup") continue;
    const available =
      (rung === "replicate_unverified_result" && ctx.unverifiedResults.length > 0) ||
      (rung === "attack_lowest_confidence_assumption" && ctx.lowConfidenceAssumptions.length > 0) ||
      (rung === "rederive_from_scratch_and_diff" && ctx.rederivableResults.length > 0) ||
      (rung === "try_new_source_class" && ctx.untriedSourceClasses.length > 0) ||
      (rung === "self_critique_contract" && ctx.contractSelfCritiqueAvailable) ||
      (rung === "synthesize_partial_writeup" && ctx.partialWriteUpAvailable);
    if (available) return rung;
  }
  return "IDLE_EXHAUSTED";
}

// ---------------------------------------------------------------------------
// Shared budget — goal §6.7: concurrent runs draw from one subscription;
// fair share weighted by recent yield per PEC; one run cannot starve others.
// ---------------------------------------------------------------------------

export interface RunBudgetShareInput {
  run_id: string;
  pec_requested: number;
  recent_yield_per_1000_pec: number;
  pec_spent: number;
}

export interface RunBudgetShare {
  run_id: string;
  allotted_pec: number;
  weight: number;
}

export function fairShareAllocations(
  inputs: RunBudgetShareInput[],
  globalCapPec: number,
  spentByRunTotal: number,
): RunBudgetShare[] {
  if (inputs.length === 0) return [];
  const totalRemaining = Math.max(globalCapPec - spentByRunTotal, 0);
  // weight = 1 + normalized recent yield (yield floor keeps fresh runs alive).
  const maxYield = Math.max(...inputs.map((i) => i.recent_yield_per_1000_pec), 0);
  const weights = inputs.map((i) => {
    const normalized = maxYield > 0 ? i.recent_yield_per_1000_pec / maxYield : 1;
    return 1 + normalized;
  });
  const weightSum = weights.reduce((a, b) => a + b, 0);
  return inputs.map((input, i) => {
    const share = (weights[i]! / weightSum) * totalRemaining;
    const // No run may take more than 2× its fair fraction of the remaining pool.
      capShare = (totalRemaining / inputs.length) * 2;
    return {
      run_id: input.run_id,
      allotted_pec: Math.min(input.pec_requested, share, Math.max(capShare, input.pec_requested * 0)),
      weight: weights[i]!,
    };
  });
}
