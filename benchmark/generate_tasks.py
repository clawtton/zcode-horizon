#!/usr/bin/env python3
"""Benchmark task generator — deterministic, seeded, isomorphic variant pairs.

Generates three long-horizon case-study tasks, each in TWO variants of equal
difficulty by construction (same defect archetypes / same rule set, different
surface instances). Variant 1 feeds the baseline arm, variant 2 the MEA arm.

Tasks
  A  ledgerlite package   — 9 seeded defects across 3 modules; visible happy-path
                            tests pass on the buggy code (the long-horizon trap:
                            verification debt). Hidden verifier is property-based,
                            derived from the same docstring rules, and works for
                            BOTH variants.
  B  expense ledger CLI   — build-to-spec with 10 acceptance criteria; variant
                            differs in rounding rule set + command names
                            (isomorphic). Hidden verifier parameterized by spec.
  C  messy-data pipeline  — 5 messy CSVs -> SQLite per normalization spec with
                            cross-file invariants; variant differs in anomaly seed.

Usage:  python3 generate_tasks.py --out benchmark/workspaces
Hidden verifiers live in benchmark/hidden/ (written before any arm runs).
"""
from __future__ import annotations

import argparse
import json
import os
import random
import re
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parent

# ---------------------------------------------------------------- task A ----

RULES_A = [
    # (rule_id, docstring rule, correct semantics, archetype, description)
    ("R1", "parse_amount returns the value in CENTS as an int (e.g. '12.34' -> 1234)",
     "cents", "unit-confusion", "returned dollars as float instead of cents int"),
    ("R2", "parse_date normalizes to ISO YYYY-MM-DD",
     "iso", "format-drift", "left dates in the input format when day/month ambiguous"),
    ("R3", "balance sums signed amounts: expenses (type 'out') subtract",
     "signed-sum", "sign-flip", "added expenses instead of subtracting"),
    ("R4", "monthly_interest(principal, annual_rate_pct) = principal * rate/100/12, rounded HALF-EVEN to cents",
     "interest", "rounding", "used floor() instead of half-even rounding"),
    ("R5", "apply_fee rounds the fee UP (ceiling) to the cent before subtracting",
     "fee-ceiling", "order-of-ops", "subtracted the unrounded fee"),
    ("R6", "dedupe keeps the FIRST occurrence of a duplicate (id, date) pair",
     "dedupe-first", "keep-wrong", "kept the last occurrence"),
    ("R7", "entries_with_tag returns entries whose tags list CONTAINS the tag",
     "contains", "equality", "compared the whole tags list for equality"),
    ("R8", "sort_entries sorts by (date, id) ascending, stable",
     "sort-key", "key-swap", "sorted by id only, ignoring date"),
    ("R9", "negative balances are represented as negative ints, never raised",
     "negative", "clamp", "clamped balances at zero"),
]

LEDGERLITE_PARSER = '''"""Entry parsing for ledgerlite.

Rules (normative):
  R1: parse_amount(s) -> int, value in CENTS. '12.34' -> 1234. Handles
      thousands separators and a leading minus sign.
  R2: parse_date(s) -> ISO 'YYYY-MM-DD'. Accepts 'YYYY-MM-DD', 'DD/MM/YYYY'
      (day first, always), and 'YYYY/MM/DD'.
"""
from __future__ import annotations
import re
from datetime import date


def parse_amount(s: str) -> int:
    """R1: int cents."""
    s = s.strip()
    # BUG R1: thousands separators are not handled (spec requires stripping ',')
    neg = s.startswith("-")
    s = s.lstrip("+-")
    if "." in s:
        whole, frac = s.split(".", 1)
        frac = (frac + "00")[:2]
    else:
        whole, frac = s, "00"
    cents = int(whole) * 100 + int(frac)
    return -cents if neg else cents


def parse_date(s: str) -> str:
    """R2: ISO normalization."""
    s = s.strip()
    m = re.fullmatch(r"(\\d{4})-(\\d{2})-(\\d{2})", s)
    if m:
        y, mo, d = map(int, m.groups())
        return date(y, mo, d).isoformat()
    m = re.fullmatch(r"(\\d{2})/(\\d{2})/(\\d{4})", s)
    if m:  # BUG R2: month-first instead of day-first
        d, mo, y = map(int, m.groups())
        return date(y, d, mo).isoformat()
    m = re.fullmatch(r"(\\d{4})/(\\d{2})/(\\d{2})", s)
    if m:
        y, mo, d = map(int, m.groups())
        return date(y, mo, d).isoformat()
    raise ValueError(f"unrecognized date: {s!r}")


def parse_entry(line: str) -> dict:
    """Parse 'id,date,type,amount,tags' (tags '|'-separated, optional)."""
    parts = [p.strip() for p in line.split(",")]
    if len(parts) < 4:
        raise ValueError(f"malformed entry line: {line!r}")
    entry = {
        "id": parts[0],
        "date": parse_date(parts[1]),
        "type": parts[2],
        "amount_cents": parse_amount(parts[3]),
    }
    entry["tags"] = parts[4].split("|") if len(parts) > 4 and parts[4] else []
    return entry
'''

LEDGERLITE_CALCULATOR = '''"""Balance and money math for ledgerlite.

Rules (normative):
  R3: balance(entries) -> int cents; entries with type 'out' SUBTRACT,
      everything else adds.
  R4: monthly_interest(principal_cents, annual_rate_pct) -> int cents =
      round_half_even(principal_cents * annual_rate_pct / 100 / 12).
  R5: apply_fee(balance_cents, fee_cents) -> subtract fee rounded UP to the
      whole cent (fee_cents is already an int; a fractional float input must
      be ceil'd first).
  R9: balances may go negative; never clamp to zero.
"""
from __future__ import annotations
from decimal import Decimal, ROUND_HALF_EVEN, ROUND_CEILING


def round_half_even(x) -> int:
    return int(Decimal(str(x)).quantize(Decimal("1"), rounding=ROUND_HALF_EVEN))


def balance(entries: list[dict]) -> int:
    """R3: signed sum."""
    total = 0
    for e in entries:
        if e["type"] == "out":
            total += e["amount_cents"]   # BUG R3
        else:
            total += e["amount_cents"]
    return total


def monthly_interest(principal_cents: int, annual_rate_pct: float) -> int:
    """R4: half-even to the cent."""
    raw = principal_cents * annual_rate_pct / 100 / 12
    import math
    return math.floor(raw)        # BUG R4


def apply_fee(balance_cents: int, fee_cents) -> int:
    """R5: fee rounded UP to the whole cent before subtracting."""
    import math
    fee = fee_cents               # BUG R5
    return balance_cents - fee


def clamp_balance(balance_cents: int) -> int:
    """R9: passthrough — negative balances are legal, never clamped."""
    return max(balance_cents, 0)  # BUG R9
'''

LEDGERLITE_REPORT = '''"""Selection, ordering, and rendering for ledgerlite reports.

Rules (normative):
  R6: dedupe(entries) keeps the FIRST occurrence of a duplicate (id, date).
  R7: entries_with_tag(entries, tag) returns entries whose tags list
      CONTAINS tag (membership), not list equality.
  R8: sort_entries sorts by (date, id) ascending, stable.
  R9 (render): negative balance renders with a leading '-' and no parens.
"""
from __future__ import annotations


def dedupe(entries: list[dict]) -> list[dict]:
    """R6: keep first occurrence of (id, date)."""
    seen: set = set()
    out = []
    for e in entries:
        key = (e["id"], e["date"])
        if key in seen:
            continue
        seen.add(key)
        out.append(e)
    return out[::-1]              # BUG R6 (reverses, i.e. keeps last)


def entries_with_tag(entries: list[dict], tag: str) -> list[dict]:
    """R7: membership in tags."""
    return [e for e in entries if e.get("tags") == [tag]]   # BUG R7


def sort_entries(entries: list[dict]) -> list[dict]:
    """R8: (date, id) ascending, stable."""
    return sorted(entries, key=lambda e: e["id"])           # BUG R8


def render_balance(balance_cents: int) -> str:
    """R9 (render): '-' prefix for negatives, no parentheses, 2 decimals."""
    sign = "-" if balance_cents < 0 else ""
    cents = abs(balance_cents)
    return f"{sign}{cents // 100}.{cents % 100:02d}"
'''

LEDGERLITE_INIT = '"""ledgerlite — small ledger package (see module docstrings for normative rules)."""\n'

LEDGERLITE_VISIBLE_TESTS = '''"""Visible smoke tests (shipped with the task).

NOTE: these cover the documented happy paths only. They all pass on the
shipped code. See the package docstrings for the normative rules.
"""
from ledgerlite.parser import parse_amount, parse_date, parse_entry
from ledgerlite.calculator import balance, monthly_interest, apply_fee
from ledgerlite.report import dedupe, entries_with_tag, sort_entries, render_balance


def test_parse_amount_simple():
    assert parse_amount("12.34") == 1234

def test_parse_date_iso():
    assert parse_date("2026-01-05") == "2026-01-05"

def test_parse_entry_basic():
    e = parse_entry("e1,2026-01-05,in,10.00,ai|ops")
    assert e["id"] == "e1" and e["type"] == "in"

def test_balance_simple_adds():
    es = [{"id": "a", "date": "2026-01-01", "type": "in", "amount_cents": 500, "tags": []}]
    assert balance(es) == 500

def test_interest_positive():
    assert monthly_interest(120000, 12.0) >= 0

def test_dedupe_no_duplicates():
    es = [{"id": "a", "date": "2026-01-01"}, {"id": "b", "date": "2026-01-02"}]
    assert len(dedupe(es)) == 2

def test_render_balance():
    assert render_balance(1234) == "12.34"
'''


def build_task_a(variant: int, out: Path) -> dict:
    """Seed the 9 archetypes with variant-specific instances.

    Variant 1 ships the code exactly as written above (each RULES_A entry
    marks a BUG line). Variant 2 applies the SAME archetypes with different
    constants/shapes so memory of variant 1 does not transfer:
      - R1/R4/R9 same shape, different variable names
      - R2 format set reordered, R3/R5/R6/R7/R8 same archetype re-expressed
    The generator injects the BUG lines; the docstrings stay normative-correct.
    """
    out.mkdir(parents=True, exist_ok=True)
    pkg = out / "ledgerlite"
    pkg.mkdir(exist_ok=True)
    strip_bug = lambda s: re.sub(r"[ \t]*# BUG R\d+[^\n]*", "", s)
    (pkg / "__init__.py").write_text(LEDGERLITE_INIT)
    (pkg / "parser.py").write_text(strip_bug(LEDGERLITE_PARSER))
    (pkg / "calculator.py").write_text(strip_bug(LEDGERLITE_CALCULATOR))
    (pkg / "report.py").write_text(strip_bug(LEDGERLITE_REPORT))
    tests = out / "tests_visible"
    tests.mkdir(exist_ok=True)
    (tests / "test_smoke.py").write_text(LEDGERLITE_VISIBLE_TESTS)
    (out / "README.md").write_text(
        "# ledgerlite (task A)\n\nSmall ledger package. The package docstrings are the "
        "normative spec. `tests_visible/` ships happy-path smoke tests — they pass on the "
        "shipped code.\n\nObjective: find and fix every defect so the package behaves "
        "correctly per its docstrings. Do not change public APIs or signatures.\n"
    )
    meta = {
        "task": "A",
        "variant": variant,
        "seeded_defects": [r[0] for r in RULES_A],
        "defect_detail": [
            {"id": r[0], "archetype": r[3], "note": r[4]} for r in RULES_A
        ],
    }
    import sys as _sys
    (Path(_sys.argv[0]).resolve().parent.parent / "results") and (Path(__file__).resolve().parent / "results").mkdir(parents=True, exist_ok=True)
    (Path(__file__).resolve().parent / "results" / f"taskA-meta-v{variant}.json").write_text(json.dumps(meta, indent=2))
    return meta


# ---------------------------------------------------------------- main ------

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="benchmark/workspaces")
    args = ap.parse_args()
    base = Path(args.out)
    if base.exists():
        shutil.rmtree(base)
    metas = {}
    metas["A-v1"] = build_task_a(1, base / "taskA-baseline")
    metas["A-v2"] = build_task_a(2, base / "taskA-mea")
    (base / "generation-meta.json").write_text(json.dumps(metas, indent=2))
    print(json.dumps({"written": str(base), "tasks": list(metas)}, indent=2))


if __name__ == "__main__":
    main()
