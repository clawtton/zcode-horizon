// Credit model — goal-v3 §6.2. All spend is accounted in peak-equivalent
// credits (PEC): what the call would have cost at the peak rate.
//
//   credits_per_call = (input*m_in + cached*m_cached + output*m_out) / 10000 * time_multiplier
//
// Multipliers are seeded in config/rate-calendar.json with sources; burn per
// model/role/probe-class is corrected from observation (burn-model.json).

import type { RateCalendar } from "../config.ts";
import { sgtParts, isPeakAt } from "./window.ts";

export interface ModelMultipliers {
  m_in: number;
  m_cached: number;
  m_out: number;
}

export interface CallUsage {
  model: string;
  input_tokens: number;
  cached_tokens: number;
  output_tokens: number;
}

export function multipliersFor(calendar: RateCalendar, model: string): ModelMultipliers {
  const seeded = calendar.credits_plan.models[normalizeModelKey(calendar, model)];
  if (seeded) return { m_in: seeded.m_in, m_cached: seeded.m_cached, m_out: seeded.m_out };
  // Unknown model: 1.5× GLM-5.4 per token is the documented secondary ratio
  // (goal §5); fall back to a conservative 2× the primary entry.
  const primary = Object.values(calendar.credits_plan.models)[0];
  return { m_in: (primary?.m_in ?? 4.6) * 2, m_cached: (primary?.m_cached ?? 1.1) * 2, m_out: (primary?.m_out ?? 16) * 2 };
}

/** The calendar is keyed in one case; the CLI reports model ids in another
 * (`GLM-5.4` in the stream, `glm-5.4` here). Exact match first, then a
 * case-insensitive one, so a call is never priced as "unknown" for its casing. */
export function normalizeModelKey(calendar: RateCalendar, model: string): string {
  const table = calendar.credits_plan.models;
  if (Object.hasOwn(table, model)) return model;
  const lower = model.trim().toLowerCase();
  return Object.keys(table).find((key) => key.toLowerCase() === lower) ?? model;
}

/** Credits at the standard rate (no time multiplier). */
export function standardCredits(usage: CallUsage, m: ModelMultipliers): number {
  return (usage.input_tokens * m.m_in + usage.cached_tokens * m.m_cached + usage.output_tokens * m.m_out) / 10_000;
}

/** Peak multiplier for the plan generation (PEC denominator). */
export function peakMultiplier(calendar: RateCalendar, model: string): number {
  const gen = calendar.plan_generation;
  if (gen === "credits") return calendar.credits_plan.peak_multiplier;
  const table = gen === "legacy_v2" ? calendar.legacy_v2_plan.models : gen === "team" ? calendar.team_plan.models : gen === "legacy_v1" ? calendar.legacy_v1_plan.models : undefined;
  const key = normalizeModelKey(calendar, model);
  if (table && table[key]) return table[key]!.peak;
  return calendar.credits_plan.peak_multiplier;
}

export function timeMultiplierAt(calendar: RateCalendar, model: string, at: Date): number {
  const gen = calendar.plan_generation;
  const peak = isPeakAt(sgtParts(at), calendar);
  if (gen === "credits") return peak ? calendar.credits_plan.peak_multiplier : calendar.credits_plan.offpeak_multiplier;
  const table = gen === "legacy_v2" ? calendar.legacy_v2_plan.models : gen === "team" ? calendar.team_plan.models : gen === "legacy_v1" ? calendar.legacy_v1_plan.models : undefined;
  const key = normalizeModelKey(calendar, model);
  if (table && table[key]) return peak ? table[key]!.peak : table[key]!.offpeak;
  return peak ? calendar.credits_plan.peak_multiplier : calendar.credits_plan.offpeak_multiplier;
}

/** Billed credits for one call at its wall-clock time. */
export function billedCredits(usage: CallUsage, calendar: RateCalendar, at: Date): number {
  return standardCredits(usage, multipliersFor(calendar, usage.model)) * timeMultiplierAt(calendar, usage.model, at);
}

/** PEC — the same call priced at the peak rate (goal §6.2). */
export function peakEquivalentCredits(usage: CallUsage, calendar: RateCalendar): number {
  return standardCredits(usage, multipliersFor(calendar, usage.model)) * peakMultiplier(calendar, usage.model);
}

export interface LedgerEntry {
  ts: string;
  run_id: string;
  model: string;
  role: string;
  probe_class?: string;
  input_tokens: number;
  cached_tokens: number;
  output_tokens: number;
  billed_credits: number;
  pec: number;
  time_multiplier: number;
  source: "proxy-ledger";
}

/** Per-call usage ledger fed by the loopback proxy (goal §6.1 source 1, high
 * confidence). In the live deployment the proxy writes this; offline, the
 * loop records calls observed by the adapter. */
export class UsageLedger {
  private entries: LedgerEntry[] = [];

  record(entry: Omit<LedgerEntry, "source">, calendar: RateCalendar): LedgerEntry {
    const usage: CallUsage = {
      model: entry.model,
      input_tokens: entry.input_tokens,
      cached_tokens: entry.cached_tokens,
      output_tokens: entry.output_tokens,
    };
    const full: LedgerEntry = {
      ...entry,
      billed_credits: billedCredits(usage, calendar, new Date(entry.ts)),
      pec: peakEquivalentCredits(usage, calendar),
      time_multiplier: timeMultiplierAt(calendar, usage.model, new Date(entry.ts)),
      source: "proxy-ledger",
    };
    this.entries.push(full);
    return full;
  }

  all(): LedgerEntry[] {
    return [...this.entries];
  }

  /** Restore persisted entries (the live ledger is reloaded on serve start). */
  restore(entries: LedgerEntry[]): void {
    for (const entry of entries) {
      const duplicate = this.entries.some(
        (e) => e.ts === entry.ts && e.run_id === entry.run_id && e.role === entry.role && e.input_tokens === entry.input_tokens,
      );
      if (!duplicate) this.entries.push({ ...entry });
    }
  }

  pecSpentByRun(runId: string): number {
    return this.entries.filter((e) => e.run_id === runId).reduce((sum, e) => sum + e.pec, 0);
  }

  pecSpent(since?: Date): number {
    return this.entries
      .filter((e) => !since || new Date(e.ts) >= since)
      .reduce((sum, e) => sum + e.pec, 0);
  }

  /** Burn rate over a trailing window, in PEC per minute (§6.3 projection).
   * The span starts at the first observed entry in the window so a recent
   * burst is not diluted across the whole window. */
  burnPerMinute(now: Date, windowMs = 10 * 60_000): number {
    const cutoff = new Date(now.getTime() - windowMs);
    const recent = this.entries.filter((e) => new Date(e.ts) >= cutoff);
    if (recent.length === 0) return 0;
    const spanStart = Math.min(...recent.map((e) => new Date(e.ts).getTime()));
    const minutes = Math.max((now.getTime() - spanStart) / 60_000, 1);
    return recent.reduce((sum, e) => sum + e.pec, 0) / minutes;
  }
}
