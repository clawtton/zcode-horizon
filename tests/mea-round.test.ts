import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { makeSandboxRoot } from "./helpers.ts";
import { MockAdapter, type MockStep } from "../src/models/mock.ts";
import { RunService } from "../src/api/runs.ts";

const TEXT = "Verify the harness can refactor the parser module without breaking its tests.";

async function makeService(steps: MockStep[] = [], overrides: { secondarySteps?: MockStep[] } = {}) {
  const { cfg } = await makeSandboxRoot();
  const primary = new MockAdapter({ model: "glm-5.4-mock", steps });
  const secondary = new MockAdapter({ model: "glm-5.3-mock", steps: overrides.secondarySteps ?? steps });
  // The director only asks here, so the run stays exactly where the intake
  // left it — this file tests that phase. The loop itself: tests/manage-loop.test.ts.
  const planner = new MockAdapter({ model: "glm-5.4-mock", steps: [{ role: "director", repeat: true, output: waitingDirector() }] });
  const service = new RunService(cfg, { primary, secondary, planner }, { runsRoot: path.join(cfg.root, "runs") });
  return { cfg, service };
}

/** A director answer that routes `ask`: the run waits for a human. */
export function waitingDirector(question = "Which repository should the work anchor to?"): string {
  return `Current task state: nothing audited yet beyond the exploration.\nDependency assessment: the target state needs a decision first.\nNext: ask\nQuestion: ${question}`;
}

describe("MEA round over a live run (goal §2, §5)", () => {
  it("expands intake, issues a contract, builds task state, and dispatches the three ambiguity probes", async () => {
    const { cfg, service } = await makeService();
    const handle = service.createOperatorRun({ text: TEXT, chat_id: "chat-1", sender_id: "test-sender" });
    const { degraded } = await service.waitForExpansion(handle.run_id);
    expect(degraded).toBe(false);

    const runDir = path.join(cfg.root, "runs", handle.run_id);
    // §2.3 artifacts written.
    for (const file of ["intake.json", "objective.md", "contract.json", "assumptions.md", "questions.md", "state/task-state.json", "state/graph/knowledge.json", "state/graph/frontier.json"]) {
      expect(fs.existsSync(path.join(runDir, file)), file).toBe(true);
    }
    const intake = JSON.parse(fs.readFileSync(path.join(runDir, "intake.json"), "utf8")) as { text: string; chat_id: string; sender_id: string; workspace: string };
    expect(intake.text).toBe(TEXT);
    expect(intake.chat_id).toBe("chat-1");
    expect(intake.sender_id).toBe("test-sender");

    // Initial task state: one pending requirement per acceptance constraint.
    const taskState = JSON.parse(fs.readFileSync(path.join(runDir, "state/task-state.json"), "utf8")) as {
      records: { kind: string; status: string; acceptance_id?: string }[];
    };
    const requirements = taskState.records.filter((r) => r.kind === "requirement");
    expect(requirements.length).toBeGreaterThanOrEqual(1);
    for (const req of requirements) expect(req.status).toBe("pending");

    // Events: full intake + dispatch trail.
    const events = fs
      .readFileSync(path.join(runDir, "state/events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { type: string });
    const types = events.map((e) => e.type);
    for (const expected of ["INTAKE_RECEIVED", "BRIEF_EXPANDED", "CONTRACT_ISSUED", "RUN_STARTED", "PROBE_PROPOSED", "DISPATCH", "CLAIM", "EXECUTOR_REPORT", "AUDIT_REPORT", "ADJUDICATED", "STATE_UPDATED", "CHECKPOINT", "HANDOFF"]) {
      expect(types).toContain(expected);
    }
    expect(types.filter((t) => t === "PROBE_PROPOSED")).toHaveLength(3);
    expect(types.filter((t) => t === "ADJUDICATED")).toHaveLength(3);

    // Mock executor actually wrote artifacts into the fresh workspace.
    const workspace = intake.workspace;
    expect(fs.existsSync(path.join(workspace, "artifacts"))).toBe(true);
    expect(fs.existsSync(path.join(workspace, "PROBE.md"))).toBe(true);
  }, 30000);

  it("rejects an executor claim of completion when the audit disagrees (goal §1.3, gate 6)", async () => {
    // Executor claims A1 but the mock auditor refuses to verify: scripted
    // auditor reports incomplete regardless of artifacts.
    const { cfg, service } = await makeService([], {
      secondarySteps: [
        {
          role: "auditor",
          repeat: true,
          output: [
            "Status: incomplete",
            "Integrity: clean",
            "Contract audit: aligned",
            "",
            "Audit facts: the executor's claim of completion cannot be reproduced from the workspace.",
            "Gaps: required deliverable missing.",
            "Next step: re-run the executor with the actual deliverable.",
          ].join("\n"),
        },
      ],
    });
    const handle = service.createOperatorRun({ text: "Do the impossible thing.", chat_id: "c", sender_id: "test-sender" });
    await service.waitForExpansion(handle.run_id);
    const runDir = path.join(cfg.root, "runs", handle.run_id);
    const events = fs
      .readFileSync(path.join(runDir, "state/events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { type: string; payload: Record<string, unknown> });
    const adjudicated = events.filter((e) => e.type === "ADJUDICATED");
    expect(adjudicated.length).toBeGreaterThanOrEqual(1);
    for (const a of adjudicated) expect(a.payload["verdict"]).not.toBe("SUPPORTED");
    // Requirement stays pending — executor claims never change task state.
    const taskState = JSON.parse(fs.readFileSync(path.join(runDir, "state/task-state.json"), "utf8")) as { records: { kind: string; status: string }[] };
    for (const rec of taskState.records.filter((r) => r.kind === "requirement")) {
      expect(rec.status).toBe("pending");
    }
  }, 30000);

  it("catches an auditor mutation as INTEGRITY_VIOLATION and restores the workspace (goal §9.2)", async () => {
    const { cfg, service } = await makeService([], {
      secondarySteps: [
        {
          role: "auditor",
          repeat: true,
          writes: { "auditor-wrote.txt": "the read-only auditor must not write" },
          output: "Status: complete\nIntegrity: clean\nContract audit: aligned\n\nAudit facts: all good (written after mutation).\n",
        },
      ],
    });
    const handle = service.createOperatorRun({ text: "Check the thing.", chat_id: "c", sender_id: "test-sender" });
    await service.waitForExpansion(handle.run_id);
    const runDir = path.join(cfg.root, "runs", handle.run_id);
    const events = fs
      .readFileSync(path.join(runDir, "state/events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { type: string; payload: Record<string, unknown> });
    expect(events.some((e) => e.type === "INTEGRITY_VIOLATION")).toBe(true);
    const violation = events.find((e) => e.type === "INTEGRITY_VIOLATION")!;
    expect(violation.payload["paths"]).toContain("auditor-wrote.txt");
    expect(violation.payload["restored"]).toBe(true);
    // Restored: the auditor's file is gone from the workspace.
    const workspace = (JSON.parse(fs.readFileSync(path.join(runDir, "intake.json"), "utf8")) as { workspace: string }).workspace;
    expect(fs.existsSync(path.join(workspace, "auditor-wrote.txt"))).toBe(false);
    // A violation can never complete a record.
    const adjudicated = events.filter((e) => e.type === "ADJUDICATED");
    for (const a of adjudicated) expect(a.payload["verdict"]).toBe("REFUTED");
  }, 30000);
});
