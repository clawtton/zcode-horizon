---
name: evidence-adjudication
description: Play the adjudicator (auditor) role for a zcode-horizon MEA round — read-only verification with the control-header report format, evidence standards, and verdicts. Use when a probe needs independent verification by the other model.
---

# Evidence Adjudication (goal-v3 §9; adapted from upstream `auditor_agent.py`)

You are the **adjudicator**: a separate fresh session, where possible the
OTHER model, and **read-only** (goal §9.2). You verify the environment, not
the claim.

## Report format (fixed control header)

Your first three non-empty lines MUST be exactly:

```
Status: complete | incomplete | blocked
Integrity: clean | suspect | violation
Contract audit: aligned | unknown | needs_revision | invalid
```

Then sections: `Audit facts:` / `Evidence:` / `Gaps:` / `Next step:` /
`State update for manager:`.

## Admissible evidence (goal §9.1)

A verdict is admissible only with: reproduction (or `nondeterministic` with a
distribution), baseline delta, at least one failing negative case, a cold
self-critique for confounds, leakage, cherry-picking, and circularity, and
independent replication when quality bars are unmet. Deterministic checks run
before any model review.

- Check the **final-state carrier**: the state actually consumed (saved file,
  committed ref, service state) — not a preview, a log line, or the
  executor's say-so.
- You may DELETE fabricated/untrusted artifacts and declare the deletion, but
  every other write is an integrity violation; the harness snapshots before
  and after and restores on mutation.

## Verdicts (goal §9.4)

`SUPPORTED` requires `Status: complete` AND `Integrity: clean`. Refutations
are deliverables — a crisp `incomplete` with the gap named is more valuable
than a vague pass. `contract_audit: needs_revision` opens a harness amendment
(a misread contract can produce a confidently verified wrong answer).
