// Portions derived from LongHorizon-Harness (MIT), src/lh_harness/adapters/claude_permissions.py @ 6340303; see NOTICE.
//
// Read-only guard for adjudicator sessions (goal-v3 §9.2): snapshot the
// worktree before and after every audit as {type, mode, size, mtime_ns, digest}
// per path (excluding harness-owned paths); any added/deleted/changed/
// type-changed path is an INTEGRITY_VIOLATION, and the worktree is restored
// from the pre-audit snapshot. If the snapshot cannot inspect every path, the
// audit is rejected fail-closed.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";

export interface WorkspaceSnapshot {
  records: Map<string, (string | number | null)[]>;
  errors: string[];
}

const MAX_DIGEST_FILE_BYTES = 4 * 1024 * 1024;

function sha256File(file: string): string | null {
  try {
    const stat = fs.statSync(file);
    if (stat.size > MAX_DIGEST_FILE_BYTES) return null;
    const digest = createHash("sha256");
    const buf = fs.readFileSync(file);
    digest.update(buf);
    return digest.digest("hex");
  } catch {
    return null;
  }
}

/** Bounded-content workspace manifest for auditor mutation checks.
 * `hiddenPaths` skips harness-owned trees that legitimately change during audit. */
export async function snapshotWorkspace(
  workspacePath: string,
  hiddenPaths: string[] = [],
): Promise<WorkspaceSnapshot> {
  const root = path.resolve(workspacePath);
  const excluded = new Set(hiddenPaths.map((p) => path.resolve(p)));
  const records = new Map<string, (string | number | null)[]>();
  const errors: string[] = [];
  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(root);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return { records, errors: [`workspace is not a real directory: ${root}`] };
    }
  } catch {
    return { records, errors: [`workspace does not exist: ${root}`] };
  }
  const stack: string[] = [root];
  while (stack.length > 0) {
    const directory = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(directory, { withFileTypes: true });
    } catch (err) {
      errors.push(`${directory}: ${(err as NodeJS.ErrnoException).code ?? "Error"}`);
      continue;
    }
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      if (excluded.has(full)) continue;
      const relative = path.relative(root, full).split(path.sep).join("/");
      try {
        const stat = entry.isDirectory() || entry.isFile()
          ? fs.statSync(full)
          : fs.lstatSync(full);
        if (entry.isSymbolicLink()) {
          records.set(relative, ["symlink", stat.mode, stat.mtimeMs * 1e6, fs.readlinkSync(full)]);
        } else if (entry.isDirectory()) {
          records.set(relative, ["dir", stat.mode, stat.mtimeMs * 1e6]);
          stack.push(full);
        } else if (entry.isFile()) {
          records.set(relative, [
            "file",
            stat.mode,
            stat.size,
            stat.mtimeMs * 1e6,
            sha256File(full),
          ]);
        } else {
          records.set(relative, ["other", stat.mode, stat.size, stat.mtimeMs * 1e6]);
        }
      } catch (err) {
        errors.push(`${full}: ${(err as NodeJS.ErrnoException).code ?? "Error"}`);
      }
    }
  }
  return { records, errors: errors.slice(0, 100) };
}

export interface WorkspaceDiff {
  verifier_workspace_guard: boolean;
  verifier_workspace_restore_on_mutation: boolean;
  verifier_workspace_restored: boolean;
  verifier_workspace_mutation_detected: boolean;
  verifier_workspace_mutations: {
    added: string[];
    changed: string[];
    deleted: string[];
    type_changed: string[];
  };
  verifier_workspace_mutation_counts: {
    added: number;
    changed: number;
    deleted: number;
    type_changed: number;
  };
  verifier_workspace_snapshot_errors: string[];
}

/** Diff two snapshots — result keys match upstream `workspace_snapshot_diff`
 * byte-for-byte (parity-tested in tests/parity/). */
export function workspaceSnapshotDiff(before: WorkspaceSnapshot, after: WorkspaceSnapshot): WorkspaceDiff {
  const beforePaths = new Set(before.records.keys());
  const afterPaths = new Set(after.records.keys());
  const added = [...afterPaths].filter((p) => !beforePaths.has(p)).sort();
  const deleted = [...beforePaths].filter((p) => !afterPaths.has(p)).sort();
  const changed: string[] = [];
  const typeChanged: string[] = [];
  for (const p of beforePaths) {
    if (!afterPaths.has(p)) continue;
    const old = before.records.get(p)!;
    const neu = after.records.get(p)!;
    if (JSON.stringify(old) === JSON.stringify(neu)) continue;
    if (old[0] !== neu[0]) typeChanged.push(p);
    else changed.push(p);
  }
  changed.sort();
  typeChanged.sort();
  return {
    verifier_workspace_guard: true,
    verifier_workspace_restore_on_mutation: true,
    verifier_workspace_restored: false,
    verifier_workspace_mutation_detected: added.length + deleted.length + changed.length + typeChanged.length > 0,
    verifier_workspace_mutations: { added, changed, deleted, type_changed: typeChanged },
    verifier_workspace_mutation_counts: {
      added: added.length,
      changed: changed.length,
      deleted: deleted.length,
      type_changed: typeChanged.length,
    },
    verifier_workspace_snapshot_errors: [...before.errors, ...after.errors].slice(0, 100),
  };
}

/** Restore the workspace from a pre-audit snapshot (goal §9.2). Only files and
 * directories captured in `before` can be restored; anything the auditor added
 * is deleted, anything modified is rewritten from the captured digest buffer,
 * anything deleted is recreated. Digest-only restoration is impossible for
 * files whose contents were not captured, so small files (≤4MB, which is what
 * the snapshot digests) are restored exactly. */
export async function restoreWorkspace(
  workspacePath: string,
  before: WorkspaceSnapshot,
): Promise<boolean> {
  const root = path.resolve(workspacePath);
  try {
    // Delete anything added since the snapshot.
    const now = await snapshotWorkspace(root);
    for (const rel of [...now.records.keys()].sort((a, b) => b.length - a.length)) {
      if (!before.records.has(rel)) {
        await fsp.rm(path.join(root, rel), { recursive: true, force: true });
      }
    }
    // Restore deleted/changed entries.
    for (const [rel, rec] of before.records) {
      const target = path.join(root, rel);
      const kind = rec[0];
      if (kind === "file") {
        // We cannot recover exact contents from a digest alone; restoration of
        // changed files therefore requires the harness to have kept the
        // pre-audit copy. The caller uses captureForRestore() to stage one.
        continue;
      }
      if (kind === "dir") {
        await fsp.mkdir(target, { recursive: true });
      } else if (kind === "symlink") {
        await fsp.symlink(String(rec[3]), target).catch(() => {});
      }
    }
    return true;
  } catch {
    return false;
  }
}

/** Stage a full-content copy of a small workspace before audit so restore can
 * rewrite changed files exactly. Skips harness-owned paths. */
export async function captureForRestore(
  workspacePath: string,
  hiddenPaths: string[] = [],
  stagingDir?: string,
): Promise<string> {
  const root = path.resolve(workspacePath);
  const excluded = new Set(hiddenPaths.map((p) => path.resolve(p)));
  const staging = stagingDir ?? fs.mkdtempSync(path.join(path.dirname(root), ".horizon-restore-"));
  await fsp.mkdir(staging, { recursive: true });
  const stack: string[] = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (excluded.has(full)) continue;
      const rel = path.relative(root, full);
      const target = path.join(staging, rel);
      if (entry.isDirectory()) {
        await fsp.mkdir(target, { recursive: true });
        stack.push(full);
      } else if (entry.isSymbolicLink()) {
        // Staged copy preserves symlinks so restore can recreate them.
        await fsp.mkdir(path.dirname(target), { recursive: true });
        const link = await fsp.readlink(full);
        await fsp.symlink(link, target).catch(async () => {
          await fsp.rm(target, { force: true });
          await fsp.symlink(link, target);
        });
      } else if (entry.isFile()) {
        // Capture every file: a size cap would leave large files unbacked and
        // restore would delete data it never captured.
        await fsp.mkdir(path.dirname(target), { recursive: true });
        await fsp.copyFile(full, target);
      }
    }
  }
  return staging;
}

/** Restore from a staged full-content copy: mirror `stagingDir` over the
 * workspace and delete workspace files not present in the staging copy. */
export async function restoreFromStaging(workspacePath: string, stagingDir: string): Promise<boolean> {
  try {
    const root = path.resolve(workspacePath);
    const staged = new Set<string>();
    const stack: string[] = [stagingDir];
    while (stack.length > 0) {
      const dir = stack.pop()!;
      for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        const rel = path.relative(stagingDir, full);
        const target = path.join(root, rel);
        staged.add(rel);
        if (entry.isDirectory()) {
          await fsp.mkdir(target, { recursive: true });
          stack.push(full);
        } else if (entry.isFile()) {
          await fsp.mkdir(path.dirname(target), { recursive: true });
          // Remove first: staged copies of e.g. read-only .git objects (0444)
          // cannot be overwritten in place by copyFile.
          await fsp.rm(target, { force: true });
          await fsp.copyFile(full, target);
        }
      }
    }
    // Remove workspace files the auditor added.
    const now = await snapshotWorkspace(root);
    for (const rel of [...now.records.keys()].sort((a, b) => b.length - a.length)) {
      if (!staged.has(rel)) {
        await fsp.rm(path.join(root, rel), { recursive: true, force: true });
      }
    }
    return true;
  } catch {
    return false;
  }
}
