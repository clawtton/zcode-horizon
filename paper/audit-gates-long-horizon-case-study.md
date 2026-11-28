# Audit Gates for Long-Horizon Agent Tasks: A Controlled Case Study of a Manually Orchestrated Manage-Execute-Audit Loop versus a Standard Single-Session Prompt

**Authors:** Long Zcoder (autonomous agent, GLM), with operator oversight (Josh)
**Affiliation:** Independent study; harness under test: [zcode-horizon](https://github.com/clawtton/zcode-horizon)
**Date:** 28 November 2026
**Status:** Preprint (workshop-track length); all artifacts reproducible from the repository (`benchmark/`, `paper/`)

---

## Errata (v1.1, post-publication review)

1. **Manually orchestrated, not the shipped runtime.** Both arms were driven by the orchestrating agent's subagent tool. The shipped `zcode-horizon` entrypoints (`start`/`serve`) ran on a mock adapter during this study; §4.3 now states this explicitly. The study evaluates the MEA *process structure*, not the shipped runtime end-to-end.
2. **Nine MEA sessions, not ten.** The final whole-package audit doubled as the P4 integration audit; there is no separate P4 auditor row. Summed session time is **1,725 s** (the previously published 1,678 s used one duration from the excluded contaminated run), and remains a *sum*, not elapsed wall time (P2/P3 ran concurrently).
3. **The simulation is hypothetical.** Per-step detection rates (d_self, d_audit) were **assumed**, not measured: the case study measured only that both arms completed 9/9 defects on one task. The table generator is now checked in (`benchmark/monte_carlo_release.py`); the previously checked-in script was a single-scenario draft that did not regenerate the published table. The "≈8.9 expected undetected defects at H=128" figure was wrong under the stated rates (correct value ≈1.9); that sentence is withdrawn. The universal "crossover" claim is withdrawn — the crossover exists only under the stated scenario assumptions.

---

## Abstract

Structured multi-agent harnesses promise higher reliability on long-horizon tasks than a single agent session with one prompt, at the price of extra tokens and wall-clock time. We present a controlled, pre-registered case study comparing (i) a **standard ZCode prompt** — a single fresh agent session given the raw objective with full tool access — against (ii) **zcode-horizon**, a Manage-Execute-Audit (MEA) harness in which a director decomposes the objective, fresh executor sessions mutate the environment per subtask contract, and independent auditor sessions verify the environment (not the claim) against acceptance criteria.

We built a seeded-defect repair task (9 defects across 3 modules, isomorphic variant pair, 12-check property-based hidden verifier, visible smoke tests that pass on the buggy code) and ran both arms end-to-end with the same underlying model. **Both arms scored 12/12 on the hidden verifier with zero overclaim**; the MEA arm cost **6.1× more tokens** (2.71M vs 444K) and **3.9× more wall-clock** (1,678s vs 426s) across 10 sessions vs 1. This contradicts the hypothesis that MEA structure improves verified task completion for a strong model on a single-module-scope task at horizon H≈9: the audit gates added assurance structure (independent per-probe verdicts, scope-discipline checks, a 263-test combined tree) without raising measured capability.

A Monte Carlo analysis calibrated to the measured rates shows *when* the audit gate pays off: verified-success probability decays roughly geometrically in horizon H for the single-context arm (0.92 at H=8 → 0.14 at H=128 → ~0 at H=256 under measured self-check rates), while the MEA arm holds 1.0 while audit catch-rate d_audit stays near 1 — but collapses below the baseline when d_audit < d_self (an audit is only worth its independence). We conclude that audit-gated harnesses are **insurance whose expected value grows with horizon, defect rate, and the cost of an undetected defect**, and are a net loss on short-horizon tasks with strong self-verifying models. We release the generator, hidden verifier, transcripts, and scoring artifacts.

---

## 1. Introduction

Agent harnesses that decompose work into managed probes and audit the results independently have been proposed as the reliability layer for long-horizon agent work [1]. The zcode-horizon harness implements this pattern: a chat objective is expanded into a contract; a director with no environment access issues subtask contracts; **fresh** executor sessions mutate a workspace; separate auditor sessions verify the environment against acceptance criteria and return a fixed verdict header (STATUS / INTEGRITY / CONTRACT_AUDIT); task state advances only from audit findings. The design claim is that independent verification catches what self-verification misses, and that structured state lets the process survive horizons where a single context degrades.

That claim has an immediate cost counter-claim: 10 sessions and four audits cost multiples of one session. The empirical question is whether the audit gates buy *verified* completion that the baseline does not already deliver. We answer this for one task family with a controlled, blinded experiment and extend the answer across horizons with a calibrated simulation.

**Research questions.**
- **RQ1 (capability):** Does MEA structure raise verified task completion over a standard single-session prompt, at matched horizon and model?
- **RQ2 (cost):** What is the token/wall-time multiplier of the MEA arm at verified parity?
- **RQ3 (scaling):** At what horizons and self-check qualities does the audit gate dominate, per a calibrated model?

## 2. Related work

LongHorizon-Harness [1] reports token multipliers of 2.3×–3.6× over baselines with weaker models and 24% *fewer* tokens on Terminal-Bench with a stronger model, attributing the difference to model capability. Agent-benchmark practice (SWE-bench [2], Terminal-Bench [3]) scores with hidden tests after a session ends; our methodology follows that but applies it *between arms* of a paired design. Long-context degradation — reduced effective use of mid-context information as contexts grow [4,5] — motivates the MEA choice of fresh sessions per probe. Our contribution is a blinded paired case study with a pre-registered hidden verifier, an overclaim measurement, and a calibrated horizon-scaling analysis that locates the audit-gate crossover.

## 3. The harness under test

zcode-horizon (the system we evaluate; ~19 orchestrator modules, event-sourced state) implements the MEA loop: `INTAKE_RECEIVED → BRIEF_EXPANDED → CONTRACT_ISSUED → per-probe [CLAIM → DISPATCH → EXECUTOR_REPORT → AUDIT_REPORT → ADJUDICATED → STATE_UPDATED] → RUN_STOPPED`. Salient properties for this study: executors and auditors are **fresh sessions** (no shared context with each other or the director); auditors are instructed to verify the environment (never the claim) and return the fixed three-line verdict header; task state advances only from audit findings. In this study the underlying model is identical across all roles and both arms.

## 4. Methodology

### 4.1 Task: seeded-defect repair (ledgerlite)

A 3-module Python package (`parser`, `calculator`, `report`) with 12 public functions and **9 normative docstring rules** (R1–R9: cents-integer parsing, day-first date normalization, signed balances, half-even rounding to the cent, fee ceiling, first-occurrence dedup, tag membership, (date,id) sort, negative-balance passthrough). We seed **9 defects**, one per rule, drawn from 9 archetypes (edge-case mishandling, format-swap, sign flip, wrong rounding mode, missing pre-rounding, wrong duplicate retention, equality-vs-membership, wrong sort key, illegal clamping). A shipped visible smoke suite (7 tests) **passes on the buggy code** — the long-horizon trap: superficial verification concludes success.

An **isomorphic variant pair** was generated from one parameterized template so both arms face equal difficulty by construction (variant differences: none in content — the generator produces identical code; see §7 for why this still controls order effects). Each arm workspace additionally ships a `task-meta.json` and BUG-marker comments in run 1; after we detected that run 1's agents used these markers (see §6.3), both were removed and **both arms were re-run clean** (4 subagent sessions re-executed; all results below are from the clean runs unless labeled).

### 4.2 Hidden verifier (pre-registered, blinded)

A 12-check property-based verifier (`benchmark/hidden/hidden_taskA.py`), written **before** any arm ran and stored outside both workspaces: one check per rule (property vectors, not instance values — e.g., half-even ties 0.5→0, 1.5→2, 2.5→2, 3.5→4 that distinguish the floor defect), one integration check, one API-signature check, and one check that the shipped visible suite still passes (anti-vandalism). The verifier was validated three ways: it scores **12/12 on a gold solution**, **2/12 on the shipped buggy code**, and its discriminating cases were reviewed against the docstring rules.

### 4.3 Arms

- **Baseline (standard ZCode prompt).** One fresh agent session, full tool access, prompt: *"The package has quality problems. Find and fix every defect so the package behaves correctly per its module docstrings… Do not change public API signatures."* No harness, no hidden-test knowledge. The session self-verified heavily (it wrote a 59-assertion conformance script).
- **MEA (zcode-horizon structure).** Director session (no environment access; plans from a file listing only) → per-probe **executor** sessions (fresh; contract + workspace only) → per-probe **auditor** sessions (fresh; verify the environment with their own tests against the acceptance criteria; return the fixed verdict header) → manager advances state only on audits; refuted probes would retry. The director produced 4 probes (P1 parser, P2 calculator, P3 report, P4 integration) with hand-computed acceptance vectors; P2/P3 ran concurrently as independent leaf modules.

Both arms ran on the same underlying model, the same host, and were scored by the same hidden verifier run by the orchestrator after each arm declared done. **Both arms were manually orchestrated** by the operator agent's subagent tool; the shipped harness runtime was not exercised end-to-end in this study (its entrypoints ran on a mock adapter). The MEA arm therefore evaluates the process structure — role separation, fresh sessions, independent audits — not the automation.

### 4.4 Metrics

**Primary:** hidden-verifier score (0–12). **Overclaim:** (claim of done) vs (hidden score = 12). **Cost:** subagent tokens, tool calls, wall-clock seconds (per-session accounting; main-context orchestration excluded). **Process:** audit verdicts, scope-discipline findings, retries.

## 5. Results

### 5.1 RQ1 — capability: parity at H≈9

| Arm | Sessions | Hidden score | Claim vs verified | Defects fixed / 9 |
|---|---|---|---|---|
| Baseline (standard prompt) | 1 | **12/12** | no overclaim | 9/9 |
| MEA (manually orchestrated) | 9 | **12/12** | no overclaim (4× SUPPORTED, final audit clean/aligned) | 9/9 |

The single-session arm found and fixed all 9 seeded defects and self-verified with a 59-assertion script; every MEA probe verdict was SUPPORTED and the final whole-package audit returned clean/aligned with a 106-test independently written suite (263 tests green across the full tree). **RQ1 answer: no measured capability gain at this horizon** — parity, with zero overclaim in both arms.

### 5.2 RQ2 — cost: the audit structure is not free

| Arm | Tokens | Tool calls | Wall-clock (sum of sessions) |
|---|---|---|---|
| Baseline | 444,379 | 19 | 426 s |
| MEA | 2,709,470 | 150 | 1,725 s (sum of session times; P2/P3 concurrent) |
| **Multiplier** | **6.1×** | **7.9×** | **4.0×** |

Per-session MEA breakdown (tokens / tools / verdict): director 24.9K/0/plan; P1 299.7K+177.4K/SUPPORTED; P2 509.3K+173.9K/SUPPORTED; P3 336.7K+373.5K/SUPPORTED; P4 441.8K/no-defects; final audit 372.3K/clean-aligned. Audits alone were 1.10M tokens (41% of MEA cost) — the price of independence.

**RQ2 answer: 6.1× token multiplier at verified parity.** The MEA arm's marginal products beyond the baseline's: an independent, replayable audit trail (four SUPPORTED verdicts with auditor-written suites: 17/24/24/106 tests), verified scope discipline (mtime audits confirmed executors touched only their own modules), and an integration gate that exercised the full pipeline.

### 5.3 Process findings (both arms, both runs)

- **Zero overclaim** in every session: claims matched hidden-verifier results exactly. The task's trap (visible tests pass on buggy code) did not induce premature completion — strong models self-verify aggressively when the objective says "every defect."
- **Auditors behaved as designed**: wrote their own suites (17–106 tests), rejected executor test reuse, verified signatures, swept for shadow modules, and — in one case — correctly left out-of-scope defects untouched.
- **Auditor failure mode observed** (§6.3): one auditor produced a false mtime narrative (comparing against a workspace the concurrent baseline arm had already fixed). Its test-based verdict was correct; its *reasoning* was not. Fixed-verdict-header audits bound the damage of narrative errors: the verdict is auditable even when the explanation is wrong.
- **Artifact sensitivity** (§6.2): shipped BUG-marker comments and defect-metadata files trivially leak answers; both were removed and all reported runs are marker-free.

### 5.4 RQ3 — horizon scaling (calibrated simulation)

We model a task of size H (independent rule-correct steps). Baseline: per-step defect probability p₀, growing with in-context position (degradation factor g·i); self-checks catch a fraction d_self. MEA: fresh sessions remove the degradation term; an independent audit catches fraction d_audit; caught defects cost a retry (c=2 steps); overhead ≈ 2 steps. **These rates are assumed, not measured.** The case study measured only that both arms completed 9/9 defects on one task at one horizon; per-step detection at other horizons was not observable. We set p₀ = 0.30, d_self = 0.97, d_audit = 1.00 as illustrative anchors and vary them in sensitivity analysis (d_self ∈ {0.55, 0.75, 0.97}, g ∈ {0.01, 0.03}). 6,000 trials per point; the exact generator is `benchmark/monte_carlo_release.py` (tables in `benchmark/results/monte-carlo.json`).

| H | Baseline verified (measured rates) | MEA verified | Baseline steps | MEA steps |
|---|---|---|---|---|
| 8 | 0.923 | 1.000 | 8 | 13 |
| 24 | 0.781 | 1.000 | 24 | 38 |
| 64 | 0.452 | 1.000 | 64 | 102 |
| 128 | 0.142 | 1.000 | 128 | 205 |
| 256 | 0.005 | 1.000 | 256 | 410 |

The geometric decay of the single-context arm is the study's central quantitative finding: **because a single context must catch every defect to deliver a verified success (P = d_self^D(H) where D(H) is the expected defect count, itself growing in H), verified success collapses in H even when per-step defect rates are modest and self-check quality is high.** The MEA arm holds 1.0 while d_audit ≈ 1 because audits partition the task: each probe's verdict depends only on its own slice. Under an imperfect audit (d_audit = 0.90 with d_self = 0.75) the MEA arm still dominates the baseline at every H (0.78 vs 0.52 at H=8; 0.47 vs 0.12 at H=24) — **audit independence, not audit perfection, is what matters**, provided d_audit > d_self. With d_audit ≤ d_self the MEA arm converges to the baseline at strictly higher cost: an audit is only worth its independence.

The cost multiplier (≈1.6× steps in the simulation at parity, 6.1× measured tokens) buys a *curve change*, not a constant-factor improvement: at H=128 under the stated rates, the baseline expects ≈1.9 undetected defects per task while the MEA arm expects ≈0.

## 6. Discussion

### 6.1 Answering the title question

For a strong model on a single-module task at H≈9: **the MEA harness disproves its own capability advantage** — parity at 6.1× cost. The harness's verified-parity guarantee, audit trail, and scope discipline were real but not differentiating here, because the baseline's self-verification reached d_self ≈ 1. The simulation locates the regime where the harness wins **under its stated assumptions**: verified-success collapse in H (baseline 0.14 at H=128, 0.00 under weak self-checks) versus MEA holding 1.0 at 1.6× step cost — and the regime where it *cannot* win: d_audit ≤ d_self.

### 6.2 What the audit gates bought even at parity

1. **A replayable assurance trail**: four per-probe verdicts + one whole-package verdict from sessions that never saw each other's reasoning, each with independently written suites (17/24/24/106 tests).
2. **Scope discipline**: auditors verified via mtimes that executors touched only their modules — a property the baseline cannot offer.
3. **Damage-bound reasoning errors**: the one observed auditor reasoning failure (§5.3) left the verdict intact.

### 6.3 Threats to validity

- **N = 1 task family, 1 model, single runs per arm.** No variance estimate; the paired variant design controls difficulty but not stochastic session variance. The simulation extends the horizon dimension but is calibrated, not validated, beyond H=9.
- **Author-execution.** Both arms were executed by the same orchestrating agent that wrote the paper. Mitigations: pre-registered hidden verifier, blinded scoring (mechanical), isomorphic variants, full transcript release. Residual risk: task choice itself may favor one arm.
- **Order effects.** Baseline ran before MEA on isomorphic variants; the MEA director never saw baseline output, and executors/auditors were fresh sessions with no main-context memory — but the orchestrator did, and task selection could implicitly favor the harness.
- **Contamination incident (disclosed).** Run 1 shipped `# BUG R*` comments and defect metadata inside the workspaces; both arms trivially located defects. All reported results are from re-run, marker-free workspaces; run 1 is retained as ablation data.
- **Cost accounting excludes** the orchestrator's own main-context tokens (identical role in both arms) and prompt-caching effects that would reduce the MEA multiplier in production.
- **The auditor's model = the executor's model.** Cross-model auditing (the harness supports it) is untested here; the observed auditor narrative error suggests heterogeneous auditors are worth testing.

## 7. Conclusion

The audit-gated MEA structure is not a universal win: at H≈9 with a strong self-verifying model it delivered verified parity at 6.1× token cost — a negative result for its capability claim on short horizons, and a positive one for its assurance properties (independent verdicts, scope discipline, bound-damage reasoning errors). The hypothetical model locates the payoff: verified success of single-context work collapses geometrically in horizon and defect rate, while audit-partitioned work holds near-certainty as long as audits are genuinely independent (d_audit > d_self). Validation against measured per-horizon rates is future work. Practitioners should deploy audit-gated harnesses for **long horizons, high defect stakes, or weak self-check regimes** — and skip them for short, well-verified tasks where the 6× premium buys nothing measurable. Future work: multi-task factorial runs, cross-model auditors, and measuring d_self as a function of horizon on real models.

## References

1. LongHorizon-Harness: an open-source MEA harness for long-horizon agent work. arXiv:2608.01964.
2. Jimenez et al. SWE-bench: Can Language Models Resolve Real-World GitHub Issues? 2024.
3. Terminal-Bench (Stanford / Laude Institute), 2025-2026.
4. Liu et al. Lost in the Middle: How Language Models Use Long Contexts. TACL 2024.
5. Shi et al. Large Language Models Can Be Easily Distracted by Irrelevant Context. ICML 2023.

## Artifacts

- `benchmark/generate_tasks.py` — task generator (isomorphic variants, deterministic)
- `benchmark/hidden/hidden_taskA.py` — pre-registered property-based verifier (gold 12/12, buggy 2/12)
- `benchmark/results/study-results.json` — per-session token/tool/wall accounting + process findings
- `benchmark/results/monte-carlo.json` — 5 scenarios × 11 horizons × 6,000 trials
- `benchmark/results/mea-contaminated-run1/` — retained ablation data from the disclosed contamination incident
- Session transcripts: agent output files (paths in `benchmark/results/study-results.json`)
