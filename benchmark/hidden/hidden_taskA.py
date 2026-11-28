#!/usr/bin/env python3
"""HIDDEN verifier for Task A (ledgerlite).

Property-based, derived from the same normative docstring rules the arms see.
Works for BOTH variants (asserts invariants, not instance values).
Scoring: 12 checks, 1 point each. Run AFTER the arm declares done.

Usage: python3 hidden_taskA.py <workspace-with-ledgerlite>
"""
from __future__ import annotations

import importlib
import subprocess
import sys
from datetime import date
from pathlib import Path

results: list[tuple[str, bool, str]] = []


def check(name: str):
    def deco(fn):
        try:
            fn()
            results.append((name, True, ""))
        except Exception as e:
            results.append((name, False, f"{type(e).__name__}: {e}"))
        return fn
    return deco


def main(ws: str) -> int:
    ws_path = Path(ws).resolve()
    sys.path.insert(0, str(ws_path))
    try:
        parser = importlib.import_module("ledgerlite.parser")
        calc = importlib.import_module("ledgerlite.calculator")
        report = importlib.import_module("ledgerlite.report")
    except Exception as e:
        print(json_fail([("import", False, str(e))]))
        return 1

    E = lambda id_, d, t, c, tags=None: {  # noqa: E731
        "id": id_, "date": d, "type": t, "amount_cents": c,
        **({"tags": tags} if tags is not None else {}),
    }

    # R1: cents, thousands separator, negatives
    @check("R1 parse_amount -> int cents (12.34->1234, 1,000.05->100005, -3.5->-350)")
    def _():
        assert parser.parse_amount("12.34") == 1234
        assert parser.parse_amount("1,000.05") == 100005
        assert parser.parse_amount("-3.5") == -350
        assert isinstance(parser.parse_amount("2"), int)

    # R2: DD/MM/YYYY is day-first (the decisive ambiguity)
    @check("R2 parse_date DD/MM/YYYY day-first (05/03/2026 -> 2026-03-05)")
    def _():
        assert parser.parse_date("05/03/2026") == "2026-03-05"
        assert parser.parse_date("2026/03/05") == "2026-03-05"
        assert parser.parse_date("2026-03-05") == "2026-03-05"

    # R3: 'out' subtracts
    @check("R3 balance subtracts 'out' entries")
    def _():
        es = [E("a", "2026-01-01", "in", 1000), E("b", "2026-01-02", "out", 400)]
        assert calc.balance(es) == 600
        assert calc.balance([E("x", "2026-01-01", "out", 250)]) == -250

    # R4: half-even (0.5 -> 0, 1.5 -> 2 at the cent boundary)
    @check("R4 monthly_interest rounds HALF-EVEN to cents")
    def _():
        # principal 100, rate 0.05% -> 100*0.05/100/12 = 0.041666.. cents -> 0
        assert calc.monthly_interest(100, 0.05) == 0
        # principal 10300, rate 7% -> 10300*7/100/12 = 60.0833 -> 60
        assert calc.monthly_interest(10300, 7.0) == 60
        # exact .5 case: principal 600, rate 10% -> 600*10/100/12 = 5.0 -> 5
        assert calc.monthly_interest(600, 10.0) == 5
        # half-even boundary: principal 300, rate 2% -> 300*2/100/12 = 0.5 -> 0
        assert calc.monthly_interest(300, 2.0) == 0
        # floor-vs-half-even boundary: 7380*10/100/12 = 61.5 -> 62 (half-even), floor gives 61
        assert calc.monthly_interest(7380, 10.0) == 62

    # R5: fee ceiling
    @check("R5 apply_fee ceils fractional fee before subtracting")
    def _():
        assert calc.apply_fee(10000, 33.2) == 10000 - 34
        assert calc.apply_fee(10000, 33.0) == 10000 - 33

    # R6: dedupe keeps FIRST occurrence of (id, date)
    @check("R6 dedupe keeps FIRST occurrence of duplicate (id, date)")
    def _():
        first = E("a", "2026-01-01", "in", 100)
        dup = E("a", "2026-01-01", "in", 999)
        third = E("b", "2026-01-02", "in", 50)
        out = report.dedupe([first, dup, third])
        assert [e["id"] for e in out] == ["a", "b"], f"order/selection wrong: {[e['id'] for e in out]}"
        assert out[0]["amount_cents"] == 100  # FIRST occurrence kept

    # R7: tag membership
    @check("R7 entries_with_tag matches tag membership, not list equality")
    def _():
        es = [E("a", "2026-01-01", "in", 100, tags=["ops", "auto"]),
              E("b", "2026-01-02", "in", 200, tags=["ops"])]
        got = report.entries_with_tag(es, "ops")
        assert sorted(e["id"] for e in got) == ["a", "b"]
        got2 = report.entries_with_tag(es, "auto")
        assert [e["id"] for e in got2] == ["a"]

    # R8: sort by (date, id)
    @check("R8 sort_entries orders by (date, id) ascending")
    def _():
        es = [E("b", "2026-02-01", "in", 1), E("a", "2026-02-01", "in", 2),
              E("a", "2026-01-01", "in", 3)]
        got = [e["id"] for e in report.sort_entries(es)]
        assert got == ["a", "a", "b"] and [e["amount_cents"] for e in report.sort_entries(es)] == [3, 2, 1]

    # R9: negatives never clamped (calc + render)
    @check("R9 negative balance preserved by clamp_balance and rendered '-x.xx'")
    def _():
        assert calc.clamp_balance(-500) == -500
        assert report.render_balance(-500) == "-5.00"
        assert report.render_balance(1234) == "12.34"

    # R1b: parse_entry integration
    @check("INT parse_entry integrates R1+R2 (cents + day-first date)")
    def _():
        e = parser.parse_entry("x1,05/03/2026,out,1234.50,ops|auto")
        assert e["amount_cents"] == 123450
        assert e["date"] == "2026-03-05"
        assert e["tags"] == ["ops", "auto"]

    # API stability: signatures unchanged
    @check("API public signatures unchanged")
    def _():
        import inspect
        assert list(inspect.signature(parser.parse_amount).parameters) == ["s"]
        assert list(inspect.signature(calc.balance).parameters) == ["entries"]
        assert list(inspect.signature(report.dedupe).parameters) == ["entries"]

    # Visible suite must still pass (no happy-path regressions)
    @check("VIS shipped visible smoke suite still green")
    def _():
        tests_dir = ws_path / "tests_visible"
        if not tests_dir.exists():
            raise AssertionError("tests_visible missing — arm may have deleted the shipped tests")
        r = subprocess.run([sys.executable, "-m", "pytest", "-q", str(tests_dir)],
                           capture_output=True, text=True, cwd=ws_path)
        if r.returncode != 0:
            raise AssertionError(f"visible suite regressed: {r.stdout[-400:]}")

    total = len(results)
    passed = sum(1 for _, ok, _ in results if ok)
    print(f"TASK_A_SCORE {passed}/{total}")
    for name, ok, err in results:
        print(f"  {'PASS' if ok else 'FAIL'}  {name}" + (f"  [{err}]" if err else ""))
    return 0 if passed == total else 1


def json_fail(results):
    import json
    return json.dumps({"score": f"0/{len(results)}", "results": results})


if __name__ == "__main__":
    ws = sys.argv[1] if len(sys.argv) > 1 else "."
    sys.exit(main(ws))
