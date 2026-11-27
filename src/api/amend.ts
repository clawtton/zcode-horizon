// Amend — goal-v3 §2.5: human amendments apply immediately, are written to
// `amendments/<id>.json`, and stack on the immutable intake. A human answer
// is a durable constraint: it marks every `fact` record it contradicts
// `untrusted` so stale evidence cannot re-confirm an outdated state (paper
// App. B.2.2). Harness-proposed amendments auto-ratify (§2.5, see
// src/mea/amendments.ts); a human message can veto at any time.

import path from "node:path";
import { writeAtomic } from "../mea/types.ts";
import type { TaskStateStore } from "../mea/task-state.ts";
import type { ControlBus } from "../orchestrator/control-bus.ts";
import type { EventLog } from "../orchestrator/event-log.ts";

export interface AppliedAmendment {
  amendmentId: string;
  untrusted_facts: string[];
}

/** Apply a human amendment: durable constraint, immediate effect, receipt on
 * the control bus. */
export async function applyHumanAmendment(opts: {
  runDir: string;
  control: ControlBus;
  events: EventLog;
  taskState: TaskStateStore;
  sender: string;
  amendmentText: string;
  /** Match predicate: which recorded facts this amendment contradicts. */
  contradicts: (factTitle: string) => boolean;
}): Promise<AppliedAmendment> {
  const command = await opts.control.push("amend", opts.sender, { amendment: opts.amendmentText });
  const amendmentId = `am-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  await writeAtomic(
    path.join(opts.runDir, `amendments/${amendmentId}.json`),
    JSON.stringify({ id: amendmentId, sender: opts.sender, text: opts.amendmentText, applied_at: new Date().toISOString(), human: true }, null, 2) + "\n",
  );
  const untrusted = await opts.taskState.markFactsUntrusted(opts.contradicts, `contradicted by amendment ${amendmentId}`);
  await opts.events.append("CONTROL_COMMAND", { command: "amend", revision: command.revision, by: opts.sender });
  // A human message can veto a pending harness amendment at any time (§2.5) —
  // only when one is named.
  const vetoed = /am-h-[a-z0-9-]+/.exec(opts.amendmentText)?.[0];
  if (vetoed) {
    await opts.events.append("AMENDMENT_VETOED", { amendment_id: vetoed, by: opts.sender });
  }
  await opts.events.append("STATE_UPDATED", { records_updated: untrusted, reason: "amendment untrusted-marking" });
  await opts.events.append("CONTROL_RECEIPT", { command: "amend", revision: command.revision, status: "applied" });
  return { amendmentId, untrusted_facts: untrusted };
}

