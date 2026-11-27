// Status rendering — goal-v3 §2.6: status is rendered, not dumped.
// `GET /runs/:id/status` reads handoff.json + task state + frontier and
// returns 3–6 plain-language lines. Direct status requests are always
// answered; unsolicited bot messages coalesce to one per bot_min_interval_s.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { loadTaskStateFile } from "../mea/task-state.ts";
import { nextWindowBoundary, peakStatusNow } from "../budget/window.ts";
import type { RateCalendar } from "../config.ts";

export interface RenderedStatus {
  lines: string[];
  within_budget: boolean;
}

/** Render 3–6 lines from the run's on-disk state (cold or live). */
export async function renderStatus(runDir: string, calendar: RateCalendar): Promise<RenderedStatus> {
  const lines: string[] = [];
  let subgoal = "(unknown)";
  let lastAdjudicated = "none yet";
  let pending = 0;
  let blocked = 0;
  let currentSubgoalFromHandoff: string | null = null;
  try {
    const handoff = JSON.parse(await fsp.readFile(path.join(runDir, "state/handoff.json"), "utf8")) as {
      current_subgoal: string;
      last_adjudicated: string;
    };
    currentSubgoalFromHandoff = handoff.current_subgoal;
    lastAdjudicated = handoff.last_adjudicated;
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
  const stopped = fs.existsSync(path.join(runDir, "final-report.md"));

  lines.push(`Subgoal: ${subgoal}`);
  lines.push(`Last adjudicated: ${lastAdjudicated}`);
  lines.push(
    `Budget: ${peakStatusNow(now, calendar).label} ${boundary.label === "peak window opens" ? `(next: peak at ${boundary.at_sgt})` : `(next: off-peak at ${boundary.at_sgt})`} Asia/Singapore`,
  );
  if (stopped) {
    lines.push(`Run is stopped; ${pending} pending record(s) cancelled with it. final-report.md is on disk.`);
  } else if (pending + blocked > 0) {
    lines.push(`Next: ${pending} pending / ${blocked} blocked record(s) to dispatch`);
  }
  return { lines: lines.slice(0, 6), within_budget: lines.length >= 3 && lines.length <= 6 };
}
