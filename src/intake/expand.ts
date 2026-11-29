// Intake expansion — goal-v3 §2.2–2.3.
//
// The fast path (provisional brief) is a deterministic template with no model
// call on it; this module implements the async expansion pass that runs
// immediately after: one model call writes intake.json (immutable),
// objective.md, contract.json, the initial task state, three
// ambiguities-as-probes, assumptions.md, and questions.md.

import { z } from "zod";
import type { AgentAdapter, EpisodeEnv } from "../models/adapter.ts";
import { roleHeader } from "../models/adapter.ts";
import { ContractSchema, writeAtomic, type Contract, type EpisodeResult } from "../mea/types.ts";
import { makeProvisionalContract } from "../objective/contract.ts";
import type { ProvisionalBrief } from "./brief.ts";

export interface ExpansionOutput {
  objective_md: string;
  contract: Contract;
  ambiguities: string[];
  assumptions: { text: string; confidence: number }[];
  questions: string[];
  degraded: boolean;
  intake_model: string;
}

/** The shape a planner's answer must have to become a run's intake. Exported so a
 * failed answer can be diagnosed with the same rules that refused it. */
export const ExpansionSchema = z.object({
  objective_md: z.string().min(1),
  contract: ContractSchema,
  ambiguities: z.array(z.string()).max(3),
  assumptions: z.array(z.object({ text: z.string(), confidence: z.number().min(0).max(1) })),
  questions: z.array(z.string()),
});

export function buildExpansionPrompt(brief: ProvisionalBrief): string {
  return [
    roleHeader({ role: "intake-expansion", run: brief.run_id }),
    `Expand this one-sentence objective into a run brief. You have no tools; answer from the text alone.`,
    `TEXT-VERBATIM: ${brief.text}`,
    `WORKSPACE: ${brief.workspace}`,
    ``,
    `Return ONLY a JSON object — no prose before or after — with exactly these keys and types:`,
    `- objective_md (string): markdown restatement with scope, non-goals, expected artifacts, observable success signals`,
    `- contract: {`,
    `    objective (string),`,
    `    success_signals (string[]), quality_bars (string[]), non_goals (string[]), artifacts_expected (string[]),`,
    `    done_definition ("all" | "any" | "n_of:<n>"),`,
    `    abandon_criteria: {abandon_zero_yield_cycles (integer >= 1), abandon_spend_fraction (number 0-1), signals_unreachable (boolean)},`,
    `    successor_policy ("derive" | "await" | "none"),`,
    `    budget_cap_pec (number | null),`,
    `    acceptance: [{id (string), source (string), required_condition (string), verification_method (string), blocking (boolean)}]`,
    `  }`,
    `  Restrictive wording ("do not change", "exact filename", "only use") in acceptance.source is preserved verbatim, never relaxed.`,
    `- ambiguities (string[]): exactly 3 strings — the 3 largest ambiguities; each becomes a read-only exploration probe`,
    `- assumptions: [{text (string), confidence (number 0-1)}]`,
    `- questions (string[]): questions that would sharpen the run (never blocking)`,
    ``,
    `Be brief and concrete: short phrases, no restating the same point twice, the whole object well under 8000 characters.`,
    `Write every string in English; keep identifiers, paths, commands and quoted wording exactly as they are.`,
  ].join("\n");
}

function stripFences(text: string): string {
  const fenced = /```(?:json)?\n([\s\S]*?)```/.exec(text);
  return (fenced?.[1] ?? text).trim();
}

function extractJson(text: string): unknown {
  const candidate = stripFences(text);
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error(`no JSON object in output (${candidate.length} characters; starts "${candidate.slice(0, 60)}")`);
  return JSON.parse(candidate.slice(start, end + 1));
}

export class ExpansionError extends Error {}

/** Run the expansion pass: one model call, one repair call, then deterministic
 * fallback (goal §2.3: invalid ⇒ one repair call, then fall back to the
 * provisional brief and log INTAKE_DEGRADED). */
/** Shape variants a planner writes for fields whose type a prompt cannot make
 * unambiguous enough. Each is read into the schema's type and REPORTED — never
 * dropped silently. Found live (GLM-5.4, 2026-11-29): a 14,000-character plan
 * was discarded — and a second, equally long call made — because
 * `signals_unreachable` was a sentence and the ambiguities were objects. */
export function normalizeExpansion(input: unknown): { value: unknown; notes: string[] } {
  const notes: string[] = [];
  if (!isRecord(input)) return { value: input, notes };
  const out: Record<string, unknown> = { ...input };

  if (Array.isArray(out["ambiguities"])) {
    out["ambiguities"] = out["ambiguities"].map((item, i) => {
      if (typeof item === "string") return item;
      let text: string;
      if (isRecord(item)) {
        const preferred = ["ambiguity", "text", "title", "question", "description", "summary", "statement"].find(
          (key) => typeof item[key] === "string" && (item[key] as string).trim() !== "",
        );
        text = preferred ? (item[preferred] as string).trim() : JSON.stringify(item);
      } else {
        text = String(item);
      }
      notes.push(`ambiguities[${i}]: ${isRecord(item) ? "object" : typeof item} → "${text.slice(0, 120)}"`);
      return text;
    });
  }

  // Acceptance ids are the harness's to assign: an executor's claim and the
  // record it completes are matched on the id, and the claim grammar is `A<n>:`.
  // A planner's own ids ("AC-1", "file-content") could never be claimed.
  const contract = out["contract"];
  if (isRecord(contract) && Array.isArray(contract["acceptance"])) {
    const original = contract["acceptance"] as unknown[];
    const acceptance = original.map((item, i) => (isRecord(item) ? { ...item, id: `A${i + 1}` } : item));
    const renamed = original.filter((item, i) => !isRecord(item) || item["id"] !== `A${i + 1}`).length;
    if (renamed > 0) notes.push(`contract.acceptance ids renumbered A1..A${acceptance.length} (${renamed} planner id(s) replaced; each item's source wording is unchanged)`);
    out["contract"] = { ...contract, acceptance };
  }
  if (isRecord(contract) && isRecord(contract["abandon_criteria"])) {
    const criteria = { ...contract["abandon_criteria"] };
    if (typeof criteria["signals_unreachable"] !== "boolean") {
      // A boolean flag that defaults to false and that no loop logic reads. Asked to
      // "expand", a planner describes WHEN signals would be unreachable — a better
      // answer than `false`, just not the type. It is read as "not unreachable now".
      notes.push(
        `contract.abandon_criteria.signals_unreachable: ${JSON.stringify(criteria["signals_unreachable"])?.slice(0, 240) ?? String(criteria["signals_unreachable"])} → false`,
      );
      criteria["signals_unreachable"] = false;
      out["contract"] = { ...contract, abandon_criteria: criteria };
    }
  }
  return { value: out, notes };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** What the intake does with one planner answer. `error` is the harness's reason
 * for refusing it, verbatim — the diagnosis that used to be lost with the answer. */
export interface PlannerAnswer {
  attempt: number;
  status: EpisodeResult["status"];
  error: string | null;
  /** The answer's text (null when the episode did not produce one). */
  report: string | null;
  model: string | null;
  reasoningLevel: string | null;
  normalized: string[];
}

export async function runExpansion(
  adapter: AgentAdapter,
  brief: ProvisionalBrief,
  opts: {
    repairCalls?: number;
    budgetSeconds?: number;
    /** Called after every planner episode — live runs account it (goal §6.1). */
    onModelCall?: (result: EpisodeResult, adapter: AgentAdapter) => Promise<void>;
    /** Called after every planner answer, kept or refused, so the intake can put it on disk. */
    onAnswer?: (answer: PlannerAnswer) => Promise<void>;
  } = {},
): Promise<{ output: ExpansionOutput; degraded: boolean; repairCallsUsed: number; lastError: string; normalized: string[] }> {
  const budget = { max_duration_seconds: opts.budgetSeconds ?? 600 };
  const env: EpisodeEnv = { cwd: brief.workspace, env: {} };
  const prompt = buildExpansionPrompt(brief);
  let repairCallsUsed = 0;
  const maxRepairs = opts.repairCalls ?? 1;
  let lastError = "";
  const normalized: string[] = [];

  for (let attempt = 0; attempt <= maxRepairs; attempt++) {
    const callPrompt =
      attempt === 0 ? prompt : `${prompt}\n\nPREVIOUS OUTPUT FAILED VALIDATION:\n${lastError}\nReturn valid JSON only.`;
    const result = await adapter.runEpisode(callPrompt, env, budget);
    if (opts.onModelCall) await opts.onModelCall(result, adapter);
    const report = (result.metadata["report"] as string | undefined) ?? (result.status === "done" ? result.actions_log : null) ?? null;
    let error: string | null = result.status === "done" ? null : `episode status ${result.status}: ${result.error ?? ""}`;
    let notes: string[] = [];
    if (error === null && report !== null) {
      try {
        const { value, notes: found } = normalizeExpansion(extractJson(report));
        notes = found;
        ExpansionSchema.parse(value);
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
        notes = [];
      }
    } else if (error === null) {
      error = "the episode produced no report";
    }
    if (opts.onAnswer) {
      await opts.onAnswer({
        attempt,
        status: result.status,
        error,
        report,
        model: typeof result.metadata["model"] === "string" ? (result.metadata["model"] as string) : null,
        reasoningLevel: typeof result.metadata["reasoning_level"] === "string" ? (result.metadata["reasoning_level"] as string) : null,
        normalized: notes,
      });
    }
    if (error === null && report !== null) {
      const parsed = ExpansionSchema.parse(normalizeExpansion(extractJson(report)).value);
      normalized.push(...notes);
      return {
        output: {
          ...parsed,
          ambiguities: parsed.ambiguities.length === 3 ? parsed.ambiguities : padAmbiguities(parsed.ambiguities),
          degraded: false,
          intake_model: (result.metadata["model"] as string | undefined) ?? adapter.name,
        },
        degraded: false,
        repairCallsUsed,
        lastError: "",
        normalized,
      };
    }
    lastError = error ?? "unknown failure";
    if (attempt < maxRepairs) repairCallsUsed++;
  }
  return { output: fallbackExpansion(brief), degraded: true, repairCallsUsed, lastError, normalized };
}

function padAmbiguities(existing: string[]): string[] {
  const fillers = [
    "Scope boundary of the objective as written",
    "Environment/toolchain the objective targets",
    "Priority ordering within the objective",
  ];
  return [...existing, ...fillers].slice(0, 3);
}

export function fallbackExpansion(brief: ProvisionalBrief): ExpansionOutput {
  return {
    objective_md: `# Objective\n\n${brief.text}\n`,
    contract: makeProvisionalContract(brief.text),
    ambiguities: [
      "Scope boundary of the objective as written",
      "Environment/toolchain the objective targets",
      "Priority ordering within the objective",
    ],
    assumptions: [
      { text: "The message's single sentence captures the full intent.", confidence: 0.5 },
    ],
    questions: [],
    degraded: true,
    intake_model: "provisional-template",
  };
}

export async function writeIntakeFiles(
  runDir: string,
  brief: ProvisionalBrief,
  output: ExpansionOutput,
  receivedAt: string,
): Promise<{ contractSha256: string; contract: Contract }> {
  const { createHash } = await import("node:crypto");
  // intake.json is immutable after write (goal §2.3).
  const intakeFile = `${runDir}/intake.json`;
  const intake = {
    text: brief.text,
    chat_id: brief.chat_id,
    sender_id: brief.sender_id,
    received_at: receivedAt,
    intake_model: output.intake_model,
    workspace: brief.workspace,
  };
  await writeAtomic(intakeFile, JSON.stringify(intake, null, 2) + "\n");

  await writeAtomic(`${runDir}/objective.md`, output.objective_md.endsWith("\n") ? output.objective_md : `${output.objective_md}\n`);
  const contractJson = JSON.stringify(output.contract, null, 2) + "\n";
  await writeAtomic(`${runDir}/contract.json`, contractJson);
  const contractSha256 = createHash("sha256").update(contractJson).digest("hex");

  const assumptionLines = output.assumptions
    .map((a, i) => `${i + 1}. ${a.text} (confidence: ${a.confidence})`)
    .join("\n");
  await writeAtomic(
    `${runDir}/assumptions.md`,
    `# Assumptions\n\n${assumptionLines || "(none)"}\n`,
  );
  const questionLines = output.questions.map((q) => `- ${q}`).join("\n");
  await writeAtomic(`${runDir}/questions.md`, `# Questions (never blocking; goal §2.4)\n\n${questionLines || "(none)"}\n`);
  return { contractSha256, contract: output.contract };
}
