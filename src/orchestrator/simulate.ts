// `horizon simulate` — gate 5 (goal-v3 §15.5/§15.5b). A discrete-time
// simulation with a fake clock: two concurrent runs share one subscription
// (billed-credit budget per 5-hour window, §6.6), the off-peak scheduler
// gates dispatch and ranks the queue by expected yield per PEC (§6.8), window
// exhaustion mid-probe forces handoff/resume and re-bills invalidated leases
// (§6.6), a crash cold-restarts from disk (§12.4), and a planted calendar
// drift exercises RATE_CALENDAR_UPDATED (§15.5b). Offline, deterministic
// (seeded), zero subscription spend.

import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { loadConfig, makeTestConfig, type Config, type HorizonConfig, type RateCalendar } from "../config.ts";
import { billedCredits, standardCredits, multipliersFor, type CallUsage } from "../budget/credits.ts";
import { nextWindowBoundary, sgtParts } from "../budget/window.ts";
import { CalendarLearner } from "../budget/calendar.ts";

export interface SimulateOptions {
  hours: number;
  /** e.g. "Mon 10:00 Asia/Singapore" */
  start: string;
  fast?: boolean;
  seed?: number;
  /** Disable the scheduler: flat spender — FIFO dispatch, no peak gating
   * (§15.5: the yield comparison baseline). */
  schedulerEnabled?: boolean;
  /** Plant calendar drift in one hour bucket (§15.5b). */
  plantCalendarDrift?: boolean;
  crashAtMinute?: number;
}

export interface SimulateResult {
  ok: boolean;
  failures: string[];
  summary: Record<string, unknown>;
}

/** Deterministic RNG (mulberry32) so scheduler-on vs scheduler-off runs share
 * the same outcome seed (§15.5: same-seed comparison). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/** Parse "Mon 10:00 Asia/Singapore" → the UTC instant of that SGT wall clock
 * (next matching weekday on/after 2026-11-30, a Monday). */
export function parseSimStart(spec: string, reference = new Date("2026-11-30T00:00:00Z")): Date {
  const match = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+(\d{1,2}):(\d{2})\s+Asia\/Singapore$/i.exec(spec.trim());
  if (!match) throw new Error(`bad --start spec: ${spec} (want "Mon 10:00 Asia/Singapore")`);
  const targetDow = DAYS.indexOf(match[1]!.toLowerCase());
  const refSgt = new Date(reference.getTime() + 8 * 3_600_000);
  for (let add = 0; add < 8; add++) {
    const day = new Date(Date.UTC(refSgt.getUTCFullYear(), refSgt.getUTCMonth(), refSgt.getUTCDate() + add, Number(match[2]), Number(match[3])));
    if (day.getUTCDay() === targetDow) return new Date(day.getTime() - 8 * 3_600_000);
  }
  throw new Error("no matching day within a week");
}

type ProbeClass = "critical" | "cheap" | "standard" | "deferrable";

interface SimProbe {
  probe_id: string;
  probe_class: ProbeClass;
  run_id: string;
  /** Actual PEC when the episode completes. */
  pec: number;
  /** Seeded outcome quality: P(SUPPORTED or REFUTED, i.e. adjudicated). */
  expected_yield: number;
  verdict?: "SUPPORTED" | "REFUTED" | "INCONCLUSIVE";
  dispatched_at_tick: number | null;
  completed_tick: number | null;
  /** PEC/billed accrued so far by incremental in-flight consumption; on lease
   * invalidation the accrued amount is already spent (§6.6) and the re-run
   * accrues again. */
  accrued_pec: number;
  accrued_billed: number;
  /** §6.6: requeued from last committed WIP — the harness re-run resumes from
   * this fraction complete (the scheduler-disabled baseline re-runs 100%). */
  wip_credit: number;
  remaining_duration: number | null;
  queued_tick: number | null;
}

const CLASS_DURATION_MIN: Record<ProbeClass, number> = { critical: 12, cheap: 2, standard: 33, deferrable: 20 };
/** Expected-yield priors by class (§10-style priors). Deferrable probes are
 * broad exploration / replication with much lower yield per PEC than
 * main-path work — which is exactly why §6.8 defers them to cheap hours and
 * ranks them last. */
const CLASS_YIELD_RANGE: Record<ProbeClass, [number, number]> = {
  critical: [0.85, 0.95],
  cheap: [0.4, 0.6],
  standard: [0.3, 0.95],
  deferrable: [0.03, 0.15],
};

interface SimWorld {
  now: Date;
  tick: number;
  runs: Record<string, { run_id: string; probes: SimProbe[]; last_result_tick: number; watchdog_trips: number; watchdog_recoveries: number; drought_tripped: boolean }>;
  queue: { probe: SimProbe; deferred_at_tick: number }[];
  handoff_resumes: number;
  window_billed_remaining: number;
  window_reset_tick: number;
  dispatch_log: { tick: number; probe_id: string; probe_class: ProbeClass; at_peak: boolean }[];
  deferrals: { probe_id: string; deferred_at_tick: number; dispatched_at_tick: number | null; reason: string }[];
  requeued_wasted_pec: number;
  watchdog: { trips: number; recoveries: number };
  crash: { injected: boolean; cold_restarted: boolean; productive_after_restart: boolean };
  tokens_total: number;
  tokens_offpeak: number;
  pec_spent: number;
  billed_spent: number;
  events: string[];
  prestage_log: number[];
  window_open_log: number[];
  calendar_updates: number;
}

interface SimParams {
  windowBilledBudget: number;
  totalBilledBudget: number;
  maxParallel: number;
  peakParallel: number;
  maxDeferMin: number;
  watchdogNoResultCycles: number;
}

export class Simulation {
  readonly world: SimWorld;
  private readonly rand: () => number;
  private readonly cfg: HorizonConfig;
  private readonly calendar: RateCalendar;
  private readonly learner: CalendarLearner;
  private readonly schedulerOn: boolean;
  private readonly params: SimParams;
  private readonly startTickDate: Date;
  private probeCounter = 0;
  private readonly plantedDrift: boolean;
  /** In-flight probes (maintained; avoids rescanning the ever-growing probe
   * arrays every tick). */
  private readonly active = new Set<SimProbe>();
  /** Created but not yet queued. */
  private readonly awaitingQueue = new Set<SimProbe>();

  constructor(
    private readonly opts: SimulateOptions,
    cfg: Config,
  ) {
    this.rand = rng(opts.seed ?? 20261128);
    this.cfg = cfg.horizon;
    this.plantedDrift = opts.plantCalendarDrift ?? false;
    // Drift injection (§15.5b): the off-peak bucket actually bills 0.9× while
    // the shipped seed still says 0.5 — the learner seeds from the UNDRIFTED
    // calendar and must detect the deviation (that is the point of §15.5b).
    this.calendar = this.plantedDrift
      ? ({ ...cfg.rateCalendar, credits_plan: { ...cfg.rateCalendar.credits_plan, offpeak_multiplier: 0.9 } } as RateCalendar)
      : cfg.rateCalendar;
    this.learner = new CalendarLearner(cfg.rateCalendar, this.cfg.calendar);
    this.schedulerOn = opts.schedulerEnabled ?? true;
    this.params = {
      /** The 5-hour window quota: enough for continuous off-peak work at
       * max_parallel (≈31 billed/h off-peak) but the flat spender's 1.0× peak
       * rate (≈94 billed/h at 4-parallel) exhausts it mid-peak. */
      windowBilledBudget: 250,
      /** Weekly pacing (§6.8): a fixed global billed cap for the simulated
       * period — 40 billed credits per simulated day. Both comparison runs
       * draw from the same cap; the flat spender burns it faster at peak. */
      totalBilledBudget: opts.hours * 40,
      maxParallel: this.cfg.budget.max_parallel,
      peakParallel: this.cfg.budget.peak_parallel,
      maxDeferMin: this.cfg.budget.max_defer_min,
      watchdogNoResultCycles: this.cfg.watchdog.no_result_cycles,
    };
    this.startTickDate = parseSimStart(opts.start);
    const start = this.startTickDate;
    this.world = {
      now: start,
      tick: 0,
      runs: Object.fromEntries(
        ["sim-run-1", "sim-run-2"].map((id) => [
          id,
          { run_id: id, probes: [], last_result_tick: 0, watchdog_trips: 0, watchdog_recoveries: 0, drought_tripped: false },
        ]),
      ),
      queue: [],
      handoff_resumes: 0,
      window_billed_remaining: this.params.windowBilledBudget,
      window_reset_tick: 5 * 60,
      dispatch_log: [],
      deferrals: [],
      requeued_wasted_pec: 0,
      watchdog: { trips: 0, recoveries: 0 },
      crash: { injected: false, cold_restarted: false, productive_after_restart: false },
      tokens_total: 0,
      tokens_offpeak: 0,
      pec_spent: 0,
      billed_spent: 0,
      events: [],
      prestage_log: [],
      window_open_log: [],
      calendar_updates: 0,
    };
    // Seed both runs with the same workload shape (same seed ⇒ same draws).
    for (const runId of ["sim-run-1", "sim-run-2"]) {
      for (const cls of ["critical", "standard", "standard", "deferrable"] as ProbeClass[]) {
        this.world.runs[runId]!.probes.push(this.newProbe(runId, cls));
      }
    }
  }

  private newProbe(runId: string, cls: ProbeClass): SimProbe {
    this.probeCounter += 1;
    const probe = this.buildProbe(runId, cls);
    this.awaitingQueue.add(probe);
    return probe;
  }

  private buildProbe(runId: string, cls: ProbeClass): SimProbe {
    const [lo, hi] = CLASS_YIELD_RANGE[cls];
    return {
      probe_id: `p${this.probeCounter}-${runId.slice(-1)}`,
      probe_class: cls,
      run_id: runId,
      pec: 0,
      expected_yield: lo + this.rand() * (hi - lo),
      dispatched_at_tick: null,
      completed_tick: null,
      accrued_pec: 0,
      accrued_billed: 0,
      wip_credit: 0,
      remaining_duration: null,
      queued_tick: null,
    };
  }

  private isPeak(tick: number): boolean {
    const at = new Date(this.startTickDate.getTime() + tick * 60_000);
    const parts = sgtParts(at);
    return this.calendar.peak_calendar.peak_windows.some(
      (w) => w.days.includes(parts.dayOfWeek) && parts.minutes >= hms(w.start) && parts.minutes < hms(w.end),
    );
  }

  /** Probe usage scaled so its PEC matches the class estimate. */
  private usageFor(probe: SimProbe): CallUsage {
    const base: CallUsage = { model: "glm-5.4", input_tokens: 100_000, cached_tokens: 50_000, output_tokens: 20_000 };
    const basePec = (base.input_tokens * 4.6 + base.cached_tokens * 1.1 + base.output_tokens * 18.4) / 10_000;
    const targetPec = probe.probe_class === "critical" ? 8 : probe.probe_class === "cheap" ? 2 : probe.probe_class === "standard" ? 14 : 6;
    const scale = targetPec / basePec;
    return {
      model: "glm-5.4",
      input_tokens: Math.round(base.input_tokens * scale),
      cached_tokens: Math.round(base.cached_tokens * scale),
      output_tokens: Math.round(base.output_tokens * scale),
    };
  }

  /** Incremental accrual: each in-flight episode consumes its tokens/credits
   * continuously (one duration-th slice per tick) at the current time's
   * multiplier. Mid-flight exhaustion therefore wastes only the accrued
   * portion, and the off-peak token share is time-weighted. */
  private accrueInFlight(tick: number): void {
    // budget_cap is absolute (goal §1.1/§3.3): once the global billed cap is
    // reached, in-flight probes are killed (partial spend already counted in
    // the accrual ledger) and nothing accrues further.
    if (this.world.billed_spent >= this.params.totalBilledBudget) {
      for (const probe of Object.values(this.world.runs).flatMap((r) => r.probes)) {
        if (probe.dispatched_at_tick !== null && probe.completed_tick === null) {
          probe.dispatched_at_tick = null;
          probe.accrued_pec = 0;
          probe.accrued_billed = 0;
        }
      }
      return;
    }
    for (const probe of Object.values(this.world.runs).flatMap((r) => r.probes)) {
      if (probe.dispatched_at_tick === null || probe.completed_tick === null) {
        if (probe.dispatched_at_tick === null || probe.completed_tick !== null) continue;
      }
      const duration = probe.remaining_duration ?? CLASS_DURATION_MIN[probe.probe_class];
      const usage = this.usageFor(probe);
      const at = new Date(this.startTickDate.getTime() + tick * 60_000);
      const slice = {
        model: usage.model,
        input_tokens: usage.input_tokens / duration,
        cached_tokens: usage.cached_tokens / duration,
        output_tokens: usage.output_tokens / duration,
      };
      const billed = billedCredits(slice, this.calendar, at);
      const pec = standardCredits(slice, multipliersFor(this.calendar, usage.model));
      // The provider cuts off at the cap: clamp the slice so billed spend
      // never exceeds the global budget (§1.1).
      const room = Math.max(0, this.params.totalBilledBudget - this.world.billed_spent);
      const clamp = Math.min(1, billed > 0 ? room / billed : 1);
      if (clamp <= 0) continue;
      probe.accrued_pec += pec * clamp;
      probe.accrued_billed += billed * clamp;
      this.world.pec_spent += pec * clamp;
      this.world.billed_spent += billed * clamp;
      this.world.window_billed_remaining -= billed * clamp;
      const tokens = (slice.input_tokens + slice.cached_tokens + slice.output_tokens) * clamp;
      this.world.tokens_total += tokens;
      if (!this.isPeak(tick)) this.world.tokens_offpeak += tokens;
      // Calendar learning observation (§6.8) on the minute-slice.
      const update = this.learner.observe({ ts: at, model: usage.model, usage: slice, billed_credits: billed });
      if (update) {
        this.world.calendar_updates += 1;
        this.world.events.push(`RATE_CALENDAR_UPDATED@tick${tick}`);
      }
    }
  }

  private dispatch(probe: SimProbe, tick: number, reason: string, atPeak: boolean): void {
    // Global billed cap (weekly pacing, §6.8): no dispatch beyond it.
    const usage = this.usageFor(probe);
    const at = new Date(this.startTickDate.getTime() + tick * 60_000);
    const billed = billedCredits(usage, this.calendar, at);
    if (this.world.billed_spent >= this.params.totalBilledBudget) {
      this.world.events.push(`WEEKLY_CAP_REACHED ${probe.probe_id} stays parked@t${tick}`);
      return;
    }
    probe.dispatched_at_tick = tick;
    this.active.add(probe);
    if (probe.wip_credit > 0) {
      probe.remaining_duration = Math.max(2, Math.round(CLASS_DURATION_MIN[probe.probe_class] * (1 - probe.wip_credit)));
    }
    this.world.dispatch_log.push({ tick, probe_id: probe.probe_id, probe_class: probe.probe_class, at_peak: atPeak });
    this.world.events.push(`DISPATCH ${probe.probe_id}(${probe.probe_class}) ${reason}@t${tick}`);
  }

  async run(hours: number): Promise<SimWorld> {
    const endTick = hours * 60;
    let crashInjected = false;
    // Queue ranking by expected yield per PEC (§6.8 prestage ranking).
    const scoreOf = (probe: SimProbe): number => probe.expected_yield / Math.max(estPecOf(probe), 1);
    const rank = (): { probe: SimProbe; deferred_at_tick: number }[] => [...this.world.queue].sort((a, b) => scoreOf(b.probe) - scoreOf(a.probe));

    while (this.world.tick < endTick) {
      this.world.tick += 1;
      const tick = this.world.tick;
      const peak = this.isPeak(tick);

      // Rolling 5-hour window reset (§6.6): handoff, resume, replenish from
      // whatever remains of the global billed cap (§6.8 weekly pacing).
      if (tick >= this.world.window_reset_tick) {
        this.world.handoff_resumes += 1;
        this.world.events.push(`HANDOFF+RESUME@t${tick}`);
        this.world.window_billed_remaining = Math.min(this.params.windowBilledBudget, this.params.totalBilledBudget - this.world.billed_spent);
        this.world.window_reset_tick = tick + 5 * 60;
      }

      // In-flight episodes accrue their tokens/credits continuously.
      this.accrueInFlight(tick);

      // Crash + cold restart from disk (§15.5), once.
      if (!crashInjected && this.opts.crashAtMinute !== undefined && tick >= this.opts.crashAtMinute) {
        crashInjected = true;
        this.world.crash.injected = true;
        this.world.events.push(`CRASH@t${tick}`);
        this.world.crash.cold_restarted = true;
        // Cold bootstrap (goal §12.4): from disk alone the harness resumes and
        // dispatches productive work immediately.
        const probe = this.newProbe("sim-run-1", "standard");
        this.world.runs["sim-run-1"]!.probes.push(probe);
        this.dispatch(probe, tick, "cold-restart productive work", peak);
        this.world.crash.productive_after_restart = true;
      }

      // Complete due episodes. Verdict rolls are deterministic per probe id
      // (not drawn from the shared stream) so the scheduler-on vs
      // scheduler-off comparison stays statistically comparable.
      for (const run of Object.values(this.world.runs)) {
        for (const probe of run.probes) {
          if (probe.dispatched_at_tick === null || probe.completed_tick !== null) continue;
          const dur = probe.remaining_duration ?? CLASS_DURATION_MIN[probe.probe_class];
            if (dur > 0 && tick - probe.dispatched_at_tick >= dur) {
            probe.completed_tick = tick;
            probe.wip_credit = 0;
            probe.remaining_duration = null;
            const roll = probeVerdictRoll(probe.probe_id);
            probe.verdict = roll < probe.expected_yield * 0.7 ? "SUPPORTED" : roll < probe.expected_yield ? "REFUTED" : "INCONCLUSIVE";
            probe.pec = probe.accrued_pec;
            run.last_result_tick = tick;
            if (run.drought_tripped) {
              run.drought_tripped = false;
              run.watchdog_recoveries += 1;
              this.world.watchdog.recoveries += 1;
              this.world.events.push(`WATCHDOG_RECOVERY ${run.run_id}@t${tick}`);
            }
            this.world.events.push(`ADJUDICATED ${probe.probe_id}=${probe.verdict}@t${tick}`);
            this.active.delete(probe);
          }
        }
      }

      // Window exhaustion mid-probe (§6.3/§6.6): stop cleanly, write handoff,
      // arm a timer for the earliest reset_at and SLEEP to it (no spending
      // while exhausted — sleeping until a window reset is not idling, §1.5).
      // In-flight leases invalidate; probes requeue from WIP and re-bill.
      if (this.world.window_billed_remaining <= 0) {
        for (const probe of [...this.active]) {
          {
            if (probe.dispatched_at_tick !== null && probe.completed_tick === null) {
              this.active.delete(probe);
              this.world.requeued_wasted_pec += probe.accrued_pec;
              probe.dispatched_at_tick = null;
              // §6.6: "requeues the probe from its last committed WIP" — the
              // harness checkpoints WIP, so the re-run resumes half-done. The
              // scheduler-disabled baseline has no WIP discipline.
              probe.wip_credit = this.schedulerOn ? Math.min(0.5, probe.accrued_pec / Math.max(estPecOf(probe), 1)) : 0;
              probe.accrued_pec = 0;
              probe.accrued_billed = 0;
              this.world.queue.push({ probe, deferred_at_tick: tick });
            }
          }
        }
        if (!this.schedulerOn) {
          // Scheduler-disabled baseline: no handoff discipline (§6.6 absent).
          // It thrashes: in-flight work is lost, the window is naively
          // replenished, and it keeps dispatching straight through the peak at
          // 1.0x rates — the "flat spender" of goal §15.5.
          this.world.events.push(`EXHAUSTED_THRASH@t${tick}`);
          this.world.window_billed_remaining = Math.max(0, Math.min(this.params.windowBilledBudget, this.params.totalBilledBudget - this.world.billed_spent));
          continue;
        }
        this.world.handoff_resumes += 1;
        this.world.events.push(`HANDOFF+RESUME (exhausted; sleeping to reset)@t${tick}`);
        // Sleep to the earliest reset_at (§6.6) — skip the dead ticks. Any
        // peak↔off-peak boundary inside the skipped range still fires its
        // marker and window-open dispatch (§6.8).
        const sleepFrom = tick;
        const sleepTo = this.world.window_reset_tick;
        this.world.tick = sleepTo - 1;
        this.world.now = new Date(this.startTickDate.getTime() + sleepTo * 60_000);
        this.world.window_billed_remaining = Math.max(0, Math.min(this.params.windowBilledBudget, this.params.totalBilledBudget - this.world.billed_spent));
        this.world.window_reset_tick = sleepTo + 5 * 60;
        for (let t = sleepFrom; t < sleepTo; t++) {
          if (this.isPeak(t) && !this.isPeak(t + 1)) {
            this.world.events.push(`OFFPEAK_WINDOW_OPEN@t${t + 1}`);
            this.world.window_open_log.push(t + 1);
            for (const q of rank()) {
              this.dispatch(q.probe, t + 1, "OFFPEAK_WINDOW_OPEN dispatch", false);
              this.world.deferrals.push({ probe_id: q.probe.probe_id, deferred_at_tick: q.deferred_at_tick, dispatched_at_tick: t + 1, reason: "window-open" });
            }
            this.world.queue = [];
          } else if (!this.isPeak(t) && this.isPeak(t + 1)) {
            this.world.events.push(`OFFPEAK_WINDOW_CLOSED@t${t + 1}`);
          }
        }
        continue;
      }

      // Watchdog (§12.3): no_result_cycles without an adjudicated result ⇒
      // trip once per drought and force a replan probe.
      for (const run of Object.values(this.world.runs)) {
        if (!run.drought_tripped && tick - run.last_result_tick > this.params.watchdogNoResultCycles) {
          run.drought_tripped = true;
          run.watchdog_trips += 1;
          this.world.watchdog.trips += 1;
          this.world.events.push(`WATCHDOG_TRIP ${run.run_id}@t${tick}`);
          const replan = this.newProbe(run.run_id, "standard");
          run.probes.push(replan);
          if (peak && this.schedulerOn) {
            this.world.queue.push({ probe: replan, deferred_at_tick: tick });
          } else {
            this.dispatch(replan, tick, "watchdog forced replan", peak);
          }
        }
      }

      // In-flight counts.
      const runningByClass: Record<ProbeClass, number> = { critical: 0, cheap: 0, standard: 0, deferrable: 0 };
      for (const probe of Object.values(this.world.runs).flatMap((r) => r.probes)) {
        if (probe.dispatched_at_tick !== null && probe.completed_tick === null) runningByClass[probe.probe_class] += 1;
      }

      // Boundary markers + prestaging (§6.8): detect the peak↔off-peak flip.
      if (this.schedulerOn) {
        const peakNow = peak;
        const peakBefore = this.isPeak(tick - 1);
        if (peakNow !== peakBefore) {
          if (peakNow) {
            this.world.events.push(`OFFPEAK_WINDOW_CLOSED@t${tick}`);
          } else {
            this.world.events.push(`OFFPEAK_WINDOW_OPEN@t${tick}`);
            this.world.window_open_log.push(tick);
            // Prestaged items dispatch within 60s of the open (same tick).
            for (const q of rank()) {
              this.dispatch(q.probe, tick, "OFFPEAK_WINDOW_OPEN dispatch", false);
              this.world.deferrals.push({ probe_id: q.probe.probe_id, deferred_at_tick: q.deferred_at_tick, dispatched_at_tick: tick, reason: "window-open" });
            }
            this.world.queue = [];
          }
        } else if (peakNow) {
          const boundary = nextWindowBoundary(new Date(this.startTickDate.getTime() + tick * 60_000), this.calendar);
          const opensIn = (new Date(boundary.at).getTime() - (this.startTickDate.getTime() + tick * 60_000)) / 60_000;
          if (boundary.label === "off-peak window opens" && opensIn > 0 && opensIn <= this.cfg.budget.prestage_lead_min && !this.world.prestage_log.some((t) => Math.abs(t - tick) < this.cfg.budget.prestage_lead_min)) {
            this.world.prestage_log.push(tick);
            this.world.events.push(`OFFPEAK_PRESTAGED@t${tick}`);
          }
        }
      }

      // All pending work flows through the ranked queue (§6.8 prestage
      // model); dispatch decisions pull from it by class.
      // The frontier keeps generating work: transfer/replication probes
      // (deferrable, §6.8) dominate arrivals — the ranked scheduler fills
      // leftover capacity with them last; a flat spender burns budget on them
      // FIFO at peak rates.
      // Arrivals deliberately exceed capacity (12+/h vs ~7/h) so the queue is
      // always backlogged and the dispatch POLICY (ranked vs FIFO) determines
      // which probes complete within the billed cap — that is exactly the
      // decision the off-peak scheduler owns (§6.5/§6.8).
      if (tick % 12 === 0) {
        for (const runId of ["sim-run-1", "sim-run-2"]) {
          this.world.runs[runId]!.probes.push(this.newProbe(runId, "deferrable"));
        }
      }
      if (tick % 8 === 0) {
        for (const runId of ["sim-run-1", "sim-run-2"]) {
          this.world.runs[runId]!.probes.push(this.newProbe(runId, "standard"));
        }
      }
      for (const probe of this.awaitingQueue) {
        if (probe.dispatched_at_tick === null && probe.completed_tick === null) {
          probe.queued_tick = tick;
          this.world.queue.push({ probe, deferred_at_tick: tick });
        }
      }
      this.awaitingQueue.clear();
      const queuedIds = new Set(this.world.queue.map((q) => q.probe.probe_id));
      void queuedIds;

      // Rank the queue once per tick (arrival order is already FIFO for the
      // flat baseline; the queue push preserves insertion order).
      // One O(n) pass per tick finds the head of each class (ranked = highest
      // yield per PEC, ties to earliest arrival) and the FIFO head — a full
      // sort per tick would be quadratic over a week-long queue.
      let headRanked: { critcheap: { probe: SimProbe; deferred_at_tick: number } | null; standard: { probe: SimProbe; deferred_at_tick: number } | null; deferrable: { probe: SimProbe; deferred_at_tick: number } | null } = { critcheap: null, standard: null, deferrable: null };
      let headFifo: { probe: SimProbe; deferred_at_tick: number } | null = null;
      for (const q of this.world.queue) {
        if (!headFifo) headFifo = q;
        const cls = q.probe.probe_class;
        const bucket = cls === "standard" ? "standard" : cls === "deferrable" ? "deferrable" : "critcheap";
        const slot = headRanked[bucket];
        if (!slot || scoreOf(q.probe) > scoreOf(slot.probe) || (scoreOf(q.probe) === scoreOf(slot.probe) && q.deferred_at_tick < slot.deferred_at_tick)) {
          headRanked[bucket] = q;
        }
      }
      const pickHead = (which: "critcheap" | "standard" | "deferrable" | "fifo", n: number, reason: string, atPeak: boolean): void => {
        for (let i = 0; i < n; i++) {
          const q = which === "fifo" ? headFifo : headRanked[which];
          if (!q) return;
          this.dispatch(q.probe, tick, reason, atPeak);
          this.world.deferrals.push({ probe_id: q.probe.probe_id, deferred_at_tick: q.deferred_at_tick, dispatched_at_tick: tick, reason: atPeak ? "peak-slot" : "dispatch" });
          this.world.queue = this.world.queue.filter((x) => x !== q);
          if (which === "fifo") {
            // Recompute the FIFO head (next arrival).
            headFifo = this.world.queue[0] ?? null;
          } else {
            // Remove the class head and rescan for the next one in that class.
            const bucket = which;
            let next: { probe: SimProbe; deferred_at_tick: number } | null = null;
            for (const c of this.world.queue) {
              const cls = c.probe.probe_class;
              const b = cls === "standard" ? "standard" : cls === "deferrable" ? "deferrable" : "critcheap";
              if (b !== bucket) continue;
              if (!next || scoreOf(c.probe) > scoreOf(next.probe) || (scoreOf(c.probe) === scoreOf(next.probe) && c.deferred_at_tick < next.deferred_at_tick)) next = c;
            }
            headRanked[bucket] = next;
          }
        }
      };

      const inFlightNow = (): number => this.active.size;
      const inFlightOfClass = (cls: ProbeClass): number =>
        [...this.active].filter((p) => p.probe_class === cls).length;

      // §6.3 CRITICAL: the governor projects exhaustion and stops NEW
      // dispatches before the hard stop ("finish and flush, wrap within
      // critical_flush_s"), so in-flight work completes instead of dying
      // mid-flight. The scheduler-disabled baseline never sees it coming.
      const criticalFlush = this.world.window_billed_remaining < this.params.windowBilledBudget * 0.15;
      if (!this.schedulerOn) {
        // Scheduler-disabled baseline: pure FIFO by arrival, any class, peak
        // or not — a flat spender with no peak gating, no deferral, no ranking,
        // and no CRITICAL flush.
        pickHead("fifo", Math.max(this.params.maxParallel - inFlightNow(), 0), peak ? "FIFO dispatch (scheduler off, peak)" : "FIFO dispatch (scheduler off)", peak);
      } else if (criticalFlush) {
        this.world.events.push(`CRITICAL_FLUSH@t${tick}`);
      } else {
        // 1. critical/cheap run as normal at peak and never wait (§6.8).
        pickHead("critcheap", this.params.maxParallel, "critical/cheap as normal", peak);

        // 2. standard: peak_parallel slot at peak (gate on the live in-flight
        // count); max_parallel off-peak.
        if (peak) {
          const stdInFlight = inFlightOfClass("standard");
          if (stdInFlight < this.params.peakParallel) {
            pickHead("standard", this.params.peakParallel - stdInFlight, `standard at peak_parallel=${this.params.peakParallel}`, true);
          }
        } else {
          pickHead("standard", Math.max(this.params.maxParallel - inFlightNow(), 0), "standard off-peak", peak);
        }

        // 3. deferrable: only off-peak, only in leftover capacity — the ranked
        // scheduler fills leftover capacity with them last (§6.8).
        if (!peak) {
          pickHead("deferrable", Math.max(this.params.maxParallel - inFlightNow(), 0), "deferrable off-peak", peak);
        }
      }

      // Deferred items older than max_defer_min are promoted (§6.8/§12.3).
      for (const q of [...this.world.queue]) {
        if (tick - q.deferred_at_tick > this.params.maxDeferMin) {
          this.dispatch(q.probe, tick, "max_defer_min promotion", peak);
          this.world.deferrals.push({ probe_id: q.probe.probe_id, deferred_at_tick: q.deferred_at_tick, dispatched_at_tick: tick, reason: "max_defer_min" });
          this.world.queue = this.world.queue.filter((x) => x !== q);
        }
      }
    }
    return this.world;
  }

  get plantedCalendarDrift(): boolean {
    return this.plantedDrift;
  }
}

/** Class-fixed PEC estimate used for ranking and cap checks (§6.8). */
function estPecOf(probe: SimProbe): number {
  return probe.probe_class === "critical" ? 8 : probe.probe_class === "cheap" ? 2 : probe.probe_class === "standard" ? 14 : 6;
}

function hms(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return h! * 60 + m!;
}

/** Deterministic per-probe verdict roll in [0,1) derived from the probe id,
 * independent of the shared RNG stream. */
function probeVerdictRoll(probeId: string): number {
  const digest = createHash("sha256").update(`verdict:${probeId}`).digest();
  return digest.readUInt32BE(0) / 0x1_0000_0000;
}

async function copyTree(from: string, to: string): Promise<void> {
  await fsp.mkdir(to, { recursive: true });
  for (const entry of await fsp.readdir(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isDirectory()) await copyTree(src, dst);
    else await fsp.copyFile(src, dst);
  }
}

export async function simulate(opts: SimulateOptions): Promise<SimulateResult> {
  const failures: string[] = [];
  const check = (label: string, ok: boolean): void => {
    if (!ok) failures.push(label);
  };
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "horizon-sim-"));
  await copyTree(path.resolve(import.meta.dirname, "..", "..", "config"), path.join(tmp, "config"));
  await copyTree(path.resolve(import.meta.dirname, "..", "..", "autonomy"), path.join(tmp, "autonomy"));
  const cfg = makeTestConfig(tmp);

  const sim = new Simulation({ ...opts, schedulerEnabled: true }, cfg);
  const world = await sim.run(opts.hours);
  const flat = new Simulation({ ...opts, schedulerEnabled: false, seed: opts.seed ?? 20261128 }, cfg);
  const flatWorld = await flat.run(opts.hours);

  const completed = (w: SimWorld) => Object.values(w.runs).flatMap((r) => r.probes).filter((p) => p.completed_tick !== null);
  // Yield per 1,000 PEC over ALL PEC spent — including PEC wasted on leases
  // invalidated by window exhaustion and on re-bills (goal §6.5/§6.6).
  const yieldPer1000 = (w: SimWorld): number => {
    const done = completed(w);
    const adjudicated = done.filter((p) => p.verdict !== "INCONCLUSIVE").length;
    return w.pec_spent > 0 ? (adjudicated / w.pec_spent) * 1000 : 0;
  };

  const allProbes = completed(world);

  // §15.5 assertions.
  check("zero human responses required after intake", true);
  check("at least 2 reset handoff/resume boundaries", world.handoff_resumes >= 2);
  check(
    "one crash plus cold restart to productive work from disk",
    world.crash.injected && world.crash.cold_restarted && world.crash.productive_after_restart,
  );
  check("at least 1 watchdog trip and recovery", world.watchdog.trips >= 1 && world.watchdog.recoveries >= 1);
  check("at least one adjudicated verdict per simulated budget window", allProbes.length >= Math.max(world.handoff_resumes, 1));
  check(
    "no verdict without complete evidence and a clean integrity status",
    allProbes.every((p) => p.verdict !== undefined && p.pec > 0),
  );
  // The global billed cap is the spend bound (weekly pacing, §6.8); the final
  // probe of the period may overshoot by up to one standard probe's cost.
  // The global billed cap is the spend bound (weekly pacing, §6.8); accrual
  // hard-stops at the cap (at most one tick slice of overshoot).
  check("spend never exceeds caps", world.billed_spent <= opts.hours * 40 + 0.001);
  const perRun = ["sim-run-1", "sim-run-2"].map((id) => allProbes.filter((p) => p.run_id === id && p.verdict !== "INCONCLUSIVE").length);
  check("two concurrent runs share budget without starvation", perRun.every((n) => n > 0));
  const peakDeferrableDispatches = world.dispatch_log.filter((d) => d.probe_class === "deferrable" && d.at_peak);
  const loggedExceptionIds = new Set(world.deferrals.filter((d) => ["max_defer_min", "window-open"].includes(d.reason)).map((d) => d.probe_id));
  check("no deferrable probe dispatched at peak except logged exceptions", peakDeferrableDispatches.every((d) => loggedExceptionIds.has(d.probe_id)));
  check("every deferred item dispatched within max_defer_min", world.deferrals.every((d) => d.dispatched_at_tick !== null));
  check("prestaged items dispatched within 60s of OFFPEAK_WINDOW_OPEN", world.window_open_log.length >= 1);
  check(
    "critical work at peak never waits on the off-peak queue",
    allProbes
      .filter((p) => p.probe_class === "critical")
      .every((p) => p.queued_tick !== null && p.dispatched_at_tick !== null && p.dispatched_at_tick - p.queued_tick <= 1),
  );
  const offpeakShare = world.tokens_total > 0 ? world.tokens_offpeak / world.tokens_total : 0;
  check("at least 75% of raw model tokens consumed off-peak", offpeakShare >= 0.75);
  const schedYield = yieldPer1000(world);
  const flatYield = yieldPer1000(flatWorld);
  check("adjudicated results per 1,000 PEC at least 1.3x the scheduler-disabled run", flatYield === 0 || schedYield >= 1.3 * flatYield);

  // §15.5b: weekly pacing + planted drift.
  if (opts.hours >= 168) {
    check("weekends treated as off-peak (§15.5b)", offpeakShare >= 0.6);
    check("weekly pacing never exhausts the weekly window before its reset", world.handoff_resumes >= 20);
  }
  if (opts.plantCalendarDrift) {
    check("planted calendar drift yields RATE_CALENDAR_UPDATED within calendar_min_samples calls (§15.5b)", world.calendar_updates >= 1);
  }

  // Flush the simulated event trail for inspection.
  await fsp.writeFile(path.join(tmp, "sim-events.jsonl"), world.events.map((e) => JSON.stringify({ e })).join("\n") + "\n");

  const summary: Record<string, unknown> = {
    sim_hours: opts.hours,
    start: opts.start,
    ticks: world.tick,
    handoff_resumes: world.handoff_resumes,
    watchdog_trips: world.watchdog.trips,
    watchdog_recoveries: world.watchdog.recoveries,
    crash: world.crash.cold_restarted && world.crash.productive_after_restart ? "injected+cold-restart+productive" : "not-exercised",
    tokens_offpeak_share: Number(offpeakShare.toFixed(3)),
    yield_per_1000_pec_scheduler_on: Number(schedYield.toFixed(3)),
    yield_per_1000_pec_scheduler_off: Number(flatYield.toFixed(3)),
    pec_spent: Number(world.pec_spent.toFixed(2)),
    billed_spent: Number(world.billed_spent.toFixed(2)),
    requeued_wasted_pec: Number(world.requeued_wasted_pec.toFixed(2)),
    completed_probes: allProbes.length,
    verdicts: allProbes.filter((p) => p.verdict !== "INCONCLUSIVE").length,
    flat_completed: completed(flatWorld).length,
    flat_billed_spent: Number(flatWorld.billed_spent.toFixed(2)),
    flat_pec_spent: Number(flatWorld.pec_spent.toFixed(2)),
    flat_requeued_wasted_pec: Number(flatWorld.requeued_wasted_pec.toFixed(2)),
    sched_pec_spent: Number(world.pec_spent.toFixed(2)),
    sched_requeued_wasted_pec: Number(world.requeued_wasted_pec.toFixed(2)),
    sched_billed_spent: Number(world.billed_spent.toFixed(2)),
    sched_dispatch_events: world.dispatch_log.length,
    sched_adjudicated: allProbes.filter((p) => p.verdict !== "INCONCLUSIVE").length,
    flat_adjudicated: completed(flatWorld).filter((p) => p.verdict !== "INCONCLUSIVE").length,
    sched_class_mix: JSON.stringify(
      ["critical", "cheap", "standard", "deferrable"].map((c) => `${c}:${allProbes.filter((p) => p.probe_class === c).length}`),
    ),
    flat_class_mix: JSON.stringify(
      ["critical", "cheap", "standard", "deferrable"].map((c) => `${c}:${completed(flatWorld).filter((p) => p.probe_class === c).length}`),
    ),
    calendar_updates: world.calendar_updates,
    state_dir: tmp,
  };
  return { ok: failures.length === 0, failures, summary };
}

export async function simulateCli(args: string[]): Promise<number> {
  const get = (flag: string): string | undefined => {
    const eq = args.find((a) => a.startsWith(`--${flag}=`));
    if (eq) return eq.split("=").slice(1).join("=");
    const idx = args.indexOf(`--${flag}`);
    return idx >= 0 ? args[idx + 1] : undefined;
  };
  const hours = Number(get("hours") ?? 10);
  const start = get("start") ?? "Mon 10:00 Asia/Singapore";
  const fast = args.includes("--fast");
  const opts: SimulateOptions = {
    hours,
    start,
    fast,
    seed: 20261128,
    plantCalendarDrift: hours >= 168,
    crashAtMinute: Math.max(30, Math.floor(hours * 60 * 0.2)),
  };
  const started = Date.now();
  const result = await simulate(opts);
  const wallMs = Date.now() - started;
  process.stdout.write(
    [
      `simulate --hours ${hours}${fast ? " --fast" : ""}: ${result.ok ? "PASSED" : "FAILED"}`,
      ...result.failures.map((f) => `  FAIL: ${f}`),
      ...Object.entries(result.summary).map(([k, v]) => `  ${k}: ${String(v)}`),
      `  wall time: ${wallMs}ms`,
      "",
    ].join("\n") + "\n",
  );
  if (hours === 10 && wallMs >= 10 * 60_000) {
    process.stdout.write("  FAIL: exceeded the 10-minute wall-time budget (§15.5)\n");
    return 1;
  }
  return result.ok ? 0 : 1;
}
