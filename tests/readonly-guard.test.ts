import { describe, expect, it } from "vitest";
import fsp from "node:fs/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  snapshotWorkspace,
  workspaceSnapshotDiff,
  captureForRestore,
  restoreFromStaging,
} from "../src/adjudicator/readonly-guard.ts";

async function tmpWorkspace(): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "roguard-"));
  await fsp.writeFile(path.join(dir, "a.txt"), "alpha");
  await fsp.mkdir(path.join(dir, "sub"));
  await fsp.writeFile(path.join(dir, "sub", "b.txt"), "beta");
  return dir;
}

describe("read-only guard (goal §9.2; port of claude_permissions.py)", () => {
  it("clean workspaces produce no mutation", async () => {
    const ws = await tmpWorkspace();
    const before = await snapshotWorkspace(ws);
    const after = await snapshotWorkspace(ws);
    const diff = workspaceSnapshotDiff(before, after);
    expect(diff.verifier_workspace_mutation_detected).toBe(false);
    expect(diff.verifier_workspace_mutation_counts).toEqual({ added: 0, changed: 0, deleted: 0, type_changed: 0 });
  });

  it("detects added, changed, deleted, and type-changed paths", async () => {
    const ws = await tmpWorkspace();
    const before = await snapshotWorkspace(ws);
    await fsp.writeFile(path.join(ws, "new.txt"), "added");
    await fsp.writeFile(path.join(ws, "a.txt"), "mutated");
    await fsp.rm(path.join(ws, "sub", "b.txt"));
    await fsp.rm(path.join(ws, "sub"), { recursive: true });
    const after = await snapshotWorkspace(ws);
    const diff = workspaceSnapshotDiff(before, after);
    expect(diff.verifier_workspace_mutation_detected).toBe(true);
    expect(diff.verifier_workspace_mutations.added).toEqual(["new.txt"]);
    expect(diff.verifier_workspace_mutations.changed).toEqual(["a.txt"]);
    expect(diff.verifier_workspace_mutations.deleted).toEqual(["sub", "sub/b.txt"]);
  });

  it("restores the workspace from the pre-audit staging copy", async () => {
    const ws = await tmpWorkspace();
    // Capture BEFORE the mutation (what the harness does around every audit).
    const staging = await captureForRestore(ws);
    await fsp.writeFile(path.join(ws, "a.txt"), "mutated by auditor");
    await fsp.writeFile(path.join(ws, "extra.txt"), "auditor artifact");
    await fsp.rm(path.join(ws, "sub", "b.txt"));
    expect(await restoreFromStaging(ws, staging)).toBe(true);
    expect(fs.readFileSync(path.join(ws, "a.txt"), "utf8")).toBe("alpha");
    expect(fs.existsSync(path.join(ws, "extra.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(ws, "sub", "b.txt"), "utf8")).toBe("beta");
  });

  it("records snapshot errors and caps them (fail-closed input for callers)", async () => {
    const missing = path.join(os.tmpdir(), `does-not-exist-${Date.now()}`);
    const snap = await snapshotWorkspace(missing);
    expect(snap.errors).toHaveLength(1);
    expect(snap.errors[0]).toContain("does not exist");
  });

  it("hides harness-owned paths from the manifest", async () => {
    const ws = await tmpWorkspace();
    const hidden = path.join(ws, "state");
    await fsp.mkdir(hidden);
    await fsp.writeFile(path.join(hidden, "churn.json"), "{}");
    const snap = await snapshotWorkspace(ws, [hidden]);
    expect([...snap.records.keys()].some((k) => k.startsWith("state"))).toBe(false);
  });
});
