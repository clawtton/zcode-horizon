// ZCode adapter — goal-v3 §8 (`src/models/zcode.ts`, implementing the
// upstream AgentAdapter shape `runEpisode(prompt, env, budget) → EpisodeResult`).
//
// Per the ZCode CLI docs (zai-org/ZCode, apps/zcode-cli/docs/usage 01/03/13):
//   - `zcode -p <contract> --cwd <worktree> --mode <mode> --output-format stream-json`
//     plus `--disallowed-tools "AskUserQuestion EnterPlanMode ExitPlanMode" --no-color`
//     (the documented headless form: the session can never block on a question)
//   - executors run `yolo` inside the sandbox; director/adjudicator run `plan`
//   - model selection via a personal provider config file
//     (ZCODE_PERSONAL_PROVIDER_CONFIG_FILE); the CLI has no --model flag
//   - isolate every concurrent session with its own HOME and ZCODE_DATA_BASE_DIR
//   - unattended credentials, one of:
//       * a personal provider whose access.type is "api-key" with a non-empty
//         key in that file (the CLI reads it inline — no store lookup), or
//       * a coding-plan account provider (`account:*`) from `zcode login`. The
//         login lives in a credential store the isolated session cannot see, so
//         the harness points it there with the CLI's own envs:
//         ZCODE_CREDENTIALS_FILE, plus ZCODE_CREDENTIAL_SECRET_FILE (the file
//         key that replaces the OS keyring on a headless host)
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

/** Tools a headless session must not call: each one blocks waiting for a human. */
export const DEFAULT_DISALLOWED_TOOLS = "AskUserQuestion EnterPlanMode ExitPlanMode";

export interface ZCodeAdapterOptions {
  /** The zcode binary (default: `zcode` on PATH — resolve it before spawning). */
  bin?: string;
  /** `yolo` for executors, `plan` for director/adjudicator (goal §8). */
  mode?: "yolo" | "plan";
  /** Personal provider config file (ZCODE_PERSONAL_PROVIDER_CONFIG_FILE): model
   * selection, and the API key for a personal provider. Required for an
   * isolated session, which cannot see a host login. */
  providerConfigFile?: string;
  /** Coding-plan login store (ZCODE_CREDENTIALS_FILE, absolute path): the
   * credentials.json written by `zcode login`. Required when the provider
   * config selects an `account:*` provider. */
  credentialsFile?: string;
  /** Key for that store (ZCODE_CREDENTIAL_SECRET_FILE): a private 32–4096 byte
   * file that stands in for the OS keyring on a headless host. */
  credentialSecretFile?: string;
  /** Base dir for isolated per-session state. */
  dataBaseRoot: string;
  /** Environment the child needs to run at all (PATH, locale, proxy, CA vars). */
  baseEnv?: Record<string, string>;
  /** Extra env for the episode (honeytoken mirrors, proxy pinning, …). */
  extraEnv?: Record<string, string>;
  /** Tools the session may not call (default: the three interactive blockers). `null` omits the flag. */
  disallowedTools?: string | null;
  /** Model id recorded in episode metadata when the stream carries none. */
  model?: string;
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
    const childEnv: Record<string, string> = {
      ...this.opts.baseEnv,
      ...env.env,
      ...this.opts.extraEnv,
      HOME: dataDir, // isolated session HOME (goal §8)
      USERPROFILE: dataDir, // same isolation on Windows hosts
      ZCODE_DATA_BASE_DIR: dataDir,
    };
    // Credentials never live on the command line or in the prompt. An API key
    // is read from the provider config the harness points the session at; a
    // coding-plan login is read from the shared store through the CLI's own envs.
    if (this.opts.providerConfigFile) childEnv.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = this.opts.providerConfigFile;
    if (this.opts.credentialsFile) childEnv.ZCODE_CREDENTIALS_FILE = this.opts.credentialsFile;
    if (this.opts.credentialSecretFile) childEnv.ZCODE_CREDENTIAL_SECRET_FILE = this.opts.credentialSecretFile;
    return childEnv;
  }

  /** The argv the adapter hands to the CLI (exported for the wiring test). */
  argv(prompt: string, env: EpisodeEnv): string[] {
    const args = [
      "-p",
      prompt,
      "--cwd",
      env.cwd,
      "--mode",
      this.opts.mode ?? "yolo",
      "--output-format",
      "stream-json",
      "--no-color",
    ];
    const tools = this.opts.disallowedTools === undefined ? DEFAULT_DISALLOWED_TOOLS : this.opts.disallowedTools;
    if (tools) args.push("--disallowed-tools", tools);
    return args;
  }

  async runEpisode(prompt: string, env: EpisodeEnv, budget: EpisodeBudget): Promise<EpisodeResult> {
    const session = ++this.sessions;
    const started = Date.now();
    let spawnError: string | undefined;
    const child = spawn(this.opts.bin ?? "zcode", this.argv(prompt, env), {
      cwd: env.cwd,
      env: this.sessionEnv(env, session),
      stdio: ["ignore", "pipe", "pipe"],
      detached: true, // own process group so the tree can be killed (goal §8)
    });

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
          spawnError = `zcode could not be started: ${err.message}`;
          resolve(-2);
        }
      });
    });
    clearTimeout(timer);
    void settled;

    const durationMs = Date.now() - started;
    const { result, usage, isError, usageSource } = parseStreamJson(stdout);
    const status: EpisodeResult["status"] = timedOut ? "timeout" : exitCode === 0 ? "done" : "error";
    const role = this.opts.mode ?? "yolo";
    const model = usage?.model ?? this.opts.model ?? null;

    if (status === "done" && result === null) {
      // Success requires exit 0 AND a terminal result record (goal §8).
      return {
        status: "error",
        actions_log: stdout.slice(-50_000),
        error: "exit 0 but no terminal result record in stream-json output",
        duration_ms: durationMs,
        metadata: { role, model, usage_source: usageSource, stderr_tail: stderr.slice(-2000) },
      };
    }
    if (status !== "done") {
      return {
        status,
        actions_log: stdout.slice(-50_000),
        error: timedOut
          ? `episode exceeded wall_time ${budget.max_duration_seconds}s; process tree killed`
          : spawnError ?? (result ?? stderr.slice(-2000) ?? `exit ${exitCode}`),
        duration_ms: durationMs,
        metadata: {
          role,
          model,
          exit_code: exitCode,
          stderr_tail: stderr.slice(-2000),
          ...(usage ? { usage } : {}),
          usage_source: usageSource,
        },
      };
    }
    return {
      status: "done",
      actions_log: stdout.slice(-50_000),
      error: isError ? (result ?? "result record flagged is_error") : null,
      duration_ms: durationMs,
      metadata: {
        role,
        model,
        exit_code: exitCode,
        ...(result !== null ? { report: result } : {}),
        ...(usage ? { usage } : {}),
        usage_source: usageSource,
      },
    };
  }
}

export interface ParsedStream {
  /** The terminal result record's text: `result` (Claude-Code style) or `response` (ZCode CLI). */
  result: string | null;
  isError: boolean;
  usage: { input_tokens: number; output_tokens: number; cached_tokens: number; model?: string } | undefined;
  /** Where the usage numbers came from, for the evidence trail. */
  usageSource: "usage" | "projection.totalTokenCount" | "none";
}

function num(...values: unknown[]): number {
  for (const v of values) {
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  }
  return 0;
}

/** Parse ZCode `--output-format stream-json`. Two record conventions are
 * accepted because the CLI's summary line is `{type:"result", response, usage,
 * projection}` today (zai-org/ZCode prompt-command.ts) while the harness's
 * fixtures use the Claude-Code shape `{type:"result", result, is_error, usage}`.
 * Usage is per-call as reported by the CLI (§6.1 source 3, medium-low
 * confidence — the CLI warns it does not represent account billing). */
export function parseStreamJson(raw: string): ParsedStream {
  let result: string | null = null;
  let isError = false;
  let usage: ParsedStream["usage"];
  let usageSource: ParsedStream["usageSource"] = "none";
  let initModel: string | undefined;
  let projectionTotal: number | undefined;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue; // not JSON — stream-json lines only
    }
    if (record["type"] === "system" && record["subtype"] === "init" && typeof record["model"] === "string") {
      initModel = record["model"];
    }
    if (record["type"] !== "result") continue;

    // Text: `result` (string) or `response` (string); a multi-turn run carries
    // `turnResponses` instead.
    const text = record["result"] ?? record["response"] ?? record["turnResponses"];
    if (typeof text === "string") result = text;
    else if (Array.isArray(text)) result = text.map((t) => (typeof t === "string" ? t : JSON.stringify(t))).join("\n");
    else if (text !== undefined && text !== null) result = JSON.stringify(text);

    // Error flag: Claude-Code `is_error`, a camelCase twin, or an error object.
    isError = record["is_error"] === true || record["isError"] === true || typeof record["error"] === "string";
    const projection = record["projection"];
    if (projection && typeof projection === "object" && ["error", "failed"].includes(String((projection as Record<string, unknown>)["status"]))) {
      isError = true;
      if (projection && typeof projection === "object" && typeof (projection as Record<string, unknown>)["totalTokenCount"] === "number") {
        projectionTotal = (projection as Record<string, unknown>)["totalTokenCount"] as number;
      }
    }
    if (projection && typeof projection === "object" && typeof (projection as Record<string, unknown>)["totalTokenCount"] === "number") {
      projectionTotal = (projection as Record<string, unknown>)["totalTokenCount"] as number;
    }

    // Usage: snake_case (input_tokens/output_tokens/cache_read_input_tokens) or
    // camelCase (inputTokens/outputTokens/cacheReadInputTokens).
    const u = record["usage"] as Record<string, unknown> | undefined | null;
    if (u && typeof u === "object") {
      const input = num(u["input_tokens"], u["inputTokens"], u["prompt_tokens"]);
      const output = num(u["output_tokens"], u["outputTokens"], u["completion_tokens"]);
      const cached = num(u["cache_read_input_tokens"], u["cacheReadInputTokens"], u["cached_tokens"]);
      if (input + output + cached > 0) {
        usage = { input_tokens: input, output_tokens: output, cached_tokens: Math.min(cached, input), model: typeof record["model"] === "string" ? record["model"] : undefined };
        usageSource = "usage";
      }
    }
    if (!usage && projectionTotal && projectionTotal > 0) {
      // Only a total is known: price it conservatively as input (the cheaper
      // class) but flag the source so the ledger shows the lower confidence.
      usage = { input_tokens: projectionTotal, output_tokens: 0, cached_tokens: 0 };
      usageSource = "projection.totalTokenCount";
    }
    const modelField = record["model"] ?? record["modelId"];
    if (usage && !usage.model && typeof modelField === "string") usage.model = modelField;
  }
  if (usage && !usage.model) usage.model = initModel;
  return { result, isError, usage, usageSource };
}

/** How a provider config file authenticates, read the way the CLI resolves a
 * session: `config.defaultModelSelection` names the provider and model; that
 * provider's `access` says whether the key is inline or lives in a login store. */
export type ProviderAuth =
  | { kind: "api-key"; providerId: string; modelId: string; hasKey: boolean }
  | { kind: "account"; providerId: string; modelId: string }
  | { kind: "unknown"; reason: string };

export function readProviderAuth(file: string): ProviderAuth {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    return { kind: "unknown", reason: `not readable JSON (${err instanceof Error ? err.message : String(err)})` };
  }
  const config = (parsed as { config?: Record<string, unknown> } | null)?.config;
  const selection = config?.["defaultModelSelection"] as { providerId?: unknown; modelId?: unknown } | undefined;
  if (!selection || typeof selection["providerId"] !== "string" || typeof selection["modelId"] !== "string") {
    return {
      kind: "unknown",
      reason: "config.defaultModelSelection is missing, so the session would authenticate however the CLI's own default does",
    };
  }
  const providerId = selection["providerId"];
  const modelId = selection["modelId"];
  // Account providers are defined by the CLI's bundled catalog, never by this file.
  if (providerId.startsWith("account:")) return { kind: "account", providerId, modelId };
  const rules = (config?.["providerConfigRules"] as Record<string, unknown> | undefined)?.["providerRules"];
  const rule = Array.isArray(rules) ? (rules as Record<string, unknown>[]).find((r) => r["providerId"] === providerId) : undefined;
  if (!rule) return { kind: "unknown", reason: `provider "${providerId}" is not defined in the file` };
  const access = (rule["config"] as Record<string, unknown> | undefined)?.["access"] as Record<string, unknown> | undefined;
  const type = access?.["type"];
  if (type === "zhipu-account") return { kind: "account", providerId, modelId };
  if (type === "api-key") {
    const key = access?.["apiKey"];
    return { kind: "api-key", providerId, modelId, hasKey: typeof key === "string" && key.trim().length > 0 };
  }
  return { kind: "unknown", reason: `provider "${providerId}" uses unsupported access type "${String(type)}"` };
}

export { classifyProviderFailure };
export type { ProviderFailure };
