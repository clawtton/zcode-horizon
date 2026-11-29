// Tests for the final §14 deliverable modules: watchdog rules, lifecycle
// epochs, checkpoint verify, sandbox plan, runner, evidence, replication,
// sim-store, dreamer, playbooks, status rendering, amend application.

import { describe, expect, it } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { evaluate, ruleNoResult, watchdogExhaustion } from "../src/orchestrator/watchdog.ts";
import { Lifecycle } from "../src/orchestrator/lifecycle.ts";
import { CheckpointStore, hashStateTree } from "../src/orchestrator/checkpoint.ts";
import { buildSandboxPlan, resourceLimits } from "../src/orchestrator/sandbox.ts";
import { runProbe } from "../src/orchestrator/runner.ts";
import { planResume } from "../src/orchestrator/supervisor.ts";
import { buildEvidence, writeEvidence, hashInput } from "../src/adjudicator/evidence.ts";
import { replicationRequired, escalateReplication } from "../src/adjudicator/replication.ts";
import { SimStore } from "../src/learning/sim-store.ts";
import { compactDream, readDream } from "../src/learning/dreamer.ts";
import { PlaybookStore, appendMeta, PROMOTE_AFTER_SUPPORTED, DEMOTE_AFTER_REFUTED } from "../src/learning/playbooks.ts";
import { renderStatus } from "../src/api/status.ts";
import { applyHumanAmendment } from "../src/api/amend.ts";
import { validateContract } from "../src/mea/contract.ts";
import { ControlBus } from "../src/orchestrator/control-bus.ts";
import { EventLog } from "../src/orchestrator/event-log.ts";
import { TaskStateStore } from "../src/mea/task-state.ts";
import { loadConfig } from "../src/config.ts";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");
const cfg = loadConfig(PROJECT_ROOT);

describe("watchdog rules (goal §12.3)", () => {
  const cfgW = cfg.horizon.watchdog;
  it("trips each rule at its threshold and routes the action", () => {
    expect(ruleNoResult(cfgW.no_result_cycles + 1, cfgW).action).toBe("meta_review");
    expect(evaluate(
      { cyclesSinceResult: 0, recentFailures: cfgW.failed_rounds, sameClassZeroYield: 0, consecutiveOutOfEnvelope: 0, oldestDeferredMin: 0, maxDeferMin: 300, tripsWithoutRecovery: 0 },
      cfgW,
    ).action).toBe("forced_replan");
    expect(evaluate(
      { cyclesSinceResult: 0, recentFailures: 0, sameClassZeroYield: cfgW.class_repeat, consecutiveOutOfEnvelope: 0, oldestDeferredMin: 0, maxDeferMin: 300, tripsWithoutRecovery: 0 },
      cfgW,
    ).action).toBe("forced_class_switch");
    expect(evaluate(
      { cyclesSinceResult: 0, recentFailures: 0, sameClassZeroYield: 0, consecutiveOutOfEnvelope: cfgW.out_of_envelope_escalate + 1, oldestDeferredMin: 0, maxDeferMin: 300, tripsWithoutRecovery: 0 },
      cfgW,
    ).action).toBe("escalate_and_deprioritize");
    expect(evaluate(
      { cyclesSinceResult: 0, recentFailures: 0, sameClassZeroYield: 0, consecutiveOutOfEnvelope: 0, oldestDeferredMin: 301, maxDeferMin: 300, tripsWithoutRecovery: 0 },
      cfgW,
    ).action).toBe("promote_or_prune");
    expect(watchdogExhaustion(cfgW.max_trips, cfgW).action).toBe("exhausted");
  });

  it("ok when nothing trips", () => {
    expect(evaluate(
      { cyclesSinceResult: 0, recentFailures: 0, sameClassZeroYield: 0, consecutiveOutOfEnvelope: 0, oldestDeferredMin: 0, maxDeferMin: 300, tripsWithoutRecovery: 0 },
      cfgW,
    ).tripped).toBeNull();
  });
});

describe("lifecycle epochs (goal §12.1)", () => {
  it("increments resume_epoch and rejects stale writers", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "lifecycle-"));
    const lifecycle = new Lifecycle(root);
    await lifecycle.acquireHostLock();
    const s1 = await lifecycle.onResume(["r-1"]);
    expect(s1.resume_epoch).toBe(1);
    await lifecycle.onResume(["r-1", "r-2"]);
    expect((await lifecycle.load()).resume_epoch).toBe(2);
    expect(() => Lifecycle.assertFreshEpoch(1, 2)).toThrow(/stale worker epoch/);
    expect(() => Lifecycle.assertFreshEpoch(2, 2)).not.toThrow();
  });
});

describe("checkpoint verify (goal §7/§12.4)", () => {
  it("writes a manifest and verifies coherent resume (append-only growth ok)", async () => {
    const runDir = await fsp.mkdtemp(path.join(os.tmpdir(), "checkpoint-"));
    fs.mkdirSync(path.join(runDir, "state/graph"), { recursive: true });
    fs.writeFileSync(path.join(runDir, "state/task-state.json"), "{}");
    fs.writeFileSync(path.join(runDir, "state/events.jsonl"), '{"schema_version":1,"seq":1,"ts":"t","run_id":"r","type":"CHECKPOINT","payload":{}}\n');
    fs.writeFileSync(path.join(runDir, "state/graph/frontier.json"), "{}");
    fs.writeFileSync(path.join(runDir, "state/graph/knowledge.json"), "{}");
    const store = new CheckpointStore(runDir);
    await store.write(7);
    // Events grow (append-only) — coherent resume.
    fs.appendFileSync(path.join(runDir, "state/events.jsonl"), '{"schema_version":1,"seq":2,"ts":"t","run_id":"r","type":"CHECKPOINT","payload":{}}\n');
    const result = await store.verifyOnResume();
    expect(result.ok).toBe(true);
    // Tampered graph file → not ok.
    fs.writeFileSync(path.join(runDir, "state/graph/frontier.json"), '{"tampered":true}');
    expect((await store.verifyOnResume()).ok).toBe(false);
  });

  it("hashStateTree is stable across unchanged trees", async () => {
    const runDir = await fsp.mkdtemp(path.join(os.tmpdir(), "treehash-"));
    fs.mkdirSync(path.join(runDir, "state"), { recursive: true });
    fs.writeFileSync(path.join(runDir, "state/task-state.json"), "{}");
    const a = hashStateTree(runDir);
    const b = hashStateTree(runDir);
    expect(a).toBe(b);
  });
});

describe("sandbox plan (goal §11)", () => {
  it("builds a bwrap plan when available, blocks secrets, and exposes resource limits", () => {
    const plan = buildSandboxPlan({
      workspace: "/tmp/ws",
      resources: { cpu: 4, mem_mb: 4096, disk_mb: 10240, wall_time_s: 1800 },
      secretsPaths: ["/etc/zcode-horizon/hmac.key"],
    });
    expect(["bwrap", "none"]).toContain(plan.wrapper);
    expect(plan.blocked).toContain("/etc/zcode-horizon/hmac.key");
    expect(plan.writable).toContain("/tmp/ws");
    expect(resourceLimits(plan.resources).wall_time_s).toBe(1800);
  });
});

describe("probe runner (goal §8)", () => {
  it("runs a command in its own process group and returns tails", async () => {
    const result = await runProbe({
      argv: ["bash", "tests/fixtures/shell/run_check.sh", "4"],
      cwd: PROJECT_ROOT,
      resources: { cpu: 1, mem_mb: 256, disk_mb: 256, wall_time_s: 30 },
    });
    expect(result.exit_code).toBe(0);
    expect(result.stdout_tail).toContain("shell fixture: 4 == 4");
    expect(result.killed_reason).toBeNull();
  });

  it("kills the tree on wall_time", async () => {
    const result = await runProbe({
      argv: ["bash", "-c", "sleep 30"],
      cwd: PROJECT_ROOT,
      resources: { cpu: 1, mem_mb: 256, disk_mb: 256, wall_time_s: 1 },
    });
    expect(result.killed_reason).toBe("wall_time");
    expect(result.duration_ms).toBeLessThan(10_000);
  });
});

describe("supervisor resume plan (goal §12.1)", () => {
  it("orders live runs newest checkpoint first", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "supervisor-"));
    for (const [id, at] of [["r-old", 1000], ["r-new", 2000]] as const) {
      const dir = path.join(root, "runs", id, "state/checkpoints");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "latest.json"), JSON.stringify({ epoch: 1, written_at: new Date(at).toISOString() }));
    }
    const plan = planResume(root);
    expect(plan.mode).toBe("all");
    expect(plan.runs.map((r) => r.run_id)).toEqual(["r-new", "r-old"]);
    const single = planResume(root, "r-old");
    expect(single.runs).toHaveLength(1);
    expect(single.runs[0]!.run_id).toBe("r-old");
  });
});

describe("evidence + replication (goal §9.1)", () => {
  it("builds and persists an evidence record with mandatory fields", async () => {
    const runDir = await fsp.mkdtemp(path.join(os.tmpdir(), "evidence-"));
    const record = buildEvidence({
      probeId: "p-x",
      command: "pytest -q test_x.py",
      toolchain: { runner: "pytest", argv_template: [], manifest_path: "pytest.ini", interpreter_version: "3.12.3", lockfile_hash: null },
      gitSha: null,
      workspace: "/tmp/ws",
      inputs: [{ name: "test_x.py", contents: "def test(): pass" }],
      rawOutput: "1 passed",
      distribution: { runs: 5, values: [1, 1, 1, 1, 1], statistic: "pass" },
    });
    expect(record.input_hashes["test_x.py"]).toBe(hashInput("test_x.py", "def test(): pass"));
    const file = await writeEvidence(runDir, record);
    expect(JSON.parse(await fsp.readFile(file, "utf8"))["interpreter_version"]).toBe("3.12.3");
  });

  it("requires replication when quality bars are unmet and escalates with a fresh spec", async () => {
    expect(replicationRequired({ qualityBarsMet: false, usedUnverifiedResult: false }).required).toBe(true);
    expect(replicationRequired({ qualityBarsMet: true, usedUnverifiedResult: false }).required).toBe(false);
    const runDir = await fsp.mkdtemp(path.join(os.tmpdir(), "replication-"));
    const events = new EventLog(runDir, "r-1");
    await events.open();
    const replica = await escalateReplication(events, { probeId: "p-1", goal: "g", probeClass: "standard", anchorKnowledgeId: "k-1" }, "bars unmet");
    expect(replica.probeId).toBe("p-1-replica");
    expect(replica.probeClass).toBe("deferrable");
    const events2 = await events.readAll();
    expect(events2.some((e) => e.type === "REPLICATION_REQUIRED")).toBe(true);
    await events.close();
  });
});

describe("learning layer (goal §10)", () => {
  it("sim-store dedups by content hash and decides keep/revise/delete", async () => {
    const runDir = await fsp.mkdtemp(path.join(os.tmpdir(), "simstore-"));
    const store = new SimStore(path.join(runDir, "sim.json"));
    store.add("p-1", "verify the flaky checkout flow and fix the race condition thoroughly", "SUPPORTED");
    expect(store.decide("p-2", "verify the flaky checkout flow and fix the race condition thoroughly")!.decision).toBe("delete");
    const revised = store.decide("p-2", "verify the unrelated payment ledger reconciliation");
    expect(revised === null || ["keep", "revise"].includes(revised.decision)).toBe(true);
    store.add("p-2", "verify the flaky checkout flow and fix the race condition thoroughly", "REFUTED");
    expect(store.decide("p-3", "verify the flaky checkout flow and fix the race condition thoroughly")!.decision).toBe("revise");
    await store.save();
    expect(fs.existsSync(path.join(runDir, "sim.json"))).toBe(true);
  });

  it("dreamer compacts from audit reports only (executor trajectories excluded)", async () => {
    const runDir = await fsp.mkdtemp(path.join(os.tmpdir(), "dreamer-"));
    fs.mkdirSync(path.join(runDir, "state/reports"), { recursive: true });
    fs.writeFileSync(
      path.join(runDir, "state/reports/p-1.audit.json"),
      JSON.stringify({ probe_id: "p-1", status: "complete", integrity_status: "clean", contract_audit_status: "aligned", state_summary: "probe finished" }),
    );
    const result = await compactDream({ runDir, runId: "r-1", taskState: { run_id: "r-1", updated_at: "t", records: [] } });
    expect(result.executor_trajectories_used).toBe(0);
    expect(result.audit_reports_used).toBe(1);
    const dream = await readDream(runDir);
    expect(dream).toContain("probe finished");
  });

  it("playbooks promote after 3 SUPPORTED and demote after 2 REFUTED", async () => {
    const runDir = await fsp.mkdtemp(path.join(os.tmpdir(), "playbooks-"));
    const store = new PlaybookStore(runDir);
    const tactic = { domain: "parsers", name: "seeded-fuzz-diff" };
    await store.record(tactic, "SUPPORTED");
    await store.record(tactic, "SUPPORTED");
    expect(store.get(tactic)!.status).toBe("candidate");
    await store.record(tactic, "SUPPORTED");
    expect(store.get(tactic)!.status).toBe("promoted");
    expect(PROMOTE_AFTER_SUPPORTED).toBe(3);
    await store.record({ domain: "parsers", name: "naive-grep" }, "REFUTED");
    await store.record({ domain: "parsers", name: "naive-grep" }, "REFUTED");
    expect(store.get({ domain: "parsers", name: "naive-grep" })!.status).toBe("demoted");
    expect(DEMOTE_AFTER_REFUTED).toBe(2);
    const copied = await store.copyPromotedToShared(path.join(runDir, "..", "shared-learn"));
    expect(copied.length).toBe(1);
  });

  it("appendMeta writes the strategy log", async () => {
    const runDir = await fsp.mkdtemp(path.join(os.tmpdir(), "meta-"));
    const file = await appendMeta(runDir, { checkpoint: 3, note: "deferrable probes carry their weight off-peak", yield_per_1000_pec: { standard: 12.5, deferrable: 4.1 } });
    expect(await fsp.readFile(file, "utf8")).toContain("checkpoint 3");
  });
});

describe("api status + amend modules (goal §2.5/§2.6)", () => {
  it("renders 3–6 lines from disk", async () => {
    const runDir = await fsp.mkdtemp(path.join(os.tmpdir(), "status-"));
    const rendered = await renderStatus(runDir, cfg.rateCalendar);
    expect(rendered.lines.length).toBeGreaterThanOrEqual(3);
    expect(rendered.within_budget).toBe(true);
  });

  it("a stopped run's status says why it ended, from disk", async () => {
    const runDir = await fsp.mkdtemp(path.join(os.tmpdir(), "status-"));
    await fsp.mkdir(path.join(runDir, "state"));
    await fsp.writeFile(
      path.join(runDir, "state/handoff.json"),
      JSON.stringify({
        current_subgoal: "Ship it",
        last_adjudicated: "p-4: SUPPORTED",
        stop_requested: true,
        end_reason: "objective met: every required acceptance item completed by a clean audit after 1 director-dispatched round(s)",
        end_by: "director",
        required_acceptance: 4,
      }),
    );
    expect((await renderStatus(runDir, cfg.rateCalendar)).lines.at(-1)).toBe(
      "Objective met — all 4 required acceptance item(s) are completed by a clean audit. The run is stopped; its report is final-report.md.",
    );
    // A run that ended before the handoff carried its reason: the final report has it.
    await fsp.writeFile(path.join(runDir, "state/handoff.json"), JSON.stringify({ current_subgoal: "Ship it", last_adjudicated: "none yet" }));
    await fsp.writeFile(path.join(runDir, "final-report.md"), "# Final report — r-test\n\n- Reason: explicit stop (by josh)\n");
    expect((await renderStatus(runDir, cfg.rateCalendar)).lines.at(-1)).toBe("Run is stopped at your request. 0 pending record(s) cancelled with it; the report is final-report.md.");
    // A live run (no final report) gets no such line.
    await fsp.rm(path.join(runDir, "final-report.md"));
    expect((await renderStatus(runDir, cfg.rateCalendar)).lines).toHaveLength(3);
  });

  it("applies a human amendment: receipt, untrusted-marking, veto only when named", async () => {
    const runDir = await fsp.mkdtemp(path.join(os.tmpdir(), "amend-"));
    const events = new EventLog(runDir, "r-1");
    await events.open();
    const control = new ControlBus(runDir);
    const taskState = new TaskStateStore(path.join(runDir, "state/task-state.json"), "r-1");
    await taskState.addRecord("fact", "the parser targets node 20 only");
    const applied = await applyHumanAmendment({
      runDir,
      control,
      events,
      taskState,
      sender: "test-sender",
      amendmentText: "the parser must target node 22 only",
      contradicts: (title) => title.includes("node 20"),
    });
    expect(applied.untrusted_facts.length).toBe(1);
    expect(fs.existsSync(path.join(runDir, `amendments/${applied.amendmentId}.json`))).toBe(true);
    const all = await events.readAll();
    expect(all.some((e) => e.type === "CONTROL_RECEIPT")).toBe(true);
    expect(all.some((e) => e.type === "AMENDMENT_VETOED")).toBe(false);
    // Naming a harness amendment vetoes it.
    await applyHumanAmendment({
      runDir,
      control,
      events,
      taskState,
      sender: "test-sender",
      amendmentText: "veto am-h-abc and use bun",
      contradicts: () => false,
    });
    const all2 = await events.readAll();
    expect(all2.some((e) => e.type === "AMENDMENT_VETOED")).toBe(true);
    await events.close();
  });
});

describe("mea contract seam (goal §2.3)", () => {
  it("validates contracts and rejects malformed ones", () => {
    const good = validateContract({
      objective: "x",
      success_signals: ["s"],
      quality_bars: [],
      non_goals: [],
      artifacts_expected: [],
      done_definition: "all",
      abandon_criteria: { abandon_zero_yield_cycles: 8, abandon_spend_fraction: 0.4, signals_unreachable: false },
      successor_policy: "derive",
      budget_cap_pec: null,
      acceptance: [],
    });
    expect(good).not.toBeNull();
    expect(validateContract({ objective: "x" })).toBeNull();
  });
});
