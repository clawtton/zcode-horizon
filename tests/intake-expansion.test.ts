// Intake expansion against real planner answers (GLM-5.4 through the headless
// CLI, 2026-11-29). A 14,000-character plan used to be discarded — and a second,
// equally long call made — because one field had another type than the schema.

import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { buildExpansionPrompt, runExpansion, type PlannerAnswer } from "../src/intake/expand.ts";
import { ExpansionSchema } from "../src/intake/expand.ts";
import { makeProvisionalContract } from "../src/objective/contract.ts";
import type { ProvisionalBrief } from "../src/intake/brief.ts";
import { assemblePrompt } from "../src/mea/prompt-pack.ts";
import type { AgentAdapter, EpisodeEnv } from "../src/models/adapter.ts";
import type { EpisodeBudget, EpisodeResult } from "../src/mea/types.ts";

/** A tool-less GLM-5.4 planner's whole answer to the hello.txt objective, verbatim. */
const REAL_ANSWER = fs.readFileSync(path.join(import.meta.dirname, "fixtures/intake/expansion.glm-5.4.toolless.md"), "utf8");

const brief: ProvisionalBrief = {
  run_id: "r-fixture",
  text: "Create a file named hello.txt in the workspace root containing the single line: long zcoder live test ok",
  chat_id: "long-zcoder",
  sender_id: "long-zcoder-bot",
  received_at: "2026-11-29T06:56:54.670Z",
  workspace: "/tmp/fixture-workspace",
  workspace_kind: "fresh",
  defaults_applied: [],
  provisional_contract: makeProvisionalContract("Create a file named hello.txt in the workspace root."),
};

function episode(overrides: Partial<EpisodeResult>): EpisodeResult {
  return { status: "done", actions_log: "", duration_ms: 1, metadata: {}, ...overrides };
}

/** A planner that answers with each result in turn. */
function planner(...results: EpisodeResult[]): AgentAdapter & { prompts: string[]; budgets: EpisodeBudget[] } {
  let call = 0;
  const spy = { prompts: [] as string[], budgets: [] as EpisodeBudget[] };
  return Object.assign(
    {
      name: "fake-planner",
      async runEpisode(prompt: string, _env: EpisodeEnv, budget: EpisodeBudget): Promise<EpisodeResult> {
        spy.prompts.push(prompt);
        spy.budgets.push(budget);
        return results[Math.min(call++, results.length - 1)]!;
      },
    },
    spy,
  );
}

describe("intake expansion: a real planner's answer", () => {
  it("the raw answer does not fit the schema — that is the problem being solved", () => {
    // One field where the planner wrote a sentence instead of a boolean, and three ambiguities
    // written as structured objects instead of strings. Everything else is exactly as asked.
    expect(() => ExpansionSchema.parse(JSON.parse(REAL_ANSWER))).toThrow(/signals_unreachable/);
  });

  it("is accepted, with every re-typed field reported", async () => {
    const answers: PlannerAnswer[] = [];
    const result = await runExpansion(planner(episode({ metadata: { report: REAL_ANSWER, model: "GLM-5.4", reasoning_level: "max" } })), brief, {
      onAnswer: async (answer) => {
        answers.push(answer);
      },
    });
    expect(result.degraded).toBe(false);
    expect(result.repairCallsUsed).toBe(0); // one planner call, not two
    expect(result.lastError).toBe("");
    expect(result.normalized).toHaveLength(4);
    // The planner described WHEN signals would be unreachable — read as "not unreachable now", and the sentence kept in the note.
    expect(result.normalized[3]).toMatch(/^contract\.abandon_criteria\.signals_unreachable: "Stop and report \(do not escalate.*→ false$/);
    expect(result.normalized[0]).toMatch(/^ambiguities\[0\]: object → "Byte layout of 'the single line'/);

    const output = result.output;
    expect(output.degraded).toBe(false);
    expect(output.intake_model).toBe("GLM-5.4");
    expect(output.ambiguities).toHaveLength(3);
    expect(output.ambiguities.every((a) => typeof a === "string" && a.length > 0)).toBe(true);
    expect(output.contract.abandon_criteria).toEqual({ abandon_zero_yield_cycles: 3, abandon_spend_fraction: 0.5, signals_unreachable: false });
    expect(output.ambiguities[0]).toMatch(/^Byte layout of 'the single line'/); // the object's own wording, not its JSON
    expect(output.contract.done_definition).toBe("all");
    expect(output.contract.artifacts_expected).toEqual(["hello.txt"]);
    expect(output.contract.acceptance.length).toBeGreaterThanOrEqual(2);
    expect(output.objective_md).toContain("hello.txt");

    // The intake was told what happened, with the answer itself.
    expect(answers).toHaveLength(1);
    expect(answers[0]).toMatchObject({ attempt: 0, status: "done", error: null, model: "GLM-5.4", reasoningLevel: "max" });
    expect(answers[0]!.report).toBe(REAL_ANSWER);
  });

  it("the prompt states every type, so a planner does not have to guess", () => {
    const prompt = buildExpansionPrompt(brief);
    expect(prompt).toContain("signals_unreachable (boolean)");
    expect(prompt).toContain("ambiguities (string[])");
    expect(prompt).toContain("confidence (number 0-1)");
    expect(prompt).toContain("done_definition (\"all\" | \"any\" | \"n_of:<n>\")");
    expect(prompt).toContain("You have no tools");
    expect(prompt).toContain("Return ONLY a JSON object");
    expect(prompt).toContain(`TEXT-VERBATIM: ${brief.text}`);
  });

  it("every role prompt says which language to answer in", () => {
    // A brief came back with Chinese probe titles and success signals from the plan's China endpoint.
    const expansion = buildExpansionPrompt(brief);
    expect(expansion).toContain("Write every string in English");
    const executor = assemblePrompt({ role: "executor", run: "r-fixture" }, [{ title: "Subtask", body: "Create hello.txt" }]);
    expect(executor.text.split("\n").slice(0, 3)).toEqual([
      "HORIZON-ROLE role=executor run=r-fixture",
      "",
      "Respond in English. Keep identifiers, paths, commands and quoted wording exactly as they are.",
    ]);
    expect(executor.text).toContain("## Subtask\nCreate hello.txt");
  });
});

describe("intake expansion: an answer that cannot be used", () => {
  it("the refusal names the reason, the repair says what was wrong, and both answers are reported", async () => {
    const answers: PlannerAnswer[] = [];
    const p = planner(episode({ metadata: { report: "I would rather not.", model: "GLM-5.4" } }));
    const result = await runExpansion(p, brief, {
      repairCalls: 1,
      budgetSeconds: 540,
      onAnswer: async (answer) => {
        answers.push(answer);
      },
    });
    expect(result.degraded).toBe(true);
    expect(result.repairCallsUsed).toBe(1);
    expect(result.lastError).toMatch(/no JSON object in output \(19 characters; starts "I would rather not\."\)/);
    expect(p.prompts).toHaveLength(2);
    expect(p.prompts[1]).toContain("PREVIOUS OUTPUT FAILED VALIDATION:\nno JSON object in output");
    expect(p.budgets.every((b) => b.max_duration_seconds === 540)).toBe(true); // the budget is a setting, not a buried default
    expect(answers.map((a) => [a.attempt, a.error !== null])).toEqual([
      [0, true],
      [1, true],
    ]);
    // The fallback brief still describes the objective.
    expect(result.output.degraded).toBe(true);
    expect(result.output.objective_md).toContain("hello.txt");
  });

  it("an episode that died (a wall-time kill) is reported as that, with no answer", async () => {
    const answers: PlannerAnswer[] = [];
    const result = await runExpansion(
      planner(episode({ status: "timeout", error: "episode exceeded wall_time 540s; process tree killed" })),
      brief,
      { repairCalls: 0, onAnswer: async (answer) => void answers.push(answer) },
    );
    expect(result.degraded).toBe(true);
    expect(result.lastError).toBe("episode status timeout: episode exceeded wall_time 540s; process tree killed");
    expect(answers[0]).toMatchObject({ status: "timeout", report: null, model: null, reasoningLevel: null });
  });
});
