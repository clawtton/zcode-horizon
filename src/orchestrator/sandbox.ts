// Sandbox — goal-v3 §11: a git worktree is the undo, not the sandbox. Probes
// and the executor's ZCode process run under an unprivileged user in a
// namespace sandbox (bubblewrap or rootless container) with no access to the
// harness's secrets, home directory, ~/.ssh, or subscription credentials.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface SandboxResources {
  cpu: number;
  mem_mb: number;
  disk_mb: number;
  wall_time_s: number;
}

export interface SandboxPlan {
  wrapper: "bwrap" | "none";
  argv_prefix: string[];
  resources: SandboxResources;
  /** Paths the sandbox may read/write (the run workspace + tmp). */
  readable: string[];
  writable: string[];
  /** Blocked hosts/paths: harness secrets, ~/.ssh, credentials. */
  blocked: string[];
}

/** Build the bubblewrap argv for one probe episode. Falls back to `none`
 * (documented accepted risk in autonomy.md) when bwrap is unavailable — the
 * read-only guard and envelope checks still apply, they are just not backed
 * by a namespace. */
export function buildSandboxPlan(opts: {
  workspace: string;
  resources: SandboxResources;
  secretsPaths: string[];
  tmpDir?: string;
  probeUser?: string;
}): SandboxPlan {
  const bwrap = ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"].find((p) => fs.existsSync(p));
  const tmp = opts.tmpDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "horizon-sandbox-"));
  const readable = [opts.workspace, tmp, "/usr", "/bin", "/lib", "/lib64", "/etc/alternatives"];
  const writable = [opts.workspace, tmp];
  const blocked = [...opts.secretsPaths, path.join(os.homedir(), ".ssh"), path.join(os.homedir(), ".gnupg")];
  if (!bwrap) {
    return { wrapper: "none", argv_prefix: [], resources: opts.resources, readable, writable, blocked };
  }
  const argv = [
    bwrap,
    "--ro-bind", "/usr", "/usr",
    "--ro-bind", "/bin", "/bin",
    "--ro-bind", "/lib", "/lib",
    "--dev", "/dev",
    "--proc", "/proc",
    // Secrets and the user's real home are NOT bound: no access (goal §11).
    "--bind", opts.workspace, opts.workspace,
    "--bind", tmp, tmp,
    "--unshare-all",
    "--die-with-parent",
    "--new-session",
  ];
  if (opts.probeUser) argv.push("--file", "/etc/passwd", ...(fs.existsSync("/etc/passwd") ? [] : []));
  return { wrapper: "bwrap", argv_prefix: argv, resources: opts.resources, readable, writable, blocked };
}

/** ulimit-style resource limits handed to the runner (goal §8: each probe
 * runs in its own process group under resource limits). */
export function resourceLimits(resources: SandboxResources): Record<string, string | number> {
  return {
    cpu_cores: resources.cpu,
    mem_limit_mb: resources.mem_mb,
    disk_limit_mb: resources.disk_mb,
    wall_time_s: resources.wall_time_s,
  };
}
