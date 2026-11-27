// MEA types — task state (goal-v3 §4.1) and contracts (goal-v3 §2.3), as zod
// schemas. Schema shape follows upstream `types.py` (AuditReport, ManagedRound,
// EpisodeBudget) where noted.

import { z } from "zod";

// ---------------------------------------------------------------------------
// Contract (goal §2.3)
// ---------------------------------------------------------------------------

export const DoneDefinitionSchema = z.union([
  z.literal("all"),
  z.literal("any"),
  z.object({ n_of: z.number().int().min(1) }).transform((v) => `n_of:${v.n_of}` as const),
  z.string().regex(/^n_of:\d+$/),
]);
export type DoneDefinition = z.infer<typeof DoneDefinitionSchema>;

export const AcceptanceConstraintSchema = z.object({
  id: z.string(),
  /** Restrictive wording from the message, preserved verbatim, never relaxed. */
  source: z.string(),
  required_condition: z.string(),
  verification_method: z.string(),
  blocking: z.boolean(),
});
export type AcceptanceConstraint = z.infer<typeof AcceptanceConstraintSchema>;

export const AbandonCriteriaSchema = z.object({
  abandon_zero_yield_cycles: z.number().int().min(1),
  abandon_spend_fraction: z.number().min(0).max(1),
  signals_unreachable: z.boolean().default(false),
});

export const SuccessorPolicySchema = z.enum(["derive", "await", "none"]);

export const ContractSchema = z.object({
  objective: z.string(),
  success_signals: z.array(z.string()).min(1),
  quality_bars: z.array(z.string()).default([]),
  non_goals: z.array(z.string()).default([]),
  artifacts_expected: z.array(z.string()).default([]),
  done_definition: DoneDefinitionSchema,
  abandon_criteria: AbandonCriteriaSchema,
  successor_policy: SuccessorPolicySchema,
  budget_cap_pec: z.number().nullable(),
  acceptance: z.array(AcceptanceConstraintSchema).default([]),
});
export type Contract = z.infer<typeof ContractSchema>;

// ---------------------------------------------------------------------------
// Task state (goal §4.1) — the explicit record the paper calls S_i
// ---------------------------------------------------------------------------

export const RecordKindSchema = z.enum(["requirement", "artifact", "fact"]);
export type RecordKind = z.infer<typeof RecordKindSchema>;

export const RecordStatusSchema = z.enum(["completed", "pending", "blocked", "untrusted"]);
export type RecordStatus = z.infer<typeof RecordStatusSchema>;

export interface TaskStateRecord {
  id: string;
  kind: RecordKind;
  title: string;
  status: RecordStatus;
  /** Point at audit reports (goal §1.3: progress is a pointer to a
   * reproducible artifact or an adjudicated verdict). */
  evidence_refs: string[];
  acceptance_id?: string;
  created_at: string;
  updated_at: string;
  notes?: string;
}

export interface TaskState {
  run_id: string;
  updated_at: string;
  records: TaskStateRecord[];
}

// ---------------------------------------------------------------------------
// Graphs (goal §4.2–4.4)
// ---------------------------------------------------------------------------

export const KnowledgeNodeKindSchema = z.enum([
  "source",
  "artifact",
  "dataset",
  "experiment",
  "measurement",
  "prior_art",
  "claim",
]);
export type KnowledgeNodeKind = z.infer<typeof KnowledgeNodeKindSchema>;

export const KnowledgeEdgeKindSchema = z.enum([
  "derived_from",
  "supports",
  "contradicts",
  "supersedes",
  "replicates",
]);
export type KnowledgeEdgeKind = z.infer<typeof KnowledgeEdgeKindSchema>;

export const FrontierNodeKindSchema = z.enum([
  "subgoal",
  "hypothesis",
  "approach",
  "probe",
  "result",
  "dead_end",
]);
export type FrontierNodeKind = z.infer<typeof FrontierNodeKindSchema>;

export const FrontierEdgeKindSchema = z.enum([
  "decomposes",
  "spawns",
  "tests",
  "yields",
  "prunes",
]);
export type FrontierEdgeKind = z.infer<typeof FrontierEdgeKindSchema>;

export interface KnowledgeNode {
  id: string;
  kind: KnowledgeNodeKind;
  title: string;
  content_hash?: string;
  created_at: string;
  meta?: Record<string, unknown>;
}

export interface KnowledgeGraph {
  run_id: string;
  nodes: KnowledgeNode[];
  edges: { src: string; dst: string; kind: z.infer<typeof KnowledgeEdgeKindSchema> }[];
}

export interface FrontierNode {
  id: string;
  kind: FrontierNodeKind;
  title: string;
  status: "open" | "dispatched" | "done" | "pruned" | "parked";
  probe_class?: "critical" | "cheap" | "standard" | "deferrable";
  depends_on: string[];
  anchor?: { knowledge_node_id: string };
  dead_reason?: string;
  created_at: string;
  meta?: Record<string, unknown>;
}

export interface FrontierGraph {
  run_id: string;
  nodes: FrontierNode[];
  edges: { src: string; dst: string; kind: z.infer<typeof FrontierEdgeKindSchema> }[];
}

export interface Anchor {
  frontier_node_id: string;
  knowledge_node_id: string;
}

// ---------------------------------------------------------------------------
// Audit reports — ported from upstream `types.py` AuditReport (goal §9.3)
// ---------------------------------------------------------------------------

export type AuditCompletion = "complete" | "incomplete" | "blocked";
export type AuditIntegrity = "clean" | "suspect" | "violation";
export type AuditContractStatus = "aligned" | "unknown" | "needs_revision" | "invalid";

export interface AuditReport {
  round_id: string;
  status: AuditCompletion;
  report_text: string;
  state_summary: string;
  completed: Record<string, string>[];
  missing: Record<string, unknown>[];
  blockers: Record<string, string>[];
  action_guidance: string;
  raw_commands: Record<string, string>[];
  integrity_status: AuditIntegrity;
  contract_audit_status: AuditContractStatus;
  integrity_findings: Record<string, unknown>[];
  artifact_actions: Record<string, unknown>[];
}

// ---------------------------------------------------------------------------
// Episodes — ported from upstream `types.py` EpisodeBudget/EpisodeResult
// ---------------------------------------------------------------------------

export interface EpisodeBudget {
  max_duration_seconds: number;
}

export interface EpisodeResult {
  status: "done" | "timeout" | "error" | "cancelled";
  actions_log: string;
  error?: string | null;
  duration_ms: number;
  metadata: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Verdicts (goal §9.4)
// ---------------------------------------------------------------------------

export type Verdict = "SUPPORTED" | "REFUTED" | "INCONCLUSIVE" | "UNREPRODUCIBLE";

// ---------------------------------------------------------------------------
// Atomic file writes (goal §1.6: write temp + fsync + rename)
// ---------------------------------------------------------------------------

/** Atomic write: temp file in the same directory, fsync, rename over target. */
export async function writeAtomic(file: string, contents: string): Promise<void> {
  const fsp = await import("node:fs/promises");
  const dir = file.slice(0, file.lastIndexOf("/")) || ".";
  await fsp.mkdir(dir, { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const handle = await fsp.open(tmp, "w");
  try {
    await handle.writeFile(contents, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fsp.rename(tmp, file);
}
