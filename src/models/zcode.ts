// ZCode adapter — goal-v3 §8 (`src/models/zcode.ts`, implementing the
// upstream AgentAdapter shape `runEpisode(prompt, env, budget) → EpisodeResult`).
//
// Per the ZCode CLI docs (zai-org/ZCode, apps/zcode-cli/docs/usage 01/03/13):
//   - `zcode -p <contract> --cwd <worktree> --mode <mode> --output-format stream-json`
//     plus `--disallowed-tools "AskUserQuestion EnterPlanMode ExitPlanMode" --no-color`
//     (the documented headless form: the session can never block on a question)
//   - executors run `yolo` inside the sandbox; director/adjudicator run `plan`
//   - model selection via a personal provider config file
//     (ZCODE_PERSONAL_PROVIDER_CONFIG_FILE); the CLI has no --model flag. The
//     selection resolves against the built-in catalog, which a session takes
//     from ZCODE_BUILTIN_PROVIDER_CONFIG_FILE when given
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
//   - the stream says which model actually ran (`session.updated`); a session
//     that ran on a different model than its provider file requested is an
//     error, never a success — the CLI substitutes silently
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

/** Nested model calls and cross-session control. A headless session asked to list
 * its tools reported these (zcode 0.18.0). A session that spawns a subagent
 * spends outside its episode's accounting and outside the harness's claims,
 * leases and read-only guard — the harness is the orchestrator. */
export const NESTED_CALL_TOOLS =
  "Agent ListSessions ReadSession CreateSession ForkSession SendToSession WaitSessions InterruptSession RenameSession";

/** The web is not the workspace. Read-only verification needs the workspace. */
export const WEB_TOOLS = "WebFetch WebSearch mcp__web_reader__webReader";

/** Every tool a headless plan-mode session was observed to be given (zcode 0.18.0),
 * so a role can be left with nothing to call. */
export const ALL_SESSION_TOOLS =
  `${DEFAULT_DISALLOWED_TOOLS} Agent ApplyPatch Bash Edit Glob Grep Read Write SendMessage Skill TaskOutput TaskStop ` +
  "TodoRead TodoWrite WebFetch WebSearch ListModels ListSessions ReadSession CreateSession ForkSession SendToSession " +
  "WaitSessions InterruptSession RenameSession mcp__web_reader__webReader";

export type SessionRole = "executor" | "adjudicator" | "planner";

/** The tools a role may not call. `configured` is the role's own setting: null
 * (the default) ⇒ this table, "" ⇒ nothing extra.
 *
 *  - planner: every tool. The intake expansion needs none; with tools a session
 *    explored for minutes and spawned an Explore subagent (402s and >600s live;
 *    the same prompt tool-less: one 205s answer).
 *  - adjudicator: nested calls and the web. It verifies the workspace read-only;
 *    plan mode already refuses its writes.
 *  - executor: nested calls. Its tools are the point; nested agents are not. */
export function roleDisallowedTools(role: SessionRole, configured: string | null | undefined, base: string | null): string {
  if (configured !== null && configured !== undefined) return configured;
  if (role === "planner") return ALL_SESSION_TOOLS;
  const kept = base ?? DEFAULT_DISALLOWED_TOOLS;
  if (role === "adjudicator") return [kept, NESTED_CALL_TOOLS, WEB_TOOLS].filter(Boolean).join(" ");
  return [kept, NESTED_CALL_TOOLS].filter(Boolean).join(" ");
}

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
  /** Pinned built-in provider catalog (ZCODE_BUILTIN_PROVIDER_CONFIG_FILE): the
   * model list a session resolves its selection against. Without it every fresh
   * session starts from the catalog bundled with the CLI and refreshes from the
   * CDN only after start — a model missing from the bundled revision is then
   * silently swapped for the provider's first one. */
  builtinProviderConfigFile?: string;
  /** `--locale`: the CLI's own language setting for the session ("en-US", "zh-CN", "auto"). */
  locale?: string;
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
    // No session has its git inspections write to the workspace: `git status`
    // otherwise refreshes .git/index — the auditor's read-only guard rightly
    // reports that as a mutation, and an OpenAI adjudicator failed an executor
    // that disclosed it (both seen live). git add/commit still work.
    childEnv.GIT_OPTIONAL_LOCKS = "0";
    if (this.opts.providerConfigFile) childEnv.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = this.opts.providerConfigFile;
    if (this.opts.credentialsFile) childEnv.ZCODE_CREDENTIALS_FILE = this.opts.credentialsFile;
    if (this.opts.credentialSecretFile) childEnv.ZCODE_CREDENTIAL_SECRET_FILE = this.opts.credentialSecretFile;
    if (this.opts.builtinProviderConfigFile) childEnv.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = this.opts.builtinProviderConfigFile;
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
    if (this.opts.locale) args.push("--locale", this.opts.locale);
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

    // Facts are taken from each line as it arrives. A max-effort answer emits
    // megabytes of `model.streaming` records, which would push the records that
    // name the model, the effort and the intent out of any tail buffer.
    const facts = newStreamFacts();
    let stdoutTail = "";
    let pendingLine = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const absorb = (line: string): void => {
      absorbStreamLine(facts, line);
      stdoutTail = (stdoutTail + line + "\n").slice(-200_000); // bounded evidence log; the result record is last
    };
    child.stdout.on("data", (c: Buffer) => {
      pendingLine += c.toString();
      for (let nl = pendingLine.indexOf("\n"); nl >= 0; nl = pendingLine.indexOf("\n")) {
        absorb(pendingLine.slice(0, nl));
        pendingLine = pendingLine.slice(nl + 1);
      }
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
    if (pendingLine) absorb(pendingLine); // a last line without its newline

    const durationMs = Date.now() - started;
    const parsed = finishStream(facts);
    const { result, usage, isError, usageSource } = parsed;
    const status: EpisodeResult["status"] = timedOut ? "timeout" : exitCode === 0 ? "done" : "error";
    const role = this.opts.mode ?? "yolo";

    // What was ASKED for (the provider file) versus what RAN (the stream). The
    // CLI substitutes silently: a stale bundled catalog turned GLM-5.4 into
    // GLM-5.3, and the off-peak provider into the plan's first model. Work that
    // ran on a different model would be priced and audited as the wrong one.
    const selection = this.opts.providerConfigFile ? readProviderAuth(this.opts.providerConfigFile) : null;
    const requestedModel = selection && selection.kind !== "unknown" ? selection.modelId : this.opts.model ?? null;
    const ranModel = parsed.model ?? this.opts.model ?? null;
    const modelFallback =
      requestedModel !== null && parsed.model !== null && parsed.model.toLowerCase() !== requestedModel.toLowerCase();
    const modelFallbackError =
      modelFallback && parsed.model !== null && requestedModel !== null
        ? `model fallback: the session was asked for ${requestedModel} but ran on ${parsed.model}. The CLI substitutes silently when its catalog does not list the requested model — pin a current catalog (models.zcode_live.builtin_provider_config_file, see docs/coding-plan-login.md).`
        : null;
    // `model` is the model that actually ran, so the ledger prices what was spent.
    const model = ranModel;
    const identity = { requested_model: requestedModel, model_fallback: modelFallback, reasoning_level: parsed.reasoningLevel };

    if (status === "done" && result === null) {
      // Success requires exit 0 AND a terminal result record (goal §8).
      return {
        status: "error",
        actions_log: stdoutTail.slice(-50_000),
        error: "exit 0 but no terminal result record in stream-json output",
        duration_ms: durationMs,
        metadata: { role, model, ...identity, usage_source: usageSource, stderr_tail: stderr.slice(-2000) },
      };
    }
    if (status !== "done") {
      return {
        status,
        actions_log: stdoutTail.slice(-50_000),
        error: timedOut
          ? `episode exceeded wall_time ${budget.max_duration_seconds}s; process tree killed`
          : spawnError ?? (result ?? stderr.slice(-2000) ?? `exit ${exitCode}`),
        duration_ms: durationMs,
        metadata: {
          role,
          model,
          ...identity,
          exit_code: exitCode,
          stderr_tail: stderr.slice(-2000),
          ...(usage ? { usage } : {}),
          usage_source: usageSource,
        },
      };
    }
    // A different model than the one requested is never a success, however well
    // the substitute answered: the episode's budget and audit assume its model.
    if (modelFallbackError) {
      return {
        status: "error",
        actions_log: stdoutTail.slice(-50_000),
        error: modelFallbackError,
        duration_ms: durationMs,
        metadata: {
          role,
          model,
          ...identity,
          exit_code: exitCode,
          ...(result !== null ? { report: result } : {}),
          ...(usage ? { usage } : {}),
          usage_source: usageSource,
        },
      };
    }
    // "Done" with nothing to show for it is not a result. A live auditor spent
    // 16,000 output tokens and ended with an empty final message, which then
    // read as a verdict-less audit. Call it what it is, and keep the spend on record.
    if (result !== null && result.trim() === "") {
      return {
        status: "error",
        actions_log: stdoutTail.slice(-50_000),
        error: `the session ended without a final answer (${usage?.output_tokens ?? 0} output tokens, nothing in its final message)`,
        duration_ms: durationMs,
        metadata: {
          role,
          model,
          ...identity,
          exit_code: exitCode,
          ...(usage ? { usage } : {}),
          usage_source: usageSource,
        },
      };
    }
    return {
      status: "done",
      actions_log: stdoutTail.slice(-50_000),
      error: isError ? (result ?? "result record flagged is_error") : null,
      duration_ms: durationMs,
      metadata: {
        role,
        model,
        ...identity,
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
  /** Three disjoint token classes: `input_tokens` are the prompt tokens that were NOT served from cache. */
  usage: { input_tokens: number; output_tokens: number; cached_tokens: number; model?: string } | undefined;
  /** Where the usage numbers came from, for the evidence trail. `session.updated` is the
   * session's running total: all a killed session leaves, so a LOWER bound on its spend. */
  usageSource: "turn.completed" | "usage" | "session.updated" | "projection.totalTokenCount" | "none";
  /** The model the session actually ran on, as the CLI reports it on `session.updated`; null when the stream never says. */
  model: string | null;
  providerId: string | null;
  /** The reasoning effort the session ran with (`turn.started` → intent.modelSelection.options).
   * It sets both latency and output-token cost. A headless `-p` session runs at the model's
   * HIGHEST level and ignores a level given in the provider file (verified, zcode 0.18.0);
   * null when the stream does not say. */
  reasoningLevel: string | null;
}

type Usage = NonNullable<ParsedStream["usage"]>;

/** Everything the harness takes from a stream, in O(1) memory however long it runs. */
export interface StreamFacts {
  result: string | null;
  isError: boolean;
  resultUsage: Usage | undefined;
  /** `turn.completed.payload.usage` — the CLI's own accounting for the turn, with the cache split. */
  turnUsage: Usage | undefined;
  /** The latest running total from `session.updated` — what a killed session leaves behind. */
  liveUsage: Usage | undefined;
  projectionTotal: number | undefined;
  model: string | null;
  providerId: string | null;
  reasoningLevel: string | null;
}

export function newStreamFacts(): StreamFacts {
  return {
    result: null,
    isError: false,
    resultUsage: undefined,
    turnUsage: undefined,
    liveUsage: undefined,
    projectionTotal: undefined,
    model: null,
    providerId: null,
    reasoningLevel: null,
  };
}

function num(...values: unknown[]): number {
  for (const v of values) {
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  }
  return 0;
}

/** One usage object → the harness's disjoint token classes. Reporters differ in
 * whether cached tokens are inside the input count:
 *   - the CLI's `inputTokens` / OpenAI's `prompt_tokens` INCLUDE cache reads
 *     (its `cacheHit.hitRate` is cacheRead / input), so the cached part is
 *     taken out — otherwise it would be billed at the full input rate too;
 *   - Anthropic-style `input_tokens` already EXCLUDE `cache_read_input_tokens`. */
function readUsage(u: Record<string, unknown> | undefined | null): Usage | undefined {
  if (!u || typeof u !== "object") return undefined;
  const cached = num(u["cache_read_input_tokens"], u["cacheReadInputTokens"], u["cached_tokens"], u["cacheReadTokens"]);
  const output = num(u["output_tokens"], u["outputTokens"], u["completion_tokens"]);
  const inclusive = u["inputTokens"] !== undefined || u["prompt_tokens"] !== undefined;
  const input = inclusive ? Math.max(num(u["inputTokens"], u["prompt_tokens"]) - cached, 0) : num(u["input_tokens"]);
  if (input + output + cached === 0) return undefined;
  return { input_tokens: input, output_tokens: output, cached_tokens: cached, model: typeof u["model"] === "string" ? u["model"] : undefined };
}

/** Absorb one stream-json line. Anything that is not one of the records below
 * (the per-token `model.streaming` flood, tool events, …) is ignored here.
 *
 * The CLI's stream (observed 0.18.0): `turn.started` carries
 * `payload.intent.modelSelection` — provider, model and reasoning effort;
 * `session.updated` carries `payload.{providerId,modelId}` and, after each
 * model request, a running `payload.usage`; `turn.completed` carries the turn's
 * `payload.usage` with `cacheReadTokens`; the final `result` repeats the usage
 * without the cache split. */
export function absorbStreamLine(f: StreamFacts, raw: string): void {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return;
  let record: Record<string, unknown>;
  try {
    record = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return; // not JSON — stream-json lines only
  }
  const payload = record["payload"];
  const p = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : undefined;
  switch (record["type"]) {
    case "system": {
      if (record["subtype"] === "init" && typeof record["model"] === "string") f.model ??= record["model"];
      return;
    }
    case "session.updated": {
      if (typeof p?.["modelId"] === "string" && p["modelId"]) {
        f.model = p["modelId"];
        if (typeof p["providerId"] === "string") f.providerId = p["providerId"];
      }
      const live = readUsage(p?.["usage"] as Record<string, unknown> | undefined);
      if (live) f.liveUsage = live;
      return;
    }
    case "turn.started": {
      const selection = (p?.["intent"] as Record<string, unknown> | undefined)?.["modelSelection"] as
        | { providerId?: unknown; modelId?: unknown; options?: { reasoningLevel?: unknown } }
        | undefined;
      if (typeof selection?.options?.reasoningLevel === "string") f.reasoningLevel = selection.options.reasoningLevel;
      return;
    }
    case "turn.completed": {
      const turn = readUsage(p?.["usage"] as Record<string, unknown> | undefined);
      if (turn) f.turnUsage = turn;
      return;
    }
    case "result": {
      // Text: `result` (string) or `response` (string); a multi-turn run carries `turnResponses` instead.
      const text = record["result"] ?? record["response"] ?? record["turnResponses"];
      if (typeof text === "string") f.result = text;
      else if (Array.isArray(text)) f.result = text.map((t) => (typeof t === "string" ? t : JSON.stringify(t))).join("\n");
      else if (text !== undefined && text !== null) f.result = JSON.stringify(text);

      // Error flag: Claude-Code `is_error`, a camelCase twin, or an error object.
      f.isError = record["is_error"] === true || record["isError"] === true || typeof record["error"] === "string";
      const projection = record["projection"];
      const projectionStatus = projection && typeof projection === "object" ? String((projection as Record<string, unknown>)["status"]) : "";
      if (projection && typeof projection === "object" && ["error", "failed"].includes(projectionStatus)) f.isError = true;
      if (projection && typeof projection === "object" && typeof (projection as Record<string, unknown>)["totalTokenCount"] === "number") {
        f.projectionTotal = (projection as Record<string, unknown>)["totalTokenCount"] as number;
      }
      f.resultUsage = readUsage(record["usage"] as Record<string, unknown> | undefined);
      // Older streams name the model on the result record itself.
      const modelField = record["model"] ?? record["modelId"];
      if (typeof modelField === "string" && modelField) {
        f.model ??= modelField;
        if (f.resultUsage && !f.resultUsage.model) f.resultUsage.model = modelField;
      }
      return;
    }
    default:
  }
}

/** The parsed view of everything absorbed so far. */
export function finishStream(f: StreamFacts): ParsedStream {
  // The turn's own accounting is the richest source (it has the cache split); the
  // running total is last because an in-flight request is never part of it.
  let usage = f.turnUsage ?? f.resultUsage ?? f.liveUsage;
  let usageSource: ParsedStream["usageSource"] = f.turnUsage
    ? "turn.completed"
    : f.resultUsage
      ? "usage"
      : f.liveUsage
        ? "session.updated"
        : "none";
  if (!usage && f.projectionTotal && f.projectionTotal > 0) {
    // Only a total is known: price it conservatively as input (the cheaper
    // class) but flag the source so the ledger shows the lower confidence.
    usage = { input_tokens: f.projectionTotal, output_tokens: 0, cached_tokens: 0 };
    usageSource = "projection.totalTokenCount";
  }
  if (usage && !usage.model) usage.model = f.model ?? undefined;
  return {
    result: f.result,
    isError: f.isError,
    usage,
    usageSource,
    model: f.model,
    providerId: f.providerId,
    reasoningLevel: f.reasoningLevel,
  };
}

/** Parse a whole `--output-format stream-json` capture. Two result-record
 * conventions are accepted because the CLI's summary line is `{type:"result",
 * response, usage, projection}` today (zai-org/ZCode prompt-command.ts) while
 * the harness's fixtures use the Claude-Code shape `{type:"result", result,
 * is_error, usage}`. Usage is per-call as reported by the CLI (§6.1 source 3,
 * medium-low confidence — the CLI warns it does not represent account billing). */
export function parseStreamJson(raw: string): ParsedStream {
  const facts = newStreamFacts();
  for (const line of raw.split(/\r?\n/)) absorbStreamLine(facts, line);
  return finishStream(facts);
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
