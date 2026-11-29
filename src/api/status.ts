// Status rendering — goal-v3 §2.6: status is rendered, not dumped.
// `GET /runs/:id/status` reads handoff.json + task state + frontier and
// returns 3–6 plain-language lines. Direct status requests are always
// answered; unsolicited bot messages coalesce to one per bot_min_interval_s.

import fsp from "node:fs/promises";
import path from "node:path";
import { loadTaskStateFile } from "../mea/task-state.ts";
import { nextWindowBoundary, peakStatusNow } from "../budget/window.ts";
import type { RateCalendar } from "../config.ts";

export interface RenderedStatus {
  lines: string[];
  within_budget: boolean;
}

/** How a run ended, as its final report records it. */
export interface RunEnd {
  reason: string;
  by: string | null;
  /** The contract's blocking acceptance items; null for a run that ended before the handoff carried the count. */
  requiredAcceptance: number | null;
}

/** How the run ended: from the handoff, or — for a run that stopped before the
 * handoff carried it — from the final report's own Reason line. Null while the
 * run is live. `handoff` is the already-read state/handoff.json, if any. */
export async function readRunEnd(runDir: string, handoff?: unknown): Promise<RunEnd | null> {
  let h = handoff as { end_reason?: string | null; end_by?: string | null; required_acceptance?: number | null } | null | undefined;
  if (h === undefined) {
    try {
      h = JSON.parse(await fsp.readFile(path.join(runDir, "state/handoff.json"), "utf8"));
    } catch {
      h = null;
    }
  }
  if (h?.end_reason) return { reason: h.end_reason, by: h.end_by ?? null, requiredAcceptance: h.required_acceptance ?? null };
  try {
    const report = await fsp.readFile(path.join(runDir, "final-report.md"), "utf8");
    const m = /^- Reason: (.+) \(by ([^()\n]+)\)$/m.exec(report);
    return m ? { reason: m[1]!, by: m[2]!, requiredAcceptance: null } : null;
  } catch {
    return null;
  }
}

/** The status line of a stopped run: why it ended, in plain words. One wording
 * for a run still in memory and one read back from disk after a restart. */
export function stoppedStatusLine(end: RunEnd, cancelledPending = 0): string {
  if (end.reason.startsWith("objective met")) {
    const items = end.requiredAcceptance === null ? "every required acceptance item is" : `all ${end.requiredAcceptance} required acceptance item(s) are`;
    return `Objective met — ${items} completed by a clean audit. The run is stopped; its report is final-report.md.`;
  }
  if (end.reason === "explicit stop") {
    return `Run is stopped at your request. ${cancelledPending} pending record(s) cancelled with it; the report is final-report.md.`;
  }
  return `Run is stopped${end.by ? ` by the ${end.by}` : ""} — ${end.reason}. Its report is final-report.md.`;
}

/** Render 3–6 lines from the run's on-disk state (cold or live). */
export async function renderStatus(runDir: string, calendar: RateCalendar): Promise<RenderedStatus> {
  const lines: string[] = [];
  let subgoal = "(unknown)";
  let lastAdjudicated = "none yet";
  let pending = 0;
  let blocked = 0;
  let handoff: unknown = null;
  let currentSubgoalFromHandoff: string | null = null;
  try {
    handoff = JSON.parse(await fsp.readFile(path.join(runDir, "state/handoff.json"), "utf8"));
    currentSubgoalFromHandoff = (handoff as { current_subgoal: string }).current_subgoal;
    lastAdjudicated = (handoff as { last_adjudicated: string }).last_adjudicated;
  } catch {
    /* no handoff yet */
  }
  try {
    const taskState = await loadTaskStateFile(path.join(runDir, "state/task-state.json"));
    pending = taskState.records.filter((r) => r.status === "pending").length;
    blocked = taskState.records.filter((r) => r.status === "blocked").length;
    if (!currentSubgoalFromHandoff && taskState.records.length > 0) {
      const firstRequirement = taskState.records.find((r) => r.kind === "requirement");
      subgoal = firstRequirement?.title ?? "(unknown)";
    } else if (currentSubgoalFromHandoff) {
      subgoal = currentSubgoalFromHandoff;
    }
  } catch {
    /* no task state yet */
  }
  const now = new Date();
  const boundary = nextWindowBoundary(now, calendar);

  lines.push(`Subgoal: ${subgoal}`);
  lines.push(`Last adjudicated: ${lastAdjudicated}`);
  lines.push(
    `Budget: ${peakStatusNow(now, calendar).label} ${boundary.label === "peak window opens" ? `(next: peak at ${boundary.at_sgt})` : `(next: off-peak at ${boundary.at_sgt})`} Asia/Singapore`,
  );
  const end = await readRunEnd(runDir, handoff);
  if (end) {
    lines.push(stoppedStatusLine(end, pending));
  } else if (pending + blocked > 0) {
    lines.push(`Next: ${pending} pending / ${blocked} blocked record(s) to dispatch`);
  }
  return { lines: lines.slice(0, 6), within_budget: lines.length >= 3 && lines.length <= 6 };
}
