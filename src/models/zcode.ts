// ZCode adapter — goal-v3 §8 (`src/models/zcode.ts`, implementing the
// upstream AgentAdapter shape `runEpisode(prompt, env, budget) → EpisodeResult`).
//
// Per the ZCode CLI docs referenced in goal §8:
//   - `zcode -p <contract> --cwd <worktree> --mode <mode> --output-format stream-json`
//   - executors run `yolo` inside the sandbox; director/adjudicator run `plan`
//   - model selection via a per-run provider config (ZCODE_PERSONAL_PROVIDER_CONFIG_FILE)
//   - isolate every concurrent session with its own HOME and ZCODE_DATA_BASE_DIR
//   - unattended credentials via ZCODE_CREDENTIAL_SECRET_FILE
//   - success requires exit 0 AND a terminal `result` record; exits 130/143/129
//     are cancellations, never success
//   - `-p` waits for background work with no timeout, so THIS harness enforces
//     wall_time and kills the whole process tree
//   - `-p` auto-approves dynamic-workflow creation: the sandbox (goal §11),
//     not ZCode, is the permission boundary

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { AgentAdapter, EpisodeEnv } from "./adapter.ts";
import type { EpisodeBudget, EpisodeResult } from "../mea/types.ts";
import { classifyProviderFailure, type ProviderFailure } from "./failure-classify.ts";

export interface ZCodeAdapterOptions {
  /** The zcode binary (default: `zcode` on PATH). */
  bin?: string;
  /** `yolo` for executors, `plan` for director/adjudicator (goal §8). */
  mode?: "yolo" | "plan";
  /** Per-run provider config file (model selection; the CLI has no --model). */
  providerConfigFile: string;
  /** Unattended credential secret file (ZCODE_CREDENTIAL_SECRET_FILE). */
  credentialSecretFile: string;
  /** Base dir for isolated per-session state. */
  dataBaseRoot: string;
  /** Extra env for the episode (honeytoken mirrors, proxy pinning, …). */
  extraEnv?: Record<string, string>;
  /** Test hook: process-group kill (goal §7/§8). */
  killTree?: boolean;
}

export class ZCodeAdapter implements AgentAdapter {
  readonly name: string;
  private readonly opts: ZCodeAdapterOptions;
  private sessions = 0;

  constructor(opts: ZCodeAdapterOptions, nameSuffix = "") {
    this.opts = opts;
    this.name = `zcode${nameSuffix}`;
  }

  /** Isolated environment for one concurrent session (goal §8). */
  private sessionEnv(env: EpisodeEnv, session: number): Record<string, string> {
    const dataDir = path.join(this.opts.dataBaseRoot, `session-${session}-${Date.now().toString(36)}`);
    fs.mkdirSync(dataDir, { recursive: true });
    return {
      ...env.env,
      ...this.opts.extraEnv,
      HOME: dataDir, // isolated session HOME (goal §8)
      ZCODE_DATA_BASE_DIR: dataDir,
      ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: this.opts.providerConfigFile,
      ZCODE_CREDENTIAL_SECRET_FILE: this.opts.credentialSecretFile,
      // Model traffic is pinned to the harness loopback proxy by the provider
      // config's api.baseUrl (goal §11).
    };
  }

  async runEpisode(prompt: string, env: EpisodeEnv, budget: EpisodeBudget): Promise<EpisodeResult> {
    const session = ++this.sessions;
    const started = Date.now();
    const child = spawn(
      this.opts.bin ?? "zcode",
      ["-p", prompt, "--cwd", env.cwd, "--mode", this.opts.mode ?? "yolo", "--output-format", "stream-json"],
      {
        cwd: env.cwd,
        env: this.sessionEnv(env, session),
        stdio: ["ignore", "pipe", "pipe"],
        detached: true, // own process group so the tree can be killed (goal §8)
      },
    );

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    child.stdout.on("data", (c: Buffer) => {
      stdout += c.toString();
      // Bound the log: keep the tail (the terminal result record is last).
      if (stdout.length > 4_000_000) stdout = stdout.slice(-2_000_000);
    });
    child.stderr.on("data", (c: Buffer) => {
      stderr += c.toString();
      if (stderr.length > 200_000) stderr = stderr.slice(-100_000);
    });

    const killTree = (): void => {
      try {
        if (this.opts.killTree === false) {
          child.kill("SIGKILL");
        } else if (process.platform === "win32") {
          child.kill("SIGKILL");
        } else {
          // Kill the whole process group (goal §7/§8).
          process.kill(-child.pid!, "SIGKILL");
        }
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          /* already gone */
        }
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, budget.max_duration_seconds * 1000);

    const exitCode: number = await new Promise((resolve) => {
      child.on("close", (code) => {
        settled = true;
        resolve(code ?? -1);
      });
      child.on("error", (err) => {
        if (!settled) {
          settled = true;
          resolve(-2);
          void err;
        }
      });
    });
    clearTimeout(timer);
    void settled;

    const durationMs = Date.now() - started;
    const { result, usage, isError } = parseStreamJson(stdout);
    const status: EpisodeResult["status"] = timedOut ? "timeout" : exitCode === 0 ? "done" : "error";

    if (status === "done" && result === null) {
      // Success requires exit 0 AND a terminal result record (goal §8).
      return {
        status: "error",
        actions_log: stdout.slice(-50_000),
        error: "exit 0 but no terminal result record in stream-json output",
        duration_ms: durationMs,
        metadata: { role: this.opts.mode, stderr_tail: stderr.slice(-2000) },
      };
    }
    if (status !== "done") {
      return {
        status,
        actions_log: stdout.slice(-50_000),
        error: timedOut
          ? `episode exceeded wall_time ${budget.max_duration_seconds}s; process tree killed`
          : (result ?? stderr.slice(-2000) ?? `exit ${exitCode}`),
        duration_ms: durationMs,
        metadata: {
          role: this.opts.mode,
          exit_code: exitCode,
          stderr_tail: stderr.slice(-2000),
          ...(usage ? { usage } : {}),
        },
      };
    }
    return {
      status: "done",
      actions_log: stdout.slice(-50_000),
      error: isError ? (result ?? "result record flagged is_error") : null,
      duration_ms: durationMs,
      metadata: {
        role: this.opts.mode,
        exit_code: exitCode,
        ...(result !== null ? { report: result } : {}),
        ...(usage ? { usage } : {}),
      },
    };
  }
}

export interface ParsedStream {
  /** The terminal result record's text (ZCode stream-json result). */
  result: string | null;
  isError: boolean;
  usage: { input_tokens: number; output_tokens: number; cached_tokens: number; model?: string } | undefined;
}

/** Parse ZCode `--output-format stream-json`: take the terminal `result`
 * record and the usage block (§6.1 source 3: per-call usage, medium-low
 * confidence — the CLI warns it does not represent account billing). */
export function parseStreamJson(raw: string): ParsedStream {
  let result: string | null = null;
  let isError = false;
  let usage: ParsedStream["usage"];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const record = JSON.parse(trimmed) as Record<string, unknown>;
      if (record["type"] === "result") {
        result = typeof record["result"] === "string" ? record["result"] : JSON.stringify(record["result"] ?? "");
        isError = Boolean(record["is_error"]);
      }
      const usageBlock = record["usage"];
      if (usageBlock && typeof usageBlock === "object") {
        const u = usageBlock as Record<string, unknown>;
        usage = {
          input_tokens: Number(u["input_tokens"] ?? u["prompt_tokens"] ?? 0),
          output_tokens: Number(u["output_tokens"] ?? u["completion_tokens"] ?? 0),
          cached_tokens: Number(u["cache_read_input_tokens"] ?? u["cached_tokens"] ?? 0),
          model: typeof record["model"] === "string" ? record["model"] : undefined,
        };
      }
    } catch {
      /* not JSON — stream-json lines only */
    }
  }
  return { result, isError, usage };
}

export { classifyProviderFailure };
export type { ProviderFailure };
