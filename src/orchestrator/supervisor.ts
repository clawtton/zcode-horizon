// Supervisor — goal-v3 §12: systemd-backed supervision glue. On boot, resume
// every run that was live, newest checkpoint first, with no human action;
// `--resume <run_id>` resumes one, `--resume` alone resumes all live runs.

import fs from "node:fs";
import path from "node:path";
import { Lifecycle } from "./lifecycle.ts";
import { CheckpointStore } from "./checkpoint.ts";
import { safeRunDir } from "./run-boundary.ts";

export interface ResumePlan {
  runs: { run_id: string; checkpoint_epoch: number; written_at: string }[];
  mode: "all" | "single";
}

/** Discover live runs and order them newest checkpoint first (goal §12.1). */
export function planResume(root: string, singleRunId?: string): ResumePlan {
  const runsRoot = path.join(root, "runs");
  const candidates: { run_id: string; checkpoint_epoch: number; written_at: string }[] = [];
  if (singleRunId !== undefined) {
    const dir = safeRunDir(runsRoot, singleRunId);
    if (dir) {
      const checkpoint = readCheckpoint(dir);
      if (checkpoint) candidates.push({ run_id: singleRunId, ...checkpoint });
    }
  } else {
    for (const entry of fs.existsSync(runsRoot) ? fs.readdirSync(runsRoot, { withFileTypes: true }) : []) {
      if (!entry.isDirectory()) continue;
      const dir = safeRunDir(runsRoot, entry.name);
      if (!dir) continue;
      const lifecycle = new Lifecycle(root);
      void lifecycle;
      const checkpoint = readCheckpoint(dir);
      if (checkpoint) candidates.push({ run_id: entry.name, ...checkpoint });
    }
  }
  candidates.sort((a, b) => b.written_at.localeCompare(a.written_at));
  return { runs: candidates, mode: singleRunId !== undefined ? "single" : "all" };
}

function readCheckpoint(runDir: string): { checkpoint_epoch: number; written_at: string } | null {
  const file = path.join(runDir, "state/checkpoints/latest.json");
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { epoch: number; written_at: string };
    return { checkpoint_epoch: parsed.epoch, written_at: parsed.written_at };
  } catch {
    return null;
  }
}
