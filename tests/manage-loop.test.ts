// The Manage step (src/mea/director.ts): after every settled round the director
// routes the next one, and audited state — never the director's word — ends the
// run. Until this existed the runtime proposed probes only at intake.

import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { makeSandboxRoot } from "./helpers.ts";
import { MockAdapter, type MockStep } from "../src/models/mock.ts";
import { RunService } from "../src/api/runs.ts";
import type { AgentAdapter } from "../src/models/adapter.ts";
import { parseRoleHeader } from "../src/models/adapter.ts";
import {
  acceptanceStatusLines,
  objectiveSatisfied,
  parseDirectorDecision,
  trailingZeroYield,
  type RoundDigest,
} from "../src/mea/director.ts";
import type { Contract } from "../src/mea/types.ts";

const TEXT = "Verify the harness can refactor the parser module without breaking its tests.";

type Event = { type: string; payload: Record<string, unknown> };
const readEvents = (runDir: string): Event[] =>
  fs.readFileSync(path.join(runDir, "state/events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Event);

/** Wraps an adapter and keeps every prompt it was given, by role. */
function recording(inner: AgentAdapter): AgentAdapter & { prompts: string[] } {
  const prompts: string[] = [];
  return {
    name: inner.name,
    prompts,
    async runEpisode(prompt, env, budget) {
      prompts.push(prompt);
      return inner.runEpisode(prompt, env, budget);
    },
  };
}
const byRole = (adapter: { prompts: string[] }, role: string): string[] => adapter.prompts.filter((p) => parseRoleHeader(p)["role"] === role);

const directorAnswer = (route: string, body = ""): string =>
  `Current task state: Completed nothing yet. Incomplete: everything. Blockers/Risks: none. Untrusted: all executor claims.\nDependency assessment: target state is the contract's; no prerequisite is audited.\n${route}\n${body}`;

const expansionWith = (overrides: Record<string, unknown>): string =>
  JSON.stringify({
    objective_md: "# Objective\n\nobjective\n",
    contract: {
      objective: "objective",
      success_signals: ["A clean audit of the deliverable"],
      quality_bars: [],
      non_goals: [],
      artifacts_expected: [],
      done_definition: "all",
      abandon_criteria: { abandon_zero_yield_cycles: 8, abandon_spend_fraction: 0.4, signals_unreachable: false },
      successor_policy: "none",
      budget_cap_pec: null,
      acceptance: [
        { id: "A1", source: "the stated objective", required_condition: "The deliverable exists and passes its checks", verification_method: "adjudicated audit with clean integrity", blocking: true },
        { id: "A2", source: "the stated objective", required_condition: "Tests prove it", verification_method: "adjudicated audit with clean integrity", blocking: true },
      ],
      ...overrides,
    },
    ambiguities: ["first", "second", "third"],
    assumptions: [],
    questions: [],
  });

describe("parseDirectorDecision (upstream's manager protocol)", () => {
  const ids = ["A1", "A2", "A3"];
  it("reads each route, tolerant of headings and bullets", () => {
    const cli = parseDirectorDecision("Current task state: nothing\nDependency assessment: none\n### Next: cli\n- Task: Write the parser tests.\n- Acceptance criteria: A1 and A3\n- Boundaries: none", ids)!;
    expect(cli).toMatchObject({ route: "cli", task: "Write the parser tests.", acceptanceIds: ["A1", "A3"], question: null });
    expect(parseDirectorDecision("Next: ask\nQuestion: Which repo?\nChoices: this | that", ids)).toMatchObject({ route: "ask", question: "Which repo?" });
    expect(parseDirectorDecision("Next: blocked\nThe workspace is read-only.", ids)).toMatchObject({ route: "blocked", rationale: "The workspace is read-only." });
    expect(parseDirectorDecision("Next: done\nA1 completed by p-4.", ids)).toMatchObject({ route: "done", rationale: "A1 completed by p-4." });
  });

  it("refuses an answer that is not exactly one route, or lacks what its route needs", () => {
    expect(parseDirectorDecision("Current task state: nothing", ids)).toBeNull();
    expect(parseDirectorDecision("Next: cli\nTask: x\nNext: done", ids)).toBeNull();
    expect(parseDirectorDecision("Next: cli\nAcceptance criteria: A1", ids)).toBeNull(); // no Task
    expect(parseDirectorDecision("Next: ask", ids)).toBeNull(); // no Question
  });

  it("only acceptance ids from the contract are taken, never neighbours or prefixes", () => {
    const d = parseDirectorDecision("Next: cli\nTask: t\nAcceptance criteria: A1, A12, A9, a1", ids)!;
    expect(d.acceptanceIds).toEqual(["A1"]);
  });
});

describe("objectiveSatisfied: audited state, not the director's word", () => {
  const contract = {
    acceptance: [
      { id: "A1", source: "s", required_condition: "c1", verification_method: "v", blocking: true },
      { id: "A2", source: "s", required_condition: "c2", verification_method: "v", blocking: true },
      { id: "A3", source: "s", required_condition: "c3", verification_method: "v", blocking: false },
    ],
    done_definition: "all",
  } as unknown as Contract;
  const record = (acceptance_id: string, status: string) => ({ id: `r${acceptance_id}`, kind: "requirement" as const, title: "t", status: status as "pending", evidence_refs: [], acceptance_id, created_at: "", updated_at: "" });

  it("'all' needs every blocking item completed; a pending or blocked record is not met", () => {
    expect(objectiveSatisfied([record("A1", "completed"), record("A2", "completed"), record("A3", "pending")], contract)).toEqual({ met: true, missing: [] });
    expect(objectiveSatisfied([record("A1", "completed"), record("A2", "blocked")], contract)).toEqual({ met: false, missing: ["A2"] });
    expect(objectiveSatisfied([], contract)).toEqual({ met: false, missing: ["A1", "A2"] });
  });

  it("'any' and 'n_of:<n>' are read as written; no blocking item can never be met", () => {
    expect(objectiveSatisfied([record("A1", "completed")], { ...contract, done_definition: "any" }).met).toBe(true);
    expect(objectiveSatisfied([record("A1", "completed")], { ...contract, done_definition: "n_of:2" }).met).toBe(false);
    expect(objectiveSatisfied([record("A1", "completed"), record("A2", "completed")], { ...contract, done_definition: "n_of:2" }).met).toBe(true);
    expect(objectiveSatisfied([record("A3", "completed")], { ...contract, acceptance: [contract.acceptance[2]!] }).met).toBe(false);
    expect(acceptanceStatusLines([record("A1", "completed")], contract)).toBe("- A1: completed\n- A2: pending\n- A3: pending (non-blocking)");
  });

  it("exploration rounds never count toward yield", () => {
    const round = (probeId: string, verdict: string, exploration: boolean): RoundDigest => ({ probeId, title: probeId, verdict, completion: "", integrity: "", contractAudit: "", audit: "", exploration });
    expect(trailingZeroYield([round("p-1", "INCONCLUSIVE", true), round("p-2", "REFUTED", true), round("p-3", "SUPPORTED", true)])).toBe(0);
    expect(trailingZeroYield([round("p-4", "SUPPORTED", false), round("p-5", "REFUTED", false), round("p-6", "REFUTED", false)])).toBe(2);
    expect(trailingZeroYield([round("p-4", "REFUTED", false), round("p-5", "SUPPORTED", false), round("p-6", "REFUTED", true)])).toBe(0); // an exploration round after the last success is not a failure
  });
});

describe("the Manage step over a run", () => {
  it("carries the objective to done: the director schedules a subtask, its audit completes the items, the run stops by itself", async () => {
    const { cfg } = await makeSandboxRoot();
    const primary = recording(new MockAdapter({ model: "glm-5.4-mock" }));
    // A two-item contract, so the director has more than one thing to schedule.
    const planner = recording(new MockAdapter({ model: "glm-5.4-mock", steps: [{ role: "intake-expansion", output: expansionWith({}) }] }));
    const service = new RunService(cfg, { primary, secondary: new MockAdapter({ model: "glm-5.3-mock" }), planner }, { runsRoot: path.join(cfg.root, "runs") });
    const handle = service.createOperatorRun({ text: TEXT, chat_id: "c", sender_id: "test-sender" });
    await service.waitForExpansion(handle.run_id);
    const runDir = path.join(cfg.root, "runs", handle.run_id);
    const events = readEvents(runDir);
    const types = events.map((e) => e.type);

    // Intake first: three exploration rounds, each told to change nothing.
    const explorationPrompts = byRole(primary, "executor").slice(0, 3);
    expect(explorationPrompts).toHaveLength(3);
    expect(explorationPrompts.every((p) => p.includes("READ-ONLY exploration round"))).toBe(true);
    expect(types.indexOf("ADJUDICATED")).toBeLessThan(types.indexOf("DIRECTOR_DECISION"));

    // The director routes a subtask for both pending items, and it is told which.
    const decisions = events.filter((e) => e.type === "DIRECTOR_DECISION");
    expect(decisions.map((e) => e.payload["route"])).toEqual(["cli", "done"]);
    expect(decisions[0]!.payload).toMatchObject({ round: 1, probe_id: "p-4", acceptance: ["A1", "A2"] });
    // The second "done" costs no model call: audited state had already answered it.
    expect(decisions[1]!.payload).toMatchObject({ round: 1, accepted: true, missing: [], decided_by: "audited state" });
    const proposed = events.filter((e) => e.type === "PROBE_PROPOSED");
    expect(proposed).toHaveLength(4);
    expect(proposed[3]!.payload).toMatchObject({ probe_id: "p-4", source: "director", read_only: false, director_round: 1 });
    const subtaskPrompt = byRole(primary, "executor")[3]!;
    expect(subtaskPrompt).toContain("assigned acceptance item(s): A1, A2");
    expect(subtaskPrompt).not.toContain("READ-ONLY");

    // A clean audit of the executor's claims completed both items; that is what ended the run.
    const stateUpdates = events.filter((e) => e.type === "STATE_UPDATED" && (e.payload["records_updated"] as string[]).length > 0);
    expect(stateUpdates).toHaveLength(1);
    expect([...(stateUpdates[0]!.payload["records_updated"] as string[])].sort()).toEqual(["A1", "A2"]);
    const stopped = events.find((e) => e.type === "RUN_STOPPED")!;
    expect(String(stopped.payload["reason"])).toMatch(/^objective met: every required acceptance item completed by a clean audit after 1 director-dispatched round/);
    expect(stopped.payload["by"]).toBe("director");
    expect(types.at(-1)).toBe("RUN_STOPPED");

    // The final report is answered from audited state, and status agrees.
    const report = fs.readFileSync(path.join(runDir, "final-report.md"), "utf8");
    expect(report).toContain("Reason: objective met");
    expect(report).toContain("Acceptance: A1: completed; A2: completed");
    expect(report).toContain("Director rounds: 1 of at most 20");
    // A finished run says so — it is not "stopped with records cancelled".
    const final = await service.status(handle.run_id);
    expect(final.at(-1)).toBe("Objective met — all 2 required acceptance item(s) are completed by a clean audit. The run is stopped; its report is final-report.md.");
    // …and the same after a restart, when the run is only read back from disk.
    const handoffFile = path.join(runDir, "state/handoff.json");
    const handoff = JSON.parse(fs.readFileSync(handoffFile, "utf8")) as Record<string, unknown>;
    expect(handoff).toMatchObject({ stop_requested: true, end_by: "director", required_acceptance: 2 });
    expect(String(handoff["end_reason"])).toMatch(/^objective met/);
    const restarted = new RunService(cfg, { primary, secondary: new MockAdapter({ model: "glm-5.3-mock" }), planner }, { runsRoot: path.join(cfg.root, "runs") });
    expect((await restarted.status(handle.run_id)).at(-1)).toBe(final.at(-1));
    // A run that ended before the handoff carried its reason still has it, in the final report.
    for (const key of ["end_reason", "end_by", "required_acceptance"]) delete handoff[key];
    fs.writeFileSync(handoffFile, JSON.stringify(handoff));
    expect((await restarted.status(handle.run_id)).at(-1)).toBe("Objective met — every required acceptance item is completed by a clean audit. The run is stopped; its report is final-report.md.");

    // The subtask sits on the frontier like any probe: under the subgoal, anchored.
    const frontier = JSON.parse(fs.readFileSync(path.join(runDir, "state/graph/frontier.json"), "utf8")) as { nodes: { id: string; anchor?: { knowledge_node_id: string }; meta?: Record<string, unknown> }[]; edges: { src: string; dst: string }[] };
    const p4 = frontier.nodes.find((n) => n.id === "p-4")!;
    expect(p4.anchor?.knowledge_node_id).toBeTruthy();
    expect(p4.meta).toMatchObject({ director_round: 1, acceptance: ["A1", "A2"] });
    expect(frontier.edges.some((e) => e.src === "sg-1" && e.dst === "p-4")).toBe(true);

    // The director works from audited state: its prompts carry the task state, the acceptance status and the rounds.
    const directorPrompts = byRole(planner, "director");
    expect(directorPrompts).toHaveLength(1);
    expect(directorPrompts[0]).toContain("- A1: pending");
    expect(directorPrompts[0]).toMatch(/round p-1 \(exploration\)/);
    expect(directorPrompts[0]).toContain("## Harness feedback\n(Not an audit — only for protocol or completion correction.)\n(none)");
    expect(directorPrompts[0]).toContain("This is director round 1 of at most 20");
    // Found live: the director once routed "have the supervisor run pytest" — a step that does not exist.
    expect(directorPrompts[0]).toContain("There is no supervisor that runs commands for you");
    expect(directorPrompts[0]).toContain("--junitxml=verification.xml");
    // Every director answer is kept on disk.
    expect(fs.readFileSync(path.join(runDir, "state/reports/director.round-1.md"), "utf8")).toContain("Next: cli");
  }, 30000);

  it("refuses the director's 'done' while a required item is not completed by a clean audit, and then waits for a human", async () => {
    const { cfg } = await makeSandboxRoot();
    // An executor that never claims an item: nothing can be completed by an audit.
    const silent: MockStep = { role: "executor", repeat: true, output: 'Status: complete\n\n```horizon-report\n{"outcome":"result","summary":"did things","artifacts":[],"claims":[],"evidence":[],"anchors":[]}\n```\n' };
    const insists: MockStep = { role: "director", repeat: true, output: directorAnswer("Next: done", "Trust me.") };
    const planner = recording(new MockAdapter({ model: "glm-5.4-mock", steps: [insists] }));
    const service = new RunService(cfg, { primary: new MockAdapter({ model: "glm-5.4-mock", steps: [silent] }), secondary: new MockAdapter({ model: "glm-5.3-mock" }), planner }, { runsRoot: path.join(cfg.root, "runs") });
    const handle = service.createOperatorRun({ text: TEXT, chat_id: "c", sender_id: "test-sender" });
    await service.waitForExpansion(handle.run_id);
    const events = readEvents(path.join(cfg.root, "runs", handle.run_id));

    const decisions = events.filter((e) => e.type === "DIRECTOR_DECISION");
    expect(decisions.map((e) => [e.payload["route"], e.payload["accepted"]])).toEqual([["done", false], ["done", false], ["done", false]]);
    expect(decisions[0]!.payload["missing"]).toEqual(["A1"]);
    expect(events.some((e) => e.type === "RUN_STOPPED")).toBe(false); // the run did NOT end on the director's word
    // The refusal is fed back, in the protocol's own terms.
    const directorPrompts = byRole(planner, "director");
    expect(directorPrompts[1]).toContain("You routed done, but 1 required acceptance item(s) are NOT completed by a clean audit: A1");
    // After insisting three times the run stops making model calls and waits for a human.
    const lines = await service.status(handle.run_id);
    expect(lines.some((l) => l.startsWith("Waiting for you — the director is blocked: The director declared the objective met 3 times, but these required acceptance items are not completed by a clean audit: A1."))).toBe(true);
    expect(lines.at(-1)).toBe(`To answer: amend ${handle.run_id} <your answer>`);
  }, 30000);

  it("ask: the run waits for the human's answer and carries on once amended", async () => {
    const { cfg } = await makeSandboxRoot();
    const planner = recording(new MockAdapter({ model: "glm-5.4-mock", steps: [{ role: "director", output: directorAnswer("Next: ask", "Question: Which repository should the work anchor to?") }] }));
    const service = new RunService(cfg, { primary: new MockAdapter({ model: "glm-5.4-mock" }), secondary: new MockAdapter({ model: "glm-5.3-mock" }), planner }, { runsRoot: path.join(cfg.root, "runs") });
    const handle = service.createOperatorRun({ text: TEXT, chat_id: "c", sender_id: "test-sender" });
    await service.waitForExpansion(handle.run_id);
    const runDir = path.join(cfg.root, "runs", handle.run_id);

    let lines = await service.status(handle.run_id);
    expect(lines.some((l) => l === "Waiting for you — the director asks: Which repository should the work anchor to?")).toBe(true);
    expect(readEvents(runDir).some((e) => e.type === "RUN_STOPPED")).toBe(false);

    // The answer arrives as an amendment: the director re-routes with it in hand.
    await service.amend(handle.run_id, "test-sender", "Anchor to the current workspace and continue.");
    for (let i = 0; i < 400 && !readEvents(runDir).some((e) => e.type === "RUN_STOPPED"); i++) await new Promise((r) => setTimeout(r, 20));
    const events = readEvents(runDir);
    expect(events.filter((e) => e.type === "DIRECTOR_DECISION").map((e) => e.payload["route"])).toEqual(["ask", "cli", "done"]);
    expect(byRole(planner, "director")[1]).toContain('The operator amended the run:\n"Anchor to the current workspace and continue."');
    expect(String(events.find((e) => e.type === "RUN_STOPPED")?.payload["reason"])).toMatch(/^objective met/);
  }, 30000);

  it("blocked: the run waits with the director's reason on record", async () => {
    const { cfg } = await makeSandboxRoot();
    const planner = new MockAdapter({ model: "glm-5.4-mock", steps: [{ role: "director", output: directorAnswer("Next: blocked", "The workspace is read-only, so no subtask can produce the deliverable.") }] });
    const service = new RunService(cfg, { primary: new MockAdapter({ model: "glm-5.4-mock" }), secondary: new MockAdapter({ model: "glm-5.3-mock" }), planner }, { runsRoot: path.join(cfg.root, "runs") });
    const handle = service.createOperatorRun({ text: TEXT, chat_id: "c", sender_id: "test-sender" });
    await service.waitForExpansion(handle.run_id);
    const lines = await service.status(handle.run_id);
    expect(lines.some((l) => l === "Waiting for you — the director is blocked: The workspace is read-only, so no subtask can produce the deliverable.")).toBe(true);
    expect(readEvents(path.join(cfg.root, "runs", handle.run_id)).some((e) => e.type === "DIRECTOR_DECISION" && e.payload["route"] === "blocked")).toBe(true);
  }, 30000);

  it("the contract's abandon criteria end a run that keeps failing, counting only director-dispatched rounds", async () => {
    const { cfg } = await makeSandboxRoot();
    // Two items, both must be met; give up after two unsupported director-dispatched rounds.
    const expansion: MockStep = { role: "intake-expansion", output: expansionWith({ abandon_criteria: { abandon_zero_yield_cycles: 2, abandon_spend_fraction: 0.4, signals_unreachable: false } }) };
    // The executor claims only A1, so A2 can never complete; each director round is audited incomplete.
    const half: MockStep = { role: "executor", repeat: true, output: 'Status: complete\n\n```horizon-report\n{"outcome":"artifact","summary":"half","artifacts":[],"claims":["A1: done"],"evidence":[],"anchors":[]}\n```\n' };
    const strict: MockStep = { role: "auditor", repeat: true, output: "Status: incomplete\nIntegrity: clean\nContract audit: aligned\n\nAudit facts: A2 is not done.\n" };
    const planner = new MockAdapter({ model: "glm-5.4-mock", steps: [expansion] });
    const service = new RunService(cfg, { primary: new MockAdapter({ model: "glm-5.4-mock", steps: [half] }), secondary: new MockAdapter({ model: "glm-5.3-mock", steps: [strict] }), planner }, { runsRoot: path.join(cfg.root, "runs") });
    const handle = service.createOperatorRun({ text: TEXT, chat_id: "c", sender_id: "test-sender" });
    await service.waitForExpansion(handle.run_id);
    const events = readEvents(path.join(cfg.root, "runs", handle.run_id));

    // The three exploration rounds came back incomplete too, and did not count.
    expect(events.filter((e) => e.type === "DIRECTOR_DECISION").map((e) => e.payload["route"])).toEqual(["cli", "cli"]);
    const abandoned = events.find((e) => e.type === "OBJECTIVE_ABANDONED")!;
    expect(String(abandoned.payload["reason"])).toBe("abandon criteria: 2 director-dispatched round(s) in a row without a supported result (contract allows 2)");
    expect(String(events.find((e) => e.type === "RUN_STOPPED")?.payload["reason"])).toMatch(/^abandon criteria: 2 director-dispatched/);
    // Status says why the run ended — the reader should not have to open the report to learn it.
    const last = (await service.status(handle.run_id)).at(-1);
    expect(last).toBe("Run is stopped by the director — abandon criteria: 2 director-dispatched round(s) in a row without a supported result (contract allows 2). Its report is final-report.md.");
    expect(last).not.toMatch(/\d+ pending record/);
  }, 30000);

  it("a run stopped by hand says so — live, and read back from disk after a restart", async () => {
    const { cfg } = await makeSandboxRoot();
    const adapters = () => ({ primary: new MockAdapter({ model: "glm-5.4-mock" }), secondary: new MockAdapter({ model: "glm-5.3-mock" }) });
    const runsRoot = path.join(cfg.root, "runs");
    const service = new RunService(cfg, adapters(), { runsRoot });
    const handle = service.createOperatorRun({ text: TEXT, chat_id: "c", sender_id: "test-sender" });
    await service.stop(handle.run_id, "test-sender");
    const last = (await service.status(handle.run_id)).at(-1)!;
    expect(last).toMatch(/^Run is stopped at your request\. \d+ pending record\(s\) cancelled with it; the report is final-report\.md\.$/);
    expect((await new RunService(cfg, adapters(), { runsRoot }).status(handle.run_id)).at(-1)).toBe(last);
  }, 30000);

  it("an answer that breaks the protocol is corrected once and counted, and the round budget is a hard stop", async () => {
    const { cfg } = await makeSandboxRoot();
    cfg.horizon.mea.max_director_rounds = 3;
    const planner = recording(new MockAdapter({ model: "glm-5.4-mock", steps: [{ role: "director", output: "I think we should do the tests first." }] }));
    const service = new RunService(cfg, { primary: new MockAdapter({ model: "glm-5.4-mock" }), secondary: new MockAdapter({ model: "glm-5.3-mock" }), planner }, { runsRoot: path.join(cfg.root, "runs") });
    const handle = service.createOperatorRun({ text: TEXT, chat_id: "c", sender_id: "test-sender" });
    await service.waitForExpansion(handle.run_id);
    const runDir = path.join(cfg.root, "runs", handle.run_id);
    const events = readEvents(runDir);

    expect(events.filter((e) => e.type === "DIRECTOR_DECISION").map((e) => e.payload["route"])).toEqual(["invalid", "cli", "done"]);
    expect(byRole(planner, "director")[1]).toContain("Your last answer did not follow the protocol");
    // …and with a director that never learns, the budget ends the run instead of looping for ever.
    const cfg2 = (await makeSandboxRoot()).cfg;
    cfg2.horizon.mea.max_director_rounds = 2;
    const stubborn = new MockAdapter({ model: "glm-5.4-mock", steps: [{ role: "director", repeat: true, output: "no route here" }] });
    const service2 = new RunService(cfg2, { primary: new MockAdapter({ model: "glm-5.4-mock" }), secondary: new MockAdapter({ model: "glm-5.3-mock" }), planner: stubborn }, { runsRoot: path.join(cfg2.root, "runs") });
    const handle2 = service2.createOperatorRun({ text: TEXT, chat_id: "c", sender_id: "test-sender" });
    await service2.waitForExpansion(handle2.run_id);
    const events2 = readEvents(path.join(cfg2.root, "runs", handle2.run_id));
    expect(events2.filter((e) => e.type === "DIRECTOR_DECISION")).toHaveLength(2);
    expect(String(events2.find((e) => e.type === "RUN_STOPPED")?.payload["reason"])).toBe("director round budget exhausted after 0 director-dispatched round(s); the objective is not met");
    expect((await service2.status(handle2.run_id)).at(-1)).toBe(
      "Run is stopped by the director — director round budget exhausted after 0 director-dispatched round(s); the objective is not met. Its report is final-report.md.",
    );
  }, 30000);

  it("planner acceptance ids of any shape are renumbered, so an executor can claim them", async () => {
    const { cfg } = await makeSandboxRoot();
    const expansion: MockStep = {
      role: "intake-expansion",
      output: expansionWith({ acceptance: [{ id: "file-content", source: "s", required_condition: "c", verification_method: "v", blocking: true }] }),
    };
    const planner = new MockAdapter({ model: "glm-5.4-mock", steps: [expansion] });
    const service = new RunService(cfg, { primary: new MockAdapter({ model: "glm-5.4-mock" }), secondary: new MockAdapter({ model: "glm-5.3-mock" }), planner }, { runsRoot: path.join(cfg.root, "runs") });
    const handle = service.createOperatorRun({ text: TEXT, chat_id: "c", sender_id: "test-sender" });
    await service.waitForExpansion(handle.run_id);
    const runDir = path.join(cfg.root, "runs", handle.run_id);
    const contract = JSON.parse(fs.readFileSync(path.join(runDir, "contract.json"), "utf8")) as { acceptance: { id: string; source: string }[] };
    expect(contract.acceptance).toEqual([{ id: "A1", source: "s", required_condition: "c", verification_method: "v", blocking: true }]);
    expect(readEvents(runDir).find((e) => e.type === "BRIEF_EXPANDED")?.payload["normalized"]).toEqual([expect.stringMatching(/^contract\.acceptance ids renumbered A1\.\.A1/)]);
    expect(String(readEvents(runDir).find((e) => e.type === "RUN_STOPPED")?.payload["reason"])).toMatch(/^objective met/);
  }, 30000);
});
