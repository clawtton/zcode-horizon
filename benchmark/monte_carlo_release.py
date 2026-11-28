#!/usr/bin/env python3
"""Generate benchmark/results/monte-carlo.json exactly (paper §5.4 table).

HYPOTHETICAL analysis: rates are assumed, not measured. The case study measured
only that both arms completed 9/9 defects (d_self and d_audit both 9/9 on that
task) — per-step detection rates at other horizons were NOT measured.
"""
import json, random

TRIALS = 6000
HORIZONS = [4, 8, 16, 24, 32, 48, 64, 96, 128, 192, 256]

def trial_verified(H, p0, g, d_self, d_audit, retry, rng, arm):
    defects = caught = 0
    steps = 0
    for i in range(H):
        steps += 1
        p = p0 * (1 + (g * i if arm == "base" else 0))
        if rng.random() < p:
            defects += 1
    for _ in range(defects):
        d = d_self if arm == "base" else d_audit
        if rng.random() < d:
            caught += 1
            if arm == "mea":
                steps += retry
    return defects == caught, steps

def sweep(params):
    rng = random.Random(params["seed"])
    out = []
    for H in HORIZONS:
        bv = mv = bs = ms = 0
        for _ in range(TRIALS):
            ok, s = trial_verified(H, params["p0"], params["g"], params["d_self"], 0, 0, rng, "base")
            bv += ok; bs += s
            ok, s = trial_verified(H, params["p0"], 0, params["d_self"], params["d_audit"], params["retry"], rng, "mea")
            mv += ok; ms += s
        out.append({"H": H, "baseline_verified": bv/TRIALS, "mea_verified": mv/TRIALS,
                    "baseline_steps": bs/TRIALS, "mea_steps": ms/TRIALS})
    return out

scenarios = [
    {"name": "measured (strong model, H=9 calibrated)", "seed": 42, "p0": 0.30, "g": 0.010, "d_self": 0.97, "d_audit": 1.00, "retry": 2},
    {"name": "weaker self-check (d_self 0.75)", "seed": 42, "p0": 0.30, "g": 0.010, "d_self": 0.75, "d_audit": 1.00, "retry": 2},
    {"name": "weak self-check (d_self 0.55)", "seed": 42, "p0": 0.30, "g": 0.010, "d_self": 0.55, "d_audit": 1.00, "retry": 2},
    {"name": "imperfect audit (d_audit 0.90 vs d_self 0.75)", "seed": 42, "p0": 0.30, "g": 0.010, "d_self": 0.75, "d_audit": 0.90, "retry": 2},
    {"name": "degrading context (g=0.03)", "seed": 42, "p0": 0.30, "g": 0.03, "d_self": 0.85, "d_audit": 1.00, "retry": 2},
]
payload = []
for sc in scenarios:
    payload.append({"scenario": sc["name"], "params": {k: v for k, v in sc.items() if k != "name"}, "results": sweep(sc)})
open("benchmark/results/monte-carlo.json", "w").write(json.dumps(payload, indent=2))
print("monte-carlo.json regenerated")
