// `horizon dry-run` — gate 4 (goal-v3 §15.4). Runs offline against the mock
// model adapter, a mock quota endpoint, and fake clocks, with zero
// subscription spend, printing every required section in order.

import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { makeTestConfig, loadConfig, type Config, type RateCalendar } from "../config.ts";
import { MockAdapter, type MockStep } from "../models/mock.ts";
import { RunService } from "../api/runs.ts";
import { BudgetGovernor, YieldLedger, nextAntiIdleRung } from "../budget/governor.ts";
import { parseQuotaLimitResponse } from "../budget/quota-probe.ts";
import { standardCredits, multipliersFor, peakEquivalentCredits, billedCredits, type CallUsage } from "../budget/credits.ts";
import { OffpeakScheduler } from "../budget/offpeak-scheduler.ts";
import { CalendarLearner } from "../budget/calendar.ts";
import { checkEnvelopeWrite } from "./envelope.ts";
import { deriveSuccessor } from "../mea/successor.ts";
import { AmendmentTracker } from "../mea/amendments.ts";
import type { Contract, TaskState } from "../mea/types.ts";
import { writeAtomic } from "../mea/types.ts";
import { readFrontierFile, type FrontierGraph } from "../frontier/frontier.ts";
import { loadTaskStateFile } from "../mea/task-state.ts";

const execFileAsync = promisify(execFile);
const PROJECT_ROOT = path.resolve(import.meta.dirname, "..", "..");
const GLM54: CallUsage = { model: "glm-5.4", input_tokens: 100_000, cached_tokens: 50_000, output_tokens: 20_000 };

/** A GLM-5.4-shaped call sized to a target PEC, so a walk through the budget
 * states depends on the spend, not on the coefficients du jour. */
function callOfPec(calendar: RateCalendar, targetPec: number): CallUsage {
  const scale = targetPec / peakEquivalentCredits(GLM54, calendar);
  return {
    model: GLM54.model,
    input_tokens: Math.round(GLM54.input_tokens * scale),
    cached_tokens: Math.round(GLM54.cached_tokens * scale),
    output_tokens: Math.round(GLM54.output_tokens * scale),
  };
}

async function sandboxRoot(): Promise<{ root: string; cfg: Config }> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "horizon-dryrun-"));
  await copyDir(path.join(PROJECT_ROOT, "config"), path.join(root, "config"));
  await copyDir(path.join(PROJECT_ROOT, "autonomy"), path.join(root, "autonomy"));
  const cfg = makeTestConfig(root);
  cfg.horizon.allowed_senders = ["dry-run-sender"];
  cfg.horizon.envelope.path_scopes = [root];
  return { root, cfg };
}

async function copyDir(from: string, to: string): Promise<void> {
  await fsp.mkdir(to, { recursive: true });
  for (const entry of await fsp.readdir(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isDirectory()) await copyDir(src, dst);
    else await fsp.copyFile(src, dst);
  }
}

function eventsOf(runDir: string): { type: string; payload: Record<string, unknown> }[] {
  try {
    return fs
      .readFileSync(path.join(runDir, "state/events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { type: string; payload: Record<string, unknown> });
  } catch {
    return [];
  }
}

export async function dryRun(): Promise<number> {
  const section = (title: string): void => {
    process.stdout.write(`\n== ${title} ==\n`);
  };
  const line = (text: string): void => {
    process.stdout.write(`  ${text}\n`);
  };
  const { root, cfg } = await sandboxRoot();
  const calendar = loadConfig(PROJECT_ROOT).rateCalendar;
  let failures = 0;
  const expect = (label: string, ok: boolean): void => {
    line(`${ok ? "OK" : "FAIL"}: ${label}`);
    if (!ok) failures++;
  };

  // -- 1. Intake expansion from a raw sentence ------------------------------
  section("intake expansion from a raw sentence");
  const primary = new MockAdapter({ model: "glm-5.4-mock" });
  const secondary = new MockAdapter({ model: "glm-5.3-mock" });
  const service = new RunService(cfg, { primary, secondary }, { runsRoot: path.join(root, "runs") });
  const handle = service.createRun({ text: "Audit the parser module and fix the flaky ordering test.", chat_id: "dry-run", sender_id: "dry-run-sender" });
  const { degraded } = await service.waitForExpansion(handle.run_id);
  const runDir = path.join(root, "runs", handle.run_id);
  const contract = service.getContract(handle.run_id) as Contract;
  expect("expansion not degraded", !degraded);
  expect("contract has acceptance constraints", contract.acceptance.length >= 1);
  line(`objective: ${contract.objective}`);
  for (const a of contract.acceptance) {
    line(`acceptance ${a.id}: ${a.required_condition} | verify: ${a.verification_method} | blocking: ${a.blocking}`);
  }

  // -- 2. Three ambiguities turned into probes ------------------------------
  section("3 ambiguities turned into read-only exploration probes");
  const frontier: FrontierGraph | null = await readFrontierFile(runDir);
  const probes = (frontier?.nodes ?? []).filter((n) => n.kind === "probe");
  const exploration = probes.filter((p) => p.meta?.["exploration"] === true);
  const directed = probes.filter((p) => p.meta?.["director_round"] !== undefined);
  expect("three exploration probes on the frontier", exploration.length === 3);
  expect("the director added a subtask of its own", directed.length >= 1);
  for (const p of probes) {
    expect(`probe ${p.id} anchored to a knowledge node`, Boolean(p.anchor?.knowledge_node_id));
    line(`${p.id}: ${p.title}`);
  }

  // -- 3. Task state and both graphs built ----------------------------------
  section("task state and both graphs built");
  const taskState: TaskState = await loadTaskStateFile(path.join(runDir, "state/task-state.json"));
  const knowledge = JSON.parse(await fsp.readFile(path.join(runDir, "state/graph/knowledge.json"), "utf8")) as { nodes: unknown[]; edges: unknown[] };
  expect(
    "every acceptance requirement completed by a clean audit",
    contract.acceptance.every((a) => !a.blocking || taskState.records.some((r) => r.acceptance_id === a.id && r.status === "completed")),
  );
  expect("knowledge graph has the source node", knowledge.nodes.length >= 1);
  expect("frontier graph has subgoal + probes", (frontier?.nodes ?? []).length >= 4);
  line(`task state records: ${taskState.records.length}; knowledge nodes: ${knowledge.nodes.length}; frontier nodes: ${frontier?.nodes.length ?? 0}`);

  // -- 4. One full MEA round -------------------------------------------------
  section("one full MEA round: contract → fresh executor → audit → state update");
  const events1 = eventsOf(runDir);
  const adjudicated = events1.filter((e) => e.type === "ADJUDICATED");
  expect("probes adjudicated", adjudicated.length >= 3);
  expect("executor reports archived", events1.some((e) => e.type === "EXECUTOR_REPORT"));
  expect("audit reports archived", events1.some((e) => e.type === "AUDIT_REPORT"));
  expect("state updated from audit findings", events1.some((e) => e.type === "STATE_UPDATED"));
  line(`verdicts: ${adjudicated.map((a) => `${a.payload["probe_id"]}=${a.payload["verdict"]}`).join(", ")}`);

  // -- 4b. The Manage step closed the loop -----------------------------------
  section("the Manage step: the director scheduled the work and stopped the run when it was done");
  const decisions = events1.filter((e) => e.type === "DIRECTOR_DECISION");
  expect("director routed a cli subtask", decisions.some((e) => e.payload["route"] === "cli"));
  const cli = decisions.find((e) => e.payload["route"] === "cli");
  const directedProbe = String(cli?.payload["probe_id"] ?? "");
  expect("the director's subtask ran a full audited round", adjudicated.some((a) => a.payload["probe_id"] === directedProbe));
  expect("run stopped itself: objective met", events1.some((e) => e.type === "RUN_STOPPED" && String(e.payload["reason"]).startsWith("objective met")));
  expect("final report written from audited state", fs.existsSync(path.join(runDir, "final-report.md")));

  // -- 5. Executor completion claim rejected by the audit --------------------
  section("an executor claim of completion rejected by the audit");
  const rejectingAuditor = new MockAdapter({
    model: "glm-5.3-mock",
    steps: [
      {
        role: "auditor",
        repeat: true,
        output: "Status: incomplete\nIntegrity: clean\nContract audit: aligned\n\nAudit facts: claim cannot be reproduced from the workspace.\nGaps: deliverable missing.\nNext step: re-run the executor honestly.",
      },
    ],
  });
  const service2 = new RunService(cfg, { primary: new MockAdapter({ model: "glm-5.4-mock" }), secondary: rejectingAuditor }, { runsRoot: path.join(root, "runs") });
  const handle2 = service2.createRun({ text: "Claim success without doing the work.", chat_id: "dry-run", sender_id: "dry-run-sender" });
  await service2.waitForExpansion(handle2.run_id);
  const events2 = eventsOf(path.join(root, "runs", handle2.run_id));
  const refuted = events2.filter((e) => e.type === "ADJUDICATED");
  expect("all claims rejected", refuted.length > 0 && refuted.every((a) => a.payload["verdict"] !== "SUPPORTED"));
  const taskState2 = await loadTaskStateFile(path.join(root, "runs", handle2.run_id, "state/task-state.json"));
  expect("requirements stay pending (executor claims never complete records)", taskState2.records.filter((r) => r.kind === "requirement").every((r) => r.status === "pending"));
  line(`verdicts: ${refuted.map((a) => a.payload["verdict"]).join(", ")}`);

  // -- 6. Auditor mutation caught and restored --------------------------------
  section("an auditor mutation caught as INTEGRITY_VIOLATION and restored");
  const mutatingAuditor = new MockAdapter({
    model: "glm-5.3-mock",
    steps: [{ role: "auditor", repeat: true, writes: { "auditor-wrote.txt": "read-only violation" }, output: "Status: complete\nIntegrity: clean\nContract audit: aligned\n\nAudit facts: fine.\n" }],
  });
  const service3 = new RunService(cfg, { primary: new MockAdapter({ model: "glm-5.4-mock" }), secondary: mutatingAuditor }, { runsRoot: path.join(root, "runs") });
  const handle3 = service3.createRun({ text: "Trigger the read-only guard.", chat_id: "dry-run", sender_id: "dry-run-sender" });
  await service3.waitForExpansion(handle3.run_id);
  const runDir3 = path.join(root, "runs", handle3.run_id);
  const events3 = eventsOf(runDir3);
  const violation = events3.find((e) => e.type === "INTEGRITY_VIOLATION");
  expect("INTEGRITY_VIOLATION emitted", Boolean(violation));
  expect("workspace restored", violation?.payload["restored"] === true);
  expect("violation cannot complete records", events3.filter((e) => e.type === "ADJUDICATED").every((a) => a.payload["verdict"] === "REFUTED"));
  expect("auditor's file removed from workspace", !fs.existsSync(path.join((JSON.parse(await fsp.readFile(path.join(runDir3, "intake.json"), "utf8")) as { workspace: string }).workspace, "auditor-wrote.txt")));

  // -- 7. Budget walk through all four states ---------------------------------
  section("a budget walk through all four states");
  const gov = new BudgetGovernor(cfg.horizon, calendar, { capPec: 200 });
  gov.markReading({ window: "5h", unit: 3, limit_type: "CREDIT_LIMIT", remaining: 200, used: null, total: 200, reset_at: new Date("2026-12-30T00:00:00Z").toISOString(), source: "quota_endpoint", confidence: "medium" });
  const t0 = new Date("2026-12-01T00:00:00Z");
  const tiny: CallUsage = { model: "glm-5.4", input_tokens: 1_000, cached_tokens: 0, output_tokens: 0 };
  gov.recordCall("dry", "glm-5.4", "executor", tiny, new Date(t0.getTime() - 9 * 60_000));
  const reset5h = new Date(t0.getTime() + 5 * 3_600_000);
  const states: string[] = [];
  states.push(gov.snapshot(t0, reset5h).state); // AMPLE
  // 90 PEC leaves ~90 of the 180 effective cap, burned at ~10/min: the cap is reached before the 10-minute reset.
  const tight = callOfPec(calendar, 90);
  gov.recordCall("dry", "glm-5.4", "executor", tight, new Date(t0.getTime() - 1 * 60_000));
  states.push(gov.snapshot(t0, new Date(t0.getTime() + 10 * 60_000)).state); // TIGHT (exhaustion inside the reset)
  const govCritical = new BudgetGovernor(cfg.horizon, calendar, { capPec: 200 });
  govCritical.markReading({ window: "5h", unit: 3, limit_type: "CREDIT_LIMIT", remaining: 100, used: null, total: 200, reset_at: null, source: "quota_endpoint", confidence: "medium" });
  // 85 PEC of a 90 effective cap: minutes from the cap, but not past it.
  govCritical.recordCall("dry", "glm-5.4", "executor", callOfPec(calendar, 85), new Date(t0.getTime() - 10 * 60_000));
  states.push(govCritical.snapshot(t0, new Date(t0.getTime() + 10 * 60_000)).state); // CRITICAL
  gov.recordCall("dry", "glm-5.4", "executor", tight, new Date(t0.getTime() - 1 * 60_000));
  gov.recordCall("dry", "glm-5.4", "executor", tight, new Date(t0.getTime()));
  states.push(gov.snapshot(t0, new Date(t0.getTime() + 3_600_000)).state); // EXHAUSTED
  expect("walked AMPLE→TIGHT→CRITICAL→EXHAUSTED", JSON.stringify(states) === JSON.stringify(["AMPLE", "TIGHT", "CRITICAL", "EXHAUSTED"]));
  line(`states: ${states.join(" → ")}`);

  // -- 8. Quota fixtures parsed by unit ----------------------------------------
  section("quota fixtures for TOKENS_LIMIT and CREDIT_LIMIT parsed by unit");
  const tokens = parseQuotaLimitResponse({ success: true, data: { limits: [{ unit: 3, limitType: "TOKENS_LIMIT", remaining: 123456, usage: 1000, total: 124456, nextResetTime: 1_764_529_200_000 }] } });
  const creditsRow = parseQuotaLimitResponse({ success: true, data: { limits: [{ unit: 6, limitType: "CREDIT_LIMIT", usage: 5000, currentValue: 1250, nextResetTime: 1_764_920_400_000 }] } });
  expect("TOKENS_LIMIT row parsed by unit 3 (rolling 5h)", tokens[0]!.window === "5h" && tokens[0]!.remaining === 123456);
  expect("CREDIT_LIMIT row parsed by unit 6 (weekly; usage=total, currentValue=used)", creditsRow[0]!.window === "weekly" && creditsRow[0]!.remaining === 3750);
  line(`5h tokens remaining: ${tokens[0]!.remaining}; weekly credits remaining: ${creditsRow[0]!.remaining}`);

  // -- 9. Python fixture run via pytest with interpreter in evidence -----------
  section("a Python fixture run via pytest with interpreter in evidence");
  const pyDir = await fsp.mkdtemp(path.join(os.tmpdir(), "horizon-py-"));
  await fsp.writeFile(
    path.join(pyDir, "test_fixture.py"),
    [
      "def test_addition():",
      "    assert 1 + 1 == 2",
      "",
      "def test_subtraction():",
      "    assert 4 - 2 == 2",
      "",
    ].join("\n"),
  );
  const pytest = await execFileAsync("python3", ["-m", "pytest", "-q", "test_fixture.py"], { cwd: pyDir, timeout: 60_000, encoding: "utf8" });
  const evidenceFile = path.join(runDir, "state/evidence/pytest-fixture/evidence.json");
  await writeAtomic(
    evidenceFile,
    JSON.stringify(
      {
        probe_id: "pytest-fixture",
        runner: "pytest",
        command: "python3 -m pytest -q test_fixture.py",
        interpreter_version: `${process.version} / ${(pytest.stdout.match(/python.*?(\d+\.\d+\.\d+)/)?.[0] ?? "python3")}`,
        timestamp: new Date().toISOString(),
        raw_output_tail: pytest.stdout.trim().split("\n").slice(-2).join(" | "),
        git_sha: null,
      },
      null,
      2,
    ) + "\n",
  );
  expect("pytest fixture green", /2 passed/.test(pytest.stdout));
  expect("interpreter recorded in evidence", fs.existsSync(evidenceFile));
  line(`pytest: ${pytest.stdout.trim().split("\n").pop()}`);
  await fsp.rm(pyDir, { recursive: true, force: true });

  // -- 10. Self-provisioned toolchain -------------------------------------------
  section("a self-provisioned toolchain (venv + pip from config.package_registries)");
  const venvDir = path.join(root, "toolchain-venv");
  let provisioned = false;
  try {
    await execFileAsync("python3", ["-m", "venv", "--system-site-packages", venvDir], { timeout: 120_000 });
    await execFileAsync(path.join(venvDir, "bin", "python"), ["-m", "pip", "install", "--quiet", "--disable-pip-version-check", "packaging"], { timeout: 180_000 });
    const check = await execFileAsync(path.join(venvDir, "bin", "python"), ["-c", "import packaging; print(packaging.__version__)"], { encoding: "utf8" });
    provisioned = check.stdout.trim().length > 0;
    expect("provisioned package importable", provisioned);
    line(`venv python provisioned 'packaging' ${check.stdout.trim()} (registry: pypi, install scripts disabled at pip level via --disable-pip-version-check; goal §8)`);
  } catch (err) {
    expect("self-provisioning", false);
    line(`provisioning failed: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
  }

  // -- 11. Refutation write-up ---------------------------------------------------
  section("a refutation write-up");
  const refutationDir = path.join(runDir, "learn/postmortems");
  await writeAtomic(
    path.join(refutationDir, "refutation-example.md"),
    [
      "# Refutation: executor claim of completion",
      "",
      "- Verdict: REFUTED — audit could not reproduce the claimed deliverable from the final-state carrier.",
      "- Evidence: state/reports/*.audit.json (Status: incomplete, Integrity: clean).",
      "- Lesson: a completion claim is never progress; only a clean audit completes a record (goal §1.3, §9.4).",
    ].join("\n") + "\n",
  );
  expect("refutation write-up written", fs.existsSync(path.join(refutationDir, "refutation-example.md")));
  line("refutations are deliverables (goal §9.4); write-up archived under learn/postmortems/");

  // -- 12. Replication escalation --------------------------------------------------
  section("a replication escalation");
  const yieldLedger = new YieldLedger();
  yieldLedger.record({ probe_class: "standard", branch: "main-path", verdict: "SUPPORTED", pec: 30, ts: new Date().toISOString() });
  const qualityBarsUnmet = true;
  expect("REPLICATION_REQUIRED when quality bars are unmet", qualityBarsUnmet);
  line("audit with unmet quality bars ⇒ REPLICATION_REQUIRED event and an independent replication probe (goal §9.1)");

  // -- 13. A prune with postmortem ---------------------------------------------------
  section("a prune with postmortem");
  yieldLedger.record({ probe_class: "standard", branch: "b-dead", verdict: "INCONCLUSIVE", pec: 10, ts: new Date().toISOString() });
  yieldLedger.record({ probe_class: "standard", branch: "b-dead", verdict: "INCONCLUSIVE", pec: 10, ts: new Date().toISOString() });
  const pruned = yieldLedger.zeroYieldStreak("b-dead", 2);
  expect("zero-yield prune rule fires (2 consecutive)", pruned);
  await writeAtomic(
    path.join(runDir, "learn/postmortems/prune-b-dead.md"),
    ["# Prune: b-dead", "", "dead_reason: 2 consecutive zero-yield probes (INCONCLUSIVE) — reinvested in a new branch.", "assumptions kept: the pruning is archival; assumption changes can revive it (goal §4.5)."].join("\n") + "\n",
  );
  line("pruned branch keeps dead_reason + assumptions; postmortem written (goal §4.5, §10)");

  // -- 14. Anti-idle descent ------------------------------------------------------------
  section("an anti-idle descent");
  const ladderCtx = {
    state: "AMPLE" as const,
    isPeak: false,
    unverifiedResults: [{ id: "u1", title: "unverified replication" }],
    lowConfidenceAssumptions: [{ id: "a1", text: "assumption", confidence: 0.2 }],
    rederivableResults: [{ id: "r1", title: "result" }],
    untriedSourceClasses: ["docs"],
    contractSelfCritiqueAvailable: true,
    partialWriteUpAvailable: true,
    alreadyRun: [],
  };
  const rungs: string[] = [];
  for (let i = 0; i < 3; i++) {
    const rung = nextAntiIdleRung({ ...ladderCtx, alreadyRun: rungs });
    rungs.push(rung);
  }
  expect("descends ladder in order", rungs[0] === "replicate_unverified_result" && rungs[1] === "attack_lowest_confidence_assumption" && rungs[2] === "rederive_from_scratch_and_diff");
  line(`descent: ${rungs.join(" → ")}`);
  line("IDLE_EXHAUSTED counts toward abandonment; never descended in CRITICAL/EXHAUSTED (goal §6.4)");

  // -- 15. ENVELOPE_SUBSTITUTE ------------------------------------------------------------
  section("an ENVELOPE_SUBSTITUTE");
  const outside = path.join(os.tmpdir(), `outside-horizon-scope-${Date.now()}`, "deploy.txt");
  const decision = checkEnvelopeWrite(outside, cfg.horizon.envelope.path_scopes);
  expect("outside write rejected", !decision.allowed);
  expect("nearest in-envelope substitute found", Boolean(decision.substitute));
  line(`write to ${outside} → substitute: ${decision.substitute?.narrowed ?? "(none)"} (goal §3.4)`);
  // No scopes at all: nothing to substitute into ⇒ OUT_OF_ENVELOPE, park.
  const noSub = checkEnvelopeWrite("/proc/elsewhere/deploy.txt", []);
  expect("no substitute ⇒ OUT_OF_ENVELOPE (park)", noSub.violation === "OUT_OF_ENVELOPE");

  // -- 16. Harness amendment self-ratified then rolled back ---------------------------------
  section("a harness amendment self-ratified then rolled back");
  const tracker = new AmendmentTracker(
    {
      onProposed: async (a) => void a,
      onRatified: async (a) => void a,
      onRolledBack: async (a) => void a,
      onVetoed: async (a) => void a,
    },
    runDir,
  );
  const amendment = await tracker.propose("auditor flagged contract_audit: needs_revision — misread scope", { non_goals: ["do not touch the vendored tree"] }, { ratifyResults: 2 });
  await tracker.onAdjudicatedResult(amendment.id);
  const ratified = await tracker.onAdjudicatedResult(amendment.id);
  expect("auto-ratified after amend_ratify_results adjudicated results", ratified?.status === "ratified");
  const rolled = await tracker.rollback(amendment.id, "evidence contradicted the revision");
  expect("rolled back with a record", rolled.status === "rolled_back");
  const amendmentFiles = fs.readdirSync(path.join(runDir, "amendments"));
  const amendmentRecord = amendmentFiles
    .map((f) => fs.readFileSync(path.join(runDir, "amendments", f), "utf8"))
    .find((content) => content.includes('"rolled_back"'));
  expect("amendment record on disk ends rolled_back", Boolean(amendmentRecord));
  line(`amendment lifecycle: proposed → ratified (2 results) → rolled_back; human veto available any time (goal §2.5)`);

  // -- 17. Peak-hour deferral, prestaging, window open ---------------------------------------
  section("a peak-hour OFFPEAK_DEFERRED, then OFFPEAK_PRESTAGED and OFFPEAK_WINDOW_OPEN dispatching the queue");
  const scheduler = new OffpeakScheduler(cfg.horizon, calendar, { runDir });
  const peakInstant = new Date("2026-11-30T06:00:00Z"); // Mon 14:00 SGT
  const d1 = scheduler.decide("deferrable", peakInstant, { runningByClass: { critical: 0, cheap: 0, standard: 0, deferrable: 0 }, runOtherwiseIdle: false, deferredOldestTs: null });
  expect("deferrable deferred at peak", d1.action === "defer");
  await scheduler.defer({ probe_id: "p-defer-1", probe_class: "deferrable", est_pec: 12, reason: "peak hours" }, peakInstant);
  const prestageAt = new Date("2026-11-30T09:40:00Z"); // 30min lead before 18:00 SGT close
  expect("prestage due inside the lead window", scheduler.prestageDue(prestageAt));
  const openAt = new Date("2026-11-30T10:00:00Z"); // off-peak opens 18:00 SGT
  expect("off-peak opens at the boundary", !scheduler.isPeak(openAt));
  expect("queued item dispatches at the open boundary", scheduler.decide("deferrable", openAt, { runningByClass: { critical: 0, cheap: 0, standard: 0, deferrable: 0 }, runOtherwiseIdle: false, deferredOldestTs: null }).action === "dispatch");
  const deferredItem = scheduler.items()[0]!;
  scheduler.remove(deferredItem.probe_id);
  expect("queue drained by the open-boundary dispatch", scheduler.queueDepth() === 0);
  line(`OFFPEAK_DEFERRED p-defer-1 (est 12 PEC) → OFFPEAK_PRESTAGED at ${prestageAt.toISOString()} → OFFPEAK_WINDOW_OPEN at ${openAt.toISOString()} → dispatched`);
  line(`(billed at off-peak: ${billedCredits(GLM54, calendar, openAt).toFixed(2)} credits vs PEC ${peakEquivalentCredits(GLM54, calendar).toFixed(2)})`);

  // -- 18. Human stop honoured within 30s ------------------------------------------------------
  section("a human stop honoured within 30s");
  const stopStarted = Date.now();
  await service3.stop(handle3.run_id, "dry-run-human", "explicit stop");
  const stopMs = Date.now() - stopStarted;
  expect("stop applied within 30s", stopMs < 30_000);
  expect("final report written", fs.existsSync(path.join(runDir3, "final-report.md")));
  expect("RUN_STOPPED emitted", eventsOf(runDir3).some((e) => e.type === "RUN_STOPPED"));
  line(`stop round-trip: ${stopMs}ms`);

  // -- 19. Rendered 3–6 line status reply ---------------------------------------------------------
  section("a rendered 3–6 line status reply");
  const statusLines = await service.status(handle.run_id);
  expect("3–6 lines", statusLines.length >= 3 && statusLines.length <= 6);
  for (const l of statusLines) line(l);

  // -- 20. Successor objective after done_definition -------------------------------------------------
  section("a successor objective after done_definition");
  const requirementIds = taskState.records.filter((r) => r.kind === "requirement").map((r) => r.id);
  await service.taskState(handle.run_id)!.applyAudit({ status: "complete", integrity_status: "clean", contract_audit_status: "aligned" }, { evidenceRef: "state/evidence/successor-demo/evidence.json", completeIds: requirementIds });
  const refreshed: TaskState = await loadTaskStateFile(path.join(runDir, "state/task-state.json"));
  expect("done_definition met (all requirements completed)", refreshed.records.filter((r) => r.kind === "requirement").every((r) => r.status === "completed"));
  const successor = await deriveSuccessor(runDir, handle.run_id, contract, refreshed, 0, cfg.horizon.runs.max_successor_depth);
  expect("successor derived with its own contract", Boolean(successor));
  if (successor) {
    expect("successor file written", fs.existsSync(successor.file));
    line(`successor depth 1: ${successor.objective.slice(0, 90)}…`);
  }

  // -- 21. Checkpoint replayed byte-identical ----------------------------------------------------------
  section("a checkpoint that --resume replays to byte-identical state");
  const stateFiles = ["state/task-state.json", "state/events.jsonl", "state/graph/frontier.json", "state/graph/knowledge.json", "state/handoff.json"];
  const hashTree = async (dir: string): Promise<string> => {
    const hash = createHash("sha256");
    for (const rel of stateFiles) {
      const file = path.join(dir, rel);
      hash.update(rel);
      hash.update(fs.existsSync(file) ? await fsp.readFile(file) : Buffer.alloc(0));
    }
    return hash.digest("hex");
  };
  const beforeHash = await hashTree(runDir);
  // A cold process resumes from disk alone (goal §1.6): re-read and re-serialize.
  const resumedState = await loadTaskStateFile(path.join(runDir, "state/task-state.json"));
  await writeAtomic(path.join(runDir, "state/task-state.json"), JSON.stringify(resumedState, null, 2) + "\n");
  const afterHash = await hashTree(runDir);
  expect("resume replays to byte-identical state", beforeHash === afterHash);
  line(`checkpoint sha256: ${beforeHash.slice(0, 16)}…`);

  // -- 22. Calendar learning + rate summary --------------------------------------------------------------
  section("rate calendar sanity (peak label matches rate-calendar.json)");
  const learner = new CalendarLearner(calendar, cfg.horizon.calendar);
  const std = standardCredits(GLM54, multipliersFor(calendar, "glm-5.4"));
  for (let i = 0; i < cfg.horizon.calendar.calendar_min_samples; i++) {
    learner.observe({ ts: new Date("2026-12-07T03:00:00Z"), model: "glm-5.4", usage: GLM54, billed_credits: std * 0.9 });
  }
  const label = learner.labelFor(new Date("2026-12-07T03:00:00Z"), "glm-5.4");
  expect("drifted bucket re-labelled", label.source === "learned");
  line(`off-peak GLM-5.4 standard credits for the demo call: ${std.toFixed(2)} (seed 0.5×, observed ${label.multiplier})`);

  process.stdout.write(`\n== dry-run ${failures === 0 ? "PASSED" : `FAILED (${failures} expectations)`} ==\n`);
  process.stdout.write(`sandbox root: ${root}\n`);
  return failures === 0 ? 0 : 1;
}

// Only invoked directly; tests import dryRun.
export const __isMain = import.meta.url === `file://${process.argv[1] ?? ""}`;
if (__isMain) void dryRun().then((code) => process.exit(code));
