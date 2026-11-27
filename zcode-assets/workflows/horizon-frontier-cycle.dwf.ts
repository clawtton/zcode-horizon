// horizon-frontier-cycle.dwf.ts — dynamic workflow for one frontier cycle
// (goal-v3 §5, §14 zcode-assets). Fanned out over the run's eligible frontier
// nodes: each subagent plays one MEA role on one probe, with strict role
// separation and no self-grading. The orchestrator (RunService) remains the
// single writer of task state; this workflow only gathers role outputs.
//
// Usage (inside a ZCode session in a run workspace):
//   npx tsx zcode-assets/workflows/horizon-frontier-cycle.dwf.ts <run_id>
//
// The workflow:
//   1. reads the run's frontier + task state from disk,
//   2. fans out one executor subagent per eligible probe,
//   3. fans out one adjudicator subagent per executor output (the OTHER model
//      where the plan allows; goal §5),
//   4. returns the collected reports for the harness loop to adjudicate and
//      write back.

import fs from "node:fs";
import path from "node:path";

interface FrontierNode {
  id: string;
  kind: string;
  title: string;
  status: string;
  probe_class?: string;
  anchor?: { knowledge_node_id: string };
}

interface FrontierGraph {
  run_id: string;
  nodes: FrontierNode[];
  edges: { src: string; dst: string; kind: string }[];
}

interface TaskState {
  records: { id: string; kind: string; title: string; status: string; acceptance_id?: string }[];
}

function main(): number {
  const runId = process.argv[2];
  if (!runId) {
    console.error("usage: tsx horizon-frontier-cycle.dwf.ts <run_id>");
    return 2;
  }
  const runDir = path.join(process.env["HORIZON_ROOT"] ?? process.cwd(), "runs", runId);
  const frontier = JSON.parse(fs.readFileSync(path.join(runDir, "state/graph/frontier.json"), "utf8")) as FrontierGraph;
  const taskState = JSON.parse(fs.readFileSync(path.join(runDir, "state/task-state.json"), "utf8")) as TaskState;

  const statusById = new Map(frontier.nodes.map((n) => [n.id, n.status]));
  const eligible = frontier.nodes.filter(
    (n) =>
      n.kind === "probe" &&
      n.status === "open" &&
      (n.depends_on?.every((dep) => statusById.get(dep) === "done") ?? true),
  );

  const pending = taskState.records.filter((r) => r.status === "pending");
  const cyclePlan = {
    run_id: runId,
    cycle_at: new Date().toISOString(),
    probes: eligible.map((node) => ({
      probe_id: node.id,
      probe_class: node.probe_class ?? "standard",
      anchor: node.anchor?.knowledge_node_id ?? null,
      goal: node.title,
      // Executor subagent: fresh session, yolo, contract + related reports only.
      executor_prompt_header: `HORIZON-ROLE role=executor run=${runId} probe=${node.id}`,
      // Adjudicator subagent: fresh session, plan mode, the other model.
      adjudicator_prompt_header: `HORIZON-ROLE role=auditor run=${runId} probe=${node.id}`,
      acceptance_ids: pending.map((r) => r.acceptance_id).filter(Boolean),
    })),
    fanout: Math.min(eligible.length, 4),
  };

  console.log(JSON.stringify(cyclePlan, null, 2));
  return 0;
}

// The CreateWorkflow tool executes this script inside a ZCode session; the
// harness never calls the coding endpoint directly (goal §11) — model calls
// here are made BY ZCode itself.
if (import.meta.url === `file://${process.argv[1] ?? ""}`) {
  process.exit(main());
}
export { main };
