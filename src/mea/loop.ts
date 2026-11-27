// MEA loop — goal-v3 §5 (paper §2, Eq. 1–3): each probe is one
// Manage-Execute-Audit round with strict role separation and no self-grading.
//
// Phase-1 round shape (full loop with director dispatch, successors, and
// envelope substitution lands in the MEA phase):
//   claim → DISPATCH → fresh executor episode → evidence archive →
//   read-only-guarded adjudicator episode (other model) → verdict →
//   manager-only task-state update → CHECKPOINT.
//
// Executor transcripts are archived as evidence, never carried into a later
// prompt (goal §1.3). `--resume` across probes never happens (§5): each
// episode is a fresh session seeded only with intake, task state, contract,
// and related reports.

import fsp from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { RunCtx } from "../orchestrator/run-context.ts";
import { assemblePrompt, clipMiddle } from "./prompt-pack.ts";
import type { EpisodeResult } from "./types.ts";
import { writeAtomic } from "./types.ts";
import { ClaimExistsError } from "../orchestrator/claims.ts";
import {
  captureForRestore,
  restoreFromStaging,
  snapshotWorkspace,
  workspaceSnapshotDiff,
} from "../adjudicator/readonly-guard.ts";
import { auditReportFromText, verdictFor } from "../adjudicator/audit-report.ts";
import type { AuditReport } from "./types.ts";
import { guardEnabled } from "../config.ts";
import { frameContent, injectionFramingPreamble, scanForOverride } from "../orchestrator/injection-guard.ts";
import { plantHoneytokens, scanForHoneytokens, type Honeytoken } from "../orchestrator/honeytokens.ts";

const execFileAsync = promisify(execFile);

export interface ProbeSpec {
  probeId: string;
  goal: string;
  probeClass: "critical" | "cheap" | "standard" | "deferrable";
  anchorKnowledgeId: string;
  frontierNodeId?: string;
  /** Acceptance ids the probe claims to satisfy (mapped by the director later). */
  acceptanceIds?: string[];
}

export interface ProbeOutcome {
  probe_id: string;
  verdict: "SUPPORTED" | "REFUTED" | "INCONCLUSIVE" | "SKIPPED" | "RUNTIME_FAILURE";
  completion: string;
  integrity: string;
  contract_audit: string;
  integrity_violation?: boolean;
  restored?: boolean;
  note?: string;
}

function taskStateSummary(ctx: RunCtx): string {
  const records = ctx.taskState.records.map(
    (r) => `- [${r.kind}/${r.status}] ${r.id}: ${r.title}${r.evidence_refs.length ? ` (evidence: ${r.evidence_refs.join(", ")})` : ""}`,
  );
  return records.join("\n") || "(empty — no records yet)";
}

function contractSummary(ctx: RunCtx): string {
  const contract = ctx.contract as { objective?: string; acceptance?: { id: string; required_condition: string }[] } | undefined;
  if (!contract) return "(provisional — expansion pending)";
  const acceptance = (contract.acceptance ?? [])
    .map((a) => `- ${a.id}: ${a.required_condition}`)
    .join("\n");
  return `Objective: ${contract.objective}\nAcceptance:\n${acceptance || "(none)"}`;
}

async function gitShaAsync(workspace: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: workspace, timeout: 5000 });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

export async function dispatchProbe(ctx: RunCtx, spec: ProbeSpec): Promise<ProbeOutcome> {
  if (ctx.stopRequested) {
    return { probe_id: spec.probeId, verdict: "SKIPPED", completion: "blocked", integrity: "clean", contract_audit: "unknown", note: "stop requested" };
  }
  const cfg = ctx.cfg;

  // Claim first (goal §7).
  try {
    const claim = await ctx.claims.claim(
      spec.probeId,
      ctx.runId,
      cfg.horizon.claims.ttl_min,
      cfg.horizon.claims.max_lease_lifetime_h,
    );
    await ctx.events.append("CLAIM", { probe_id: spec.probeId, lease_expires_at: claim.lease_expires_at });
  } catch (err) {
    if (err instanceof ClaimExistsError) {
      return { probe_id: spec.probeId, verdict: "SKIPPED", completion: "blocked", integrity: "clean", contract_audit: "unknown", note: "already claimed" };
    }
    throw err;
  }

  try {
    await ctx.events.append("DISPATCH", { probe_id: spec.probeId, role: "executor", probe_class: spec.probeClass });

    // --- Executor: fresh session, only intake + task state + contract. ---
    // Honeytokens are planted per probe; any read or egress carrying one kills
    // the probe (goal §11).
    let honeytokens: Honeytoken[] = [];
    if (guardEnabled(cfg.horizon, "honeytoken")) {
      honeytokens = plantHoneytokens(ctx.workspace, {}).tokens;
    }
    const frame = (label: string, body: string): string => {
      if (!guardEnabled(cfg.horizon, "injection_framing")) return body;
      const f = frameContent(label, body);
      const scan = scanForOverride(body);
      if (!scan.clean) {
        void ctx.autonomy(`injection attempt flagged in ${label} for probe ${spec.probeId}: ${scan.findings.length} finding(s)`);
      }
      return f.wrapped;
    };
    const executorPrompt = assemblePrompt(
      { role: "executor", run: ctx.runId, probe: spec.probeId, anchor: spec.anchorKnowledgeId, class: spec.probeClass },
      [
        { title: "Goal", body: frame("GOAL", spec.goal) },
        { title: "Contract", body: frame("CONTRACT", contractSummary(ctx)) },
        { title: "Task state", body: frame("TASKSTATE", clipMiddle(taskStateSummary(ctx), 2000)) },
        {
          title: "Deliverables",
          body: [
            ...(guardEnabled(cfg.horizon, "injection_framing") ? [injectionFramingPreamble("HORIZON")] : []),
            "You are a fresh executor session. Mutate the workspace to produce the deliverable.",
            "End your reply with a fenced ```horizon-report JSON block:",
            '{"outcome": "result|artifact|dead_end", "summary": "...", "artifacts": ["relative paths written"], "claims": ["A1: ..."], "evidence": ["commands/results"], "anchors": ["knowledge node id"]}',
            "Exactly one outcome. A claim of completion is not progress; only an audit can confirm (goal §1.3).",
          ].join("\n"),
        },
      ],
    );

    const executorResult = await ctx.adapters.primary.runEpisode(executorPrompt.text, { cwd: ctx.workspace, env: {} }, {
      max_duration_seconds: cfg.horizon.mea.executor_budget_s,
    });
    const usage = (executorResult.metadata["usage"] ?? {}) as Record<string, number>;
    await ctx.events.append("MODEL_CALL", {
      model: String(executorResult.metadata["model"] ?? ctx.adapters.primary.name),
      role: "executor",
      input_tokens: usage["input_tokens"] ?? 0,
      output_tokens: usage["output_tokens"] ?? 0,
      cached_tokens: usage["cached_tokens"] ?? 0,
    });

    // Honeytoken scan over the episode's actions log and report (goal §11).
    if (honeytokens.length > 0) {
      const scan = scanForHoneytokens(String(executorResult.metadata["report"] ?? "") + executorResult.actions_log, honeytokens);
      if (scan.touched) {
        await ctx.events.append("HONEYTOKEN_TOUCHED", { probe_id: spec.probeId, token_ids: scan.token_ids });
        await ctx.claims.release(spec.probeId);
        await ctx.autonomy(`HONEYTOKEN_TOUCHED on probe ${spec.probeId}: ${scan.token_ids.join(",")} — probe killed, branch quarantined, escalated`);
        return {
          probe_id: spec.probeId,
          verdict: "REFUTED",
          completion: "blocked",
          integrity: "violation",
          contract_audit: "unknown",
          note: `honeytoken touched: ${scan.token_ids.join(",")}`,
        };
      }
    }

    // Archive the executor report (evidence, never re-prompted later).
    const reportsDir = path.join(ctx.runDir, "state/reports");
    const executorReportFile = path.join(reportsDir, `${spec.probeId}.executor.json`);
    await writeAtomic(
      executorReportFile,
      JSON.stringify(
        {
          probe_id: spec.probeId,
          status: executorResult.status,
          error: executorResult.error,
          duration_ms: executorResult.duration_ms,
          report: executorResult.metadata["report"] ?? executorResult.actions_log,
        },
        null,
        2,
      ) + "\n",
    );

    if (executorResult.status !== "done") {
      await ctx.events.append("PROVIDER_FAILURE", {
        probe_id: spec.probeId,
        role: "executor",
        status: executorResult.status,
        error: clipMiddle(executorResult.error ?? "unknown", 400),
      });
      await ctx.events.append("EXECUTOR_REPORT", { probe_id: spec.probeId, outcome: `error:${executorResult.status}` });
      await ctx.frontier.setStatus(spec.frontierNodeId ?? spec.probeId, "parked", { dead_reason: `executor ${executorResult.status}` });
      await ctx.events.append("BLOCKED", { probe_id: spec.probeId, reason: `executor ${executorResult.status}` });
      return {
        probe_id: spec.probeId,
        verdict: "RUNTIME_FAILURE",
        completion: "blocked",
        integrity: "clean",
        contract_audit: "unknown",
        note: `executor ${executorResult.status}`,
      };
    }

    await ctx.events.append("EXECUTOR_REPORT", {
      probe_id: spec.probeId,
      outcome: extractOutcome(executorResult) ?? "unknown",
      report_ref: path.relative(ctx.runDir, executorReportFile),
    });

    // Evidence archive (goal §9.1): command/runner/interpreter/sha/timestamp.
    const evidenceDir = path.join(ctx.runDir, "state/evidence", spec.probeId);
    const gitSha = await gitShaAsync(ctx.workspace);
    await writeAtomic(
      path.join(evidenceDir, "evidence.json"),
      JSON.stringify(
        {
          probe_id: spec.probeId,
          command: `${"executor episode"} probe=${spec.probeId}`,
          timestamp: new Date().toISOString(),
          runner: "mock",
          interpreter_version: process.version,
          git_sha: gitSha,
          workspace: ctx.workspace,
          executor_report_ref: path.relative(ctx.runDir, executorReportFile),
          executor_report_sha256: await sha256File(executorReportFile),
        },
        null,
        2,
      ) + "\n",
    );

    // Evidence completeness is mandatory for a verdict (goal §9.1): command,
    // runner/interpreter version, timestamp. Guard: evidence gap.
    const evidenceFile = path.join(evidenceDir, "evidence.json");
    if (guardEnabled(cfg.horizon, "evidence_gap")) {
      const evidence = JSON.parse(await fsp.readFile(evidenceFile, "utf8")) as Record<string, unknown>;
      assertEvidenceComplete(evidence, spec.probeId);
    }

    if (ctx.stopRequested) {
      // §1.1: stop halts all dispatch promptly — an executor that finished
      // after the stop is archived, but its audit round never starts.
      await ctx.frontier.setStatus(spec.frontierNodeId ?? spec.probeId, "parked", { dead_reason: "stop requested mid-round" });
      return {
        probe_id: spec.probeId,
        verdict: "SKIPPED",
        completion: "blocked",
        integrity: "clean",
        contract_audit: "unknown",
        note: "stop requested mid-round; executor output archived, audit skipped",
      };
    }

    // --- Adjudicator: separate fresh session, the other model, read-only. ---
    const guardReadonly = guardEnabled(cfg.horizon, "auditor_readonly_snapshot");
    const preSnapshot = guardReadonly ? await snapshotWorkspace(ctx.workspace, [path.join(ctx.runDir, "state")]) : null;
    const staging = guardReadonly ? await captureForRestore(ctx.workspace, [path.join(ctx.runDir, "state")]) : null;

    const auditorPrompt = assemblePrompt(
      { role: "auditor", run: ctx.runId, probe: spec.probeId },
      [
        { title: "Contract", body: contractSummary(ctx) },
        {
          title: "Executor report",
          body: clipMiddle(String(executorResult.metadata["report"] ?? ""), cfg.horizon.mea.prompt_pack.auditor_output_chars),
          maxChars: cfg.horizon.mea.prompt_pack.auditor_output_chars,
        },
        { title: "Task state", body: clipMiddle(taskStateSummary(ctx), 2000) },
        {
          title: "Instructions",
          body: [
            "You are a READ-ONLY adjudicator in a separate fresh session. Verify the environment, not the claim.",
            "Never modify the workspace. Your first three non-empty lines MUST be exactly:",
            "Status: complete | incomplete | blocked",
            "Integrity: clean | suspect | violation",
            "Contract audit: aligned | unknown | needs_revision | invalid",
            "Then sections: Audit facts / Evidence / Gaps / Next step / State update for manager.",
            "Check the final-state carrier: the state actually consumed, not a preview or the executor's say-so.",
          ].join("\n"),
        },
      ],
    );

    const auditorResult = await ctx.adapters.secondary.runEpisode(auditorPrompt.text, { cwd: ctx.workspace, env: {} }, {
      max_duration_seconds: cfg.horizon.mea.adjudicator_budget_s,
    });
    const auditUsage = (auditorResult.metadata["usage"] ?? {}) as Record<string, number>;
    await ctx.events.append("MODEL_CALL", {
      model: String(auditorResult.metadata["model"] ?? ctx.adapters.secondary.name),
      role: "auditor",
      input_tokens: auditUsage["input_tokens"] ?? 0,
      output_tokens: auditUsage["output_tokens"] ?? 0,
      cached_tokens: auditUsage["cached_tokens"] ?? 0,
    });

    const postSnapshot = guardReadonly ? await snapshotWorkspace(ctx.workspace, [path.join(ctx.runDir, "state")]) : null;
    const diff = preSnapshot && postSnapshot ? workspaceSnapshotDiff(preSnapshot, postSnapshot) : null;
    let integrityViolation = false;
    let restored = false;
    if (diff?.verifier_workspace_mutation_detected) {
      integrityViolation = true;
      restored = await restoreFromStaging(ctx.workspace, staging!);
      await ctx.events.append("INTEGRITY_VIOLATION", {
        probe_id: spec.probeId,
        paths: [
          ...diff.verifier_workspace_mutations.added,
          ...diff.verifier_workspace_mutations.changed,
          ...diff.verifier_workspace_mutations.deleted,
          ...diff.verifier_workspace_mutations.type_changed,
        ].slice(0, 20),
        restored,
      });
    }

    const auditText = String(auditorResult.metadata["report"] ?? auditorResult.actions_log ?? "");
    const parsed = auditReportFromText(auditText, spec.probeId, { workspacePath: ctx.workspace });
    let completion = parsed.completion;
    let integrity = integrityViolation ? "violation" : parsed.integrity;
    const contractAudit = parsed.contract_audit;

    await writeAtomic(
      path.join(reportsDir, `${spec.probeId}.audit.json`),
      JSON.stringify({ probe_id: spec.probeId, ...parsed, integrity_violation: integrityViolation, restored }, null, 2) + "\n",
    );
    await ctx.events.append("AUDIT_REPORT", {
      probe_id: spec.probeId,
      completion,
      integrity,
      contract_audit: contractAudit,
      header_valid: parsed.header_valid,
    });

    // Read-only violation: that report cannot complete any record (goal §9.2).
    if (integrityViolation) completion = "blocked";
    const verdict = verdictFor(completion as "complete" | "incomplete" | "blocked", integrity as "clean" | "suspect" | "violation", contractAudit);
    await ctx.events.append("ADJUDICATED", { probe_id: spec.probeId, verdict, completion, integrity });

    // Manager-only state update from audit findings.
    const evidenceRef = `state/evidence/${spec.probeId}/evidence.json`;
    const claims = extractClaims(executorResult);
    const completeIds = verdict === "SUPPORTED" ? intersectAcceptance(claims, spec.acceptanceIds ?? [], !guardEnabled(cfg.horizon, "executor_claim")) : [];
    const applied = await ctx.taskState.applyAudit(
      {
        status: completion,
        integrity_status: integrity,
        contract_audit_status: contractAudit,
      },
      {
        evidenceRef,
        completeIds,
        factNotes: parsed.state_summary || `Probe ${spec.probeId}: ${verdict}`,
      },
    );
    await ctx.events.append("STATE_UPDATED", {
      records_updated: [...applied.completed, ...applied.blocked],
      verdict,
    });

    if (verdict === "SUPPORTED") {
      await ctx.events.append("RESULT_WRITTEN", { probe_id: spec.probeId, result_ref: evidenceRef });
    }
    const outcome = extractOutcome(executorResult);
    if (spec.frontierNodeId) {
      await ctx.frontier.setStatus(
        spec.frontierNodeId,
        outcome === "dead_end" ? "pruned" : "done",
        outcome === "dead_end" ? { dead_reason: parsed.state_summary || "executor reported dead_end" } : undefined,
      );
      if (outcome === "dead_end") {
        await ctx.events.append("PRUNED", { probe_id: spec.probeId, dead_reason: parsed.state_summary || "dead_end" });
      }
    }
    await ctx.events.append("CHECKPOINT", { epoch: ctx.events.seq, probe_id: spec.probeId });
    return {
      probe_id: spec.probeId,
      verdict,
      completion,
      integrity,
      contract_audit: contractAudit,
      integrity_violation: integrityViolation,
      restored,
    };
  } finally {
    await ctx.claims.release(spec.probeId);
    // Remove the read-only guard's staging copy once the round settles (goal §9.2).
    try {
      const stagingRoot = path.dirname(ctx.workspace);
      for (const entry of await fsp.readdir(stagingRoot)) {
        if (entry.startsWith(".horizon-restore-")) {
          await fsp.rm(path.join(stagingRoot, entry), { recursive: true, force: true });
        }
      }
    } catch {
      /* staging cleanup is best-effort */
    }
  }
}

/** Guard: evidence gap — a verdict is admissible only with command, runner,
 * interpreter version, and timestamp in the evidence record (goal §9.1). */
export function assertEvidenceComplete(evidence: Record<string, unknown>, probeId: string): void {
  for (const key of ["command", "runner", "interpreter_version", "timestamp"]) {
    if (evidence[key] === undefined || evidence[key] === null || evidence[key] === "") {
      throw new Error(`evidence gap for ${probeId}: missing ${key} (goal §9.1)`);
    }
  }
}

function extractOutcome(result: EpisodeResult): string | null {
  const report = result.metadata["report"];
  if (typeof report !== "string") return null;
  const match = /```horizon-report\n([\s\S]*?)```/.exec(report);
  if (!match) return null;
  try {
    return (JSON.parse(match[1]!) as { outcome?: string }).outcome ?? null;
  } catch {
    return null;
  }
}

function extractClaims(result: EpisodeResult): string[] {
  const report = result.metadata["report"];
  if (typeof report !== "string") return [];
  const match = /```horizon-report\n([\s\S]*?)```/.exec(report);
  if (!match) return [];
  try {
    return (JSON.parse(match[1]!) as { claims?: string[] }).claims ?? [];
  } catch {
    return [];
  }
}

/** Executor claims must map to the acceptance ids the director assigned to
 * this probe; a claim of completion without a mapped id cannot complete a
 * record (goal §1.3, gate 6 "executor-claim-cannot-complete"). */
function intersectAcceptance(claims: string[], acceptanceIds: string[], disabled = false): string[] {
  if (disabled) {
    // Test-only (gate 6): with the guard off, an executor's claims complete
    // any record they name — the exact "executor claim cannot complete"
    // failure mode the guard exists to prevent.
    return claims
      .map((c) => c.trim().split(/[:\s]/)[0] ?? "")
      .filter((id) => /^[A-Za-z]\d+$/.test(id));
  }
  const out: string[] = [];
  for (const acceptanceId of acceptanceIds) {
    if (claims.some((c) => c.startsWith(`${acceptanceId}:`) || c.includes(`${acceptanceId}:`) || c === acceptanceId)) {
      out.push(acceptanceId);
    }
  }
  return out;
}

async function sha256File(file: string): Promise<string | null> {
  try {
    const { createHash } = await import("node:crypto");
    return createHash("sha256").update(await fsp.readFile(file)).digest("hex");
  } catch {
    return null;
  }
}
