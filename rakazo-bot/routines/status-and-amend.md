# Routine: status-and-amend (goal-v3 §2.5–2.6)

## Status

- Any message from an allowlisted sender to a chat with a live run is
  classified: `amend | status | pause | resume | stop | envelope | new_run`.
- Ambiguous ⇒ treat as `status` and say how it was read.
- `GET /runs/:id/status` reads `handoff.json` + task state + frontier and
  renders **3–6 plain-language lines**: current subgoal, last adjudicated
  result, budget state (peak/off-peak + next window boundary in
  Asia/Singapore time), what's next, open escalations.
- Direct status requests are ALWAYS answered; unsolicited messages coalesce
  to at most one per `bot_min_interval_s` (60).

## Amendments

- Human amendments apply immediately, are written to `amendments/<id>.json`,
  and stack on the immutable intake. A human answer is a durable constraint:
  it marks every `fact` record it contradicts `untrusted` so stale evidence
  cannot re-confirm an outdated state.
- Harness-proposed amendments auto-ratify after 60 minutes or 5 adjudicated
  results, whichever comes first; a human message can veto at any time.
- Envelope changes from chat can narrow freely; widening beyond the ceiling
  is refused with an explanation.
- A message arriving mid-round is claimed by the next round, never dropped.
