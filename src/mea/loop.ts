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
import { captureWorkspaceEvidence } from "../adjudicator/evidence-packet.ts";
import { frameContent, injectionFramingPreamble, scanForOverride } from "../orchestrator/injection-guard.ts";
import { plantHoneytokens, scanForHoneytokens, type Honeytoken } from "../orchestrator/honeytokens.ts";
import { classifyProviderFailure, routingFor } from "../models/failure-classify.ts";
import { appendLedgerEntry } from "../budget/ledger-file.ts";
import type { BudgetGovernor } from "../budget/governor.ts";
import type { EventLog } from "../orchestrator/event-log.ts";
import { isPremiumAdapter } from "../models/adapter.ts";

const execFileAsync = promisify(execFile);

export interface ProbeSpec {
  probeId: string;
  goal: string;
  probeClass: "critical" | "cheap" | "standard" | "deferrable";
  anchorKnowledgeId: string;
  frontierNodeId?: string;
  /** Acceptance ids the director assigned to this probe; only a clean audit of
   * an executor claim on one of these can complete it (goal §1.3). */
  acceptanceIds?: string[];
  /** The intake's exploration probes: inspect, change nothing. */
  readOnly?: boolean;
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

/** The `dead_reason` a probe carries while parked for its budget — the marker
 * the run uses to find and revive them when the allowance returns. */
export const PARKED_FOR_BUDGET = "budget exhausted";

export async function dispatchProbe(ctx: RunCtx, spec: ProbeSpec): Promise<ProbeOutcome> {
  if (ctx.isStopped()) {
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

  let staging: string | null = null;
  try {
    // Budget gate (goal §6.3): an EXHAUSTED governor halts dispatch; the probe
    // parks rather than failing — quota is never a probe failure (§8).
    if (ctx.governor) {
      const snapshot = ctx.governor.snapshot(new Date(), null);
      if (snapshot.state === "EXHAUSTED") {
        await ctx.events.append("BUDGET_EXHAUSTED", {
          probe_id: spec.probeId,
          pec_spent: Math.round(snapshot.pec_spent * 100) / 100,
          pec_cap: snapshot.pec_cap,
          quota_resets_at: snapshot.quota_resets_at ?? null,
        });
        ctx.onBudgetPark?.(snapshot.quota_resets_at ?? null);
        await ctx.frontier.setStatus(spec.frontierNodeId ?? spec.probeId, "parked", { dead_reason: PARKED_FOR_BUDGET });
        return {
          probe_id: spec.probeId,
          verdict: "SKIPPED",
          completion: "blocked",
          integrity: "clean",
          contract_audit: "unknown",
          note: "budget exhausted; dispatch halted (goal §6.3)",
        };
      }
    }
    await ctx.events.append("DISPATCH", { probe_id: spec.probeId, role: "executor", probe_class: spec.probeClass });

    // --- Executor: fresh session, only intake + task state + contract. ---
    // Honeytokens are planted per probe; any read or egress carrying one kills
    // the probe (goal §11).
    let honeytokens: Honeytoken[] = [];
    if (guardEnabled(cfg.horizon, "honeytoken") && cfg.horizon.sandbox.honeytokens === "on") {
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
        ...(spec.acceptanceIds && spec.acceptanceIds.length > 0
          ? [
              {
                title: "Assigned acceptance items",
                body: frame(
                  "HORIZON",
                  [
                    `This subtask is assigned acceptance item(s): ${spec.acceptanceIds.join(", ")}.`,
                    "For each one you satisfy, add a claim to your horizon-report named exactly like the item: \"A1: <what proves it>\".",
                    "Only an independent clean audit of a claim completes the item; a claim by itself is not progress.",
                  ].join("\n"),
                ),
              },
            ]
          : []),
        {
          title: "Deliverables",
          body: [
            ...(guardEnabled(cfg.horizon, "injection_framing") ? [injectionFramingPreamble("HORIZON")] : []),
            spec.readOnly
              ? "You are a fresh executor session in a READ-ONLY exploration round: inspect the workspace and report what you find. Create, modify or delete nothing — the work itself is scheduled later by the director. Report outcome \"result\"."
              : "You are a fresh executor session. Mutate the workspace to produce the deliverable.",
            "END your reply with a structured report. On its own line write three backticks followed immediately by the word horizon-report; then the JSON on the next lines; then three backticks on a line of their own. The first line must be exactly ```horizon-report (the word belongs on the backtick line, not on the line after it). The JSON:",
            '{"outcome": "result|artifact|dead_end", "summary": "...", "artifacts": ["relative paths written"], "claims": ["A1: ..."], "evidence": ["commands/results"], "anchors": ["knowledge node id"]}',
            "Exactly one outcome. A claim of completion is not progress; only an audit can confirm (goal §1.3).",
            "When an acceptance item says tests must pass, the adjudicator cannot run them: leave the result in the workspace as a file the supervisor captures — run the tests once with JUnit output (for pytest: python -m pytest --junitxml=verification.xml, at the workspace root) and leave that file in place. Put the command you ran and its exit status in \"evidence\".",
          ].join("\n"),
        },
      ],
    );

    const executorResult = await ctx.adapters.primary.runEpisode(executorPrompt.text, { cwd: ctx.workspace, env: {} }, {
      max_duration_seconds: cfg.horizon.mea.executor_budget_s,
    });
    await recordModelCall(ctx, spec, "executor", executorResult, ctx.adapters.primary.name);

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
      // Classify per goal §8: quota ⇒ governor EXHAUSTED, never a probe failure;
      // authentication ⇒ escalate; rate-limit/network ⇒ the caller may retry.
      const failure = classifyProviderFailure({
        status: executorResult.status,
        error: executorResult.error,
        actions_log: executorResult.actions_log,
        exit_code: typeof executorResult.metadata["exit_code"] === "number" ? (executorResult.metadata["exit_code"] as number) : undefined,
      });
      const routing = failure ? routingFor(failure) : null;
      if (failure && routing === "exhausted" && ctx.governor) {
        ctx.governor.markQuotaFailure(failure.reset_at);
        await ctx.events.append("BUDGET_EXHAUSTED", {
          probe_id: spec.probeId,
          kind: failure.kind,
          message: failure.message,
          reset_at: failure.reset_at ?? null,
        });
      } else if (failure && routing === "escalate") {
        await ctx.autonomy(`ESCALATE provider authentication failure on probe ${spec.probeId}: ${failure.message}`);
      }
      await ctx.events.append("PROVIDER_FAILURE", {
        probe_id: spec.probeId,
        role: "executor",
        status: executorResult.status,
        error: clipMiddle(executorResult.error ?? "unknown", 400),
        ...(failure ? { kind: failure.kind, routing } : {}),
      });
      await ctx.events.append("EXECUTOR_REPORT", { probe_id: spec.probeId, outcome: `error:${executorResult.status}` });
      if (failure && routing === "exhausted" && ctx.governor) {
        // Quota is never a probe failure (§8): the probe that discovered the
        // ceiling parks exactly like the ones the gate stops, with the marker the
        // run uses to revive them when the allowance returns.
        ctx.onBudgetPark?.(failure.reset_at ?? null);
        await ctx.frontier.setStatus(spec.frontierNodeId ?? spec.probeId, "parked", { dead_reason: `${PARKED_FOR_BUDGET}: plan quota` });
        await ctx.events.append("BLOCKED", { probe_id: spec.probeId, reason: "plan quota exhausted; parked until the provider's reset" });
        return {
          probe_id: spec.probeId,
          verdict: "SKIPPED",
          completion: "blocked",
          integrity: "clean",
          contract_audit: "unknown",
          note: "budget exhausted; dispatch halted (goal §6.3)",
        };
      }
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
          runner: ctx.adapters.primary.name,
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

    if (ctx.isStopped()) {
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
    staging = guardReadonly ? await captureForRestore(ctx.workspace, [path.join(ctx.runDir, "state")]) : null;

    // What an adjudicator that cannot open the workspace verifies against
    // (docs/two-lane-design.md): a read-only capture of what the executor
    // changed, taken by the supervisor. An adjudicator with tools still
    // inspects the workspace itself; for it the capture is a starting point.
    const evidence = await captureWorkspaceEvidence({
      workspace: ctx.workspace,
      maxChars: cfg.horizon.mea.prompt_pack.auditor_evidence_chars,
    }).catch((err: unknown) => ({
      text: `(The workspace could not be captured: ${err instanceof Error ? err.message : String(err)})`,
      files: 0,
      chars: 0,
      truncated: false,
      source: "none" as const,
    }));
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
          title: "Workspace evidence",
          body: [
            evidence.text,
            evidence.truncated ? "\n[… the capture was cut to fit its budget; what is missing is not evidence of absence]" : "",
          ]
            .filter(Boolean)
            .join("\n"),
          maxChars: cfg.horizon.mea.prompt_pack.auditor_evidence_chars + 2000,
        },
        {
          title: "Instructions",
          body: [
            "You are a READ-ONLY adjudicator in a separate fresh session. Verify the environment, not the claim.",
            "'Workspace evidence' is a read-only capture the supervisor took after the executor finished. If you have tools, inspect the workspace yourself and treat it as a starting point. If you have no tools, verify the report against that capture and say so under Audit facts.",
            "In the capture, a JUnit XML file (for example verification.xml) is written by the test runner itself when the executor ran the tests: its testsuite, testcase and failure counts are evidence of that run. The executor chose the command and could fabricate the file, so weigh it against the code and the report, and say what you relied on.",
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

    // Premium auditor lane (docs/two-lane-design.md): a tool-less reviewer on any
    // provider — logged, but never priced with GLM rates.
    const auditorAdapter = ctx.adapters.auditor ?? ctx.adapters.secondary;
    let auditorResult = await auditorAdapter.runEpisode(auditorPrompt.text, { cwd: ctx.workspace, env: {} }, {
      max_duration_seconds: cfg.horizon.mea.adjudicator_budget_s,
    });
    await recordModelCall(ctx, spec, "auditor", auditorResult, auditorAdapter.name, !isPremiumAdapter(auditorAdapter));
    // The documented fallback: a premium auditor that could not answer (key, quota,
    // network, timeout) is replaced by the GLM adjudicator for this probe. The audit
    // still happens, and the event says the assurance level dropped.
    let auditorDegraded = false;
    const fallbackAuditor = ctx.adapters.secondary;
    if (isPremiumAdapter(auditorAdapter) && auditorResult.status !== "done" && fallbackAuditor && fallbackAuditor !== auditorAdapter) {
      await ctx.autonomy(
        `premium auditor unavailable on probe ${spec.probeId} (${auditorResult.status}: ${clipMiddle(auditorResult.error ?? "no report", 200)}); ` +
          `auditing on ${fallbackAuditor.name}`,
      );
      auditorResult = await fallbackAuditor.runEpisode(auditorPrompt.text, { cwd: ctx.workspace, env: {} }, {
        max_duration_seconds: cfg.horizon.mea.adjudicator_budget_s,
      });
      await recordModelCall(ctx, spec, "auditor", auditorResult, fallbackAuditor.name, true);
      auditorDegraded = true;
    }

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
      auditor: (auditorDegraded ? fallbackAuditor : auditorAdapter)!.name,
      degraded: auditorDegraded,
      // What the adjudicator had to verify against beyond the report itself.
      evidence: { files: evidence.files, chars: evidence.chars, truncated: evidence.truncated, source: evidence.source },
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
    // Remove THIS round's read-only guard staging copy (goal §9.2) — never a
    // sibling round's directory.
    if (staging) {
      await fsp.rm(staging, { recursive: true, force: true }).catch(() => undefined);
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

/** The executor's structured report, wherever in its reply it is. Live GLM
 * sessions laid the block out three ways — ```horizon-report, a bare fence with
 * "horizon-report" on the next line, and a ```json fence — and the first parser
 * accepted only the first, so good work (a finished package, "5 passed") could
 * never be confirmed. Any fenced block whose body is JSON with an `outcome`
 * counts; a `horizon-report` label line inside the fence is tolerated. */
export function extractHorizonReport(
  result: EpisodeResult,
): { outcome?: unknown; claims?: unknown; artifacts?: unknown; evidence?: unknown; anchors?: unknown; summary?: unknown } | null {
  const report = result.metadata["report"];
  if (typeof report !== "string") return null;
  const blocks = [...report.matchAll(/```([A-Za-z0-9_-]*)[ \t]*\r?\n([\s\S]*?)```/g)].map((m) => ({ tag: m[1]!.toLowerCase(), body: m[2]! }));
  // A properly tagged block wins over any other JSON block in the reply.
  const candidates = [...blocks].sort((a, b) => Number(b.tag === "horizon-report") - Number(a.tag === "horizon-report"));
  for (const { tag, body } of candidates) {
    // The label written inside the fence instead of on it.
    const text = tag === "" && /^horizon-report[ \t]*\r?\n/.test(body) ? body.replace(/^horizon-report[ \t]*\r?\n/, "") : body;
    try {
      const parsed = JSON.parse(text.trim()) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && typeof parsed["outcome"] === "string") return parsed;
    } catch {
      /* not the report block */
    }
  }
  return null;
}

function extractOutcome(result: EpisodeResult): string | null {
  const outcome = extractHorizonReport(result)?.outcome;
  return typeof outcome === "string" ? outcome : null;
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

/** MODEL_CALL audit event, plus — when the live governor is wired — a ledger
 * entry (goal §6.1/§6.2). Usage is whatever the episode reported; the ledger is
 * the only place spend is accounted, and it is persisted for the next start. */
async function recordModelCall(
  ctx: RunCtx,
  spec: ProbeSpec,
  role: "executor" | "auditor",
  result: EpisodeResult,
  fallbackModel: string,
  priced = true,
): Promise<void> {
  await accountModelCall({
    events: ctx.events,
    runId: ctx.runId,
    governor: ctx.governor,
    ledgerFile: ctx.ledgerFile,
    probeId: spec.probeId,
    role,
    result,
    fallbackModel,
    probeClass: spec.probeClass,
    priced,
  });
}

/** Account one model call (goal §6.1): MODEL_CALL always; BUDGET_LEDGER + the
 * persisted ledger entry only on the GLM lane (a governor is present and the
 * call is priced). Used for probe rounds and for the intake expansion. */
export async function accountModelCall(args: {
  events: EventLog;
  runId: string;
  governor: BudgetGovernor | null | undefined;
  ledgerFile: string | null | undefined;
  probeId: string;
  role: "planner" | "executor" | "auditor";
  result: EpisodeResult;
  fallbackModel: string;
  probeClass?: string;
  /** false ⇒ premium lane: logged in its own tokens, never converted to PEC. */
  priced: boolean;
}): Promise<void> {
  const usage = (args.result.metadata["usage"] ?? {}) as Record<string, number>;
  const model = String(args.result.metadata["model"] ?? args.fallbackModel);
  const inputTokens = Number(usage["input_tokens"] ?? 0);
  const outputTokens = Number(usage["output_tokens"] ?? 0);
  const cachedTokens = Number(usage["cached_tokens"] ?? 0);
  const reasoningLevel = typeof args.result.metadata["reasoning_level"] === "string" ? (args.result.metadata["reasoning_level"] as string) : null;
  const governor = args.governor;
  // Mock run on the GLM lane: nothing was spent, so there is nothing to account.
  if (!governor && args.priced) return;
  await args.events.append("MODEL_CALL", {
    model,
    role: args.role,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cached_tokens: cachedTokens,
    lane: args.priced ? "glm" : "premium",
    // Effort drives output-token cost; without it a max-effort call and a low-effort one look alike.
    reasoning_level: reasoningLevel,
  });
  if (!governor || !args.priced) return;
  const { billed, pec, entry } = governor.recordCall(
    args.runId,
    model,
    args.role,
    { model, input_tokens: inputTokens, cached_tokens: cachedTokens, output_tokens: outputTokens },
    new Date(),
    args.probeClass,
  );
  if (args.ledgerFile) appendLedgerEntry(args.ledgerFile, entry);
  await args.events.append("BUDGET_LEDGER", {
    probe_id: args.probeId,
    role: args.role,
    model,
    input_tokens: inputTokens,
    cached_tokens: cachedTokens,
    output_tokens: outputTokens,
    billed_credits: Math.round(billed * 10_000) / 10_000,
    pec: Math.round(pec * 10_000) / 10_000,
    time_multiplier: entry.time_multiplier,
    reasoning_level: reasoningLevel,
  });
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
