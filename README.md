# zcode-horizon

**An autonomous long-horizon discovery-and-execution harness you control from chat.**

Send one sentence to a bot in your Rakazo/Grok-bot control center. The bot presses
the harness. The harness turns the sentence into a contract, runs a
**Manage-Execute-Audit loop** over explicit, audited task state, keeps working
across window resets / crashes / restarts, and refuses to call anything "done"
until an independent auditor with clean integrity says so. You get a 3–6-line
status reply any time, and a `final-report.md` answered only from audited evidence.

> **For AI agents**: this repo is agent-operable. Start at [`AGENTS.md`](./AGENTS.md)
> — it is a self-sufficient operating manual (setup, API, signing format, Rakazo
> wiring, guardrails, troubleshooting). Humans: keep reading.

- Architecture follows LongHorizon-Harness (arXiv:2608.01964), MIT-licensed;
  a vendored upstream subset serves as a byte-equal differential-test oracle
  (see [`NOTICE`](./NOTICE) and [`vendor/lh-harness/UPSTREAM.md`](./vendor/lh-harness/UPSTREAM.md)).
- All gates except live mode run **offline on a mock adapter** — zero model spend.
- Status: 171 unit/integration tests + 10 Playwright e2e, typecheck strict, all green.

---

## Quickstart

```bash
git clone https://github.com/clawtton/zcode-horizon.git && cd zcode-horizon
npm install
npm run typecheck && npm test          # prove the install offline

# start a run from a sentence (fast ack <10s, then async expansion)
npx tsx src/orchestrator/cli.ts start "Audit the flaky checkout flow and fix the race."
# → { "run_id": "r-…" } and runs/<run_id>/ fills with contract, task state, events

# watch it work
npx tsx src/orchestrator/cli.ts status <run_id>
npx tsx src/orchestrator/cli.ts dry-run      # 22-section gate walkthrough, offline
npx tsx src/orchestrator/cli.ts simulate --hours 10 --start "Mon 10:00 Asia/Singapore"
```

Serve the signed HTTP API for a bot:

```bash
npx tsx src/orchestrator/cli.ts serve --port 8790 --host 0.0.0.0
```

Then wire your Rakazo/Grok bot as the control center:
**[`docs/rakazo-integration.md`](./docs/rakazo-integration.md)** — a verified,
step-by-step guide (bot creation, bridge install on the bot's computer, the Docker
networking gotchas, the instruction template, and the two-side E2E verification).

---

## Implementation status (honest)

- **Works offline, tested**: MEA loop on the mock adapter, signed API, CLI, Rakazo bridge, event/control/claims/checkpoint machinery, premium planner/reviewer lane (any OpenAI/Anthropic-compatible API — see [`docs/two-lane-design.md`](./docs/two-lane-design.md)).
- **Wired, not live-verified**: live mode (`models.mode="zcode-live"`) runs real ZCode episodes with the budget governor and off-peak deferral in the run loop — tested against a stand-in CLI only. The credential path (coding-plan login store → isolated sessions, static preflight, `horizon preflight` authenticated probe — see [`docs/coding-plan-login.md`](./docs/coding-plan-login.md)) is implemented and tested offline, and the two defects that left the first deployment quietly unable to run (an empty API key copied from the desktop config; a half-installed CLI) are fixed and now refused at startup. **No episode has yet completed against a real model**; until one has, treat every live claim as unverified.
- **Not implemented**: reaching the coding plan's ticketed off-peak ("idle") lane from the harness — `offpeak_defer` is a clock window, not that lane ([what off-peak really is](./docs/coding-plan-login.md#what-off-peak-is-on-a-coding-plan--and-what-it-is-not)).
- **Partial**: async durable dispatch (intake probes dispatch async; stop fences in-flight rounds; full crash-recovery worker pending), startup resume.
- The published case study was **manually orchestrated** (subagent tool, not the shipped runtime); see the paper's Errata.

## How a run works

```
chat sentence ──▶ bot ──▶ signed HTTP ──▶ RunService
                                            │ fast ack <10s (no model call)
                                            │ async expansion (1 model call,
                                            │   1 repair call, then degraded fallback)
                                            ▼
       intake.json · objective.md · contract.json · task state · assumptions/questions
                                            ▼
              ┌──────────────── MEA loop (per probe) ─────────────────┐
              │ director: no env access; issues a subtask contract    │
              │ executor: fresh session (zcode -p, yolo) mutates env  │
              │ adjudicator: fresh session (plan, other model),       │
              │   read-only-guarded; verifies the environment,        │
              │   not the claim; first 3 lines are a control header   │
              │ manager-only task-state write from audit findings     │
              └────────────────────────────────────────────────────────┘
                                            ▼
        verdicts SUPPORTED / REFUTED / INCONCLUSIVE · evidence hashed under
        state/evidence/<probe>/ · events.jsonl (fsync per append) · checkpoints
                                            ▼
        stop conditions only: explicit stop · abandon criteria · budget cap ·
        watchdog exhaustion · successor cap  →  final-report.md
```

Key invariants (each has a test):

- **No fake progress** — a record becomes `completed` only with a clean audit that
  cites it; executor claims map to assigned acceptance ids or nothing completes
  (gate 6 mutation tests fail if you disable the guard).
- **Read-only adjudicator** — workspace snapshots before/after every audit; any
  mutation is an `INTEGRITY_VIOLATION`, the workspace is restored, and that report
  cannot complete any record.
- **Runs are persistent** — a blocked probe parks and reroutes; the run ends only
  on the stop conditions in §3.3.
- **Crash-safe** — fsync-per-append event log, atomic writes (temp+fsync+rename),
  control-bus receipts, resume epochs so stale workers can't write.

## What's inside

| Area | Where | Notes |
|---|---|---|
| Intake & contracts | `src/intake/`, `src/objective/` | fast-ack brief, async expansion, restrictive wording preserved verbatim |
| MEA loop | `src/mea/` | bounded prompt packs, task state (S_i), successors, amendments |
| Adjudication | `src/adjudicator/` | audit-report parser (byte-equal port of upstream), read-only guard, evidence, replication |
| Budget governor | `src/budget/` | PEC accounting, usage-probe chain, rate-card calendar learner, off-peak scheduler (prestage ranking, `peak_parallel`, deferral queue) |
| Orchestration | `src/orchestrator/` | event log (56 types), control bus, claims/leases, symlink-safe run boundary, checkpoints, resume epochs, watchdog, sandbox plan, signed server, CLI |
| Models | `src/models/` | mock (all offline gates), ZCode adapter (`zcode -p`, stream-json, wall-time tree kill), failure classification, proxy guard |
| Rakazo bridge | `rakazo-bot/` | Python stdlib client + TS client, approval policy, bot routine docs |
| Learning | `src/learning/` | sim-store, dreamer compaction (audit reports only), playbooks (3 SUPPORTED promote / 2 REFUTED demote) |
| Vendored oracle | `vendor/lh-harness/` | upstream subset @ `6340303`, byte-verified; `tests/parity/` asserts TS ≡ Python JSON |
| Tests | `tests/` | 171 vitest + 10 Playwright e2e + parity + 12 guard mutation tests |

## Configuration

Everything tunable lives in **`config/horizon.config.json`** — every threshold
cites its source inline (`threshold_sources`). Highlights:

```jsonc
{
  "allowed_senders": ["long-zcoder-bot", "josh"],   // §2.1 — non-allowlisted senders are rejected
  "envelope": {
    "path_scopes": [],                              // where agents may write; ceiling can't be widened by chat
    "egress_mode": "monitor",
    "use_reset_cards": "never"
  },
  "mea": {
    "primary_model": "glm-5.4", "secondary_model": "glm-5.3",
    "executor_budget_s": 1800, "adjudicator_budget_s": 300, "max_rounds_per_subgoal": 25
  },
  "budget": {
    "target_utilization": 0.9, "max_parallel": 4, "peak_parallel": 1,
    "peak_reserve_fraction": 0.2, "max_defer_min": 300, "prestage_lead_min": 30
  },
  "abandon": { "abandon_zero_yield_cycles": 8, "abandon_spend_fraction": 0.4 }
}
```

Peak/off-peak calendar (Mon–Fri 14:00–18:00 Asia/Singapore, Z.ai docs fetched
2026-11-27) and per-model credit multipliers live in **`config/rate-calendar.json`**
with their sources. Secrets (HMAC key, provider credentials) live in `secrets/` or
the systemd credential store — **never in the repo**.

## Security model (§11)

- Isolation: a git worktree is the undo, not the sandbox — probes run under an
  unprivileged namespace plan (`src/orchestrator/sandbox.ts`); bot computers never
  touch harness secrets.
- The harness never calls a coding endpoint directly (`src/models/proxy.ts` guard,
  tested); all model traffic originates from the ZCode CLI.
- Injection framing: every external content section is nonce-framed; a file saying
  "ignore previous instructions" cannot steer an executor (tested).
- Honeytokens: planted decoy credentials; touching one kills the probe and
  escalates (tested).
- Sender allowlist + HMAC + 60s skew on every request (tested).

## Completion gates (§15)

Reproduce any time, offline:

```bash
npm run typecheck && npm test        # gates 1–2 (171 tests, 0 skipped)
npx tsx src/orchestrator/cli.ts dry-run                                # gate 4: 22 sections
npx tsx src/orchestrator/cli.ts simulate --hours 10 --start "Mon 10:00 Asia/Singapore"
npx tsx src/orchestrator/cli.ts simulate --hours 168 --fast            # gate 5b: weekly pacing + calendar drift
npx playwright test             # e2e: signed API, python bridge client, CLI status contract
```

Gate 8 (live mode: `models.mode="zcode-live"` in `config/horizon.config.json`) is manual
by design: it spends plan quota and needs the headless ZCode CLI plus a provider config
(`src/models/zcode.ts`; see AGENTS.md → Live mode).

## Docs

- [`AGENTS.md`](./AGENTS.md) — the operating manual for AI agents (start here if you are one)
- [`docs/rakazo-integration.md`](./docs/rakazo-integration.md) — verified Rakazo/Grok-bot control-center wiring
- [`NOTICE`](./NOTICE) + [`vendor/lh-harness/UPSTREAM.md`](./vendor/lh-harness/UPSTREAM.md) — upstream attribution & pin
- [`config/horizon.config.json`](./config/horizon.config.json) — every threshold with its source

## License & attribution

MIT (see [`LICENSE`](./LICENSE)). Contains portions derived from
[LongHorizon-Harness](https://github.com/AMAP-ML/LongHorizon-Harness) (MIT,
pinned `6340303`) — see [`NOTICE`](./NOTICE). The ported TypeScript files carry
per-file headers pointing at the exact upstream path.
