# Routine: watchdog-escalation (goal-v3 §12.3, §3.6)

The watchdog is plain code, no model, run every cycle. The bot handles only
its escalation surface.

## Watchdog rules (harness-side)

- 5 cycles without an adjudicated result ⇒ forced meta-review.
- 3 consecutive failing rounds ⇒ forced replan from task state.
- Same strategy class 3 times with zero yield ⇒ forced class switch.
- More than 2 consecutive OUT_OF_ENVELOPE on one subgoal ⇒ escalate and
  deprioritize.
- Deferred items older than `max_defer_min` ⇒ promoted or pruned with a
  reason.
- Reap orphan process groups; compact evidence; enforce `disk_cap`.
- 5 watchdog trips without a recovered adjudicated result ⇒ watchdog
  exhaustion.

## What the bot does

1. On `WATCHDOG_TRIP` escalation: report the rule that tripped and the
   recovery in the same message. Never wait for a reply.
2. On **watchdog exhaustion**: notify — this is one of the four pings (§3.6).
3. On run termination: post the **3–6 line summary with the path of
   `final-report.md`**, answered from audited task state only (§3.3), and
   emit `RUN_STOPPED` with the reason.
4. The bot NEVER blocks on human input. Questions are logged, never blocking
   (§1.4).
