// Rate calendar learning — goal-v3 §6.8. Each proxy-ledger reading yields an
// observed multiplier (billed ÷ standard credits). If observations over
// `calendar_min_samples` calls disagree with the calendar for an hour bucket
// by more than `calendar_tolerance`, that bucket is re-labelled with lowered
// confidence and RATE_CALENDAR_UPDATED is logged. Learned labels expire after
// `calendar_ttl_days` and fall back to the seed.

import type { HorizonConfig, RateCalendar } from "../config.ts";
import { sgtParts } from "./window.ts";
import { standardCredits, multipliersFor, type CallUsage } from "./credits.ts";

type CalendarConfig = HorizonConfig["calendar"];

export interface CalendarObservation {
  ts: Date;
  model: string;
  usage: CallUsage;
  billed_credits: number;
}

export interface BucketLabel {
  /** SGT hour-of-day bucket; covers the wall clock in Asia/Singapore. */
  hour: number;
  day_of_week: number | null;
  observed_multiplier: number;
  seed_multiplier: number;
  deviation: number;
  samples: number;
  confidence: "low";
  learned_at: string;
}

export interface CalendarUpdate {
  type: "RATE_CALENDAR_UPDATED";
  bucket: { hour: number; day_of_week: number | null };
  observed_multiplier: number;
  seed_multiplier: number;
  deviation: number;
  samples: number;
}

export function bucketOf(ts: Date, timezone: "Asia/Singapore" = "Asia/Singapore"): { hour: number; day_of_week: number } {
  void timezone;
  const parts = sgtParts(ts);
  return { hour: Math.floor(parts.minutes / 60), day_of_week: parts.dayOfWeek };
}

export class CalendarLearner {
  private observations: CalendarObservation[] = [];
  private learned = new Map<string, BucketLabel>();
  /** Incremental per-bucket statistics: (count, Σ observed multiplier) so
   * observe() stays O(1) over week-long streams. */
  private bucketStats = new Map<string, { count: number; sumRatio: number; last: CalendarObservation }>();

  constructor(
    private readonly calendar: RateCalendar,
    private readonly config: CalendarConfig,
  ) {}

  observe(observation: CalendarObservation): CalendarUpdate | null {
    this.observations.push(observation);
    const bucket = bucketOf(observation.ts);
    const key = `${bucket.day_of_week}-${bucket.hour}`;
    const usage = observation.usage;
    const standard = standardCredits(usage, multipliersFor(this.calendar, observation.model));
    const ratio = standard > 0 ? observation.billed_credits / standard : 0;
    const stats = this.bucketStats.get(key) ?? { count: 0, sumRatio: 0, last: observation };
    stats.count += 1;
    stats.sumRatio += ratio;
    stats.last = observation;
    this.bucketStats.set(key, stats);
    if (stats.count < this.config.calendar_min_samples) return null;

    const observed = stats.sumRatio / stats.count;
    const seed = seedMultiplierFor(this.calendar, observation.model, observation.ts);
    if (seed <= 0) return null;
    const deviation = Math.abs(observed - seed) / seed;
    if (deviation > this.config.calendar_tolerance) {
      const label: BucketLabel = {
        hour: bucket.hour,
        day_of_week: bucket.day_of_week,
        observed_multiplier: observed,
        seed_multiplier: seed,
        deviation,
        samples: stats.count,
        confidence: "low",
        learned_at: observation.ts.toISOString(),
      };
      this.learned.set(key, label);
      return {
        type: "RATE_CALENDAR_UPDATED",
        bucket: { hour: bucket.hour, day_of_week: bucket.day_of_week },
        observed_multiplier: observed,
        seed_multiplier: seed,
        deviation,
        samples: stats.count,
      };
    }
    // Observations agree with the seed; drop any stale learned label.
    this.learned.delete(key);
    return null;
  }

  /** Effective multiplier label for a time: learned label wins while fresh. */
  labelFor(at: Date, model: string): { multiplier: number; confidence: "high" | "low"; source: "seed" | "learned" } {
    const bucket = bucketOf(at);
    const key = `${bucket.day_of_week}-${bucket.hour}`;
    const label = this.learned.get(key);
    if (label && !this.expired(label, at)) {
      return { multiplier: label.observed_multiplier, confidence: "low", source: "learned" };
    }
    return { multiplier: seedMultiplierFor(this.calendar, model, at), confidence: "high", source: "seed" };
  }

  private expired(label: BucketLabel, now: Date): boolean {
    return now.getTime() - new Date(label.learned_at).getTime() > this.config.calendar_ttl_days * 24 * 3_600_000;
  }

  /** Learned labels expire after calendar_ttl_days (goal §6.8). */
  expireStaleLabels(now: Date): string[] {
    const expired: string[] = [];
    for (const [key, label] of this.learned) {
      if (this.expired(label, now)) {
        this.learned.delete(key);
        expired.push(key);
      }
    }
    return expired;
  }

  labels(): BucketLabel[] {
    return [...this.learned.values()];
  }
}

function seedMultiplierFor(calendar: RateCalendar, model: string, at: Date): number {
  const parts = sgtParts(at);
  const peak = calendar.peak_calendar.peak_windows.some(
    (w) => w.days.includes(parts.dayOfWeek) && parts.minutes >= hmsToMinutes(w.start) && parts.minutes < hmsToMinutes(w.end),
  );
  if (calendar.plan_generation === "credits") {
    return peak ? calendar.credits_plan.peak_multiplier : calendar.credits_plan.offpeak_multiplier;
  }
  const table =
    calendar.plan_generation === "legacy_v2"
      ? calendar.legacy_v2_plan.models
      : calendar.plan_generation === "team"
        ? calendar.team_plan.models
        : calendar.plan_generation === "legacy_v1"
          ? calendar.legacy_v1_plan.models
          : undefined;
  if (table && table[model]) return peak ? table[model]!.peak : table[model]!.offpeak;
  return peak ? calendar.credits_plan.peak_multiplier : calendar.credits_plan.offpeak_multiplier;
}

function hmsToMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return h! * 60 + m!;
}
