#!/usr/bin/env python3
"""Monte Carlo horizon-scaling study — zcode-horizon (MEA) vs single-context agent.

Model (documented in paper §4):
  A long-horizon task of size H needs H independent rule-correct steps.
  Single-context agent (baseline):
    - per-step defect probability p0 (empirically calibrated from case study A)
    - context degradation: defect probability grows with horizon,
      p0 * (1 + g*i) for the i-th step (long-context degradation, g>=0)
    - self-verification: catches a fraction d_self of injected defects
      (developer-written tests / ad-hoc checks)
  MEA harness (zcode-horizon):
    - per-step defect probability p0 (same base capability; fresh sessions remove
      the degradation term: g_MEA=0)
    - independent audit per probe: catches fraction d_audit (empirically higher
      than d_self because the auditor re-derives from the spec, adversarially)
    - refuted verdicts trigger retry: cost c_retry extra steps per caught defect
    - overhead: h_MEA harness steps (contract, orchestration) per H

Outputs: P(verified success) vs H, claimed-vs-verified gap, expected cost,
sensitivity ranges. Seeds fixed for reproducibility.
"""
from __future__ import annotations
import json
import random

HORIZONS = [4, 8, 16, 24, 32, 48, 64, 96, 128]
TRIALS = 4000


def run_trial(H, p0, g, d_self, d_audit, retry, rng):
    """Return (claimed_ok, verified_ok, steps) for one simulated task of size H."""
    # single-context arm
    defects = 0
    steps = 0
    for i in range(H):
        steps += 1
        if rng.random() < p0 * (1 + g * i):
            defects += 1
    caught = sum(1 for _ in range(defects) if rng.random() < d_self)
    claimed_ok = True  # single-context agents claim done regardless
    verified_ok = defects == caught  # verified only if every defect was caught

    # MEA arm
    defects_m = 0
    steps_m = H
    for i in range(H):
        if rng.random() < p0:  # fresh sessions: no degradation term
            defects_m += 1
    caught_m = 0
    for _ in range(defects_m):
        if rng.random() < d_audit:
            caught_m += 1
            steps_m += retry          # refuted verdict -> executor retry
        # uncaught defect ships silently
    verified_m = defects_m == caught_m
    steps_m += 2  # contract + final adjudication overhead
    return claimed_ok, verified_ok, steps, defects, caught, defects_m, caught_m, steps_m


def study(params):
    rng = random.Random(params["seed"])
    out = []
    for H in HORIZONS:
        base_v = base_claim = mea_v = 0
        base_steps = mea_steps = base_def = mea_def = base_caught = mea_caught = 0
        for _ in range(TRIALS):
            claimed, verified, steps, defects, caught, dm, cm, sm = run_trial(
                H, params["p0"], params["g"], params["d_self"], params["d_audit"],
                params["retry"], rng)
            base_claim += claimed
            base_v += verified
            mea_v += verified_m if False else 0
            base_steps += steps
            base_def += defects
            base_caught += caught
            mea_def += dm
            mea_caught += cm
            mea_steps += sm
        # separate loop for MEA verified (bookkeeping clarity)
        mea_v = 0
        for _ in range(TRIALS):
            dm = cm = 0
            for i in range(H):
                if rng.random() < params["p0"]:
                    dm += 1
            cm = sum(1 for _ in range(dm) if rng.random() < params["d_audit"])
            if dm == cm:
                mea_v += 1
        out.append({
            "H": H,
            "baseline_claimed_success": base_claim / TRIALS,
            "baseline_verified_success": base_v / TRIALS,
            "mea_verified_success": mea_v / TRIALS,
            "baseline_defects_mean": base_def / TRIALS,
            "baseline_caught_mean": base_caught / TRIALS,
            "mea_defects_mean": mea_def / TRIALS,
            "mea_caught_mean": mea_caught / TRIALS,
            "baseline_steps_mean": base_steps / TRIALS,
            "mea_steps_mean": mea_steps / TRIALS,
        })
    return out


if __name__ == "__main__":
    # calibrated from case study A (see paper §5: p0 = 9 defects / ~30 rule-steps
    # after self-verification caught 4 of 9 -> d_self ~ 0.44; independent audit
    # caught 9/9 -> d_audit ~ 1.0)
    calib = {
        "seed": 42,
        "p0": 0.30,          # per-rule-step defect injection rate (uncorrected)
        "g": 0.010,          # per-step context degradation growth (baseline)
        "d_self": 0.44,      # self-verification catch rate (measured in case study A)
        "d_audit": 0.97,     # independent audit catch rate (measured 9/9; discounted)
        "retry": 2,          # extra steps per caught defect (refuted -> retry)
    }
    results = study(calib)
    payload = {"calibration": calib, "trials": TRIALS, "horizons": HORIZONS, "results": results}
    print(json.dumps(payload, indent=2))
