// Off-peak scheduler — goal-v3 §6.8. Puts as much of the subscription's work
// as possible into cheap hours without delaying critical work.

import path from "node:path";
import fs from "node:fs";
import fsp from "node:fs/promises";
import type { HorizonConfig, RateCalendar } from "../config.ts";
import { nextWindowBoundary, peakStatusNow } from "./window.ts";

export type ProbeClass = "critical" | "cheap" | "standard" | "deferrable";

export interface DeferredItem {
  ts: string;
  probe_id: string;
  probe_class: ProbeClass;
  est_pec: number;
  reason: string;
}

export interface DispatchDecision {
  action: "dispatch" | "defer" | "promote" | "prune";
  reason: string;
}

export interface SchedulerContext {
  runningByClass: Record<ProbeClass, number>;
  runOtherwiseIdle: boolean;
  deferredOldestTs: string | null;
}

export class OffpeakScheduler {
  private queue: DeferredItem[] = [];
  private readonly queueFile: string | null;

  constructor(
    private readonly cfg: HorizonConfig,
    private readonly calendar: RateCalendar,
    opts: { runDir?: string } = {},
  ) {
    this.queueFile = opts.runDir ? path.join(opts.runDir, "state/offpeak-queue.jsonl") : null;
  }

  isPeak(now: Date): boolean {
    return peakStatusNow(now, this.calendar).is_peak;
  }

  nextBoundary(now: Date): ReturnType<typeof nextWindowBoundary> {
    return nextWindowBoundary(now, this.calendar);
  }

  /** The per-probe dispatch decision (goal §6.8). `disabled` is the gate-6
   * test-only override: peak deferral off, everything dispatches. */
  decide(probeClass: ProbeClass, now: Date, ctx: SchedulerContext, opts: { disabled?: boolean } = {}): DispatchDecision {
    const peak = this.isPeak(now) && !opts.disabled;
    if (!peak) {
      // Off-peak: dispatch up to max_parallel; deferral does not apply.
      const totalRunning = Object.values(ctx.runningByClass).reduce((a, b) => a + b, 0);
      if (totalRunning >= this.cfg.budget.max_parallel) {
        return { action: "defer", reason: `max_parallel ${this.cfg.budget.max_parallel} reached` };
      }
      return { action: "dispatch", reason: "off-peak" };
    }
    switch (probeClass) {
      case "critical":
      case "cheap":
        return { action: "dispatch", reason: `${probeClass} runs as normal at peak` };
      case "standard": {
        if (ctx.runningByClass["standard"]! >= this.cfg.budget.peak_parallel) {
          return { action: "defer", reason: `peak_parallel ${this.cfg.budget.peak_parallel} reached` };
        }
        return { action: "dispatch", reason: `standard runs at peak_parallel ${this.cfg.budget.peak_parallel}` };
      }
      case "deferrable": {
        // Two logged exceptions: peak-idle promotion, or a deferral that would
        // exceed max_defer_min (goal §6.8).
        if (ctx.runOtherwiseIdle && this.cfg.budget.peak_idle_policy === "allow_standard") {
          const top = this.highestYieldDeferred();
          if (top) return { action: "promote", reason: `peak_idle_policy=allow_standard promotes ${top.probe_id}` };
        }
        if (ctx.deferredOldestTs && this.deferredAgeMinutes(ctx.deferredOldestTs, now) > this.cfg.budget.max_defer_min) {
          return { action: "promote", reason: `deferred item older than max_defer_min ${this.cfg.budget.max_defer_min}` };
        }
        return { action: "defer", reason: `deferrable is not dispatched at peak (OFFPEAK_DEFERRED)` };
      }
    }
  }

  private deferredAgeMinutes(ts: string, now: Date): number {
    return (now.getTime() - new Date(ts).getTime()) / 60_000;
  }

  /** Highest-yield deferred item — the promotion candidate (§6.8); ordering is
   * by expected yield per PEC, here approximated by the class yield prior. */
  highestYieldDeferred(): DeferredItem | null {
    const classOrder: Record<ProbeClass, number> = { standard: 3, critical: 2, cheap: 1, deferrable: 0 };
    const items = [...this.queue].sort((a, b) => {
      const byClass = classOrder[a.probe_class] - classOrder[b.probe_class];
      if (byClass !== 0) return -byClass;
      return new Date(a.ts).getTime() - new Date(b.ts).getTime();
    });
    return items[0] ?? null;
  }

  /** §6.8 pre-stage: `prestage_lead_min` before an off-peak window opens
   * (i.e. before the current peak window closes). */
  prestageDue(now: Date): boolean {
    const boundary = this.nextBoundary(now);
    if (boundary.label !== "off-peak window opens") return false;
    const leadMs = this.cfg.budget.prestage_lead_min * 60_000;
    const opensAt = new Date(boundary.at).getTime();
    return opensAt - now.getTime() <= leadMs && opensAt > now.getTime();
  }

  async defer(item: Omit<DeferredItem, "ts">, now: Date = new Date()): Promise<DeferredItem> {
    const full: DeferredItem = { ...item, ts: now.toISOString() };
    this.queue.push(full);
    if (this.queueFile) {
      fs.mkdirSync(path.dirname(this.queueFile), { recursive: true });
      await fsp.appendFile(this.queueFile, JSON.stringify(full) + "\n");
    }
    return full;
  }

  /** Promote or prune deferred items older than max_defer_min (§12.3). */
  overdue(now: Date): { item: DeferredItem; age_min: number }[] {
    return this.queue
      .map((item) => ({ item, age_min: this.deferredAgeMinutes(item.ts, now) }))
      .filter((x) => x.age_min > this.cfg.budget.max_defer_min);
  }

  remove(probeId: string): void {
    this.queue = this.queue.filter((item) => item.probe_id !== probeId);
  }

  items(): DeferredItem[] {
    return [...this.queue];
  }

  queueDepth(): number {
    return this.queue.length;
  }

  /** Stop: drop every deferred item (state/offpeak-queue.jsonl keeps the history). */
  clear(): void {
    this.queue = [];
  }

  /** §6.8 window planning: keep peak_reserve_fraction of the 5-hour window
   * free at each peak start. */
  reservePec(capPec: number): number {
    return capPec * this.cfg.budget.peak_reserve_fraction;
  }
}
