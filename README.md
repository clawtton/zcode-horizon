# zcode-horizon

An autonomous long-horizon **discovery-and-execution harness**. The only
human surface is chat with the **Rakazo bot**: a message from an allowlisted
sender becomes a run. Rakazo drives the Linux instance, which drives ZCode
(GLM-5.4 primary, GLM-5.3 secondary) under a paid GLM Coding Plan whose
remaining quota is polled continuously and whose cheaper off-peak hours the
harness deliberately exploits.

Each run is a **Manage-Execute-Audit loop** over explicit, audited task state
(after LongHorizon-Harness, arXiv:2608.01964): the harness expands the message
into a contract, explores competing approaches, learns from its own results,
and keeps working across window resets, crashes, and restarts until a stop
condition fires. Runs end only on: explicit `stop`, `abandon_criteria`,
watchdog exhaustion, run budget cap, or successor depth cap.

```
chat message ──▶ Rakazo bot ──▶ signed HTTP API ──▶ RunService
                                                    │
                              fast ack (<10s, no model call)
                                                    │
                                        async expansion (one model call)
                                                    │
                    intake.json · objective.md · contract.json · task state
                                                    │
            ┌─────────────────── MEA loop ───────────────────┐
            │ director (no env access) → subtask contract    │
            │ executor (fresh ZCode session, yolo) → report  │
            │ adjudicator (fresh session, plan, other model) │
            │   → audit → verdict → manager-only state write │
            └────────────────────────────────────────────────┘
```

## Chat flow end to end (goal §2)

1. **You send one sentence.** Nothing is hand-edited, no file is prepared, no
   path is required. `objective.md` is an output, never an input.
2. **Fast ack**: within 10s the harness returns
   `{run_id, provisional_brief}` — a deterministic template with defaults
   applied and the workspace resolved. No model call sits on this path.
3. **Expansion** (one model call, async) writes `intake.json` (immutable),
   `objective.md`, `contract.json` (acceptance constraints with restrictive
   wording preserved verbatim), the initial task state (one `requirement`
   record per constraint, all `pending`), three ambiguities converted into
   read-only exploration probes, `assumptions.md`, and `questions.md`.
4. **The bot may ask at most three questions** in one short reply. Answers
   never block the run.
5. **Later messages** are classified `amend | status | pause | resume | stop |
   envelope | new_run`; ambiguous ones are treated as status (and say so).
   `stop`/`pause`/`resume` match by keyword first, model second.
6. **Status replies are 3–6 plain-language lines** rendered from
   `handoff.json`: current subgoal, last adjudicated result, budget state
   with peak/off-peak and the next window boundary in Asia/Singapore time,
   what's next, open escalations.

```console
$ horizon start "Audit the flaky checkout flow and fix the race."
{
  "run_id": "r-mwz9vkoa-jw6wg",
  "provisional_brief": { "workspace": "...", "workspace_kind": "fresh" }
}
```

## Envelope override, caps, and allowlist (goal §2.8)

Chat text sets the objective but **cannot** widen `path_scopes` beyond
`envelope_ceiling`, change `forbidden_paths`, egress mode, caps, the
allowlist, or the off-peak policy's hard limits.

- `autonomy/default-envelope.json` applies to every run (zero configuration).
- `allowed_senders` lives in `config/horizon.config.json`; every API request
  is HMAC-signed (§2.1) and non-allowlisted senders are rejected, never
  executed.
- Envelope changes from chat can **narrow freely**; widening beyond
  `envelope_ceiling` is refused with an explanation.
- All spend is accounted in **peak-equivalent credits (PEC)**; a run cap and
  `global_daily_cap` bound it (§6.2/§6.7).

## `allowed_toolchains` and `target_utilization` (goal §8, §6.2)

```jsonc
// config/horizon.config.json (all thresholds live here, never in code)
{
  "toolchain": {
    "allowed_toolchains": ["pytest","python -m","node","tsx","cargo test","go test","make","bash","playwright"],
    "package_registries": ["https://pypi.org/simple","https://registry.npmjs.org"]
  },
  "budget": {
    "target_utilization": 0.9,   // of remaining plan quota (§6.2)
    "max_parallel": 4,
    "peak_parallel": 1
  },
  "abandon": { "abandon_zero_yield_cycles": 8, "abandon_spend_fraction": 0.4 }
}
```

Probes are polyglot: the toolchain is detected from the anchor and run
natively; working code is never ported to satisfy a convention. Missing deps
install probe-locally from `package_registries` only.

## Off-peak policy and `config/rate-calendar.json` (goal §6.8)

- **Peak** = Monday–Friday 14:00–18:00 Asia/Singapore (Z.ai docs fetched
  2026-11-27, `confidence: high`). Every other hour, including weekends, is
  off-peak. Holidays are NOT assumed off-peak; promotions are not hardcoded.
- **Credit plans**: off-peak model usage bills at **0.5×** standard. Legacy
  V2/team: GLM-5.4 0.67× off-peak vs 2× peak; GLM-5.3 1× vs 3×.
- At peak: `critical`/`cheap` run as normal, `standard` runs one-parallel,
  `deferrable` is queued to `state/offpeak-queue.jsonl` (`OFFPEAK_DEFERRED`)
  with two logged exceptions (peak-idle promotion, `max_defer_min`).
- `prestage_lead_min` (30) before an off-peak window opens, the director
  ranks the queue by expected yield per PEC and pre-stages contracts
  (`OFFPEAK_PRESTAGED`); at the boundary it dispatches within 60s
  (`OFFPEAK_WINDOW_OPEN`).
- `calendar_min_samples` (20) disagreeing observations re-label an hour
  bucket and log `RATE_CALENDAR_UPDATED`; learned labels expire after
  `calendar_ttl_days` (14).
- Usage probe chain (§6.1): loopback proxy ledger → quota endpoint
  (`data.limits[]` parsed **by unit**: 3 = rolling 5h, 6 = weekly) → per-call
  usage → calibrated estimate one state more conservative.

## Reuse and attribution (goal §13)

The loop semantics, schemas, prompts, and guards are ported from
**LongHorizon-Harness** (`github.com/AMAP-ML/LongHorizon-Harness`), pinned at
`634030370a9d41ac1c1c6ea7c07bc96ca1d24462` (2026-11-11, v0.1.8 line, MIT).
The unmodified vendored subset is the **differential-test oracle** for
`tests/parity/` (byte-equal JSON against the TypeScript ports). See
[`NOTICE`](./NOTICE) and [`vendor/lh-harness/UPSTREAM.md`](./vendor/lh-harness/UPSTREAM.md).
Ported files carry the header
`// Portions derived from LongHorizon-Harness (MIT), <upstream path> @ 6340303; see NOTICE.`

## Supervisor install (goal §12.1)

```console
$ sudo cp deploy/zcode-horizon.service /etc/systemd/system/
$ sudo systemctl daemon-reload && sudo systemctl enable --now zcode-horizon
```

`Restart=always` with backoff. On boot it resumes every live run from the
newest checkpoint with no human action; each resume bumps `resume_epoch` so
stale workers from an earlier epoch cannot write. `--resume <run_id>` resumes
one run; `--resume` alone resumes all live runs.

## CLI (mirrors the API; goal §14)

```console
$ horizon start "<one-sentence objective>"     # gate-3 entry
$ horizon serve [--port 8790]                  # signed HTTP API for Rakazo
$ horizon status <run_id>
$ horizon dry-run                              # gate 4: 22 sections, offline
$ horizon simulate --hours 10 --start "Mon 10:00 Asia/Singapore"
$ horizon simulate --hours 168 --fast          # weekly pacing + calendar drift
$ horizon budget
```

HTTP API (all signed): `POST /runs` · `GET /runs` · `GET /runs/:id/status` ·
`POST /runs/:id/amend` · `POST /runs/:id/{pause,resume,stop}` ·
`POST /stop-all` · `GET /runs/:id/handoff` · `GET /budget`.

## Completion gates (goal §15)

All gates except 8 run against the **mock model adapter**, a mock quota
endpoint, and a **fake clock**, offline, with zero subscription spend —
`npm run typecheck` and `npm test` stay green at every checkpoint:

| Gate | Proof |
|---|---|
| 1–2 | `npm run typecheck` && `npm test` (0 skipped; includes `tests/parity/` against `vendor/lh-harness`) |
| 3 | `tests/gate3-cli.test.ts`: run id < 10s, brief + contract + task state, first probes dispatched |
| 4 | `horizon dry-run` — 22 sections in order, 49 expectations |
| 5 | `horizon simulate --hours 10` + `--hours 168 --fast` — all §15.5/§15.5b assertions |
| 6 | `tests/guards.test.ts` — 12 guards, each failing when disabled via the test-only flag |
| 7 | this README |
| 8 | `horizon smoke --live` — **manual**; spends a small capped budget |

## Layout

```
src/{intake,objective,graph,frontier}/   intake expansion, contracts, graphs
src/mea/                                  MEA loop, task state, prompt packs
src/adjudicator/                          audit-report parser, read-only guard
src/budget/                               governor, credits, quota probe, calendar, scheduler
src/orchestrator/                         event log, control bus, claims, server, CLI, dry-run, simulate
src/models/                               adapter, mock, zcode, failure-classify, proxy guard
src/toolchain/                            runner detection
vendor/lh-harness/                        vendored upstream subset (differential oracle)
tests/{parity,guards,gates45,…}.test.ts
zcode-assets/                             AGENTS.md, workflow, role skills
rakazo-bot/                               routines, approval policy, signed bridge client
deploy/zcode-horizon.service              supervisor unit
```
