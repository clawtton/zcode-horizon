# Vendored upstream: LongHorizon-Harness (subset)

- URL: https://github.com/AMAP-ML/LongHorizon-Harness
- Pinned commit: `634030370a9d41ac1c1c6ea7c07bc96ca1d24462`
- Commit date: 2026-11-11 (v0.1.8 line)
- License: MIT — see `LICENSE` ("Copyright (c) 2026 LongHorizon-Harness contributors")
- Status: every file below is copied **unmodified** (verified byte-identical
  against the pin at vendoring time).
- Purpose: differential-test oracle for `tests/parity/` and porting reference
  for the TypeScript harness (see goal-v3.md §13, reuse plan).

## File list

- `src/lh_harness/__init__.py`
- `src/lh_harness/types.py`
- `src/lh_harness/prompt_texts.py`
- `src/lh_harness/role_prompts.py`
- `src/lh_harness/auditor_agent.py`
- `src/lh_harness/agent_logs.py` (import dependency of `auditor_agent.py`)
- `src/lh_harness/provider_errors.py`
- `src/lh_harness/runtime_signals.py`
- `src/lh_harness/adapters/base.py`
- `src/lh_harness/adapters/claude_permissions.py`
- `src/lh_harness/supervisor/control_bus.py`
- `src/lh_harness/supervisor/lifecycle.py`
- `src/lh_harness/utils/process_group.py`
- `src/lh_harness/utils/run_boundary.py`
- `src/lh_harness/dashboard/rules.py`

## Deliberately not vendored

`webapi/`, `frontend/`, `dashboard/gate.py`, `mcp_server/`, `plugins/`,
`cli.py`, other adapters, and `eval/` are out of scope for zcode-horizon
(goal-v3.md §13); `eval/` additionally carries separate MIT and Apache-2.0
licenses.

## Bumping the pin

Bumping the pin is a deliberate commit that re-copies the subset, re-verifies
byte-identity, and reruns `tests/parity/` (goal-v3.md §13).
