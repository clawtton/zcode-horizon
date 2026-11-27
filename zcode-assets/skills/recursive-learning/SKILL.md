---
name: recursive-learning
description: Maintain zcode-horizon's learning layer — playbooks, postmortems, transfer probes, similarity store, and dream compaction. Use when closing a subgoal, pruning a branch, or compacting a run's memory.
---

# Recursive Learning (goal-v3 §10)

## Artifacts

- `learn/playbooks/<domain>.md` — a tactic is **promoted after 3 SUPPORTED
  uses** and **demoted after 2 REFUTED** (goal §10).
- `learn/postmortems/<probe_id>.md` — written for every prune; dead ends keep
  `dead_reason` and the assumptions they depended on (goal §4.5). When an
  assumption's confidence changes, linked dead ends become eligible again.
- `learn/meta.md` — updated each checkpoint with what's working at the
  strategy level, including yield per PEC by probe class and hour bucket.

## Pre-flight recall

Every contract cites the matching playbook and postmortem notes, or states
that none matched. No exceptions — a round that cannot cite prior art repeats
it.

## Transfer probe

After each subgoal closes, one cheap `deferrable` probe tests whether its
lesson applies to an open subgoal. Result goes to `TRANSFER_NOTE`.

## Dream compaction (`src/learning/dreamer.ts`)

Compacts the event log, task state, and audit reports into
`memory/dream.md` — a bounded summary used for cold bootstrap. **Audit
reports are the only cross-round memory it may draw facts from; executor
trajectories are excluded** (goal §1.3, §10).
