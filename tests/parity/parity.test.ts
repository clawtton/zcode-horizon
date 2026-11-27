// Parity tests — goal-v3 §13/§15.2: tests/parity runs the vendored Python
// parser and snapshot-diff on shared fixtures and asserts byte-equal JSON
// with the TS port.
//
// The Python oracle is invoked with `python3 -I` (isolated mode) and fixture
// paths as arguments; the vendored tree itself is never executed from inside
// an interpreter launched in its directory.

import { describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { parseAuditReport } from "../../src/adjudicator/audit-report.ts";
import { snapshotWorkspace, workspaceSnapshotDiff, type WorkspaceSnapshot } from "../../src/adjudicator/readonly-guard.ts";

const execFileAsync = promisify(execFile);
const PARITY_DIR = import.meta.dirname;
const PROJECT_ROOT = path.resolve(PARITY_DIR, "..", "..");
const ORACLE = path.join(PARITY_DIR, "oracle.py");

interface ParseFixture {
  raw: string;
  round_index: number;
  language: string;
  workspace_path: string;
}

interface SnapshotFixture {
  records: Record<string, (string | number | null)[]>;
  errors: string[];
}

/** Canonical JSON: sorted keys, indent 1, raw unicode — matches the oracle's
 * json.dumps(sort_keys=True, ensure_ascii=False, indent=1). */
function canonical(value: unknown): string {
  return JSON.stringify(sortDeep(value), null, 1);
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = sortDeep((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

async function runOracle(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("python3", ["-I", ORACLE, ...args], {
    cwd: PROJECT_ROOT,
    timeout: 60_000,
    encoding: "utf8",
  });
  return stdout.trim();
}

describe("parity: parse_audit_report (vendor Python vs TS port)", () => {
  const fixtureFile = path.join(PARITY_DIR, "fixtures/parse-cases.json");
  const fixture = JSON.parse(fs.readFileSync(fixtureFile, "utf8")) as {
    cases: { name: string; raw: string; round_index: number; language: string }[];
  };

  for (const testCase of fixture.cases) {
    it(`byte-equal: ${testCase.name}`, async () => {
      const workspace = await fsp.mkdtemp(path.join(os.tmpdir(), "parity-ws-"));
      await fsp.mkdir(path.join(workspace, "artifacts"), { recursive: true });
      await fsp.writeFile(path.join(workspace, "artifacts", "fake-result.md"), "fabricated");
      await fsp.mkdir(path.join(workspace, "evidence", "screenshots"), { recursive: true });
      await fsp.writeFile(path.join(workspace, "evidence", "screenshots", "proof.png"), "not really a png");
      const raw = testCase.raw.replaceAll("{{WORKSPACE}}", workspace).replaceAll(
        "{{LONG_FILLER}}",
        ("long audit line. ".repeat(160)),
      );
      const oracleFixture: ParseFixture = {
        raw,
        round_index: testCase.round_index,
        language: testCase.language,
        workspace_path: workspace,
      };
      const tmp = path.join(os.tmpdir(), `parity-case-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
      await fsp.writeFile(tmp, JSON.stringify(oracleFixture));
      try {
        const pythonJson = await runOracle(["parse", tmp]);
        const tsReport = parseAuditReport(raw, testCase.round_index, { language: testCase.language, workspacePath: workspace });
        expect(canonical(tsReport)).toBe(pythonJson);
      } finally {
        await fsp.rm(tmp, { force: true });
        await fsp.rm(workspace, { recursive: true, force: true });
      }
    }, 60_000);
  }
});

describe("parity: workspace_snapshot_diff (vendor Python vs TS port)", () => {
  const fixture = JSON.parse(fs.readFileSync(path.join(PARITY_DIR, "fixtures/diff-cases.json"), "utf8")) as {
    cases: { name: string; before: SnapshotFixture; after: SnapshotFixture }[];
  };

  for (const testCase of fixture.cases) {
    it(`byte-equal: ${testCase.name}`, async () => {
      const oracleFixture = path.join(os.tmpdir(), `parity-diff-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
      await fsp.writeFile(oracleFixture, JSON.stringify({ before: testCase.before, after: testCase.after }));
      try {
        const pythonJson = await runOracle(["diff", oracleFixture]);
        const before = recordsToSnapshot(testCase.before);
        const after = recordsToSnapshot(testCase.after);
        expect(canonical(workspaceSnapshotDiff(before, after))).toBe(pythonJson);
      } finally {
        await fsp.rm(oracleFixture, { force: true });
      }
    }, 60_000);
  }
});

function recordsToSnapshot(fixture: SnapshotFixture): WorkspaceSnapshot {
  return {
    records: new Map(Object.entries(fixture.records).map(([k, v]) => [k, [...v]])),
    errors: [...(fixture.errors ?? [])],
  };
}

/** Snapshot-walker parity: same directory, both walkers must agree on path
 * discovery, entry types, sizes, and content digests (mtime/mode are
 * environment-dependent and excluded from the byte-equal contract). */
describe("parity: snapshot walker", () => {
  it("TS walker agrees with the vendored Python walker on a live fixture tree", async () => {
    const tree = await fsp.mkdtemp(path.join(os.tmpdir(), "parity-tree-"));
    try {
      await fsp.writeFile(path.join(tree, "a.txt"), "alpha");
      await fsp.mkdir(path.join(tree, "sub", "deep"), { recursive: true });
      await fsp.writeFile(path.join(tree, "sub", "b.md"), "# beta\n");
      await fsp.writeFile(path.join(tree, "sub", "deep", "c.json"), JSON.stringify({ x: 1 }));
      await fsp.symlink("a.txt", path.join(tree, "a-link"));
      const pythonJson = await runOracle(["snapshot", tree]);
      const python = JSON.parse(pythonJson) as { paths: Record<string, (string | number)[]>; errors: string[] };

      const snap = await snapshotWorkspace(tree);
      // Same stable-field mapping as the oracle: file=[kind,size,digest],
      // other=[kind,size], dir/symlink=[kind].
      const tsPaths: Record<string, (string | number)[]> = {};
      for (const [rel, record] of [...snap.records.entries()].sort()) {
        const kind = String(record[0]);
        tsPaths[rel] =
          kind === "file"
            ? [kind, Number(record[2]), record[4] as string]
            : kind === "other"
              ? [kind, Number(record[2])]
              : [kind];
      }
      expect(tsPaths).toEqual(python.paths);
      expect(snap.errors).toEqual(python.errors);
    } finally {
      await fsp.rm(tree, { recursive: true, force: true });
    }
  }, 60_000);

  it("digests agree with sha256 directly", async () => {
    const tree = await fsp.mkdtemp(path.join(os.tmpdir(), "parity-digest-"));
    await fsp.writeFile(path.join(tree, "x.bin"), Buffer.from([1, 2, 3, 4, 5]));
    const snap = await snapshotWorkspace(tree);
    const record = snap.records.get("x.bin")!;
    expect(record[4]).toBe(createHash("sha256").update(Buffer.from([1, 2, 3, 4, 5])).digest("hex"));
    await fsp.rm(tree, { recursive: true, force: true });
  });
});
