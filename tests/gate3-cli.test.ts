import { describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const execFileAsync = promisify(execFile);
const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");

/** Gate 3 (goal §15): on a clean checkout with only config and secrets
 * present, `npx tsx src/orchestrator/cli.ts start "…"` exits 0, returns a run
 * id in under 10s, writes brief, contract, and initial task state, and
 * dispatches the first probes. */
describe("gate 3: cli start", () => {
  it("starts a run from a raw sentence, writes all intake artifacts, and dispatches probes", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "gate3-"));
    // "Only config and secrets present": copy config + autonomy; secrets dir
    // is created by the harness itself.
    await copyDir(path.join(PROJECT_ROOT, "config"), path.join(root, "config"));
    await copyDir(path.join(PROJECT_ROOT, "autonomy"), path.join(root, "autonomy"));

    const started = Date.now();
    const { stdout } = await execFileAsync(
      "npx",
      ["tsx", "src/orchestrator/cli.ts", "start", "Audit the flaky checkout flow and fix the race.", "--root", root],
      { cwd: PROJECT_ROOT, timeout: 60_000, encoding: "utf8" },
    );
    const wallMs = Date.now() - started;
    expect(wallMs).toBeLessThan(10_000);

    const ack = JSON.parse(stdout) as { run_id: string };
    expect(ack.run_id).toMatch(/^r-/);

    const runDir = path.join(root, "runs", ack.run_id);
    for (const file of ["intake.json", "objective.md", "contract.json", "state/task-state.json", "state/handoff.json", "state/handoff.md"]) {
      expect(fs.existsSync(path.join(runDir, file)), `${file} must exist`).toBe(true);
    }
    const events = fs
      .readFileSync(path.join(runDir, "state/events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { type: string; payload: Record<string, unknown> });
    expect(events.filter((e) => e.type === "DISPATCH").length).toBeGreaterThanOrEqual(3);
    expect(events.filter((e) => e.type === "ADJUDICATED").length).toBeGreaterThanOrEqual(3);
    expect(events.some((e) => e.type === "RUN_STARTED")).toBe(true);

    // Fresh workspace was created and probes produced artifacts in it.
    const intake = JSON.parse(fs.readFileSync(path.join(runDir, "intake.json"), "utf8")) as { workspace: string };
    expect(fs.existsSync(path.join(intake.workspace, "artifacts"))).toBe(true);
  }, 90_000);

  it("renders a 3–6 line status reply (goal §2.6)", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "gate3b-"));
    await copyDir(path.join(PROJECT_ROOT, "config"), path.join(root, "config"));
    await copyDir(path.join(PROJECT_ROOT, "autonomy"), path.join(root, "autonomy"));
    const { stdout } = await execFileAsync(
      "npx",
      ["tsx", "src/orchestrator/cli.ts", "start", "Map the failing test matrix.", "--root", root],
      { cwd: PROJECT_ROOT, timeout: 60_000, encoding: "utf8" },
    );
    const { run_id } = JSON.parse(stdout) as { run_id: string };
    const status = await execFileAsync("npx", ["tsx", "src/orchestrator/cli.ts", "status", run_id, "--root", root], {
      cwd: PROJECT_ROOT,
      timeout: 60_000,
      encoding: "utf8",
    });
    const lines = status.stdout.trim().split("\n").filter((l) => l.length > 0);
    expect(lines.length).toBeGreaterThanOrEqual(3);
    expect(lines.length).toBeLessThanOrEqual(6);
    expect(lines[0]).toContain("Subgoal:");
    expect(status.stdout).toContain("Asia/Singapore");
  }, 90_000);
});

async function copyDir(from: string, to: string): Promise<void> {
  await fsp.mkdir(to, { recursive: true });
  for (const entry of await fsp.readdir(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isDirectory()) await copyDir(src, dst);
    else await fsp.copyFile(src, dst);
  }
}
