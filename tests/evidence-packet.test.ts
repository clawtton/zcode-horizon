// The workspace evidence packet (src/adjudicator/evidence-packet.ts): what a
// tool-less adjudicator verifies against, and proof that taking it writes nothing.

import { describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { captureWorkspaceEvidence } from "../src/adjudicator/evidence-packet.ts";
import { makeSandboxRoot } from "./helpers.ts";
import { MockAdapter } from "../src/models/mock.ts";
import { RunService } from "../src/api/runs.ts";
import type { AgentAdapter } from "../src/models/adapter.ts";

type Event = { type: string; payload: Record<string, unknown> };
function readEvents(runDir: string): Event[] {
  return readFileSync(path.join(runDir, "state/events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Event);
}
import { readFileSync } from "node:fs";

const execFileAsync = promisify(execFile);
const GIT_ENV = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };

async function git(cwd: string, args: string[]): Promise<string> {
  return (await execFileAsync("git", ["-c", "user.email=t@localhost", "-c", "user.name=t", ...args], { cwd, env: GIT_ENV })).stdout;
}

/** A committed repository, then an executor's work in it: one modified file, two new ones. */
async function workedInRepo(): Promise<string> {
  const ws = await fsp.mkdtemp(path.join(os.tmpdir(), "evidence-"));
  await fsp.writeFile(path.join(ws, "a.txt"), "one\n");
  await git(ws, ["init", "-q"]);
  await git(ws, ["add", "-A"]);
  await git(ws, ["commit", "-q", "-m", "init"]);
  await fsp.writeFile(path.join(ws, "a.txt"), "one\ntwo\n");
  await fsp.mkdir(path.join(ws, "artifacts"), { recursive: true });
  await fsp.writeFile(path.join(ws, "artifacts", "note.txt"), "hello from the executor\n");
  await fsp.writeFile(path.join(ws, "artifacts", "blob.bin"), Buffer.from([0x89, 0x50, 0x00, 0x01, 0x02]));
  await fsp.writeFile(path.join(ws, "big.txt"), "x".repeat(50_000));
  return ws;
}

describe("workspace evidence packet", () => {
  it("shows what changed since HEAD: the diff, and the contents of new files", async () => {
    const ws = await workedInRepo();
    const packet = await captureWorkspaceEvidence({ workspace: ws, maxChars: 24000 });
    expect(packet.source).toBe("git");
    expect(packet.files).toBe(4); // a.txt modified; note.txt, blob.bin, big.txt new
    expect(packet.text).toContain("Modified / deleted:\n  M a.txt");
    expect(packet.text).toContain("New files:\n  artifacts/blob.bin");
    expect(packet.text).toContain("+two"); // the tracked change, as a diff
    expect(packet.text).toContain("artifacts/note.txt"); // and the new file, by name …
    expect(packet.text).toContain("hello from the executor"); // … and by content
    expect(packet.text).toMatch(/blob\.bin: \[binary, \d+ bytes\]/); // never dumped
    expect(packet.text).toContain("[… cut at 4000 characters"); // a long new file is cut, and says so
    expect(packet.truncated).toBe(true);
  });

  it("taking it writes nothing: the index, the status and the file list are exactly as they were", async () => {
    // The auditor's read-only guard compares the workspace before and after the audit.
    // A capture that let `git status` refresh .git/index would fail every audit.
    const ws = await workedInRepo();
    const indexPath = path.join(ws, ".git", "index");
    const before = { index: await fsp.readFile(indexPath), mtime: (await fsp.stat(indexPath)).mtimeMs };
    const statusBefore = (await execFileAsync("git", ["status", "--porcelain=v1", "--untracked-files=all"], { cwd: ws, env: GIT_ENV })).stdout;
    await new Promise((r) => setTimeout(r, 30)); // enough for a refresh to change the mtime if one happened
    await captureWorkspaceEvidence({ workspace: ws, maxChars: 24000 });
    expect(await fsp.readFile(indexPath)).toEqual(before.index);
    expect((await fsp.stat(indexPath)).mtimeMs).toBe(before.mtime);
    const statusAfter = (await execFileAsync("git", ["status", "--porcelain=v1", "--untracked-files=all"], { cwd: ws, env: GIT_ENV })).stdout;
    expect(statusAfter).toEqual(statusBefore);
    expect(await git(ws, ["diff", "--cached", "--name-only"])).toBe(""); // nothing was staged
  });

  it("a clean workspace says so", async () => {
    const ws = await fsp.mkdtemp(path.join(os.tmpdir(), "evidence-"));
    await fsp.writeFile(path.join(ws, "a.txt"), "one\n");
    await git(ws, ["init", "-q"]);
    await git(ws, ["add", "-A"]);
    await git(ws, ["commit", "-q", "-m", "init"]);
    const packet = await captureWorkspaceEvidence({ workspace: ws, maxChars: 24000 });
    expect(packet.files).toBe(0);
    expect(packet.text).toContain("git status: clean — the executor changed nothing.");
    expect(packet.truncated).toBe(false);
  });

  it("respects its budget and says when it was cut", async () => {
    const ws = await workedInRepo();
    const packet = await captureWorkspaceEvidence({ workspace: ws, maxChars: 1500 });
    expect(packet.truncated).toBe(true);
    expect(packet.chars).toBeLessThanOrEqual(1500 + 2000);
    expect(packet.text).toContain("Changes since HEAD (the state the executor started from): 4 file(s)."); // the summary comes first, so it survives
  });

  it("without a repository there is no diff: it lists the directory instead", async () => {
    const ws = await fsp.mkdtemp(path.join(os.tmpdir(), "evidence-"));
    await fsp.writeFile(path.join(ws, "README.md"), "# hi\n");
    await fsp.mkdir(path.join(ws, "src"), { recursive: true });
    await fsp.writeFile(path.join(ws, "src", "main.py"), "print(1)\n");
    await fsp.mkdir(path.join(ws, "node_modules", "pkg"), { recursive: true });
    await fsp.writeFile(path.join(ws, "node_modules", "pkg", "index.js"), "");
    const packet = await captureWorkspaceEvidence({ workspace: ws, maxChars: 24000 });
    expect(packet.source).toBe("listing");
    expect(packet.text).toContain("not a git repository");
    expect(packet.text).toContain("README.md");
    expect(packet.text).toContain("src/main.py");
    expect(packet.text).not.toContain("node_modules");
  });
});

describe("the auditor's prompt", () => {
  it("carries the capture, so a tool-less adjudicator sees what the executor changed", async () => {
    const { cfg } = await makeSandboxRoot();
    const seen: string[] = [];
    const inner = new MockAdapter({ model: "glm-5.3-mock" });
    const toolLess: AgentAdapter = {
      name: "premium:gpt-test",
      runEpisode: (prompt, env, budget) => {
        seen.push(prompt);
        return inner.runEpisode(prompt, env, budget);
      },
    };
    const service = new RunService(
      cfg,
      { primary: new MockAdapter({ model: "glm-5.4-mock" }), secondary: new MockAdapter({ model: "glm-5.3-mock" }), auditor: toolLess },
      { runsRoot: path.join(cfg.root, "runs") },
    );
    const handle = service.createOperatorRun({ text: "Verify the harness can refactor the parser module without breaking its tests.", chat_id: "c", sender_id: "test-sender" });
    await service.waitForExpansion(handle.run_id);
    await service.stop(handle.run_id, "test-sender");

    expect(seen.length).toBeGreaterThanOrEqual(3); // one audit per probe
    const first = seen[0]!;
    expect(first).toContain("## Workspace evidence");
    // The mock executor leaves its artifacts in the fresh workspace repository: new files, shown by content.
    expect(first).toMatch(/New files:\n(?:  .*\n)*?  artifacts\//);
    expect(first).toContain("If you have no tools, verify the report against that capture and say so under Audit facts.");
    const audits = readEvents(path.join(cfg.root, "runs", handle.run_id)).filter((e) => e.type === "AUDIT_REPORT");
    const evidence = audits[0]!.payload["evidence"] as { files: number; source: string; truncated: boolean };
    expect(evidence).toMatchObject({ source: "git", truncated: false });
    expect(evidence.files).toBeGreaterThanOrEqual(1);
  }, 30000);
});

describe("ownership", () => {
  it("trusts exactly its own workspace, whatever uid owns it (git's 'dubious ownership' refusal)", async () => {
    // A service running as root over the user's checkout is refused by git unless the
    // directory is named safe. Unprivileged tests cannot create a foreign-owned repo,
    // so prove the flag is sent: a system gitconfig that forbids the directory is overridden.
    const ws = await workedInRepo();
    const home = await fsp.mkdtemp(path.join(os.tmpdir(), "evidence-home-"));
    await fsp.writeFile(path.join(home, ".gitconfig"), "[safe]\n\tdubiousOwnershipCheck = explicit\n");
    const previousHome = process.env["HOME"];
    process.env["HOME"] = home;
    try {
      const packet = await captureWorkspaceEvidence({ workspace: ws, maxChars: 24000 });
      expect(packet.source).toBe("git"); // would have been "listing" had git refused
      expect(packet.files).toBe(4);
    } finally {
      if (previousHome === undefined) delete process.env["HOME"];
      else process.env["HOME"] = previousHome;
    }
  });
});
