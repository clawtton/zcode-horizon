// Watchdog — goal-v3 §12.3 (adapted from upstream dashboard/rules.py): plain
// code, no model, run every cycle. Each rule is a pure function so the
// mutation tests can drive them directly; `max_trips` without a recovered
// adjudicated result ⇒ watchdog exhaustion (§3.3 stop condition).

export interface WatchdogConfig {
  no_result_cycles: number;
  failed_rounds: number;
  class_repeat: number;
  max_trips: number;
  out_of_envelope_escalate: number;
}

export type WatchdogRule =
  | "rule_no_result"
  | "rule_repeated_failure"
  | "rule_class_repeat"
  | "rule_out_of_envelope"
  | "rule_defer_aging"
  | "watchdog_exhaustion";

export interface WatchdogVerdict {
  tripped: WatchdogRule | null;
  action: "meta_review" | "forced_replan" | "forced_class_switch" | "escalate_and_deprioritize" | "promote_or_prune" | "exhausted" | "ok";
}

/** `watchdog_no_result_cycles` (5) without an adjudicated result ⇒ forced
 * meta-review. */
export function ruleNoResult(cyclesSinceResult: number, cfg: WatchdogConfig): WatchdogVerdict {
  if (cyclesSinceResult > cfg.no_result_cycles) {
    return { tripped: "rule_no_result", action: "meta_review" };
  }
  return { tripped: null, action: "ok" };
}

/** `watchdog_failed_rounds` (3) consecutive failing rounds (invalid contract,
 * rejected completion, or episode error/timeout) ⇒ forced replan from task
 * state — upstream's `rule_repeated_failure`, rerouted from "ask a human" to
 * an automatic replan (goal §12.3). */
export function ruleRepeatedFailure(recentFailures: number, cfg: WatchdogConfig): WatchdogVerdict {
  if (recentFailures >= cfg.failed_rounds) {
    return { tripped: "rule_repeated_failure", action: "forced_replan" };
  }
  return { tripped: null, action: "ok" };
}

/** Same strategy class `watchdog_class_repeat` (3) times with zero yield ⇒
 * forced class switch. */
export function ruleClassRepeat(sameClassZeroYield: number, cfg: WatchdogConfig): WatchdogVerdict {
  if (sameClassZeroYield >= cfg.class_repeat) {
    return { tripped: "rule_class_repeat", action: "forced_class_switch" };
  }
  return { tripped: null, action: "ok" };
}

/** More than 2 consecutive OUT_OF_ENVELOPE on one subgoal ⇒ escalate and
 * deprioritize. */
export function ruleOutOfEnvelope(consecutiveOutOfEnvelope: number, cfg: WatchdogConfig): WatchdogVerdict {
  if (consecutiveOutOfEnvelope > cfg.out_of_envelope_escalate) {
    return { tripped: "rule_out_of_envelope", action: "escalate_and_deprioritize" };
  }
  return { tripped: null, action: "ok" };
}

/** Deferred items older than `max_defer_min` ⇒ promoted or pruned with a
 * reason (the caller supplies the choice). */
export function ruleDeferAging(oldestDeferredMin: number, maxDeferMin: number): WatchdogVerdict {
  if (oldestDeferredMin > maxDeferMin) {
    return { tripped: "rule_defer_aging", action: "promote_or_prune" };
  }
  return { tripped: null, action: "ok" };
}

/** `watchdog_max_trips` (default 5) trips without a recovered adjudicated
 * result ⇒ watchdog exhaustion (a §3.3 stop condition). */
export function watchdogExhaustion(tripsWithoutRecovery: number, cfg: WatchdogConfig): WatchdogVerdict {
  if (tripsWithoutRecovery >= cfg.max_trips) {
    return { tripped: "watchdog_exhaustion", action: "exhausted" };
  }
  return { tripped: null, action: "ok" };
}

/** Evaluate all rules; first trip wins. */
export function evaluate(input: {
  cyclesSinceResult: number;
  recentFailures: number;
  sameClassZeroYield: number;
  consecutiveOutOfEnvelope: number;
  oldestDeferredMin: number;
  maxDeferMin: number;
  tripsWithoutRecovery: number;
}, cfg: WatchdogConfig): WatchdogVerdict {
  const exhausted = watchdogExhaustion(input.tripsWithoutRecovery, cfg);
  if (exhausted.tripped) return exhausted;
  const checks: WatchdogVerdict[] = [
    ruleNoResult(input.cyclesSinceResult, cfg),
    ruleRepeatedFailure(input.recentFailures, cfg),
    ruleClassRepeat(input.sameClassZeroYield, cfg),
    ruleOutOfEnvelope(input.consecutiveOutOfEnvelope, cfg),
    ruleDeferAging(input.oldestDeferredMin, input.maxDeferMin),
  ];
  return checks.find((v) => v.tripped !== null) ?? { tripped: null, action: "ok" };
}
