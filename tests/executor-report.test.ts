// Reading the executor's structured report. Found live (2026-11-29): GLM
// sessions laid the same block out three ways, and a parser that accepted one
// of them left finished work ("5 passed") unconfirmable — the audit could only
// say "incomplete", and the run abandoned work that was done.

import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { makeSandboxRoot } from "./helpers.ts";
import { MockAdapter, type MockStep } from "../src/models/mock.ts";
import { RunService } from "../src/api/runs.ts";
import { extractHorizonReport } from "../src/mea/loop.ts";
import type { EpisodeBudget, EpisodeResult } from "../src/mea/types.ts";
import type { EpisodeEnv } from "../src/models/adapter.ts";

const episode = (report: string): EpisodeResult => ({ status: "done", actions_log: "", duration_ms: 1, metadata: { report } });

const BODY = '{\n  "outcome": "artifact",\n  "summary": "Implemented greeter.greet(name)",\n  "artifacts": ["greeter/__init__.py", "tests/test_greeter.py"],\n  "claims": ["A1: package greeter created", "A4: python -m pytest --junitxml=verification.xml exited 0"],\n  "evidence": ["python -m pytest -> 5 passed, exit 0"],\n  "anchors": ["k-1-rpef"]\n}';

describe("extractHorizonReport", () => {
  it("accepts the three layouts a live model produced", () => {
    const tagged = `\`\`\`horizon-report\n${BODY}\n\`\`\``;
    // The layout that broke the first parser: a bare fence, the label on the next line.
    const labelInside = `\`\`\`\nhorizon-report\n${BODY}\n\`\`\``;
    const jsonFence = `\`\`\`json\n${BODY}\n\`\`\``;
    for (const layout of [tagged, labelInside, jsonFence]) {
      const parsed = extractHorizonReport(episode(layout))!;
      expect(parsed["outcome"], layout.slice(0, 24)).toBe("artifact");
      expect(parsed["claims"]).toEqual(["A1: package greeter created", "A4: python -m pytest --junitxml=verification.xml exited 0"]);
    }
  });

  it("ignores code blocks in the reply and prefers the tagged report when there is more than one JSON block", () => {
    const reply = [
      "Here is the implementation:",
      "```python",
      "def greet(name):",
      '    return f"Hello, {name}!"',
      "```",
      "And the checks I ran:",
      "```json",
      '{"passed": 5, "failed": 0}',
      "```",
      "",
      "```horizon-report",
      BODY,
      "```",
    ].join("\n");
    expect(extractHorizonReport(episode(reply))?.["outcome"]).toBe("artifact");
    expect(extractHorizonReport(episode("```json\n{\"passed\": 5}\n```"))).toBeNull(); // JSON without an outcome is not the report
    expect(extractHorizonReport(episode("All done, trust me."))).toBeNull();
    expect(extractHorizonReport({ status: "error", actions_log: "", duration_ms: 1, metadata: {} })).toBeNull();
  });
});

describe("a real executor's report, end to end", () => {
  it("an untagged report block still carries its claims, so a clean audit can complete the items", async () => {
    const { cfg } = await makeSandboxRoot();
    const misFenced: MockStep = {
      role: "executor",
      repeat: true,
      output: `Status: complete\n\n\`\`\`\nhorizon-report\n${BODY}\n\`\`\`\n`,
    };
    const service = new RunService(cfg, { primary: new MockAdapter({ model: "glm-5.4-mock", steps: [misFenced] }), secondary: new MockAdapter({ model: "glm-5.3-mock" }) }, { runsRoot: path.join(cfg.root, "runs") });
    const handle = service.createOperatorRun({ text: "Create the greeter package with passing tests.", chat_id: "c", sender_id: "test-sender" });
    await service.waitForExpansion(handle.run_id);
    const events = fs.readFileSync(path.join(cfg.root, "runs", handle.run_id, "state/events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { type: string; payload: Record<string, unknown> });
    // The executor wrote no files here, so the mock auditor cannot confirm them — but the
    // claims were READ: the outcome is its real value, not "unknown".
    expect(events.filter((e) => e.type === "EXECUTOR_REPORT").every((e) => e.payload["outcome"] === "artifact")).toBe(true);
    expect(events.filter((e) => e.type === "DIRECTOR_DECISION").length).toBeGreaterThan(0);
  }, 30000);

  it("the executor is told exactly where the word horizon-report goes, and to leave test results as a file", async () => {
    const { cfg } = await makeSandboxRoot();
    const prompts: string[] = [];
    const record = (inner: MockAdapter): { name: string; runEpisode: (prompt: string, env: EpisodeEnv, budget: EpisodeBudget) => Promise<EpisodeResult> } => ({
      name: "recording",
      runEpisode: (prompt, env, budget) => (prompts.push(prompt), inner.runEpisode(prompt, env, budget)),
    });
    const service = new RunService(
      cfg,
      {
        primary: record(new MockAdapter({ model: "glm-5.4-mock" })),
        secondary: record(new MockAdapter({ model: "glm-5.3-mock" })),
      },
      { runsRoot: path.join(cfg.root, "runs") },
    );
    const handle = service.createOperatorRun({ text: "Create the greeter package with passing tests.", chat_id: "c", sender_id: "test-sender" });
    await service.waitForExpansion(handle.run_id);
    const deliverable = prompts.find((p) => p.includes("Mutate the workspace to produce the deliverable"))!;
    expect(deliverable).toContain("the word belongs on the backtick line, not on the line after it");
    expect(deliverable).toContain("python -m pytest --junitxml=verification.xml");
    // …and an exploration round is not told any of that: it changes nothing.
    const exploration = prompts.find((p) => p.includes("READ-ONLY exploration round"))!;
    expect(exploration).not.toContain("Mutate the workspace");
    // …and the adjudicator is told how to read the test runner's own file.
    const audit = prompts.find((p) => p.includes("You are a READ-ONLY adjudicator"))!;
    expect(audit).toContain("a JUnit XML file (for example verification.xml) is written by the test runner itself");
  }, 30000);
});
