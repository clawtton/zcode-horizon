# Routine: budget-governor (goal-v3 §6)

The bot's budget surface is read-only reporting; the governor acts alone.

## What the bot reports

- Budget state from `GET /budget` and `state/handoff.json`: AMPLE / TIGHT /
  CRITICAL / EXHAUSTED, with peak/off-peak label and the next window boundary
  in Asia/Singapore time.
- The usage probe source and confidence (proxy ledger > quota endpoint >
  per-call usage > estimate).
- Off-peak queue depth and the next `OFFPEAK_WINDOW_OPEN` boundary.

## Rules the bot must respect

1. **Never wait for a reply** about budget: the governor substitutes (§3.4)
   or parks and reroutes on its own.
2. Ping only on a **hard spend trip** (§3.6) — one message, no reply loop.
3. Sleep through `EXHAUSTED` windows is normal: handoff, timer on
   `reset_at`, automatic resume (§6.6). Do not present it as a failure.
4. Off-peak queue items older than `max_defer_min` (300) are promoted or
   pruned by the watchdog, not by the bot (§12.3).
