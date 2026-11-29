// Director — the Manage step of the Manage–Execute–Audit loop (goal-v3 §5;
// README: "director: no env access; issues a subtask contract").
//
// Ported from the upstream LongHorizon-Harness *manager* role
// (vendor/lh-harness/src/lh_harness/role_prompts.py): task decomposition and
// next-step scheduling, nothing else. It never executes — it has no tools. It
// reads the contract, the task state and every auditor report, and routes ONE
// next step. Auditor reports are the authority for trusted state; an executor's
// claim is never promoted by the director.
//
// Until this existed the runtime proposed probes only at intake and never
// again, so no run could carry an objective forward or reach "done".

import type { RunCtx } from "../orchestrator/run-context.ts";
import type { AgentAdapter } from "../models/adapter.ts";
import { isPremiumAdapter } from "../models/adapter.ts";
import type { AuditCompletion, AuditContractStatus, AuditIntegrity, Contract, TaskStateRecord } from "./types.ts";
import { clipMiddle } from "./prompt-pack.ts";
import { verdictFor } from "../adjudicator/audit-report.ts";
import { accountModelCall } from "./loop.ts";

export type DirectorRoute = "cli" | "ask" | "done" | "blocked";

/** One settled round, as the director sees it. */
export interface RoundDigest {
  probeId: string;
  title: string;
  verdict: string;
  completion: string;
  integrity: string;
  contractAudit: string;
  /** The audit's own summary and guidance, bounded. */
  audit: string;
  /** True for the three read-only exploration probes the intake proposes. */
  exploration: boolean;
}

export interface DirectorDecision {
  route: DirectorRoute;
  /** `Task:` — the next subtask (route cli). */
  task: string | null;
  /** Contract acceptance ids the subtask says it will satisfy (route cli). */
  acceptanceIds: string[];
  /** `Question:` (route ask). */
  question: string | null;
  /** Whatever follows the route line (why blocked, or the facts behind done). */
  rationale: string;
}

/** The plain-text protocol, as upstream: sections in this order, then exactly
 * one route line. "cli" is the only executor this harness has (no GUI). */
const PROTOCOL = [
  "Answer in plain text, never JSON, with these sections in this exact order:",
  "`Current task state:` — Completed, Incomplete, Blockers/Risks, Untrusted. Cite the probe id for every fact; anything not backed by an auditor is unverified.",
  "`Dependency assessment:` — target state, satisfied prerequisites (audited only), unsatisfied prerequisites, routing rationale.",
  "Then exactly ONE of these route lines, each followed by what it asks for:",
  "- `Next: cli` — then `Task:` one subtask (one dominant change, imperative, self-contained: the executor is a NEW session that sees only the contract, the task state and your subtask), `Acceptance criteria:` the contract acceptance ids it will satisfy (e.g. A1, A3 — only ids from the contract), and `Boundaries:` what it must not touch.",
  "- `Next: ask` — then `Question:` and, if useful, `Choices:` separated by `|`. Only when progress needs a human decision or information nobody has.",
  "- `Next: done` — only when auditor reports show every acceptance item completed by a clean audit (`Status: complete`, `Integrity: clean`, `Contract audit: aligned`). Cite the probes.",
  "- `Next: blocked` — then why no further decomposition can progress.",
].join("\n");

export function buildDirectorPrompt(args: {
  runId: string;
  round: number;
  maxRounds: number;
  objective: string;
  contract: Contract;
  /** The live task state, one line per record with its status and acceptance id. */
  taskState: string;
  acceptanceStatus: string;
  rounds: RoundDigest[];
  feedback: string | null;
  historyChars: number;
}): string {
  const { contract, rounds } = args;
  const acceptance = contract.acceptance.map((a) => `- ${a.id}${a.blocking ? "" : " (non-blocking)"}: ${a.required_condition}`).join("\n");
  const roundsText = rounds
    .map((r) => {
      const head = `round ${r.probeId}${r.exploration ? " (exploration)" : ""}: ${r.title}\n  verdict ${r.verdict} — status ${r.completion}, integrity ${r.integrity}, contract audit ${r.contractAudit}`;
      return r.audit ? `${head}\n  audit: ${r.audit}` : head;
    })
    .join("\n\n");
  return [
    `HORIZON-ROLE role=director run=${args.runId} round=${args.round}`,
    "Respond in English. Keep identifiers, paths, commands and quoted wording exactly as they are.",
    "You are the director of a Manage–Execute–Audit loop. Your only responsibilities are task decomposition and next-step scheduling. You must not execute the task: you have no tools, you cannot read files or run commands. An executor session does the work; an independent adjudicator audits it.",
    "Auditor reports are the authority for trusted state. Never promote an executor's unaudited claim.",
    "",
    "## Original objective",
    args.objective,
    "",
    "## Task contract (stable)",
    `Objective: ${contract.objective}`,
    `Done when: ${contract.done_definition} of the blocking acceptance items are completed by a clean audit.`,
    `Acceptance:\n${acceptance || "(none)"}`,
    `Abandon criteria: ${contract.abandon_criteria.abandon_zero_yield_cycles} consecutive director-dispatched rounds without a supported result, or ${Math.round(contract.abandon_criteria.abandon_spend_fraction * 100)}% of the budget spent.`,
    "",
    "## Current task state",
    args.taskState,
    "",
    "## Acceptance status",
    args.acceptanceStatus,
    "",
    "## Rounds so far",
    roundsText || "(No round has been audited yet.)",
    "",
    "## Harness feedback",
    "(Not an audit — only for protocol or completion correction.)",
    args.feedback ?? "(none)",
    "",
    "## How this harness executes — read this before routing",
    "There is no supervisor that runs commands for you, and you cannot run anything yourself. The ONLY way anything is executed is a cli subtask: a fresh executor session with a shell and file tools in the workspace, followed by an independent adjudicator who cannot run commands and sees only the executor's report and a read-only capture of what changed (the diff and the contents of new files). So when an item needs something run — tests, a build, a script — the subtask must tell the executor to run it AND leave the result in the workspace as a file (for pytest: `python -m pytest --junitxml=verification.xml`), and to report the command and its exit status. Never write a task addressed to the supervisor, the harness or the adjudicator: they will not receive it.",
    "",
    "## Round budget",
    `- This is director round ${args.round} of at most ${args.maxRounds}.`,
    "- Each cli subtask is one full round: an executor episode and an adjudication, several minutes each. Do not spend rounds on busywork; but never bundle several independent changes into one subtask.",
    "- If this is the last round, route the most complete executable subtask, or Next: blocked when the target cannot be completed honestly.",
    "",
    "## Your answer",
    PROTOCOL,
  ].join("\n");
}

function section(text: string, name: string): string | null {
  const re = new RegExp(`^[ \\t]*(?:#+[ \\t]*)?(?:[-*][ \\t]*)?${name}:[ \\t]*([^\\n]*(?:\\n(?!\\s*(?:#+[ \\t]*)?(?:[-*][ \\t]*)?[A-Z][A-Za-z ]{0,40}:)[^\\n]*)*)`, "m");
  const m = re.exec(text);
  return m ? m[1]!.trim() : null;
}

/** Read the director's answer. Null when it does not contain exactly one route. */
export function parseDirectorDecision(text: string, contractAcceptanceIds: string[] = []): DirectorDecision | null {
  const routes = [...text.matchAll(/^[ \t]*(?:#+[ \t]*)?(?:[-*][ \t]*)?Next:[ \t]*(cli|ask|done|blocked)\b.*$/gim)].map((m) => m[1]!.toLowerCase());
  const distinct = [...new Set(routes)];
  if (distinct.length !== 1) return null;
  const route = distinct[0] as DirectorRoute;
  const afterRoute = (() => {
    const idx = text.search(/^[ \t]*(?:#+[ \t]*)?(?:[-*][ \t]*)?Next:[ \t]*(cli|ask|done|blocked)\b/im);
    return idx >= 0 ? text.slice(idx).split("\n").slice(1).join("\n").trim() : "";
  })();
  const task = section(text, "Task");
  const question = section(text, "Question");
  const criteria = section(text, "Acceptance criteria") ?? "";
  const acceptanceIds = contractAcceptanceIds.filter((id) => new RegExp(`(^|[^A-Za-z0-9_-])${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^A-Za-z0-9_-]|$)`).test(criteria));
  if (route === "cli" && !task) return null;
  if (route === "ask" && !question) return null;
  return {
    route,
    task,
    acceptanceIds,
    question,
    rationale: (afterRoute || "").trim().slice(0, 2000),
  };
}

/** The deterministic half of "done": the director's word is never enough. An
 * acceptance item is met only when its requirement record was completed by a
 * clean audit (src/mea/task-state.ts applyAudit). */
export function objectiveSatisfied(records: TaskStateRecord[], contract: Contract): { met: boolean; missing: string[] } {
  const items = contract.acceptance.filter((a) => a.blocking);
  if (items.length === 0) return { met: false, missing: [] };
  const completed = (id: string): boolean => records.some((r) => r.acceptance_id === id && r.status === "completed");
  const done = items.filter((a) => completed(a.id)).length;
  const missing = items.filter((a) => !completed(a.id)).map((a) => a.id);
  const definition = contract.done_definition;
  let met: boolean;
  if (definition === "all") met = missing.length === 0;
  else if (definition === "any") met = done >= 1;
  else {
    const n = Number(/^n_of:(\d+)$/.exec(definition)?.[1] ?? 0);
    met = n > 0 && done >= n;
  }
  return { met, missing };
}

/** One line per acceptance item, for the director and for status. */
export function acceptanceStatusLines(records: TaskStateRecord[], contract: Contract): string {
  const status = (id: string): string => records.find((r) => r.acceptance_id === id)?.status ?? "pending";
  return contract.acceptance.map((a) => `- ${a.id}: ${status(a.id)}${a.blocking ? "" : " (non-blocking)"}`).join("\n") || "(none)";
}

/** How many settled director-dispatched rounds end the history without a
 * supported result. Exploration rounds do not count: they explore, they do
 * not deliver. */
export function trailingZeroYield(rounds: RoundDigest[]): number {
  let n = 0;
  for (let i = rounds.length - 1; i >= 0; i--) {
    const r = rounds[i]!;
    if (r.exploration) continue;
    if (r.verdict === "SUPPORTED") break;
    n += 1;
  }
  return n;
}

/** Run one director round on the planner lane (a premium model when one is
 * configured, else the GLM planner — both tool-less). Returns the decision, or
 * null when the director could not route. */
export async function runDirector(
  ctx: RunCtx,
  args: { prompt: string; round: number; contractAcceptanceIds: string[] },
): Promise<{ decision: DirectorDecision | null; model: string | null; report: string | null }> {
  const adapter: AgentAdapter = ctx.adapters.planner ?? ctx.adapters.primary;
  const result = await adapter.runEpisode(args.prompt, { cwd: ctx.workspace, env: {} }, { max_duration_seconds: ctx.cfg.horizon.mea.director_budget_s });
  await accountModelCall({
    events: ctx.events,
    runId: ctx.runId,
    governor: ctx.governor,
    ledgerFile: ctx.ledgerFile,
    probeId: `director-${args.round}`,
    role: "planner",
    result,
    fallbackModel: adapter.name,
    probeClass: "critical",
    priced: !isPremiumAdapter(adapter),
  });
  const report = result.status === "done" ? String(result.metadata["report"] ?? "") : "";
  return {
    decision: report ? parseDirectorDecision(report, args.contractAcceptanceIds) : null,
    model: typeof result.metadata["model"] === "string" ? (result.metadata["model"] as string) : null,
    report: report || null,
  };
}

/** The settled rounds, read from the audit reports on disk. */
export function digestRounds(
  reports: { probeId: string; completion: string; integrity: string; contract_audit: string; state_summary?: string; action_guidance?: string }[],
  titles: Map<string, { title: string; exploration: boolean }>,
  compactChars: number,
): RoundDigest[] {
  return reports.map((r) => {
    const meta = titles.get(r.probeId) ?? { title: r.probeId, exploration: false };
    const audit = [r.state_summary, r.action_guidance].filter((s) => typeof s === "string" && s.trim()).join("\n");
    return {
      probeId: r.probeId,
      title: meta.title,
      verdict: verdictFor(r.completion as AuditCompletion, r.integrity as AuditIntegrity, r.contract_audit as AuditContractStatus),
      completion: r.completion,
      integrity: r.integrity,
      contractAudit: r.contract_audit,
      audit: audit ? clipMiddle(audit, compactChars) : "",
      exploration: meta.exploration,
    };
  });
}
