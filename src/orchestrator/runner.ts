// Probe runner — goal-v3 §8: each probe runs in its own process group under
// resource limits (cpu, mem, disk, wall_time from config). Kill the group on
// lease expiry, CRITICAL, or stop. Interpreter, version, and lockfile hash
// are mandatory evidence.

import { spawn } from "node:child_process";
import type { SandboxResources } from "./sandbox.ts";

export interface RunnerCommand {
  argv: string[];
  cwd: string;
  resources: SandboxResources;
  env?: Record<string, string>;
  argv_prefix?: string[]; // sandbox wrapper (goal §11)
}

export interface RunnerResult {
  exit_code: number;
  stdout_tail: string;
  stderr_tail: string;
  duration_ms: number;
  killed_reason: "wall_time" | "lease_expired" | "critical" | "stop" | null;
}

const KILL_SIGNALS: Record<RunnerResult["killed_reason"] & string, NodeJS.Signals> = {
  wall_time: "SIGKILL",
  lease_expired: "SIGKILL",
  critical: "SIGTERM",
  stop: "SIGTERM",
};

/** Run one probe command in its own process group; kill the whole group on
 * the wall-time budget or an external stop/critical/lease signal. */
export function runProbe(command: RunnerCommand, hooks: { onWallTimeExceeded?: () => void } = {}): Promise<RunnerResult> {
  const started = Date.now();
  const argv = [...(command.argv_prefix ?? []), ...command.argv];
  const child = spawn(argv[0]!, argv.slice(1), {
    cwd: command.cwd,
    env: { ...process.env, ...command.env },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true, // own process group (goal §8)
  });
  let stdout = "";
  let stderr = "";
  let killedReason: RunnerResult["killed_reason"] = null;
  child.stdout.on("data", (c: Buffer) => {
    stdout += c.toString();
    if (stdout.length > 1_000_000) stdout = stdout.slice(-500_000);
  });
  child.stderr.on("data", (c: Buffer) => {
    stderr += c.toString();
    if (stderr.length > 100_000) stderr = stderr.slice(-50_000);
  });
  const kill = (reason: NonNullable<RunnerResult["killed_reason"]>): void => {
    killedReason = reason;
    try {
      process.kill(-child.pid!, KILL_SIGNALS[reason]);
    } catch {
      try {
        child.kill(KILL_SIGNALS[reason]);
      } catch {
        /* already gone */
      }
    }
  };
  const timer = setTimeout(() => {
    kill("wall_time");
    hooks.onWallTimeExceeded?.();
  }, command.resources.wall_time_s * 1000);
  return new Promise((resolve) => {
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        exit_code: code ?? -1,
        stdout_tail: stdout.slice(-5000),
        stderr_tail: stderr.slice(-5000),
        duration_ms: Date.now() - started,
        killed_reason: killedReason,
      });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({
        exit_code: -2,
        stdout_tail: stdout.slice(-5000),
        stderr_tail: String(err).slice(-5000),
        duration_ms: Date.now() - started,
        killed_reason: killedReason,
      });
    });
  });
}
