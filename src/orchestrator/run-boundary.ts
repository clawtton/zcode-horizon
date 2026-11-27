// Portions derived from LongHorizon-Harness (MIT), src/lh_harness/utils/run_boundary.py @ 6340303; see NOTICE.
//
// Symlink-safe run-directory validation (goal-v3 §3.1: "Run directories are
// opened without following symlinks; a run path that resolves elsewhere is
// rejected").
//
// The upstream guard uses Path.resolve(strict=False) + equality; this port is
// stronger by construction: every path component between the runs root and the
// candidate is lstat'ed and any symlink component rejects the path outright,
// so a link pointing anywhere (including inside the root) never passes.

import fs from "node:fs";
import path from "node:path";

const MAX_RUN_ID_CHARS = 128;

/** Validate one run-id / child-name component (mirrors upstream `_component_name`). */
export function componentName(value: string): string | null {
  if (
    !value ||
    value.length > MAX_RUN_ID_CHARS ||
    value === "." ||
    value === ".." ||
    value.includes("/") ||
    value.includes("\\") ||
    [...value].some((ch) => {
      const code = ch.charCodeAt(0);
      return code < 0x20 || code === 0x7f;
    })
  ) {
    return null;
  }
  return value;
}

function isSymlinkComponent(root: string, candidate: string): boolean {
  // Walk from the first component under root up to the candidate, rejecting
  // any symlinked component. `root` itself may legitimately be a symlink.
  const rel = path.relative(root, candidate);
  if (!rel || rel.startsWith("..")) return false;
  let current = root;
  for (const part of rel.split(path.sep)) {
    current = path.join(current, part);
    try {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink()) return true;
    } catch {
      // Missing component: nothing further can be a symlink below it.
      return false;
    }
  }
  return false;
}

function inside(candidate: string, root: string): boolean {
  const rel = path.relative(root, candidate);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** Canonical, real run directory path or `null` (mirrors upstream `safe_run_dir`).
 * A non-existent path is accepted so a fresh run can be created; any symlink
 * component is rejected. */
export function safeRunDir(runsRoot: string, runId: string): string | null {
  const name = componentName(runId);
  if (name === null) return null;
  // Upstream resolves the runs root (symlinks in the root itself are allowed
  // and the returned path is canonical); components below it never are.
  const root = realpathIfExists(path.resolve(runsRoot));
  const candidate = path.join(root, name);
  try {
    const stat = fs.lstatSync(candidate);
    if (stat.isSymbolicLink()) return null;
    if (!stat.isDirectory()) return null;
  } catch {
    // Non-existent: acceptable for run creation, but every existing ancestor
    // under root must still be symlink-free.
    if (isSymlinkComponent(root, candidate)) return null;
    return candidate;
  }
  if (isSymlinkComponent(root, candidate)) return null;
  if (!inside(candidate, root)) return null;
  return candidate;
}

function realpathIfExists(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

/** Validate one direct child of an already-validated run (mirrors upstream
 * `safe_run_subdir` semantics). */
export function safeRunSubdir(
  runsRoot: string,
  runDir: string,
  name: string,
  opts: { allowMissing?: boolean } = {},
): string | null {
  const component = componentName(name);
  if (component === null) return null;
  const run = safeRunDir(runsRoot, path.basename(runDir));
  if (run === null) return null;
  const candidate = path.join(run, component);
  try {
    const stat = fs.lstatSync(candidate);
    if (stat.isSymbolicLink()) return null;
    if (!stat.isDirectory()) return null;
  } catch {
    return (opts.allowMissing ?? true) ? candidate : null;
  }
  if (isSymlinkComponent(run, candidate)) return null;
  return candidate;
}

/** Open a file inside a run without following symlinks on any path component;
 * throws if any component is a link. */
export function assertNoSymlinkComponents(root: string, target: string): void {
  if (isSymlinkComponent(root, target)) {
    throw new Error(`path resolves through a symlink; rejected: ${target}`);
  }
}
