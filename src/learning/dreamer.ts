// Dreamer — goal-v3 §10: compacts the event log, task state, and audit
// reports into `memory/dream.md`, a bounded summary used for cold bootstrap.
// Audit reports are the only cross-round memory it may draw facts from;
// executor trajectories are excluded (goal §1.3, §10).

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { TaskState } from "../mea/types.ts";
import { writeAtomic } from "../mea/types.ts";

const DREAM_MAX_CHARS = 8_000;

export interface DreamInput {
  runDir: string;
  runId: string;
  taskState: TaskState;
  maxChars?: number;
}

export interface DreamResult {
  file: string;
  chars: number;
  audit_reports_used: number;
  executor_trajectories_used: number; // always 0 — excluded by contract
}

export async function compactDream(input: DreamInput): Promise<DreamResult> {
  const { runDir, runId, taskState } = input;
  const maxChars = input.maxChars ?? DREAM_MAX_CHARS;

  // ONLY audit reports feed the dream (goal §10).
  const reportsDir = path.join(runDir, "state/reports");
  const auditFacts: string[] = [];
  let auditReportsUsed = 0;
  if (fs.existsSync(reportsDir)) {
    for (const entry of fs.readdirSync(reportsDir).sort()) {
      if (!entry.endsWith(".audit.json")) continue;
      try {
        const report = JSON.parse(await fsp.readFile(path.join(reportsDir, entry), "utf8")) as {
          probe_id?: string;
          status?: string;
          integrity_status?: string;
          contract_audit_status?: string;
          state_summary?: string;
        };
        auditReportsUsed += 1;
        auditFacts.push(
          `- ${report.probe_id ?? entry}: ${report.status ?? "?"}/${report.integrity_status ?? "?"}/${report.contract_audit_status ?? "?"} — ${(report.state_summary ?? "").slice(0, 200)}`,
        );
      } catch {
        /* skip unreadable report */
      }
    }
  }

  const completed = taskState.records.filter((r) => r.status === "completed").length;
  const lines = [
    `# Dream — run ${runId}`,
    "",
    `Cold-bootstrap summary (goal §12.4): reads this + AGENTS.md + handoff.json + task state + graphs.`,
    "",
    "## Where the run stands (from audited task state)",
    `- requirements completed: ${completed}/${taskState.records.filter((r) => r.kind === "requirement").length}`,
    `- blocked/untrusted: ${taskState.records.filter((r) => r.status === "blocked" || r.status === "untrusted").length}`,
    "",
    "## Audited facts (audit reports only — executor trajectories excluded)",
    ...(auditFacts.length > 0 ? auditFacts : ["- (no audit reports yet)"]),
    "",
    "## What worked at the strategy level",
    "- see learn/meta.md; yield per PEC by probe class and hour bucket (goal §10)",
  ];
  const dream = lines.join("\n");
  const file = path.join(runDir, "memory/dream.md");
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await writeAtomic(file, `${dream.slice(0, maxChars)}\n`);
  return { file, chars: Math.min(dream.length, maxChars), audit_reports_used: auditReportsUsed, executor_trajectories_used: 0 };
}

/** Cold bootstrap read: exactly what a fresh context gets (goal §12.4). */
export async function readDream(runDir: string): Promise<string> {
  try {
    return await fsp.readFile(path.join(runDir, "memory/dream.md"), "utf8");
  } catch {
    return "(no dream yet)";
  }
}
