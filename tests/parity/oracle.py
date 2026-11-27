#!/usr/bin/env python3
"""Differential-test oracle over the vendored LongHorizon-Harness subset.

zcode-horizon's TypeScript ports of the upstream audit-report parser and
workspace snapshot-diff are asserted byte-equal against this oracle in
tests/parity/ (goal-v3.md §13). Always run with ``python3 -I`` (isolated
mode) and pass fixture paths as arguments; never import this from untrusted
code.

Usage:
  python3 -I tests/parity/oracle.py parse    <fixture.json>
  python3 -I tests/parity/oracle.py diff     <fixture.json>
  python3 -I tests/parity/oracle.py snapshot <dir>

Output is canonical JSON (sorted keys, indent 1, non-ASCII kept raw) so the
TypeScript side can compare byte-for-byte.
"""

from __future__ import annotations

import json
import os
import sys
from dataclasses import asdict
from pathlib import Path

VENDOR_SRC = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "vendor", "lh-harness", "src")


def canonical(obj: object) -> str:
    return json.dumps(obj, sort_keys=True, ensure_ascii=False, indent=1)


def cmd_parse(fixture_path: str) -> None:
    with open(fixture_path, encoding="utf-8") as fh:
        fixture = json.load(fh)
    # types.DEFAULT_WORKSPACE_PATH is captured from cwd at import time, and
    # the parser uses it for artifact-path extraction. Match that exactly.
    os.chdir(fixture["workspace_path"])
    sys.path.insert(0, os.path.abspath(VENDOR_SRC))
    from lh_harness.auditor_agent import parse_audit_report  # noqa: E402
    from lh_harness.types import audit_report_to_dict  # noqa: E402

    report = parse_audit_report(fixture["raw"], fixture["round_index"], language=fixture.get("language", "en"))
    print(canonical(audit_report_to_dict(report)))


def _snapshot_from_json(data: dict) -> "object":
    from lh_harness.adapters.claude_permissions import WorkspaceSnapshot

    records = {key: tuple(value) for key, value in data.get("records", {}).items()}
    return WorkspaceSnapshot(records=records, errors=tuple(data.get("errors", [])))


def cmd_diff(fixture_path: str) -> None:
    with open(fixture_path, encoding="utf-8") as fh:
        fixture = json.load(fh)
    sys.path.insert(0, os.path.abspath(VENDOR_SRC))
    from lh_harness.adapters.claude_permissions import workspace_snapshot_diff  # noqa: E402

    before = _snapshot_from_json(fixture["before"])
    after = _snapshot_from_json(fixture["after"])
    print(canonical(workspace_snapshot_diff(before, after)))


def cmd_snapshot(dir_path: str) -> None:
    sys.path.insert(0, os.path.abspath(VENDOR_SRC))
    from lh_harness.adapters.claude_permissions import snapshot_workspace  # noqa: E402

    snap = snapshot_workspace(dir_path)

    def stable(record: tuple) -> list:
        """Environment-independent fields only: mtime_ns and mode are excluded
        (the parity contract covers path discovery, entry types, sizes, and
        content digests)."""
        kind = record[0]
        if kind == "file":
            return [kind, record[2], record[4]]
        if kind == "other":
            return [kind, record[2]]
        return [kind]

    out = {
        "paths": {key: stable(record) for key, record in sorted(snap.records.items())},
        "errors": list(snap.errors),
    }
    print(canonical(out))


def main() -> int:
    commands = {"parse": cmd_parse, "diff": cmd_diff, "snapshot": cmd_snapshot}
    if len(sys.argv) != 3 or sys.argv[1] not in commands:
        print(__doc__, file=sys.stderr)
        return 2
    commands[sys.argv[1]](sys.argv[2])
    return 0


if __name__ == "__main__":
    sys.exit(main())
