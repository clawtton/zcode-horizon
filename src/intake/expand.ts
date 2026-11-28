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

const ExpansionSchema = z.object({
  objective_md: z.string().min(1),
  contract: ContractSchema,
  ambiguities: z.array(z.string()).max(3),
  assumptions: z.array(z.object({ text: z.string(), confidence: z.number().min(0).max(1) })),
  questions: z.array(z.string()),
});

export function buildExpansionPrompt(brief: ProvisionalBrief): string {
  return [
    roleHeader({ role: "intake-expansion", run: brief.run_id }),
    `Expand this one-sentence objective into a run brief.`,
    `TEXT-VERBATIM: ${brief.text}`,
    `WORKSPACE: ${brief.workspace}`,
    ``,
    `Return ONLY a JSON object with keys:`,
    `- objective_md: markdown restatement with scope, non-goals, expected artifacts, observable success signals`,
    `- contract: {objective, success_signals[], quality_bars[], non_goals[], artifacts_expected[], done_definition ("all"|"any"|"n_of:<n>"), abandon_criteria{abandon_zero_yield_cycles,abandon_spend_fraction,signals_unreachable}, successor_policy ("derive"|"await"|"none"), budget_cap_pec (number|null), acceptance[{id,source,required_condition,verification_method,blocking}]}`,
    `  Restrictive wording ("do not change", "exact filename", "only use") in acceptance.source is preserved verbatim, never relaxed.`,
    `- ambiguities: exactly 3 largest ambiguities, each will become a read-only exploration probe`,
    `- assumptions: [{text, confidence 0-1}]`,
    `- questions: questions that would sharpen the run (never blocking)`,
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
  if (start < 0 || end <= start) throw new Error("no JSON object in output");
  return JSON.parse(candidate.slice(start, end + 1));
}

export class ExpansionError extends Error {}

/** Run the expansion pass: one model call, one repair call, then deterministic
 * fallback (goal §2.3: invalid ⇒ one repair call, then fall back to the
 * provisional brief and log INTAKE_DEGRADED). */
export async function runExpansion(
  adapter: AgentAdapter,
  brief: ProvisionalBrief,
  opts: {
    repairCalls?: number;
    budgetSeconds?: number;
    /** Called after every planner episode — live runs account it (goal §6.1). */
    onModelCall?: (result: EpisodeResult, adapter: AgentAdapter) => Promise<void>;
  } = {},
): Promise<{ output: ExpansionOutput; degraded: boolean; repairCallsUsed: number }> {
  const budget = { max_duration_seconds: opts.budgetSeconds ?? 300 };
  const env: EpisodeEnv = { cwd: brief.workspace, env: {} };
  const prompt = buildExpansionPrompt(brief);
  let repairCallsUsed = 0;
  const maxRepairs = opts.repairCalls ?? 1;
  let lastError = "";

  for (let attempt = 0; attempt <= maxRepairs; attempt++) {
    const callPrompt =
      attempt === 0 ? prompt : `${prompt}\n\nPREVIOUS OUTPUT FAILED VALIDATION:\n${lastError}\nReturn valid JSON only.`;
    const result = await adapter.runEpisode(callPrompt, env, budget);
    if (opts.onModelCall) await opts.onModelCall(result, adapter);
    if (result.status !== "done") {
      lastError = `episode status ${result.status}: ${result.error ?? ""}`;
      continue;
    }
    const raw = (result.metadata["report"] as string | undefined) ?? result.actions_log;
    try {
      const parsed = ExpansionSchema.parse(extractJson(raw));
      return {
        output: {
          ...parsed,
          ambiguities: parsed.ambiguities.length === 3 ? parsed.ambiguities : padAmbiguities(parsed.ambiguities),
          degraded: false,
          intake_model: (result.metadata["model"] as string | undefined) ?? adapter.name,
        },
        degraded: false,
        repairCallsUsed,
      };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    if (attempt < maxRepairs) repairCallsUsed++;
  }
  return { output: fallbackExpansion(brief), degraded: true, repairCallsUsed };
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
