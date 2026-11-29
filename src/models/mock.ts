// Mock model adapter — every completion gate except live mode runs against this
// adapter offline with zero subscription spend (goal-v3 §15).
//
// Behavior is driven by an ordered script; unmatched calls fall back to
// deterministic per-role defaults so a zero-configuration run still works.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { parseRoleHeader, type AgentAdapter, type EpisodeEnv } from "./adapter.ts";
import type { EpisodeBudget, EpisodeResult } from "../mea/types.ts";

export interface MockStep {
  /** Role field from the HORIZON-ROLE header (executor, auditor, director, intake-expansion). */
  role?: string;
  /** Prompt substring the step must contain (consumes the call when matched). */
  match?: string;
  /** Repeat for every matching call instead of being consumed once. */
  repeat?: boolean;
  /** Files written into the episode cwd before the episode completes. */
  writes?: Record<string, string>;
  /** Deliberate auditor mutation: written even when role is auditor (read-only guard catches it). */
  output?: string | ((prompt: string, env: EpisodeEnv) => string);
  status?: EpisodeResult["status"];
  metadata?: Record<string, unknown>;
  duration_ms?: number;
  /** Usage metadata surfaced for MODEL_CALL accounting. */
  usage?: { input_tokens: number; output_tokens: number; cached_tokens: number; model?: string };
}

export interface MockOptions {
  steps?: MockStep[];
  model?: string;
  /** Artificial per-episode latency (ms) to exercise wall-clock paths. */
  latency_ms?: number;
}

function extractVerbatim(prompt: string): string {
  const match = /^TEXT-VERBATIM: (.*)$/m.exec(prompt);
  return match?.[1] ?? "(no text)";
}

function defaultExpansion(prompt: string): string {
  const text = extractVerbatim(prompt);
  const body = {
    objective_md: `# Objective\n\n${text}\n\n## Expected artifacts\n\n- Produced by the run's probes, audited before any record is marked complete.\n`,
    contract: {
      objective: text,
      success_signals: [
        "Every acceptance constraint verified by a clean audit (goal §9.4)",
      ],
      quality_bars: [],
      non_goals: [],
      artifacts_expected: [],
      done_definition: "all",
      abandon_criteria: { abandon_zero_yield_cycles: 8, abandon_spend_fraction: 0.4, signals_unreachable: false },
      successor_policy: "derive",
      budget_cap_pec: null,
      acceptance: [
        {
          id: "A1",
          source: text,
          required_condition: "The stated objective is satisfied as written.",
          verification_method: "adjudicated audit with clean integrity",
          blocking: true,
        },
      ],
    },
    ambiguities: [
      `Scope boundary: what exactly counts as "done" beyond the verbatim text?`,
      `Which environment/toolchain the objective targets`,
      `Which parts of the objective are priorities vs optional`,
    ],
    assumptions: [
      { text: "The message's single sentence captures the full intent.", confidence: 0.6 },
      { text: "Default envelope constraints are acceptable.", confidence: 0.9 },
      { text: "No external services are required.", confidence: 0.5 },
    ],
    questions: [
      "Is there a repository the work should anchor to?",
      "What is the deadline or budget ceiling for this objective?",
    ],
  };
  return JSON.stringify(body, null, 2);
}

function executorReport(prompt: string, env: EpisodeEnv): string {
  const fields = parseRoleHeader(prompt);
  const probe = fields["probe"] ?? "unknown";
  const goal = /^GOAL: (.*)$/m.exec(prompt)?.[1] ?? "unspecified goal";
  const artifactRel = `artifacts/${probe}.md`;
  const artifact = `# Probe ${probe}\n\n${goal}\n\nProduced by mock executor; evidence archived under state/evidence/${probe}/.\n`;
  // Write the artifact synchronously; the mock *is* the executor.
  fs.mkdirSync(path.join(env.cwd, "artifacts"), { recursive: true });
  fs.writeFileSync(path.join(env.cwd, artifactRel), artifact);
  // A director-assigned subtask claims exactly the acceptance items it was
  // given, the way a real executor is told to — so an audit can complete them.
  const assigned = /assigned acceptance item\(s\): ([A-Za-z0-9_, -]+)\./.exec(prompt)?.[1]?.split(",").map((id) => id.trim()).filter(Boolean) ?? [];
  const report = {
    outcome: "artifact",
    summary: `Executed probe ${probe}: ${goal}`,
    artifacts: [artifactRel],
    claims: assigned.map((id) => `${id}: produced by the mock executor for probe ${probe}`),
    evidence: [`wrote ${artifactRel}`],
    anchors: [fields["anchor"] ?? ""],
  };
  return `Status: complete\n\n\`\`\`horizon-report\n${JSON.stringify(report, null, 2)}\n\`\`\`\n`;
}

function auditorReport(prompt: string, env: EpisodeEnv): string {
  // Verify the executor's claimed artifacts actually exist; fail the audit if not.
  let missing: string[] = [];
  const block = /```horizon-report\n([\s\S]*?)```/.exec(prompt);
  if (block) {
    try {
      const report = JSON.parse(block[1]!) as { artifacts?: string[] };
      missing = (report.artifacts ?? []).filter((rel) => !fs.existsSync(path.join(env.cwd, rel)));
    } catch {
      missing = ["<unparseable executor report>"];
    }
  }
  const lines = missing.length
    ? [
        "Status: incomplete",
        "Integrity: clean",
        "Contract audit: aligned",
        "",
        `Audit facts: executor claimed artifacts that do not exist: ${missing.join(", ")}`,
        "Gaps: claimed artifacts missing from the workspace.",
        "Next step: re-dispatch an executor to actually produce the artifacts.",
      ]
    : [
        "Status: complete",
        "Integrity: clean",
        "Contract audit: aligned",
        "",
        "Audit facts: all claimed artifacts exist in the workspace with readable content.",
        "Evidence: files verified directly on disk.",
        "State update for manager: probe deliverable present; no blockers.",
      ];
  return lines.join("\n") + "\n";
}

/** The Manage step's protocol (src/mea/director.ts), mirrored for offline runs:
 * done when every required acceptance item is completed by an audit, else one
 * cli subtask for the items still pending, else blocked when there is nothing
 * that an audit could ever complete. */
function directorDecision(prompt: string): string {
  const items = [...prompt.matchAll(/^- (A\d+)( \(non-blocking\))?: (\w+)\s*$/gm)].map((m) => ({ id: m[1]!, optional: Boolean(m[2]), status: m[3]! }));
  const required = items.filter((i) => !i.optional);
  const pending = required.filter((i) => i.status !== "completed");
  const state = `Current task state: Completed ${required.length - pending.length} of ${required.length} required acceptance item(s). Incomplete: ${pending.map((i) => i.id).join(", ") || "none"}. Blockers/Risks: none known. Untrusted: executor claims not yet audited.`;
  const dependencies = "Dependency assessment: Target state is the contract's done definition. Satisfied prerequisites are the completed items above; unsatisfied ones are the pending items. Routing rationale: file and code work belongs to the cli executor.";
  if (required.length === 0) return `${state}\n${dependencies}\nNext: blocked\nThe contract has no required acceptance item, so no audit can ever complete the objective.`;
  if (pending.length === 0) return `${state}\n${dependencies}\nNext: done\nEvery required acceptance item is completed by a clean audit.`;
  const ids = pending.map((i) => i.id);
  return `${state}\n${dependencies}\nNext: cli\nTask: Complete acceptance item(s) ${ids.join(", ")}: ${ids.length === 1 ? "produce the state the item requires" : "produce the states the items require"} and report the evidence.\nAcceptance criteria: ${ids.join(", ")}\nBoundaries: nothing outside the contract.`;
}

export class MockAdapter implements AgentAdapter {
  readonly name: string;
  private steps: MockStep[];
  private consumed = 0;
  private readonly defaultModel: string;

  constructor(opts: MockOptions = {}) {
    this.name = opts.model ? `mock:${opts.model}` : "mock";
    this.steps = [...(opts.steps ?? [])];
    this.defaultModel = opts.model ?? "mock-glm-5.4";
  }

  async runEpisode(prompt: string, env: EpisodeEnv, budget: EpisodeBudget): Promise<EpisodeResult> {
    const started = Date.now();
    const fields = parseRoleHeader(prompt);
    const role = fields["role"] ?? "unknown";
    if (budget.max_duration_seconds <= 0) {
      return { status: "error", actions_log: "", error: "budget exhausted before start", duration_ms: 0, metadata: {} };
    }
    if (this.opts?.latency_ms) {
      await new Promise((r) => setTimeout(r, this.opts!.latency_ms));
    }
    // First unconsumed step matching role (+optional substring) wins.
    const idx = this.steps.findIndex(
      (s) =>
        (s.role === undefined || s.role === role) &&
        (s.match === undefined || prompt.includes(s.match)),
    );
    if (idx >= 0) {
      const step = this.steps[idx]!;
      if (!step.repeat) this.steps.splice(idx, 1);
      this.consumed++;
      return this.finish(step, prompt, env, role, started);
    }
    // Default behavior per role.
    let output: string;
    switch (role) {
      case "intake-expansion":
        output = defaultExpansion(prompt);
        break;
      case "executor":
        output = executorReport(prompt, env);
        break;
      case "auditor":
        output = auditorReport(prompt, env);
        break;
      case "director":
        output = directorDecision(prompt);
        break;
      default:
        output = "Status: blocked\nIntegrity: clean\nContract audit: unknown\n\nNo behavior for role.\n";
    }
    return {
      status: "done",
      actions_log: "",
      duration_ms: Date.now() - started,
      metadata: {
        role,
        model: this.defaultModel,
        usage: { input_tokens: 1200, output_tokens: 400, cached_tokens: 0, model: this.defaultModel },
        report: output,
      },
    };
  }

  private async finish(
    step: MockStep,
    prompt: string,
    env: EpisodeEnv,
    role: string,
    started: number,
  ): Promise<EpisodeResult> {
    for (const [rel, content] of Object.entries(step.writes ?? {})) {
      const target = path.join(env.cwd, rel);
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.writeFile(target, content);
    }
    const output = typeof step.output === "function" ? step.output(prompt, env) : step.output ?? "";
    return {
      status: step.status ?? "done",
      actions_log: "",
      error: step.status === "error" ? (typeof output === "string" ? output : "mock error") : null,
      duration_ms: step.duration_ms ?? Date.now() - started,
      metadata: {
        role,
        model: this.defaultModel,
        usage: step.usage ?? { input_tokens: 1200, output_tokens: 400, cached_tokens: 0, model: this.defaultModel },
        ...((step.status ?? "done") === "done" ? { report: output } : {}),
        ...step.metadata,
      },
    };
  }

  get stepsConsumed(): number {
    return this.consumed;
  }

  get stepsRemaining(): number {
    return this.steps.length;
  }

  private opts?: MockOptions;

  /** Test helper: attach options post-construction (used for latency). */
  withOptions(opts: MockOptions): this {
    this.opts = opts;
    return this;
  }
}
