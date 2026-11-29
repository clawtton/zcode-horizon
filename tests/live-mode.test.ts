// Live-mode wiring tests (goal §6, §8, §6.8) — all offline: a fake `zcode`
// script stands in for the CLI, mock adapters drive the governor, and an
// always-peak calendar drives the deferral path. Gate 8 (models.mode=zcode-live
// against the real CLI) stays manual because it spends plan quota.

import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { makeSandboxRoot } from "./helpers.ts";
import { MockAdapter } from "../src/models/mock.ts";
import { ALL_SESSION_TOOLS, ZCodeAdapter, DEFAULT_DISALLOWED_TOOLS } from "../src/models/zcode.ts";
import { RunService } from "../src/api/runs.ts";
import { BudgetGovernor } from "../src/budget/governor.ts";
import { OffpeakScheduler } from "../src/budget/offpeak-scheduler.ts";
import { classifyProviderFailure, routingFor } from "../src/models/failure-classify.ts";
import { CATALOG_SEED_DIR, catalogReport, minimalEnv, refreshCatalog, resolveLiveConfig, resolveZcodeBin, runtimeFlags, selectRuntime } from "../src/orchestrator/live.ts";
import type { AgentAdapter } from "../src/models/adapter.ts";
import { loadConfig, type Config } from "../src/config.ts";
import { runAuthProbe } from "../src/orchestrator/cli.ts";

const TEXT = "Verify the harness can refactor the parser module without breaking its tests.";
const WIN32 = process.platform === "win32";

type Event = { type: string; payload: Record<string, unknown> };

function readEvents(runDir: string): Event[] {
  return fs
    .readFileSync(path.join(runDir, "state/events.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Event);
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
}

async function writeFakeZcode(dir: string, body: string): Promise<string> {
  const file = path.join(dir, "fake-zcode.sh");
  await fsp.writeFile(file, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  return file;
}

function mockAdapters(): { primary: MockAdapter; secondary: MockAdapter } {
  return { primary: new MockAdapter({ model: "glm-5.4-mock" }), secondary: new MockAdapter({ model: "glm-5.3-mock" }) };
}

/** Same behaviour as the mock, but on the premium lane by name (src/models/adapter.ts). */
function fakePremiumAdapter(): AgentAdapter {
  const inner = new MockAdapter({ model: "test-model" });
  return { name: "premium:test-model", runEpisode: (prompt, env, budget) => inner.runEpisode(prompt, env, budget) };
}

/** Flip a sandbox config to live mode with the given provider files (relative to the root). */
function goLive(cfg: Config, executor: string, adjudicator = ""): void {
  cfg.horizon.models.mode = "zcode-live";
  cfg.horizon.models.zcode_live["provider_config_file"] = executor;
  cfg.horizon.models.zcode_live["adjudicator_provider_config_file"] = adjudicator;
}

const ACCOUNT_PROVIDER = "account:bigmodel-individual-coding-plan";

/** The env of the most recent stand-in CLI run that wrote `seen.<pid>.env` under `dir`. */
async function latestSeenEnv(dir: string): Promise<Record<string, string>> {
  const files = (await fsp.readdir(dir)).filter((f) => /^seen\.\d+\.env$/.test(f));
  const newest = await Promise.all(files.map(async (f) => ({ f, m: (await fsp.stat(path.join(dir, f))).mtimeMs })));
  newest.sort((a, b) => b.m - a.m);
  return Object.fromEntries(
    (await fsp.readFile(path.join(dir, newest[0]!.f), "utf8"))
      .trim()
      .split("\n")
      .map((l) => {
        const i = l.indexOf("=");
        return [l.slice(0, i), l.slice(i + 1)];
      }),
  ) as Record<string, string>;
}

/** A minimal ZCode personal provider config that selects `providerId`/`modelId`.
 * Account providers are defined by the CLI's catalog; a personal one carries
 * its key inline, and an empty one is exactly the dead configuration the
 * preflight must refuse. */
/** The CLI's catalog shape, reduced to what the harness reads: the revision and each provider's model members. */
function catalogJson(revision: number, models: string[], providerId = ACCOUNT_PROVIDER): string {
  return JSON.stringify({
    revision,
    config: { providerConfigRules: { providerRules: [{ providerId, config: { builtinModelIds: models } }] } },
  });
}

const GLM48 = ["GLM-5.4", "GLM-5.3", "GLM-5.3-Flash"]; // catalog revision 48, as fetched from the CDN on 2026-11-29

function providerConfig(providerId: string, modelId: string, apiKey = ""): string {
  const personal = providerId.startsWith("account:")
    ? {}
    : {
        providerConfigRules: {
          providerRules: [{ providerId, providerName: "test plan", config: { access: { type: "api-key", apiKey }, personalModelIds: [modelId] } }],
        },
      };
  return JSON.stringify({ schemaVersion: 1, config: { ...personal, defaultModelSelection: { providerId, modelId } } });
}

describe("ZCode adapter against a stand-in CLI (goal §8)", () => {
  it.skipIf(WIN32)("spawns the documented headless form in an isolated HOME and records usage + model", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "zcode-adapter-"));
    const out = path.join(dir, "seen");
    const bin = await writeFakeZcode(
      dir,
      [
        `printf '%s\\n' "$@" > "${out}.args"`,
        `env | grep -E '^(HOME|USERPROFILE|ZCODE_[A-Z_]+|PATH)=' | sort > "${out}.env"`,
        `printf '%s\\n' '{"type":"system","subtype":"init","model":"glm-5.4"}' '{"type":"result","result":"Status: complete","is_error":false,"usage":{"input_tokens":12000,"output_tokens":3400,"cache_read_input_tokens":800}}'`,
      ].join("\n"),
    );
    const adapter = new ZCodeAdapter({
      bin,
      mode: "yolo",
      providerConfigFile: "/etc/zcode/provider.json",
      dataBaseRoot: path.join(dir, "sessions"),
      baseEnv: { PATH: process.env["PATH"]! },
      extraEnv: { FAKE: "1" },
      model: "glm-5.4",
    });
    const result = await adapter.runEpisode("HORIZON-ROLE executor", { cwd: dir, env: {} }, { max_duration_seconds: 20 });
    expect(result.status).toBe("done");
    expect(result.metadata["usage"]).toMatchObject({ input_tokens: 12000, output_tokens: 3400, cached_tokens: 800, model: "glm-5.4" });
    expect(result.metadata["model"]).toBe("glm-5.4");
    expect(result.metadata["exit_code"]).toBe(0);

    const args = fs.readFileSync(`${out}.args`, "utf8").trim().split("\n");
    expect(args.slice(0, 2)).toEqual(["-p", "HORIZON-ROLE executor"]);
    expect(args[args.indexOf("--mode") + 1]).toBe("yolo");
    expect(args[args.indexOf("--output-format") + 1]).toBe("stream-json");
    expect(args).toContain("--no-color");
    expect(args[args.indexOf("--disallowed-tools") + 1]).toBe(DEFAULT_DISALLOWED_TOOLS);

    const env = Object.fromEntries(
      fs
        .readFileSync(`${out}.env`, "utf8")
        .trim()
        .split("\n")
        .map((l) => {
          const i = l.indexOf("=");
          return [l.slice(0, i), l.slice(i + 1)];
        }),
    ) as Record<string, string>;
    expect(env["HOME"]).toBe(env["ZCODE_DATA_BASE_DIR"]);
    expect(env["USERPROFILE"]).toBe(env["HOME"]);
    expect(env["HOME"]).not.toBe(process.env["HOME"]);
    expect(env["HOME"]).toContain("sessions");
    expect(env["ZCODE_PERSONAL_PROVIDER_CONFIG_FILE"]).toBe("/etc/zcode/provider.json");
    expect(env["ZCODE_CREDENTIALS_FILE"]).toBeUndefined();
    expect(env["ZCODE_CREDENTIAL_SECRET_FILE"]).toBeUndefined();
    expect(env["PATH"]).toBeTruthy();
  }, 30000);

  it.skipIf(WIN32)("hands an isolated session the coding-plan login store through the CLI's own envs, never the command line", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "zcode-adapter-"));
    const out = path.join(dir, "seen");
    const bin = await writeFakeZcode(
      dir,
      [
        `printf '%s\\n' "$@" > "${out}.args"`,
        `env | grep -E '^(HOME|ZCODE_[A-Z_]+)=' | sort > "${out}.env"`,
        `printf '%s\\n' '{"type":"system","subtype":"init","model":"glm-5.4"}' '{"type":"result","result":"OK","is_error":false,"usage":{"input_tokens":900,"output_tokens":2}}'`,
      ].join("\n"),
    );
    const adapter = new ZCodeAdapter({
      bin,
      mode: "plan",
      providerConfigFile: "/etc/zcode/provider.json",
      credentialsFile: "/srv/zcode-auth/.zcode/v2/credentials.json",
      credentialSecretFile: "/srv/zcode-auth/.zcode/v2/credential-secret",
      dataBaseRoot: path.join(dir, "sessions"),
      baseEnv: { PATH: process.env["PATH"]! },
    });
    const result = await adapter.runEpisode("probe", { cwd: dir, env: {} }, { max_duration_seconds: 20 });
    expect(result.status).toBe("done");

    const env = Object.fromEntries(
      fs
        .readFileSync(`${out}.env`, "utf8")
        .trim()
        .split("\n")
        .map((l) => {
          const i = l.indexOf("=");
          return [l.slice(0, i), l.slice(i + 1)];
        }),
    ) as Record<string, string>;
    expect(env["ZCODE_PERSONAL_PROVIDER_CONFIG_FILE"]).toBe("/etc/zcode/provider.json");
    expect(env["ZCODE_CREDENTIALS_FILE"]).toBe("/srv/zcode-auth/.zcode/v2/credentials.json");
    expect(env["ZCODE_CREDENTIAL_SECRET_FILE"]).toBe("/srv/zcode-auth/.zcode/v2/credential-secret");
    expect(env["HOME"]).toBe(env["ZCODE_DATA_BASE_DIR"]); // the store is shared; everything else stays isolated
    // Paths only: no credential material ever reaches the process arguments.
    expect(fs.readFileSync(`${out}.args`, "utf8")).not.toMatch(/credentials\.json|credential-secret/);
  }, 30000);

  it.skipIf(WIN32)("a non-zero exit is an error that keeps the CLI's stderr and classifies as authentication ⇒ escalate", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "zcode-adapter-"));
    const bin = await writeFakeZcode(dir, `echo '401 Unauthorized: invalid api key' >&2; exit 1`);
    const adapter = new ZCodeAdapter({ bin, mode: "plan", dataBaseRoot: path.join(dir, "sessions"), baseEnv: { PATH: process.env["PATH"]! } });
    const result = await adapter.runEpisode("audit", { cwd: dir, env: {} }, { max_duration_seconds: 20 });
    expect(result.status).toBe("error");
    expect(result.error).toContain("401 Unauthorized");
    expect(result.metadata["exit_code"]).toBe(1);
    const failure = classifyProviderFailure({ status: result.status, error: result.error, actions_log: result.actions_log });
    expect(failure?.kind).toBe("authentication");
    expect(failure && routingFor(failure)).toBe("escalate");
  }, 30000);

  it.skipIf(WIN32)("exit 0 without a result record is never success", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "zcode-adapter-"));
    const bin = await writeFakeZcode(dir, `printf '%s\\n' '{"type":"system","subtype":"init","model":"glm-5.4"}'`);
    const adapter = new ZCodeAdapter({ bin, dataBaseRoot: path.join(dir, "sessions"), baseEnv: { PATH: process.env["PATH"]! } });
    const result = await adapter.runEpisode("x", { cwd: dir, env: {} }, { max_duration_seconds: 20 });
    expect(result.status).toBe("error");
    expect(result.error).toContain("no terminal result record");
  }, 30000);

  it.skipIf(WIN32)("facts survive a flood: megabytes of token records cannot push the model or effort out of the stream", async () => {
    // A max-effort answer emits ~20k `model.streaming` records (several MB). Reading them from a
    // tail buffer lost `turn.started` — the only record that names the effort.
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "zcode-flood-"));
    const bin = await writeFakeZcode(
      dir,
      [
        `node -e '`,
        `const w=(o)=>process.stdout.write(JSON.stringify(o)+"\\n");`,
        `w({type:"turn.started",payload:{intent:{modelSelection:{providerId:"account:bigmodel-individual-coding-plan",modelId:"GLM-5.4",options:{reasoningLevel:"max"}}}}});`,
        `w({type:"session.updated",payload:{providerId:"account:bigmodel-individual-coding-plan",modelId:"GLM-5.4",messageCount:5}});`,
        `for(let i=0;i<25000;i++) w({type:"model.streaming",payload:{text:"x".repeat(240),i}});`,
        `w({type:"turn.completed",payload:{response:"OK",usage:{source:"provider",inputTokens:13399,outputTokens:234,cacheReadTokens:2688}}});`,
        `w({type:"result",response:"OK",usage:{inputTokens:13399,outputTokens:234}});`,
        `'`,
      ].join("\n"),
    );
    const adapter = new ZCodeAdapter({ bin, mode: "plan", dataBaseRoot: path.join(dir, "sessions"), baseEnv: { PATH: process.env["PATH"]! } });
    const result = await adapter.runEpisode("probe", { cwd: dir, env: {} }, { max_duration_seconds: 60 });
    expect(result.status).toBe("done");
    expect(result.metadata["model"]).toBe("GLM-5.4");
    expect(result.metadata["reasoning_level"]).toBe("max");
    expect(result.metadata["usage"]).toMatchObject({ input_tokens: 10711, cached_tokens: 2688, output_tokens: 234 });
    expect(result.metadata["usage_source"]).toBe("turn.completed");
    // The evidence log stays bounded: the flood is dropped, the answer is kept.
    expect(result.actions_log.length).toBeLessThan(210_000);
    expect(result.actions_log).toContain('"type":"result"');
    expect(result.actions_log).not.toContain('"type":"turn.started"');
  }, 90000);

  it.skipIf(WIN32)("a session killed at the wall-time still reports the model, the effort, and the spend so far", async () => {
    // Before: a killed planner session recorded 0 tokens although it had made three model requests.
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "zcode-killed-"));
    const bin = await writeFakeZcode(
      dir,
      [
        `node -e '`,
        `const w=(o)=>process.stdout.write(JSON.stringify(o)+"\\n");`,
        `w({type:"turn.started",payload:{intent:{modelSelection:{providerId:"account:bigmodel-individual-coding-plan",modelId:"GLM-5.4",options:{reasoningLevel:"max"}}}}});`,
        `w({type:"session.updated",payload:{providerId:"account:bigmodel-individual-coding-plan",modelId:"GLM-5.4",messageCount:5}});`,
        `w({type:"session.updated",payload:{usage:{inputTokens:21000,outputTokens:900,cacheReadTokens:3000}}});`,
        `w({type:"session.updated",payload:{usage:{inputTokens:33000,outputTokens:1500,cacheReadTokens:9000}}});`,
        `'`,
        `sleep 30 & wait`,
      ].join("\n"),
    );
    const adapter = new ZCodeAdapter({ bin, mode: "plan", dataBaseRoot: path.join(dir, "sessions"), baseEnv: { PATH: process.env["PATH"]! } });
    const result = await adapter.runEpisode("probe", { cwd: dir, env: {} }, { max_duration_seconds: 2 });
    expect(result.status).toBe("timeout");
    expect(result.metadata["model"]).toBe("GLM-5.4");
    expect(result.metadata["reasoning_level"]).toBe("max");
    // The latest running total, as disjoint classes — a lower bound on what was really spent.
    expect(result.metadata["usage"]).toMatchObject({ input_tokens: 24000, cached_tokens: 9000, output_tokens: 1500 });
    expect(result.metadata["usage_source"]).toBe("session.updated");
  }, 30000);

  it.skipIf(WIN32)("wall_time kills the whole process tree and reports a timeout", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "zcode-adapter-"));
    const bin = await writeFakeZcode(dir, `sleep 30 & wait`);
    const adapter = new ZCodeAdapter({ bin, dataBaseRoot: path.join(dir, "sessions"), baseEnv: { PATH: process.env["PATH"]! } });
    const started = Date.now();
    const result = await adapter.runEpisode("x", { cwd: dir, env: {} }, { max_duration_seconds: 1 });
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(result.status).toBe("timeout");
    expect(result.error).toContain("wall_time");
  }, 30000);
});

describe("the intake expansion phase", () => {
  it("status answers while the planner is still running, and a stop during it is final", async () => {
    const { cfg } = await makeSandboxRoot();
    const realAnswer = fs.readFileSync(path.join(import.meta.dirname, "fixtures/intake/expansion.glm-5.4.toolless.md"), "utf8");
    let release!: (result: { status: "done"; actions_log: string; duration_ms: number; metadata: Record<string, unknown> }) => void;
    const slowPlanner: AgentAdapter = {
      name: "mock-slow-planner",
      runEpisode: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    };
    const service = new RunService(cfg, { ...mockAdapters(), planner: slowPlanner }, { runsRoot: path.join(cfg.root, "runs") });
    const handle = service.createOperatorRun({ text: TEXT, chat_id: "c", sender_id: "test-sender" });

    // On the mock the expansion is instant, so nothing ever showed `status` waiting on it. A live
    // planner runs for minutes, and the bot's status request hung for the whole expansion.
    const lines = await Promise.race([
      service.status(handle.run_id),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("status blocked on the expansion")), 2000)),
    ]);
    expect(lines).toHaveLength(4);
    expect(lines[1]).toMatch(/^Last adjudicated: none yet — the planner is still expanding the objective \(\d+s so far\)$/);
    expect(lines[3]).toMatch(/a stop is acknowledged within 30s and the run then never starts/);

    // Stop while the planner is still running; the control command must land before the answer does.
    const stopping = service.stop(handle.run_id, "test-sender");
    const runDir = path.join(cfg.root, "runs", handle.run_id);
    // The event log is created by the intake's first append, which is async: read what exists.
    const soFar = (): Event[] => (fs.existsSync(path.join(runDir, "state/events.jsonl")) ? readEvents(runDir) : []);
    for (let i = 0; i < 100 && !soFar().some((e) => e.type === "CONTROL_COMMAND"); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(soFar().some((e) => e.type === "CONTROL_COMMAND")).toBe(true);
    // The planner finishes anyway: a perfectly good answer, arriving after the stop.
    release({ status: "done", actions_log: "", duration_ms: 1, metadata: { report: realAnswer, model: "GLM-5.4" } });
    await stopping;

    const types = readEvents(runDir).map((e) => e.type);
    expect(types).toContain("BRIEF_EXPANDED"); // the answer was kept for the record
    expect(types).toContain("RUN_STOPPED");
    expect(types).not.toContain("RUN_STARTED"); // …and the run never started after its own stop
    for (const never of ["CLAIM", "DISPATCH", "EXECUTOR_REPORT"]) expect(types).not.toContain(never);
    expect((await service.status(handle.run_id)).at(-1)).toMatch(/^Run is stopped at your request\. \d+ pending record\(s\) cancelled with it; the report is final-report\.md\.$/);
  }, 30000);

  it("once the planner is done, status describes the run even while the first probe is still executing", async () => {
    // The intake flag must follow the PLANNER, not the promise that also covers the first
    // probe rounds: a live run reported "still expanding" half a minute after RUN_STARTED.
    const { cfg } = await makeSandboxRoot();
    const realAnswer = fs.readFileSync(path.join(import.meta.dirname, "fixtures/intake/expansion.glm-5.4.toolless.md"), "utf8");
    const quickPlanner: AgentAdapter = {
      name: "mock-planner",
      runEpisode: async () => ({ status: "done", actions_log: "", duration_ms: 1, metadata: { report: realAnswer, model: "GLM-5.4" } }),
    };
    let release!: () => void;
    const stuckExecutor: AgentAdapter = {
      name: "mock-stuck-executor",
      runEpisode: () => new Promise((resolve) => void (release = () => resolve({ status: "done", actions_log: "", duration_ms: 1, metadata: {} }))),
    };
    const service = new RunService(cfg, { primary: stuckExecutor, secondary: new MockAdapter({ model: "glm-5.3-mock" }), planner: quickPlanner }, {
      runsRoot: path.join(cfg.root, "runs"),
    });
    const handle = service.createOperatorRun({ text: TEXT, chat_id: "c", sender_id: "test-sender" });
    const runDir = path.join(cfg.root, "runs", handle.run_id);
    const soFar = (): Event[] => (fs.existsSync(path.join(runDir, "state/events.jsonl")) ? readEvents(runDir) : []);
    for (let i = 0; i < 500 && !soFar().some((e) => e.type === "DISPATCH"); i++) await new Promise((r) => setTimeout(r, 20));
    expect(soFar().some((e) => e.type === "DISPATCH")).toBe(true); // the first probe is executing

    const lines = await Promise.race([
      service.status(handle.run_id),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("status blocked on the first probe")), 2000)),
    ]);
    expect(lines.join("\n")).not.toMatch(/still expanding/);
    expect(lines[1]).toMatch(/^Last adjudicated: /);
    expect(lines[3]).toMatch(/^Next: \d+ pending record\(s\)/);

    for (let i = 0; i < 500 && release === undefined; i++) await new Promise((r) => setTimeout(r, 20)); // the executor is in its episode
    release!();
    await service.stop(handle.run_id, "test-sender");
    expect(soFar().map((e) => e.type)).toContain("RUN_STOPPED");
  }, 30000);
});

describe("an exhausted plan allowance", () => {
  it("status says when it returns, and a boot probe on it parks instead of refusing (found live, 2026-11-29)", async () => {
    const { cfg } = await makeSandboxRoot();
    const governor = new BudgetGovernor(cfg.horizon, cfg.rateCalendar, { capPec: cfg.defaultEnvelope.budget_cap_pec });
    const service = new RunService(cfg, mockAdapters(), { runsRoot: path.join(cfg.root, "runs"), governor });
    const handle = service.createOperatorRun({ text: TEXT, chat_id: "c", sender_id: "test-sender" });
    await service.waitForExpansion(handle.run_id);
    await service.stop(handle.run_id, "test-sender");
    governor.markQuotaFailure("2099-01-01T10:22:56.000Z");
    const line = (await service.status(handle.run_id)).find((l) => l.startsWith("Budget:"))!;
    expect(line).toMatch(/^Budget: EXHAUSTED \((?:peak|off-peak)\) — [\d.]+\/5000 PEC; plan quota resets at 2099-01-01 18:22 SGT Asia\/Singapore; /);

    // The boot probe: the plan's own ceiling is a condition the run parks through, not a broken credential.
    const asRuntime = (result: { status: "error"; actions_log: string; error: string; duration_ms: number; metadata: Record<string, unknown> }) =>
      ({ authProbe: async () => [{ label: "executor", providerFile: "/x/executor.json", result }] }) as unknown as Parameters<typeof runAuthProbe>[0];
    const parked: string[] = [];
    const refused = await runAuthProbe(
      asRuntime({ status: "error", actions_log: "", error: "[1308][已达到 5 小时的使用上限。您的限额将在 2099-01-01 18:22:56 重置。] responseStatus: 429", duration_ms: 1, metadata: {} }),
      (l) => void parked.push(l),
    );
    expect(refused).toBe(false);
    expect(parked.join("\n")).toMatch(/PROBE executor: plan quota exhausted — episodes park until the provider's reset at 2099-01-01 18:22 SGT Asia\/Singapore/);
    expect(parked.join("\n")).not.toMatch(/PREFLIGHT: FAILED/);

    // Anything else that fails at boot still refuses to run.
    const refused2: string[] = [];
    const dead = await runAuthProbe(
      asRuntime({ status: "error", actions_log: "", error: "401 unauthorized: invalid api_key", duration_ms: 1, metadata: { requested_model: "GLM-5.4" } }),
      (l) => void refused2.push(l),
    );
    expect(dead).toBe(true);
    expect(refused2.join("\n")).toMatch(/PROBE executor: FAILED — 401 unauthorized: invalid api_key/);
    expect(refused2.at(-1)).toMatch(/PREFLIGHT: FAILED/);
  }, 30000);
});

describe("the plan's ceiling, end to end (found live, 2026-11-29)", () => {
  it("probes that parked for the ceiling re-open and run when the allowance is back", async () => {
    const { cfg } = await makeSandboxRoot();
    const LIVE_429 = "[1308][已达到 5 小时的使用上限。您的限额将在 2099-01-01 18:22:56 重置。] responseStatus: 429";
    let quotaOut = true;
    const glm = new MockAdapter({ model: "glm-5.4-mock" });
    const executor: AgentAdapter = {
      name: "mock-plan-executor",
      runEpisode: (prompt, env, budget) =>
        quotaOut
          ? Promise.resolve({ status: "error" as const, actions_log: "", duration_ms: 1, error: LIVE_429, metadata: { exit_code: 1 } })
          : glm.runEpisode(prompt, env, budget),
    };
    const governor = new BudgetGovernor(cfg.horizon, cfg.rateCalendar, { capPec: cfg.defaultEnvelope.budget_cap_pec });
    const service = new RunService(
      cfg,
      { primary: executor, secondary: new MockAdapter({ model: "glm-5.3-mock" }), planner: new MockAdapter({ model: "glm-5.4-mock" }) },
      { runsRoot: path.join(cfg.root, "runs"), governor },
    );
    const handle = service.createOperatorRun({ text: TEXT, chat_id: "c", sender_id: "test-sender" });
    await service.waitForExpansion(handle.run_id);
    const runDir = path.join(cfg.root, "runs", handle.run_id);

    // The first probe found the ceiling; the gate stopped the rest before they spent anything.
    let events = readEvents(runDir);
    const ceilings = events.filter((e) => e.type === "BUDGET_EXHAUSTED");
    expect(ceilings[0]!.payload["kind"]).toBe("quota");
    expect(ceilings[0]!.payload["reset_at"]).toBe("2099-01-01T10:22:56.000Z"); // 18:22:56, Beijing time
    expect(ceilings.length).toBeGreaterThanOrEqual(2);
    expect(ceilings.slice(1).every((e) => e.payload["quota_resets_at"] === "2099-01-01T10:22:56.000Z")).toBe(true);
    expect(events.filter((e) => e.type === "BLOCKED").map((e) => e.payload["reason"])).toContain(
      "plan quota exhausted; parked until the provider's reset",
    );
    expect(events.filter((e) => e.type === "DISPATCH")).toHaveLength(1); // nothing else was sent into a closed ceiling
    expect(events.some((e) => e.type === "BUDGET_STATE" && e.payload["parked_until"] === "2099-01-01T10:22:56.000Z")).toBe(true); // the wake is set
    expect((await service.status(handle.run_id)).find((l) => l.startsWith("Next:"))).toMatch(
      /^Next: 3 probe\(s\) parked until the plan quota resets at 2099-01-01 18:22 SGT Asia\/Singapore; they resume by themselves then$/,
    );

    // While the budget is still gone, a wake changes nothing.
    expect(await service.reviveBudgetParked(handle.run_id)).toBe(0);

    // The allowance returns (a quota reading clears the governor): the wake-up re-opens and runs what parked.
    quotaOut = false;
    governor.markReading({ window: "5h", unit: 3, limit_type: "CREDIT_LIMIT", remaining: 100, used: null, total: 200, reset_at: null, source: "quota_endpoint", confidence: "medium" });
    expect(await service.reviveBudgetParked(handle.run_id)).toBe(3);
    events = readEvents(runDir);
    expect(events.filter((e) => e.type === "BUDGET_RESUMED").map((e) => e.payload["probe_id"]).sort()).toEqual(["p-1", "p-2", "p-3"]);
    expect(events.filter((e) => e.type === "BUDGET_RESUMED").length).toBe(3);
    // …every revived probe ran its full round, and then the Manage step took over:
    // the director scheduled the deliverable, its audit completed the acceptance
    // item, and the run finished by itself.
    const types = events.map((e) => e.type);
    expect(types.indexOf("BUDGET_RESUMED")).toBeLessThan(types.lastIndexOf("DISPATCH"));
    expect(events.filter((e) => e.type === "DIRECTOR_DECISION").map((e) => e.payload["route"])).toEqual(["cli", "done"]);
    expect(events.find((e) => e.type === "RUN_STOPPED")?.payload["reason"]).toMatch(/^objective met/);
    expect((await service.status(handle.run_id)).at(-1)).toMatch(/^Objective met — all 1 required acceptance item\(s\) are completed by a clean audit/);
  }, 30000);
});

describe("live budget wiring (goal §6.3)", () => {
  it("records every model call in the ledger, persists it, and reports real spend in status/handoff", async () => {
    const { cfg } = await makeSandboxRoot();
    const cap = cfg.defaultEnvelope.budget_cap_pec;
    const service = new RunService(cfg, mockAdapters(), {
      runsRoot: path.join(cfg.root, "runs"),
      governorForRun: () => new BudgetGovernor(cfg.horizon, cfg.rateCalendar, { capPec: cap }),
    });
    const handle = service.createOperatorRun({ text: TEXT, chat_id: "c", sender_id: "test-sender" });
    await service.waitForExpansion(handle.run_id);
    const runDir = path.join(cfg.root, "runs", handle.run_id);
    const events = readEvents(runDir);
    // 1 planner (intake expansion) + 3 exploration executors + 3 auditors, then the
    // Manage step: 1 director call + the executor and auditor of the subtask it
    // dispatched — 10 model calls, and the expansion is a live run's first one,
    // accounted like any other (goal §6.1).
    expect(events.filter((e) => e.type === "MODEL_CALL")).toHaveLength(10);
    const ledger = events.filter((e) => e.type === "BUDGET_LEDGER");
    expect(ledger).toHaveLength(10);
    expect(ledger.map((e) => e.payload["probe_id"])).toContain("director-1");
    expect(ledger.every((e) => (e.payload["pec"] as number) > 0)).toBe(true);
    expect(new Set(ledger.map((e) => e.payload["role"]))).toEqual(new Set(["planner", "executor", "auditor"]));
    expect(ledger[0]!.payload["role"]).toBe("planner");
    expect(ledger[0]!.payload["probe_id"]).toBe("expansion");
    expect(ledger[0]!.payload["time_multiplier"]).toBeGreaterThan(0);

    const handoff = readJson(path.join(runDir, "state/handoff.json")) as { budget: Record<string, unknown> };
    expect(["AMPLE", "TIGHT", "CRITICAL", "EXHAUSTED"]).toContain(handoff.budget["state"]);
    expect(handoff.budget["state_source"]).not.toBe("label");
    expect(handoff.budget["pec_spent"] as number).toBeGreaterThan(0);
    expect(handoff.budget["pec_cap"]).toBe(cap);

    const lines = await service.status(handle.run_id);
    expect(lines.find((l) => l.startsWith("Budget:"))).toMatch(new RegExp(`— [\\d.]+/${cap} PEC`));
    const snapshot = service.budgetSnapshot() as { mode: string; runs: { state: string; pec_spent: number }[] };
    expect(snapshot.mode).toBe("live");
    expect(snapshot.runs[0]!.pec_spent).toBeGreaterThan(0);

    const persisted = fs.readFileSync(path.join(cfg.root, "autonomy/usage-ledger.jsonl"), "utf8").trim().split("\n");
    expect(persisted).toHaveLength(10);

    // Evidence names the adapter that actually ran — never a hard-coded runner.
    const evidence = readJson(path.join(runDir, "state/evidence/p-1/evidence.json")) as { runner: string };
    expect(evidence.runner).toMatch(/^mock/);

    // The ledger is restored into a shared governor on the next start.
    const shared = new BudgetGovernor(cfg.horizon, cfg.rateCalendar, { capPec: 10_000 });
    new RunService(cfg, mockAdapters(), { runsRoot: path.join(cfg.root, "runs"), governor: shared }); // eslint-disable-line @typescript-eslint/no-unused-expressions
    expect(shared.ledger.all().length).toBe(10);
  }, 30000);

  it("an EXHAUSTED governor parks probes instead of spending, and status says so", async () => {
    const { cfg } = await makeSandboxRoot();
    const governor = new BudgetGovernor(cfg.horizon, cfg.rateCalendar, { capPec: 10 });
    governor.markQuotaFailure();
    const service = new RunService(cfg, mockAdapters(), { runsRoot: path.join(cfg.root, "runs"), governor });
    const handle = service.createOperatorRun({ text: TEXT, chat_id: "c", sender_id: "test-sender" });
    await service.waitForExpansion(handle.run_id);
    const runDir = path.join(cfg.root, "runs", handle.run_id);
    const events = readEvents(runDir);
    expect(events.filter((e) => e.type === "DISPATCH")).toHaveLength(0);
    // The intake expansion is gated as well: no planner call is made on an EXHAUSTED budget.
    expect(events.filter((e) => e.type === "BUDGET_EXHAUSTED")).toHaveLength(4);
    expect(events.filter((e) => e.type === "MODEL_CALL")).toHaveLength(0);
    expect(events.find((e) => e.type === "INTAKE_DEGRADED")?.payload["reason"]).toMatch(/budget EXHAUSTED at intake/);
    const frontier = readJson(path.join(runDir, "state/graph/frontier.json")) as { nodes: { kind: string; status: string }[] };
    const probes = frontier.nodes.filter((n) => n.kind === "probe");
    expect(probes).toHaveLength(3);
    expect(probes.every((n) => n.status === "parked")).toBe(true);
    expect((await service.status(handle.run_id)).find((l) => l.startsWith("Budget:"))).toContain("EXHAUSTED");
    expect((service.budgetSnapshot() as { runs: { state: string }[] }).runs[0]!.state).toBe("EXHAUSTED");
  }, 30000);

  it("premium-lane calls are logged (lane=premium) but never priced with GLM rates", async () => {
    const { cfg } = await makeSandboxRoot();
    const service = new RunService(cfg, { ...mockAdapters(), auditor: fakePremiumAdapter() }, {
      runsRoot: path.join(cfg.root, "runs"),
      governorForRun: () => new BudgetGovernor(cfg.horizon, cfg.rateCalendar, { capPec: cfg.defaultEnvelope.budget_cap_pec }),
    });
    const handle = service.createOperatorRun({ text: TEXT, chat_id: "c", sender_id: "test-sender" });
    await service.waitForExpansion(handle.run_id);
    const events = readEvents(path.join(cfg.root, "runs", handle.run_id));
    const calls = events.filter((e) => e.type === "MODEL_CALL");
    const ledger = events.filter((e) => e.type === "BUDGET_LEDGER");
    expect(calls).toHaveLength(10);
    expect(calls.filter((e) => e.payload["lane"] === "premium")).toHaveLength(4); // 4 audits, all on the premium lane
    expect(ledger).toHaveLength(6); // intake planner + 3 executors + the director + its subtask's executor; the 4 premium audits stay out
    expect(ledger.every((e) => e.payload["role"] !== "auditor")).toBe(true);
  }, 30000);
});

describe("the premium auditor's fallback (docs/two-lane-design.md)", () => {
  it("a premium auditor that cannot answer is replaced by the GLM adjudicator, and the audit says so", async () => {
    const { cfg } = await makeSandboxRoot();
    const failing: AgentAdapter = {
      name: "premium:gpt-test",
      runEpisode: async () => ({ status: "error", actions_log: "", duration_ms: 3, error: "premium API HTTP 429: rate limit exceeded", metadata: { role: "premium", model: "gpt-test" } }),
    };
    const glm = new MockAdapter({ model: "glm-5.3-mock" });
    const service = new RunService(cfg, { primary: new MockAdapter({ model: "glm-5.4-mock" }), secondary: glm, auditor: failing }, {
      runsRoot: path.join(cfg.root, "runs"),
      governorForRun: () => new BudgetGovernor(cfg.horizon, cfg.rateCalendar, { capPec: cfg.defaultEnvelope.budget_cap_pec }),
    });
    const handle = service.createOperatorRun({ text: TEXT, chat_id: "c", sender_id: "test-sender" });
    await service.waitForExpansion(handle.run_id);
    const events = readEvents(path.join(cfg.root, "runs", handle.run_id));

    // Every audit was still produced — by the GLM adjudicator — and is marked as the fallback.
    const audits = events.filter((e) => e.type === "AUDIT_REPORT");
    expect(audits.length).toBeGreaterThanOrEqual(3);
    expect(audits.every((e) => e.payload["degraded"] === true && e.payload["auditor"] === glm.name)).toBe(true);
    expect(events.filter((e) => e.type === "ADJUDICATED").length).toBe(audits.length);
    // The failed premium calls are on record (their own tokens, never PEC); the GLM audits are priced.
    const premiumCalls = events.filter((e) => e.type === "MODEL_CALL" && e.payload["lane"] === "premium");
    expect(premiumCalls.length).toBe(audits.length);
    const priced = events.filter((e) => e.type === "BUDGET_LEDGER" && e.payload["role"] === "auditor");
    expect(priced.length).toBe(audits.length);
    await service.stop(handle.run_id, "test-sender");
  }, 30000);

  it("a premium auditor that answers is used as is", async () => {
    const { cfg } = await makeSandboxRoot();
    const premium = fakePremiumAdapter();
    const service = new RunService(cfg, { ...mockAdapters(), auditor: premium }, {
      runsRoot: path.join(cfg.root, "runs"),
      governorForRun: () => new BudgetGovernor(cfg.horizon, cfg.rateCalendar, { capPec: cfg.defaultEnvelope.budget_cap_pec }),
    });
    const handle = service.createOperatorRun({ text: TEXT, chat_id: "c", sender_id: "test-sender" });
    await service.waitForExpansion(handle.run_id);
    const audits = readEvents(path.join(cfg.root, "runs", handle.run_id)).filter((e) => e.type === "AUDIT_REPORT");
    expect(audits.every((e) => e.payload["degraded"] === false && e.payload["auditor"] === premium.name)).toBe(true);
    await service.stop(handle.run_id, "test-sender");
  }, 30000);
});

describe("off-peak deferral in the dispatch path (goal §6.8)", () => {
  it("queues deferrable probes at peak, dispatches them when the window opens, and says so in status", async () => {
    const { cfg } = await makeSandboxRoot();
    cfg.horizon.budget.peak_idle_policy = "strict";
    cfg.rateCalendar.peak_calendar.peak_windows = [{ days: [0, 1, 2, 3, 4, 5, 6], start: "00:00", end: "24:00" }]; // always peak
    const service = new RunService(cfg, mockAdapters(), {
      runsRoot: path.join(cfg.root, "runs"),
      scheduler: (runDir) => new OffpeakScheduler(cfg.horizon, cfg.rateCalendar, { runDir }),
    });
    const handle = service.createOperatorRun({ text: TEXT, chat_id: "c", sender_id: "test-sender" });
    await service.waitForExpansion(handle.run_id);
    const runDir = path.join(cfg.root, "runs", handle.run_id);
    const atPeak = readEvents(runDir);
    expect(atPeak.filter((e) => e.type === "OFFPEAK_DEFERRED")).toHaveLength(3);
    expect(atPeak.filter((e) => e.type === "DISPATCH")).toHaveLength(0);
    expect(atPeak.filter((e) => e.type === "MODEL_CALL")).toHaveLength(0);
    expect(service.deferredCount(handle.run_id)).toBe(3);
    expect((readJson(path.join(runDir, "state/handoff.json")) as { offpeak_queue_depth: number }).offpeak_queue_depth).toBe(3);
    const lines = await service.status(handle.run_id);
    expect(lines.some((l) => l.startsWith("Next: 3 probe(s) deferred to the next off-peak window"))).toBe(true);
    expect(fs.readFileSync(path.join(runDir, "state/offpeak-queue.jsonl"), "utf8").trim().split("\n")).toHaveLength(3);

    // The window opens: every queued probe gets a fresh decision and runs.
    cfg.rateCalendar.peak_calendar.peak_windows = []; // never peak
    expect(await service.drainDeferred(handle.run_id)).toBe(3);
    const after = readEvents(runDir);
    expect(after.filter((e) => e.type === "DISPATCH")).toHaveLength(4); // the 3 revived, then the director's subtask
    expect(after.filter((e) => e.type === "ADJUDICATED")).toHaveLength(4);
    expect(service.deferredCount(handle.run_id)).toBe(0);
    const linesAfter = await service.status(handle.run_id);
    expect(linesAfter.every((l) => !/deferred to the next off-peak window/.test(l))).toBe(true);
  }, 30000);

  it("default (allow_standard) promotes one probe per idle step at peak so the run never starves", async () => {
    const { cfg } = await makeSandboxRoot();
    expect(cfg.horizon.budget.peak_idle_policy).toBe("allow_standard");
    cfg.rateCalendar.peak_calendar.peak_windows = [{ days: [0, 1, 2, 3, 4, 5, 6], start: "00:00", end: "24:00" }];
    const service = new RunService(cfg, mockAdapters(), {
      runsRoot: path.join(cfg.root, "runs"),
      scheduler: (runDir) => new OffpeakScheduler(cfg.horizon, cfg.rateCalendar, { runDir }),
    });
    const handle = service.createOperatorRun({ text: TEXT, chat_id: "c", sender_id: "test-sender" });
    await service.waitForExpansion(handle.run_id);
    const events = readEvents(path.join(cfg.root, "runs", handle.run_id));
    expect(events.filter((e) => e.type === "OFFPEAK_DEFERRED").length).toBeGreaterThanOrEqual(1);
    expect(events.filter((e) => e.type === "OFFPEAK_PROMOTED").length).toBeGreaterThanOrEqual(1);
    expect(events.filter((e) => e.type === "ADJUDICATED").length).toBeGreaterThanOrEqual(1);
    expect(service.deferredCount(handle.run_id) + events.filter((e) => e.type === "ADJUDICATED").length).toBe(3);
  }, 30000);

  it("stop cancels the pending deferrals and reports the count", async () => {
    const { cfg } = await makeSandboxRoot();
    cfg.horizon.budget.peak_idle_policy = "strict";
    cfg.rateCalendar.peak_calendar.peak_windows = [{ days: [0, 1, 2, 3, 4, 5, 6], start: "00:00", end: "24:00" }];
    const service = new RunService(cfg, mockAdapters(), {
      runsRoot: path.join(cfg.root, "runs"),
      scheduler: (runDir) => new OffpeakScheduler(cfg.horizon, cfg.rateCalendar, { runDir }),
    });
    const handle = service.createOperatorRun({ text: TEXT, chat_id: "c", sender_id: "test-sender" });
    await service.waitForExpansion(handle.run_id);
    expect(service.deferredCount(handle.run_id)).toBe(3);
    await service.stop(handle.run_id, "test-sender", "done for today");
    const report = fs.readFileSync(path.join(cfg.root, "runs", handle.run_id, "final-report.md"), "utf8");
    expect(report).toContain("Off-peak deferrals cancelled: 3");
    expect(service.deferredCount(handle.run_id)).toBe(0);
    // A late drain is a no-op after stop.
    expect(await service.drainDeferred(handle.run_id)).toBe(0);
  }, 30000);
});

describe("runtime selection (src/orchestrator/live.ts)", () => {
  it("deployment overrides live in a gitignored horizon.local.json; the shipped config and test sandboxes stay mock", async () => {
    // The sandbox copies the project's config dir: if the developer has a local override (this deployment does),
    // a sandbox that picked it up would come out live here.
    const { root, cfg } = await makeSandboxRoot();
    expect(cfg.horizon.models.mode).toBe("mock");

    await fsp.writeFile(
      path.join(root, "config", "horizon.local.json"),
      JSON.stringify({ models: { mode: "zcode-live", zcode_live: { bin: "/usr/local/bin/zcode" } } }),
    );
    const deployed = loadConfig(root);
    expect(deployed.horizon.models.mode).toBe("zcode-live");
    expect(deployed.horizon.models.zcode_live.bin).toBe("/usr/local/bin/zcode");
    expect(deployed.horizon.models.zcode_live.executor_mode).toBe("yolo"); // untouched keys keep shipped values
    expect(deployed.horizon.models.premium.enabled).toBe(false);
  });

  it("reads flags, scrubs the child env, and resolves the binary", async () => {
    expect(runtimeFlags({}).defer).toBeNull();
    expect(runtimeFlags({ "no-defer": "true" }).defer).toBe(false);
    expect(runtimeFlags({ defer: "true" }).defer).toBe(true);
    expect(minimalEnv({ PATH: "/bin", HOME: "/home/x", ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: "/x", LANG: "C", GLM_API_KEY: "s" })).toEqual({ PATH: "/bin", LANG: "C" });
    expect(resolveZcodeBin("/nonexistent/zcode")).toBeNull();
    expect(resolveZcodeBin("sh", { PATH: "/usr/bin:/bin" })).toBe("/usr/bin/sh");
    expect(resolveZcodeBin("nope", { PATH: "/usr/bin:/bin" })).toBeNull();

    const { cfg } = await makeSandboxRoot();
    const none = { defer: null };
    // Precedence: flag > environment > config.
    expect(resolveLiveConfig(cfg, { ...none, executorProvider: "/flag.json" }, { HORIZON_ZCODE_PROVIDER_CONFIG_FILE: "/env.json" }).executorProvider).toBe("/flag.json");
    expect(resolveLiveConfig(cfg, none, { HORIZON_ZCODE_PROVIDER_CONFIG_FILE: "/env.json" }).executorProvider).toBe("/env.json");
    cfg.horizon.models.zcode_live.provider_config_file = "secrets/cfg.json";
    const resolved = resolveLiveConfig(cfg, none, {});
    expect(resolved.executorProvider).toBe("secrets/cfg.json");
    expect(resolved.adjudicatorProvider).toBeNull(); // empty ⇒ the executor's file
    expect(resolved.credentialsFile).toBeNull();
    expect(resolved.adjudicatorMode).toBe("plan");
    expect(resolved.executorMode).toBe("yolo");
    cfg.horizon.models.zcode_live.credentials_file = "secrets/zcode-auth/.zcode/v2/credentials.json";
    expect(resolveLiveConfig(cfg, none, {}).credentialsFile).toBe("secrets/zcode-auth/.zcode/v2/credentials.json");
    expect(resolveLiveConfig(cfg, none, { HORIZON_ZCODE_CREDENTIALS_FILE: "/env/credentials.json" }).credentialsFile).toBe("/env/credentials.json");
  });

  it("mock is the config default and says so; live fails loudly instead of falling back, and wires the governor + scheduler", async () => {
    const { cfg } = await makeSandboxRoot();
    expect(cfg.horizon.models.mode).toBe("mock");
    const mock = await selectRuntime(cfg, runtimeFlags({}));
    expect(mock.mode).toBe("mock");
    expect(mock.banner[0]).toMatch(/mock — no model calls, no plan spend/);
    expect(mock.adapters.planner).toBeUndefined();
    expect(mock.serviceOptions.governor).toBeUndefined();
    expect(mock.serviceOptions.governorForRun).toBeUndefined();
    expect(mock.serviceOptions.scheduler).toBeUndefined();

    // --defer is the only way to exercise the deferral path offline (mock spend nothing).
    const mockDefer = await selectRuntime(cfg, runtimeFlags({ defer: "true" }));
    expect(typeof mockDefer.serviceOptions.scheduler).toBe("function");
    expect(mockDefer.banner.join("\n")).toMatch(/OFF-PEAK: deferral forced on \(--defer\)/);

    cfg.horizon.models.mode = "zcode-live";
    cfg.horizon.models.zcode_live.bin = "/nonexistent/zcode";
    await expect(selectRuntime(cfg, runtimeFlags({}))).rejects.toThrow(/zcode binary .* not found/);

    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "zcode-live-"));
    const bin = await writeFakeZcode(dir, `echo "zcode 4.0.0-test"`);
    cfg.horizon.models.zcode_live.bin = bin;
    await expect(selectRuntime(cfg, runtimeFlags({}))).rejects.toThrow(/no executor provider config/);

    const executor = path.join(dir, "executor.json");
    const adjudicator = path.join(dir, "adjudicator.json");
    await fsp.writeFile(executor, providerConfig("personal-plan", "glm-5.4", "sk-test-not-a-real-key"));
    await fsp.writeFile(adjudicator, providerConfig("personal-plan", "glm-5.3", "sk-test-not-a-real-key"));
    goLive(cfg, path.relative(cfg.root, executor), "/nonexistent/adjudicator.json");
    await expect(selectRuntime(cfg, runtimeFlags({}))).rejects.toThrow(/adjudicator provider config not found/);
    // Flags still override a broken config for one process.
    await expect(selectRuntime(cfg, runtimeFlags({ "adjudicator-provider": adjudicator }))).resolves.toBeTruthy();

    // No adjudicator file at all: live still runs, on the executor's provider file, and warns.
    goLive(cfg, path.relative(cfg.root, executor));
    const sameFile = await selectRuntime(cfg, runtimeFlags({}));
    expect(sameFile.mode).toBe("live");
    expect(sameFile.banner.join("\n")).toMatch(/WARNING: no adjudicator provider config/);

    goLive(cfg, path.relative(cfg.root, executor), path.relative(cfg.root, adjudicator));
    const live = await selectRuntime(cfg, runtimeFlags({}));
    expect(live.mode).toBe("live");
    expect(live.zcodeVersion).toContain("4.0.0-test");
    expect(live.adapters.primary.name).toBe("zcode-executor");
    expect(live.adapters.secondary.name).toBe("zcode-adjudicator");
    expect(live.adapters.planner?.name).toBe("zcode-planner");
    expect(typeof live.serviceOptions.governorForRun).toBe("function");
    expect(live.serviceOptions.governor).toBeUndefined(); // per-run cap: no global daily cap configured
    expect(typeof live.serviceOptions.scheduler).toBe("function");
    expect(live.banner.join("\n")).toMatch(/ADAPTER: live — zcode .*4\.0\.0-test/);
    expect(live.banner.join("\n")).toMatch(/executor yolo on glm-5\.4, adjudicator plan on glm-5\.3, planner plan on glm-5\.4/);
    expect(live.banner.join("\n")).toMatch(/BUDGET: governor on — per-run cap 5000 PEC/);
    expect(live.banner.join("\n")).toMatch(/OFF-PEAK: deferral on/);
    expect(live.banner.join("\n")).not.toMatch(/WARNING/);
    // Each role's sessions are launched with only the tools that role's job needs.
    const argvOf = (adapter: unknown): string[] => (adapter as ZCodeAdapter).argv("x", { cwd: "/tmp", env: {} });
    const toolsAfter = (argv: string[]) => argv[argv.indexOf("--disallowed-tools") + 1]!.split(/\s+/);
    expect(toolsAfter(argvOf(live.adapters.primary))).toEqual(expect.arrayContaining(["Agent", "AskUserQuestion"]));
    expect(toolsAfter(argvOf(live.adapters.primary))).not.toContain("Bash");
    expect(toolsAfter(argvOf(live.adapters.secondary))).toEqual(expect.arrayContaining(["Agent", "WebFetch", "AskUserQuestion"]));
    expect(toolsAfter(argvOf(live.adapters.planner))).toEqual(ALL_SESSION_TOOLS.split(/\s+/));
    // And in the language the operator chose: the plan's China endpoint answers in Chinese as readily as English.
    const executorArgv = argvOf(live.adapters.primary);
    expect(executorArgv[executorArgv.indexOf("--locale") + 1]).toBe("en-US");
    expect(live.banner.join("\n")).toMatch(/TOOLS: executor keeps its tools minus .*; adjudicator minus .*; planner gets none \(the expansion needs none\)\./);

    // A global daily cap switches to one shared governor; offpeak_defer=false (or --no-defer) drops the scheduler.
    cfg.horizon.budget.global_daily_cap_pec = 20000;
    cfg.horizon.models.zcode_live.offpeak_defer = false;
    const shared = await selectRuntime(cfg, runtimeFlags({}));
    expect(shared.serviceOptions.governor).toBeInstanceOf(BudgetGovernor);
    expect(shared.serviceOptions.governorForRun).toBeUndefined();
    expect(shared.serviceOptions.scheduler).toBeUndefined();
    expect(shared.banner.join("\n")).toMatch(/global daily cap 20000 PEC/);
    expect(shared.banner.join("\n")).toMatch(/OFF-PEAK: deferral OFF/);
    expect(typeof (await selectRuntime(cfg, runtimeFlags({ defer: "true" }))).serviceOptions.scheduler).toBe("function");

    // Switching the config back is all it takes to return to zero spend.
    cfg.horizon.models.mode = "mock";
    expect((await selectRuntime(cfg, runtimeFlags({}))).mode).toBe("mock");
  });

  it("never says live on credentials that cannot authenticate, and proves the real ones with an authenticated probe", async () => {
    const { cfg } = await makeSandboxRoot();
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "zcode-live-auth-"));
    const seen = path.join(dir, "seen");
    // The stand-in CLI records the env it was handed and answers like a model.
    const bin = await writeFakeZcode(
      dir,
      [
        `env | grep -E '^(HOME|ZCODE_[A-Z_]+)=' | sort > "${seen}.$$.env"`,
        `printf '%s\\n' '{"type":"system","subtype":"init","model":"glm-5.3-flash"}' '{"type":"result","result":"OK","is_error":false,"usage":{"input_tokens":1200,"output_tokens":2}}'`,
      ].join("\n"),
    );
    cfg.horizon.models.zcode_live.bin = bin;
    const executor = path.join(dir, "executor.json");
    const rel = path.relative(cfg.root, executor);

    // A personal provider with an empty key: the CLI reads that key inline, so every episode would 401.
    await fsp.writeFile(executor, providerConfig("personal-plan", "glm-5.4", ""));
    goLive(cfg, rel);
    await expect(selectRuntime(cfg, runtimeFlags({}))).rejects.toThrow(/executor provider config selects "personal-plan" \(glm-5.4\) with an EMPTY access\.apiKey/);

    // No selection at all: the session would authenticate however the CLI's own default does.
    await fsp.writeFile(executor, "{}");
    await expect(selectRuntime(cfg, runtimeFlags({}))).rejects.toThrow(/defaultModelSelection is missing/);
    await fsp.writeFile(executor, "{not json");
    await expect(selectRuntime(cfg, runtimeFlags({}))).rejects.toThrow(/not readable JSON/);

    // A coding-plan account provider without the store its login lives in: an isolated session could never see it.
    await fsp.writeFile(executor, providerConfig(ACCOUNT_PROVIDER, "GLM-5.3-Flash"));
    await expect(selectRuntime(cfg, runtimeFlags({}))).rejects.toThrow(/set models\.zcode_live\.credentials_file/);
    cfg.horizon.models.zcode_live.credentials_file = "/nonexistent/credentials.json";
    await expect(selectRuntime(cfg, runtimeFlags({}))).rejects.toThrow(/credentials store not found/);
    const authDir = path.join(dir, "zcode-auth", ".zcode", "v2");
    await fsp.mkdir(authDir, { recursive: true });
    await fsp.writeFile(path.join(authDir, "credentials.json"), "{}");
    cfg.horizon.models.zcode_live.credentials_file = path.join(authDir, "credentials.json");
    await expect(selectRuntime(cfg, runtimeFlags({}))).rejects.toThrow(/set models\.zcode_live\.credential_secret_file/);
    await fsp.writeFile(path.join(authDir, "credential-secret"), "k".repeat(64));
    cfg.horizon.models.zcode_live.credential_secret_file = path.join(authDir, "credential-secret");

    // With the store in place, what is left is WHICH model runs. The banner and the prompts name it through
    // mea.*_model, so that has to agree with the role file.
    await expect(selectRuntime(cfg, runtimeFlags({}))).rejects.toThrow(/executor role file selects GLM-5\.3-Flash but mea\.primary_model says "glm-5\.4"/);
    cfg.horizon.mea.primary_model = "GLM-5.3-Flash";
    cfg.horizon.mea.secondary_model = "GLM-5.3-Flash";

    // Store and key in place: live, and the banner names the login it runs on.
    const live = await selectRuntime(cfg, runtimeFlags({}));
    expect(live.mode).toBe("live");
    expect(live.banner.join("\n")).toMatch(new RegExp(`AUTH: coding-plan login — ${ACCOUNT_PROVIDER}/GLM-5\\.3-Flash, store ${path.join(authDir, "credentials.json")}`));
    // No catalog pinned: an account provider resolves its model against whatever catalog the CLI bundled.
    expect(live.banner.join("\n")).toMatch(/WARNING: no catalog pinned/);

    // The failure seen live: the CLI's bundled catalog (revision 44) had no GLM-5.4, so a session asked for
    // GLM-5.4 silently ran GLM-5.3. A pinned catalog turns that into a refusal before anything spends.
    const catalog = path.join(dir, "zcode-builtin.json");
    await fsp.writeFile(catalog, catalogJson(44, ["GLM-5.3", "GLM-5.3-Flash"]));
    cfg.horizon.models.zcode_live.builtin_provider_config_file = catalog;
    cfg.horizon.mea.primary_model = "GLM-5.4";
    await fsp.writeFile(executor, providerConfig(ACCOUNT_PROVIDER, "GLM-5.4"));
    await expect(selectRuntime(cfg, runtimeFlags({}))).rejects.toThrow(
      /executor role file selects account:bigmodel-individual-coding-plan\/GLM-5\.4, but the pinned catalog \(revision 44\) lists only \[GLM-5\.3, GLM-5\.3-Flash\] for it\./,
    );
    expect(catalogReport(cfg, runtimeFlags({}))).toMatchObject({ ok: false });
    await fsp.writeFile(catalog, catalogJson(48, GLM48));
    cfg.horizon.mea.secondary_model = "GLM-5.3";
    const adjudicatorFile = path.join(dir, "adjudicator.json");
    await fsp.writeFile(adjudicatorFile, providerConfig(ACCOUNT_PROVIDER, "GLM-5.3"));
    goLive(cfg, rel, path.relative(cfg.root, adjudicatorFile));
    const pinned = await selectRuntime(cfg, runtimeFlags({}));
    expect(pinned.banner.join("\n")).toMatch(/CATALOG: revision 48 pinned/);
    expect(pinned.banner.join("\n")).not.toMatch(/WARNING: no catalog pinned/);
    // A headless session can only run the FIRST model listed for its provider (seen live: GLM-5.4 listed
    // first, a request for GLM-5.3 ran GLM-5.4). GLM-5.4 is first, so the executor uses the pinned file as
    // is; the adjudicator's GLM-5.3 is not, so that role gets a copy with it listed first.
    const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const adjudicatorCatalog = path.join(dir, "role-account_bigmodel-individual-coding-plan-GLM-5.3.json");
    expect(pinned.banner.join("\n")).toMatch(new RegExp(`CATALOG: the adjudicator runs GLM-5\\.3 through a copy with it listed first — ${escape(adjudicatorCatalog)}`));
    const membersOf = async (file: string): Promise<string[]> =>
      (JSON.parse(await fsp.readFile(file, "utf8")) as { config: { providerConfigRules: { providerRules: { config: { builtinModelIds: string[] } }[] } } }).config.providerConfigRules.providerRules[0]!.config.builtinModelIds;
    expect(await membersOf(catalog)).toEqual(GLM48); // the pinned file is left as fetched
    expect(await membersOf(adjudicatorCatalog)).toEqual(["GLM-5.3", "GLM-5.4", "GLM-5.3-Flash"]); // same members, GLM-5.3 first
    expect(catalogReport(cfg, runtimeFlags({}))).toMatchObject({ ok: true });
    // Each role's session is handed its own catalog through the CLI's own env.
    const roleProbes = await pinned.authProbe!();
    expect(roleProbes.map((p) => p.label)).toEqual(["executor", "adjudicator"]);
    expect((await latestSeenEnv(dir))["ZCODE_BUILTIN_PROVIDER_CONFIG_FILE"]).toBe(adjudicatorCatalog); // the last session was the adjudicator's
    expect(fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith("zcode-horizon-probe-"))).toEqual([]);
    // A pinned file that is not a catalog is refused as such.
    await fsp.writeFile(catalog, "{not json");
    await expect(selectRuntime(cfg, runtimeFlags({}))).rejects.toThrow(/built-in provider catalog not found or not readable JSON/);
    // The off-peak provider is in the catalog and still unusable: refused by name, because the real CLI does not
    // error on it — it runs the ordinary plan's first model on ordinary quota.
    await fsp.writeFile(catalog, catalogJson(48, GLM48));
    await fsp.writeFile(executor, providerConfig("account:bigmodel-offpeak-idle-plan", "GLM-5.3-Flash"));
    await expect(selectRuntime(cfg, runtimeFlags({}))).rejects.toThrow(/a headless session cannot run that provider/);
    // Back to the unpinned setup for the rest of this test.
    cfg.horizon.models.zcode_live.builtin_provider_config_file = "";
    goLive(cfg, rel);
    cfg.horizon.mea.primary_model = "GLM-5.3-Flash";
    cfg.horizon.mea.secondary_model = "GLM-5.3-Flash";
    await fsp.writeFile(executor, providerConfig(ACCOUNT_PROVIDER, "GLM-5.3-Flash"));

    // The probe is a plan-mode session with the executor's exact env: the store reaches it, nothing else is shared.
    const probes = await live.authProbe!();
    expect(probes).toHaveLength(1);
    expect(probes[0]!.label).toBe("executor");
    expect(probes[0]!.result.status).toBe("done");
    expect(probes[0]!.result.metadata["usage"]).toMatchObject({ input_tokens: 1200, output_tokens: 2 });
    const probeEnv = await latestSeenEnv(dir);
    expect(probeEnv["ZCODE_PERSONAL_PROVIDER_CONFIG_FILE"]).toBe(executor);
    expect(probeEnv["ZCODE_CREDENTIALS_FILE"]).toBe(path.join(authDir, "credentials.json"));
    expect(probeEnv["ZCODE_CREDENTIAL_SECRET_FILE"]).toBe(path.join(authDir, "credential-secret"));
    expect(probeEnv["HOME"]).toBe(probeEnv["ZCODE_DATA_BASE_DIR"]);
    expect(fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith("zcode-horizon-probe-"))).toEqual([]); // the probe's scratch workspace is removed

    // A second provider file is probed too, and one that cannot authenticate fails the whole preflight.
    const adjudicator = path.join(dir, "adjudicator.json");
    await fsp.writeFile(adjudicator, providerConfig(ACCOUNT_PROVIDER, "GLM-5.3"));
    goLive(cfg, rel, path.relative(cfg.root, adjudicator));
    await expect(selectRuntime(cfg, runtimeFlags({}))).rejects.toThrow(/adjudicator role file selects GLM-5\.3 but mea\.secondary_model says "GLM-5\.3-Flash"/);
    cfg.horizon.mea.secondary_model = "GLM-5.3";
    expect(await (await selectRuntime(cfg, runtimeFlags({}))).authProbe!()).toHaveLength(2);
    await fsp.writeFile(adjudicator, providerConfig("personal-plan", "glm-5.3", ""));
    await expect(selectRuntime(cfg, runtimeFlags({}))).rejects.toThrow(/adjudicator provider config selects "personal-plan" \(glm-5\.3\) with an EMPTY access\.apiKey/);

    // An inline key is the other supported route, and the banner says which one is in use.
    await fsp.writeFile(executor, providerConfig("personal-plan", "glm-5.4", "sk-test-not-a-real-key"));
    goLive(cfg, rel);
    cfg.horizon.mea.primary_model = "glm-5.4";
    cfg.horizon.models.zcode_live.credentials_file = "";
    cfg.horizon.models.zcode_live.credential_secret_file = "";
    const inline = (await selectRuntime(cfg, runtimeFlags({}))).banner.join("\n");
    expect(inline).toMatch(/AUTH: API key in the provider config — personal-plan\/glm-5\.4\./);
    // A personal provider lists its own models, so no catalog is needed and none is asked for.
    expect(inline).toMatch(/CATALOG: not needed/);
    expect(inline).not.toMatch(/WARNING: no catalog pinned/);
  }, 30000);

  it("`horizon catalog`: reports what is pinned, and --refresh fetches the current catalog through one real session", async () => {
    const { cfg, root } = await makeSandboxRoot();
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "zcode-catalog-"));
    // The stand-in CLI does what the real one does when it starts from an older bundled catalog: it fetches the
    // current revision into its own data dir (<data>/.zcode/v2/runtime/provider/…) and then answers.
    const bin = await writeFakeZcode(
      dir,
      [
        `P="$ZCODE_DATA_BASE_DIR/.zcode/v2/runtime/provider/linux-x86_64/0.0.0-dev/endpoint-test"; mkdir -p "$P"`,
        `printf '%s' '${catalogJson(48, GLM48)}' > "$P/zcode-builtin.json"`,
        `printf '%s\\n' '{"type":"session.updated","payload":{"providerId":"${ACCOUNT_PROVIDER}","modelId":"GLM-5.4"}}' '{"type":"result","response":"OK","usage":{"inputTokens":10,"outputTokens":1}}'`,
      ].join("\n"),
    );
    const executor = path.join(dir, "executor.json");
    await fsp.writeFile(executor, providerConfig(ACCOUNT_PROVIDER, "GLM-5.4"));
    const authDir = path.join(dir, "zcode-auth");
    await fsp.mkdir(authDir, { recursive: true });
    await fsp.writeFile(path.join(authDir, "credentials.json"), "{}");
    await fsp.writeFile(path.join(authDir, "credential-secret"), "k".repeat(64));
    Object.assign(cfg.horizon.models.zcode_live, {
      bin,
      provider_config_file: path.relative(root, executor),
      adjudicator_provider_config_file: "",
      credentials_file: path.join(authDir, "credentials.json"),
      credential_secret_file: path.join(authDir, "credential-secret"),
      builtin_provider_config_file: "",
    });
    cfg.horizon.mea.primary_model = "GLM-5.4";
    cfg.horizon.models.mode = "zcode-live";

    // Nothing pinned: the report says so and is not ok.
    const unpinned = catalogReport(cfg, runtimeFlags({}));
    expect(unpinned.ok).toBe(false);
    expect(unpinned.lines.join("\n")).toMatch(/CATALOG: none pinned/);

    // A stale pin (the bundled revision 44) is refused, naming what would have run instead.
    const catalog = path.join(dir, "zcode-builtin.json");
    await fsp.writeFile(catalog, catalogJson(44, ["GLM-5.3", "GLM-5.3-Flash"]));
    cfg.horizon.models.zcode_live.builtin_provider_config_file = catalog;
    const stale = catalogReport(cfg, runtimeFlags({}));
    expect(stale.ok).toBe(false);
    expect(stale.lines.join("\n")).toMatch(/executor: .*lists only \[GLM-5\.3, GLM-5\.3-Flash\] for it\./);

    // --refresh: one session in the persistent seed dir fetches the catalog; the newest file is pinned.
    const refreshed = await refreshCatalog(cfg, runtimeFlags({}));
    expect(refreshed).toMatchObject({ path: catalog, from: 44, to: 48 });
    expect(refreshed.call.status).toBe("done");
    expect(fs.existsSync(path.join(root, CATALOG_SEED_DIR))).toBe(true); // the download outlived the session
    expect(fs.readFileSync(catalog, "utf8")).toBe(catalogJson(48, GLM48));
    const fresh = catalogReport(cfg, runtimeFlags({}));
    expect(fresh.ok).toBe(true);
    expect(fresh.lines.join("\n")).toMatch(/CATALOG: revision 48/);
    expect(fresh.lines.join("\n")).toMatch(/executor: account:bigmodel-individual-coding-plan\/GLM-5\.4 — resolves to that model \(listed first\)/);
    expect((await selectRuntime(cfg, runtimeFlags({}))).banner.join("\n")).toMatch(/CATALOG: revision 48 pinned/);
    // A role on a model that is not first is reported as resolving through a per-role copy.
    await fsp.writeFile(path.join(dir, "adjudicator.json"), providerConfig(ACCOUNT_PROVIDER, "GLM-5.3-Flash"));
    cfg.horizon.models.zcode_live.adjudicator_provider_config_file = path.join(dir, "adjudicator.json");
    cfg.horizon.mea.secondary_model = "GLM-5.3-Flash";
    const withFlash = catalogReport(cfg, runtimeFlags({}));
    expect(withFlash.ok).toBe(true);
    expect(withFlash.lines.join("\n")).toMatch(/adjudicator: account:bigmodel-individual-coding-plan\/GLM-5\.3-Flash — resolves to that model \(through a copy with it listed first: .*role-account_bigmodel-individual-coding-plan-GLM-5\.3-Flash\.json\)/);
  }, 30000);

  it("the premium lane overlays planner and auditor; the executor stays on ZCode, and the banner names it", async () => {
    const { cfg } = await makeSandboxRoot();
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "zcode-live-"));
    const bin = await writeFakeZcode(dir, `echo "zcode 4.0.0-test"`);
    const executor = path.join(dir, "executor.json");
    await fsp.writeFile(executor, providerConfig("personal-plan", "glm-5.4", "sk-test-not-a-real-key"));
    goLive(cfg, path.relative(cfg.root, executor));
    cfg.horizon.models.zcode_live.bin = bin;
    cfg.horizon.models.premium.enabled = true;
    cfg.horizon.models.premium.model = "big-model";
    const live = await selectRuntime(cfg, runtimeFlags({}));
    expect(live.adapters.planner?.name).toBe("premium:big-model");
    expect(live.adapters.auditor?.name).toBe("premium:big-model");
    expect(live.adapters.primary.name).toBe("zcode-executor");
    expect(live.adapters.secondary.name).toBe("zcode-adjudicator");
    expect(live.banner.join("\n")).toMatch(/planner premium/);
    expect(live.banner.join("\n")).toMatch(/PREMIUM: planner\+auditor on big-model via https:\/\/api\.openai\.com\/v1 — spends on that provider/);

    // Auditor only: the planner falls back to the GLM lane in plan mode.
    cfg.horizon.models.premium.roles.planner = false;
    const auditorOnly = await selectRuntime(cfg, runtimeFlags({}));
    expect(auditorOnly.adapters.planner?.name).toBe("zcode-planner");
    expect(auditorOnly.adapters.auditor?.name).toBe("premium:big-model");
    expect(auditorOnly.banner.join("\n")).toMatch(/PREMIUM: auditor on big-model/);

    // An empty model disables the lane loudly instead of silently.
    cfg.horizon.models.premium.model = "";
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const disabled = await selectRuntime(cfg, runtimeFlags({}));
    // The overlay leaves the role unset, so the loop falls back to the GLM adjudicator.
    expect(disabled.adapters.auditor).toBeUndefined();
    expect(errSpy).toHaveBeenCalledWith(expect.stringMatching(/premium lane disabled: premium lane enabled but models\.premium\.model is empty/));
    errSpy.mockRestore();
  });
});
