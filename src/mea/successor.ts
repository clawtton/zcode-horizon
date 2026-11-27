// Successor derivation — goal-v3 §3.2. When done_definition is met and caps
// allow, the harness derives the next objective from the original intent plus
// what it learned, writes successors/<n>.md with its own contract, and
// continues. successor_policy: derive | await | none; max_successor_depth caps
// the chain.

import type { Contract, TaskState } from "../mea/types.ts";
import { writeAtomic } from "../mea/types.ts";

export interface SuccessorPlan {
  depth: number;
  file: string;
  objective: string;
  contract: Contract;
  rationale: string;
}

/** Derive the next objective from the original intent plus what the run
 * learned (goal §3.2). Learning facts come from task state only — executor
 * trajectories are never carried forward (goal §1.3). */
export async function deriveSuccessor(
  runDir: string,
  runId: string,
  contract: Contract,
  taskState: TaskState,
  depth: number,
  maxDepth: number,
): Promise<SuccessorPlan | null> {
  if (depth >= maxDepth) return null;
  const completed = taskState.records.filter((r) => r.status === "completed").map((r) => r.title);
  const facts = taskState.records.filter((r) => r.kind === "fact").map((r) => r.title);
  const rationale = [
    `Parent objective: ${contract.objective}`,
    `Completed (audited): ${completed.join("; ") || "(none)"}`,
    `Learned: ${facts.join("; ") || "(no recorded facts)"}`,
  ].join("\n- ");
  const objective = `Follow-on from "${contract.objective}": consolidate and extend the audited results (${facts.length} recorded facts) to the next natural sub-goal.`;
  const successorContract: Contract = {
    ...contract,
    objective,
    acceptance: [
      {
        id: "S1",
        source: objective,
        required_condition: "The follow-on sub-goal is satisfied as written.",
        verification_method: "adjudicated audit with clean integrity",
        blocking: true,
      },
    ],
  };
  const file = `${runDir}/successors/${depth + 1}.md`;
  const body = [
    `# Successor objective ${depth + 1} (run ${runId})`,
    "",
    objective,
    "",
    "## Rationale (from audited task state)",
    `- ${rationale}`,
    "",
    "## Contract",
    "```json",
    JSON.stringify(successorContract, null, 2),
    "```",
    "",
  ].join("\n");
  await writeAtomic(file, body);
  return { depth: depth + 1, file, objective, contract: successorContract, rationale };
}
