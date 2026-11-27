// Task state — goal-v3 §4.1: the explicit record the paper calls S_i (§2.2).
// Records are requirement | artifact | fact with status completed | pending |
// blocked | untrusted and evidence_refs[] pointing at audit reports.
//
// ONLY the manager writes it, and only from audit findings: a record becomes
// `completed` only with a clean audit that cites it. Executor reports never
// change it directly. Stalls become blocked/pending records so the next fresh
// executor targets the gap instead of replaying the failure (paper §3.4).

import fsp from "node:fs/promises";
import {
  RecordKindSchema,
  RecordStatusSchema,
  type AuditReport,
  type Contract,
  type TaskState,
  type TaskStateRecord,
  writeAtomic,
} from "./types.ts";

export class TaskStateStore {
  private state: TaskState | null = null;
  private counter = 0;

  constructor(
    private readonly file: string,
    private readonly runId: string,
  ) {}

  async load(): Promise<TaskState> {
    if (this.state) return this.state;
    try {
      this.state = JSON.parse(await fsp.readFile(this.file, "utf8")) as TaskState;
    } catch {
      this.state = { run_id: this.runId, updated_at: new Date().toISOString(), records: [] };
    }
    this.counter = this.state.records.length;
    return this.state;
  }

  async save(): Promise<void> {
    if (!this.state) return;
    this.state.updated_at = new Date().toISOString();
    await writeAtomic(this.file, JSON.stringify(this.state, null, 2) + "\n");
  }

  /** Initial task state (goal §2.3): one `requirement` per acceptance
   * constraint, all `pending`. */
  async initFromContract(contract: Contract): Promise<TaskStateRecord[]> {
    await this.load();
    const created: TaskStateRecord[] = [];
    for (const constraint of contract.acceptance) {
      created.push(await this.addRecord("requirement", `Acceptance: ${constraint.required_condition}`, {
        status: "pending",
        acceptance_id: constraint.id,
        notes: `source preserved verbatim: ${constraint.source}`,
      }));
    }
    return created;
  }

  async addRecord(
    kind: TaskStateRecord["kind"],
    title: string,
    opts: {
      status?: TaskStateRecord["status"];
      evidence_refs?: string[];
      acceptance_id?: string;
      notes?: string;
    } = {},
  ): Promise<TaskStateRecord> {
    const state = await this.load();
    this.counter += 1;
    const now = new Date().toISOString();
    const record: TaskStateRecord = {
      id: `${kind.slice(0, 1)}${String(this.counter).padStart(3, "0")}`,
      kind: RecordKindSchema.parse(kind),
      title,
      status: RecordStatusSchema.parse(opts.status ?? "pending"),
      evidence_refs: opts.evidence_refs ?? [],
      acceptance_id: opts.acceptance_id,
      created_at: now,
      updated_at: now,
      notes: opts.notes,
    };
    state.records.push(record);
    await this.save();
    return record;
  }

  get records(): TaskStateRecord[] {
    return this.state?.records ?? [];
  }

  getRecord(id: string): TaskStateRecord | undefined {
    return this.state?.records.find((r) => r.id === id);
  }

  /** Manager-only update from an adjudicated audit. A record becomes
   * `completed` only when the audit is clean and cites it (goal §4.1).
   * Refutations and gaps mark the target `pending`/`blocked` so the next
   * fresh executor targets the gap. Human amendments contradicting a `fact`
   * mark it `untrusted` (goal §2.5). */
  async applyAudit(
    audit: Pick<AuditReport, "status" | "integrity_status" | "contract_audit_status">,
    opts: {
      evidenceRef: string;
      completeIds?: string[];
      blockIds?: string[];
      factNotes?: string;
    },
  ): Promise<{ completed: string[]; blocked: string[] }> {
    await this.load();
    const clean = audit.integrity_status === "clean";
    const completed: string[] = [];
    const blocked: string[] = [];
    for (const id of opts.completeIds ?? []) {
      // Acceptance ids (A1, S1…) map to their requirement records.
      const record = this.getRecord(id) ?? this.records.find((r) => r.acceptance_id === id);
      if (!record) continue;
      if (clean && audit.status === "complete") {
        record.status = "completed";
        record.evidence_refs = [...new Set([...record.evidence_refs, opts.evidenceRef])];
        completed.push(id);
      } else {
        record.status = audit.status === "blocked" ? "blocked" : "pending";
        record.evidence_refs = [...new Set([...record.evidence_refs, opts.evidenceRef])];
        blocked.push(id);
      }
      record.updated_at = new Date().toISOString();
    }
    for (const id of opts.blockIds ?? []) {
      const record = this.getRecord(id);
      if (!record) continue;
      record.status = "blocked";
      record.evidence_refs = [...new Set([...record.evidence_refs, opts.evidenceRef])];
      record.updated_at = new Date().toISOString();
      blocked.push(id);
    }
    if (opts.factNotes) {
      await this.addRecord("fact", opts.factNotes, {
        status: clean ? "pending" : "untrusted",
        evidence_refs: [opts.evidenceRef],
      });
    }
    await this.save();
    return { completed, blocked };
  }

  /** Human amendments are durable constraints: mark every `fact` they
   * contradict `untrusted` so stale evidence cannot re-confirm an outdated
   * state (goal §2.5, upstream App. B.2.2). */
  async markFactsUntrusted(match: (title: string) => boolean, reason: string): Promise<string[]> {
    await this.load();
    const changed: string[] = [];
    for (const record of this.records) {
      if (record.kind === "fact" && record.status !== "untrusted" && match(record.title)) {
        record.status = "untrusted";
        record.notes = `${record.notes ?? ""} | untrusted: ${reason}`.trim();
        record.updated_at = new Date().toISOString();
        changed.push(record.id);
      }
    }
    await this.save();
    return changed;
  }

  /** done_definition evaluation (goal §2.3): all | any | n_of:<n>. */
  doneDefinitionMet(contract: Contract): boolean {
    const requirements = this.records.filter((r) => r.kind === "requirement");
    const done = requirements.filter((r) => r.status === "completed").length;
    switch (contract.done_definition) {
      case "all":
        return requirements.length > 0 && done === requirements.length;
      case "any":
        return done > 0;
      default: {
        const n = Number(contract.done_definition.split(":")[1]);
        return done >= n;
      }
    }
  }

  async persist(): Promise<void> {
    await this.save();
  }
}

export async function initTaskStateFile(runDir: string, runId: string): Promise<string> {
  const file = `${runDir}/state/task-state.json`;
  const initial: TaskState = { run_id: runId, updated_at: new Date().toISOString(), records: [] };
  await writeAtomic(file, JSON.stringify(initial, null, 2) + "\n");
  return file;
}

export async function loadTaskStateFile(file: string): Promise<TaskState> {
  return JSON.parse(await fsp.readFile(file, "utf8")) as TaskState;
}
