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
import { ZCodeAdapter, DEFAULT_DISALLOWED_TOOLS } from "../src/models/zcode.ts";
import { RunService } from "../src/api/runs.ts";
import { BudgetGovernor } from "../src/budget/governor.ts";
import { OffpeakScheduler } from "../src/budget/offpeak-scheduler.ts";
import { classifyProviderFailure, routingFor } from "../src/models/failure-classify.ts";
import { minimalEnv, resolveLiveConfig, resolveZcodeBin, runtimeFlags, selectRuntime } from "../src/orchestrator/live.ts";
import type { AgentAdapter } from "../src/models/adapter.ts";
import { loadConfig, type Config } from "../src/config.ts";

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
    // 1 planner (intake expansion) + 3 executor + 3 auditor calls — the expansion is
    // a live run's first model call and is accounted like any other (goal §6.1).
    expect(events.filter((e) => e.type === "MODEL_CALL")).toHaveLength(7);
    const ledger = events.filter((e) => e.type === "BUDGET_LEDGER");
    expect(ledger).toHaveLength(7);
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
    expect(persisted).toHaveLength(7);

    // Evidence names the adapter that actually ran — never a hard-coded runner.
    const evidence = readJson(path.join(runDir, "state/evidence/p-1/evidence.json")) as { runner: string };
    expect(evidence.runner).toMatch(/^mock/);

    // The ledger is restored into a shared governor on the next start.
    const shared = new BudgetGovernor(cfg.horizon, cfg.rateCalendar, { capPec: 10_000 });
    new RunService(cfg, mockAdapters(), { runsRoot: path.join(cfg.root, "runs"), governor: shared }); // eslint-disable-line @typescript-eslint/no-unused-expressions
    expect(shared.ledger.all().length).toBe(7);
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
    expect(calls).toHaveLength(7);
    expect(calls.filter((e) => e.payload["lane"] === "premium")).toHaveLength(3);
    expect(ledger).toHaveLength(4); // planner + 3 executors; the 3 premium audits stay out of the PEC ledger
    expect(ledger.every((e) => e.payload["role"] !== "auditor")).toBe(true);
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
    expect(after.filter((e) => e.type === "DISPATCH")).toHaveLength(3);
    expect(after.filter((e) => e.type === "ADJUDICATED")).toHaveLength(3);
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

    // Store and key in place: live, and the banner names the login it runs on.
    const live = await selectRuntime(cfg, runtimeFlags({}));
    expect(live.mode).toBe("live");
    expect(live.banner.join("\n")).toMatch(new RegExp(`AUTH: coding-plan login — ${ACCOUNT_PROVIDER}/GLM-5\\.3-Flash, store ${path.join(authDir, "credentials.json")}`));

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
    expect(await (await selectRuntime(cfg, runtimeFlags({}))).authProbe!()).toHaveLength(2);
    await fsp.writeFile(adjudicator, providerConfig("personal-plan", "glm-5.3", ""));
    await expect(selectRuntime(cfg, runtimeFlags({}))).rejects.toThrow(/adjudicator provider config selects "personal-plan" \(glm-5\.3\) with an EMPTY access\.apiKey/);

    // An inline key is the other supported route, and the banner says which one is in use.
    await fsp.writeFile(executor, providerConfig("personal-plan", "glm-5.4", "sk-test-not-a-real-key"));
    goLive(cfg, rel);
    cfg.horizon.models.zcode_live.credentials_file = "";
    cfg.horizon.models.zcode_live.credential_secret_file = "";
    expect((await selectRuntime(cfg, runtimeFlags({}))).banner.join("\n")).toMatch(/AUTH: API key in the provider config — personal-plan\/glm-5\.4\./);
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
