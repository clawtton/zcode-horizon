// Peak/off-peak window logic — goal-v3 §6.8. Peak = Monday–Friday 14:00–18:00
// Asia/Singapore; every other hour, including weekends, is off-peak. Holidays
// are NOT assumed off-peak; promotions are not hardcoded (learned multipliers
// handle them). Asia/Singapore is fixed UTC+8 (no DST), so window math uses a
// fixed offset rather than Intl APIs.

import type { RateCalendar } from "../config.ts";

const SGT_OFFSET_MS = 8 * 3_600_000;

export interface SgtParts {
  dayOfWeek: number; // 0=Sunday … 6=Saturday (SGT)
  minutes: number; // minutes since SGT midnight
  hhmm: string;
  iso_sgt: string;
}

export function sgtParts(now: Date): SgtParts {
  const shifted = new Date(now.getTime() + SGT_OFFSET_MS);
  const dayOfWeek = shifted.getUTCDay();
  const minutes = shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
  const hhmm = `${String(shifted.getUTCHours()).padStart(2, "0")}:${String(shifted.getUTCMinutes()).padStart(2, "0")}`;
  const iso_sgt = shifted.toISOString().slice(0, 16).replace("T", " ") + " SGT";
  return { dayOfWeek, minutes, hhmm, iso_sgt };
}

function windowMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return h! * 60 + m!;
}

export function isPeakAt(parts: SgtParts, calendar: RateCalendar): boolean {
  for (const win of calendar.peak_calendar.peak_windows) {
    if (!win.days.includes(parts.dayOfWeek)) continue;
    const start = windowMinutes(win.start);
    const end = windowMinutes(win.end);
    if (parts.minutes >= start && parts.minutes < end) return true;
  }
  return false;
}

export function peakStatusNow(now: Date, calendar: RateCalendar): { is_peak: boolean; label: string } {
  const parts = sgtParts(now);
  const peak = isPeakAt(parts, calendar);
  return { is_peak: peak, label: peak ? "peak" : "off-peak" };
}

export interface WindowBoundary {
  label: "peak window opens" | "off-peak window opens";
  at: string; // ISO instant
  at_sgt: string; // rendered Asia/Singapore wall clock (goal §2.6)
  is_peak_after: boolean;
}

/** Next peak↔off-peak boundary, scanned at 15-minute granularity (all seeded
 * windows sit on hour boundaries, so ticks are exact). */
export function nextWindowBoundary(now: Date, calendar: RateCalendar): WindowBoundary {
  const currentPeak = isPeakAt(sgtParts(now), calendar);
  const tickMs = 15 * 60_000;
  // Align to the next tick boundary.
  let t = Math.ceil(now.getTime() / tickMs) * tickMs;
  const horizon = now.getTime() + 8 * 24 * 3_600_000;
  while (t <= horizon) {
    const at = new Date(t);
    const peak = isPeakAt(sgtParts(at), calendar);
    if (peak !== currentPeak) {
      return {
        label: peak ? "peak window opens" : "off-peak window opens",
        at: at.toISOString(),
        at_sgt: sgtParts(at).iso_sgt,
        is_peak_after: peak,
      };
    }
    t += tickMs;
  }
  // Unreachable with a sane calendar; fall back to one day ahead.
  const fallback = new Date(now.getTime() + 24 * 3_600_000);
  return { label: "off-peak window opens", at: fallback.toISOString(), at_sgt: sgtParts(fallback).iso_sgt, is_peak_after: false };
}

/** Off-peak time multiplier for the active plan generation (goal §6.8). */
export function timeMultiplier(calendar: RateCalendar, model: string, at: Date): number {
  const peak = isPeakAt(sgtParts(at), calendar);
  const gen = calendar.plan_generation;
  if (gen === "credits") {
    return peak ? calendar.credits_plan.peak_multiplier : calendar.credits_plan.offpeak_multiplier;
  }
  const table =
    gen === "legacy_v2" ? calendar.legacy_v2_plan.models : gen === "team" ? calendar.team_plan.models : gen === "legacy_v1" ? calendar.legacy_v1_plan.models : undefined;
  if (table && table[model]) {
    return peak ? table[model]!.peak : table[model]!.offpeak;
  }
  // `auto` or unknown plan: fall back to credit-plan rates until inference
  // (budget phase) resolves the generation.
  return peak ? calendar.credits_plan.peak_multiplier : calendar.credits_plan.offpeak_multiplier;
}
