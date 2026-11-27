// Replication — goal-v3 §9.1/§14: independent replication is mandatory when
// quality bars are unmet; the escalation emits REPLICATION_REQUIRED and the
// director dispatches a replication probe (deferrable class, goal §6.8).

import type { EventLog } from "../orchestrator/event-log.ts";
import type { ProbeSpec } from "../mea/loop.ts";

export interface ReplicationDecision {
  required: boolean;
  reason: string;
}

/** Quality bars unmet (or an unverified result used in the chain) ⇒ an
 * independent replication is required before the result may carry weight. */
export function replicationRequired(input: {
  qualityBarsMet: boolean;
  usedUnverifiedResult: boolean;
}): ReplicationDecision {
  if (!input.qualityBarsMet) {
    return { required: true, reason: "quality bars unmet — independent replication required (goal §9.1)" };
  }
  if (input.usedUnverifiedResult) {
    return { required: true, reason: "an unverified result was used in the chain — replicate it (goal §6.4 rung 1)" };
  }
  return { required: false, reason: "quality bars met and no unverified dependencies" };
}

/** Escalate: emit REPLICATION_REQUIRED and hand the director a fresh probe
 * spec for the replication run. */
export async function escalateReplication(
  events: EventLog,
  original: ProbeSpec,
  reason: string,
): Promise<ProbeSpec> {
  await events.append("REPLICATION_REQUIRED", {
    probe_id: original.probeId,
    reason,
    replication_probe_id: `${original.probeId}-replica`,
  });
  return {
    ...original,
    probeId: `${original.probeId}-replica`,
    goal: `Independent replication of ${original.probeId}: ${original.goal}`,
    probeClass: "deferrable",
    acceptanceIds: [],
  };
}
