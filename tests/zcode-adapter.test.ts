// Offline tests for the ZCode adapter pieces that don't need the live CLI
// (gate 8, `models.mode="zcode-live"`, is manual and spends budget): stream-json parsing, exit
// classification, and failure routing (goal §8).

import { describe, expect, it } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ALL_SESSION_TOOLS,
  NESTED_CALL_TOOLS,
  parseStreamJson,
  roleDisallowedTools,
  ZCodeAdapter,
} from "../src/models/zcode.ts";
import { classifyProviderFailure, quotaResetAt, redactSecrets, routingFor } from "../src/models/failure-classify.ts";

const VALID_STREAM = [
  '{"type":"system","subtype":"init","cwd":"/w","model":"glm-5.4"}',
  '{"type":"assistant","message":{"content":[{"type":"text","text":"working"}]}}',
  '{"type":"result","result":"Status: complete\\nIntegrity: clean\\nContract audit: aligned\\n\\nAudit facts: ok","is_error":false,"usage":{"input_tokens":12000,"output_tokens":3400,"cache_read_input_tokens":800}}',
].join("\n");

describe("zcode adapter: stream-json parsing (goal §8)", () => {
  it("extracts the terminal result record and usage", () => {
    const parsed = parseStreamJson(VALID_STREAM);
    expect(parsed.result).toContain("Status: complete");
    expect(parsed.isError).toBe(false);
    expect(parsed.usage).toMatchObject({ input_tokens: 12000, output_tokens: 3400, cached_tokens: 800, model: "glm-5.4" });
  });

  it("no terminal result record ⇒ null (exit 0 alone is not success)", () => {
    expect(parseStreamJson('{"type":"system","subtype":"init"}').result).toBeNull();
  });

  it("flags is_error result records", () => {
    const parsed = parseStreamJson('{"type":"result","result":"failed","is_error":true}');
    expect(parsed.isError).toBe(true);
  });

  it("adapter name and env isolation fields are wired", () => {
    const adapter = new ZCodeAdapter({
      providerConfigFile: "/tmp/provider.json",
      credentialSecretFile: "/tmp/secret",
      dataBaseRoot: "/tmp/zcode-data",
    });
    expect(adapter.name).toBe("zcode");
  });
});

describe("which tools each role may call (found live, 2026-11-29)", () => {
  const words = (list: string) => list.split(/\s+/).filter(Boolean);

  it("defaults: planner none; adjudicator also loses nested calls and the web; executor also loses nested calls", () => {
    // With tools, the planner explored for minutes and spawned an Explore subagent; tool-less it answers once.
    expect(words(roleDisallowedTools("planner", null, null))).toEqual(words(ALL_SESSION_TOOLS));
    // Nested agents spend outside the episode's accounting and outside the harness's claims and guards.
    expect(words(roleDisallowedTools("executor", null, null))).toEqual(expect.arrayContaining([...words("AskUserQuestion"), ...words(NESTED_CALL_TOOLS)]));
    expect(roleDisallowedTools("executor", null, null)).not.toMatch(/\b(Bash|Edit|Write|Read|WebFetch)\b/); // its tools are the point
    expect(words(roleDisallowedTools("adjudicator", null, null))).toEqual(
      expect.arrayContaining([...words("AskUserQuestion"), ...words(NESTED_CALL_TOOLS), "WebFetch", "WebSearch"]),
    );
    expect(roleDisallowedTools("adjudicator", null, null)).not.toMatch(/\b(Bash|Grep|Glob|Read)\b/); // it verifies the workspace
  });

  it("a role's own setting wins: a list replaces the default, an empty string removes the extra restrictions", () => {
    expect(roleDisallowedTools("executor", "", null)).toBe("");
    expect(roleDisallowedTools("planner", "AskUserQuestion", null)).toBe("AskUserQuestion");
  });

  it("a custom base list is kept for every role", () => {
    expect(words(roleDisallowedTools("executor", null, "Bash"))).toEqual(["Bash", ...words(NESTED_CALL_TOOLS)]);
    expect(roleDisallowedTools("planner", null, "Bash")).toBe(ALL_SESSION_TOOLS);
  });
});

describe("failure classification (goal §8; port of provider_errors.py)", () => {
  it("healthy episodes classify to null — tool-output tracebacks stay task evidence", () => {
    expect(classifyProviderFailure({ status: "done", actions_log: 'traceback in tool output: {"type":"result","result":"pytest failed"}' })).toBeNull();
  });

  it("quota ⇒ governor EXHAUSTED routing, never a probe failure", () => {
    const failure = classifyProviderFailure({ status: "error", error: "insufficient_quota: credit balance exhausted", actions_log: "" })!;
    expect(failure.kind).toBe("quota");
    expect(routingFor(failure)).toBe("exhausted");
  });

  it("authentication escalates; model_unavailable switches model", () => {
    expect(routingFor(classifyProviderFailure({ status: "error", error: "401 unauthorized: invalid api_key", actions_log: "" })!)).toBe("escalate");
    expect(routingFor(classifyProviderFailure({ status: "error", error: "model glm-5.4 is not available for this account", actions_log: "" })!)).toBe("switch_model");
  });

  it("cancellation exits 130/143/129 are cancellations, never success", () => {
    for (const code of [130, 143, 129]) {
      const failure = classifyProviderFailure({ status: "error", exit_code: code, actions_log: "" })!;
      expect(failure.abort_reason).toBe("cancelled");
    }
    // non-cancellation nonzero exit is a provider error
    expect(classifyProviderFailure({ status: "error", exit_code: 1, actions_log: "boom" })!.kind).toBe("provider_error");
  });

  it("timeouts classify separately so the manager can recover", () => {
    const failure = classifyProviderFailure({ status: "timeout", actions_log: "Episode timed out after 1800s" })!;
    expect(failure.kind).toBe("timeout");
    expect(routingFor(failure)).toBe("fail_round");
  });

  it("the plan's 5-hour ceiling is quota, not a rate limit, and names when it returns (found live, 2026-11-29)", () => {
    // What the BigModel coding plan answered, verbatim: HTTP 429, code 1308. The old
    // rules saw "429" and retried the probe; it must park the run until the reset instead.
    const live = "providerMessage: '[1308][已达到 5 小时的使用上限。您的限额将在 2026-11-29 18:22:56 重置。][20261129155706e9bfde2c670248bc]',\n  responseStatus: 429,";
    const failure = classifyProviderFailure({ status: "error", error: live, actions_log: "" })!;
    expect(failure.kind).toBe("quota");
    expect(routingFor(failure)).toBe("exhausted");
    // Beijing wall-clock time in the message, as an instant.
    expect(failure.reset_at).toBe("2026-11-29T10:22:56.000Z");
    // The status line quotes the provider's sentence, not the middle of a JavaScript dump.
    expect(failure.message).toBe("[1308][已达到 5 小时的使用上限。您的限额将在 2026-11-29 18:22:56 重置。]");
    // A true rate limit still retries, and carries no reset.
    const burst = classifyProviderFailure({ status: "error", error: "429 too many requests", actions_log: "" })!;
    expect(burst.kind).toBe("rate_limit");
    expect(routingFor(burst)).toBe("retry_probe");
    expect(burst.reset_at).toBeUndefined();
    expect(quotaResetAt("Your quota resets at 2026-12-01T08:00:00Z")).toBe("2026-12-01T08:00:00.000Z");
    expect(quotaResetAt("insufficient credits")).toBeNull();
  });

  it("secrets are redacted from failure evidence", () => {
    expect(redactSecrets("api_key=AKIAEXAMPLE auth_token=xyz")).toContain("***REDACTED***");
    expect(redactSecrets("api_key=AKIAEXAMPLE")).not.toContain("AKIAEXAMPLE");
  });
});

describe("stream-json: ZCode CLI record convention (zai-org/ZCode prompt-command.ts)", () => {
  const ZCODE_STREAM = [
    '{"eventId":"e1","type":"model.streaming","text":"deliberating"}',
    '{"type":"result","sessionId":"s-1","traceId":"t-1","turnId":"turn-1","response":"Status: complete\\nDeliverable: parser refactored","eventCount":1,' +
      '"usage":{"inputTokens":9000,"outputTokens":1200,"cacheReadInputTokens":3000},"projection":{"status":"idle","turnCount":2,"totalTokenCount":10200,"contextUsed":5000,"contextWindow":200000}}',
  ].join("\n");

  it("takes the text from `response` and the usage from camelCase keys", () => {
    const parsed = parseStreamJson(ZCODE_STREAM);
    expect(parsed.result).toContain("Status: complete");
    expect(parsed.isError).toBe(false);
    // The CLI's inputTokens INCLUDE its cache reads, so the cached 3,000 come out of the 9,000.
    expect(parsed.usage).toEqual({ input_tokens: 6000, output_tokens: 1200, cached_tokens: 3000, model: undefined });
    expect(parsed.usageSource).toBe("usage");
  });

  it("Anthropic-style input_tokens already exclude cache reads, so they are left alone", () => {
    const parsed = parseStreamJson('{"type":"result","response":"x","usage":{"input_tokens":12000,"output_tokens":3400,"cache_read_input_tokens":800}}');
    expect(parsed.usage).toEqual({ input_tokens: 12000, output_tokens: 3400, cached_tokens: 800, model: undefined });
  });

  it("falls back to projection.totalTokenCount when no usage block is present, and flags the source", () => {
    const parsed = parseStreamJson(
      '{"type":"result","sessionId":"s-2","response":"done","eventCount":0,"projection":{"status":"idle","turnCount":1,"totalTokenCount":4500}}',
    );
    expect(parsed.result).toBe("done");
    expect(parsed.usage).toEqual({ input_tokens: 4500, output_tokens: 0, cached_tokens: 0, model: undefined });
    expect(parsed.usageSource).toBe("projection.totalTokenCount");
  });

  it("treats a failed projection or an error object as an error result", () => {
    expect(parseStreamJson('{"type":"result","response":"boom","projection":{"status":"failed","turnCount":1,"totalTokenCount":10}}').isError).toBe(true);
    expect(parseStreamJson('{"type":"result","response":"x","error":"quota exceeded"}').isError).toBe(true);
    expect(parseStreamJson('{"type":"result","response":"x","projection":{"status":"idle","turnCount":1}}').isError).toBe(false);
    expect(parseStreamJson('{"type":"result","response":"x","projection":{"status":"idle","turnCount":1}}').usageSource).toBe("none");
  });

  it("reads the model from the result record when the stream carries it", () => {
    const parsed = parseStreamJson('{"type":"result","model":"glm-5.4","response":"x","usage":{"inputTokens":10,"outputTokens":5}}');
    expect(parsed.usage?.model).toBe("glm-5.4");
  });
});

describe("the stream names the model that ran; a substitution is never a success (found live, 2026-11-29)", () => {
  /** A stand-in CLI whose stream reports `ran` on session.updated. */
  async function fakeZcode(dir: string, ran: string, recordEnv: string): Promise<string> {
    const file = path.join(dir, "fake-zcode.sh");
    const lines = [
      `env | grep -E '^ZCODE_[A-Z_]+=' | sort > "${recordEnv}"`,
      `printf '%s\\n' '{"type":"session.updated","payload":{"messageCount":5,"providerId":"account:bigmodel-individual-coding-plan","modelId":"${ran}","toolCount":25,"iteration":0}}'`,
      `printf '%s\\n' '{"type":"turn.completed","payload":{"response":"OK","usage":{"source":"provider","modelRequestCount":1,"inputTokens":13399,"outputTokens":234,"totalTokens":13633,"cacheReadTokens":2688}}}'`,
      `printf '%s\\n' '{"type":"result","sessionId":"s","response":"OK","usage":{"inputTokens":13399,"outputTokens":234,"totalTokens":13633},"eventCount":3}'`,
    ];
    await fsp.writeFile(file, `#!/usr/bin/env bash\n${lines.join("\n")}\n`, { mode: 0o755 });
    return file;
  }

  async function roleFile(dir: string, modelId: string): Promise<string> {
    const file = path.join(dir, `role-${modelId}.json`);
    await fsp.writeFile(
      file,
      JSON.stringify({ schemaVersion: 1, config: { defaultModelSelection: { providerId: "account:bigmodel-individual-coding-plan", modelId } } }),
    );
    return file;
  }

  /** A stand-in CLI made of raw shell lines. */
  async function fakeZcodeLines(dir: string, lines: string[]): Promise<string> {
    const file = path.join(dir, `fake-zcode-${Math.random().toString(36).slice(2, 8)}.sh`);
    await fsp.writeFile(file, `#!/usr/bin/env bash\n${lines.join("\n")}\n`, { mode: 0o755 });
    return file;
  }

  it.skipIf(process.platform === "win32")("a session asked for GLM-5.4 that ran GLM-5.3 is an error naming both, with the spend kept", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "zcode-fallback-"));
    const bin = await fakeZcode(dir, "GLM-5.3", path.join(dir, "env"));
    const adapter = new ZCodeAdapter({
      bin,
      mode: "plan",
      providerConfigFile: await roleFile(dir, "GLM-5.4"),
      dataBaseRoot: path.join(dir, "sessions"),
      baseEnv: { PATH: process.env["PATH"]! },
    });
    const result = await adapter.runEpisode("probe", { cwd: dir, env: {} }, { max_duration_seconds: 20 });
    expect(result.status).toBe("error");
    expect(result.error).toMatch(/model fallback: the session was asked for GLM-5\.4 but ran on GLM-5\.3/);
    // `model` is what ran, so the ledger prices the real spend; the usage is not thrown away with the answer.
    expect(result.metadata["model"]).toBe("GLM-5.3");
    expect(result.metadata["requested_model"]).toBe("GLM-5.4");
    expect(result.metadata["model_fallback"]).toBe(true);
    expect(result.metadata["usage"]).toMatchObject({ input_tokens: 10711, cached_tokens: 2688, output_tokens: 234 });
  }, 30000);

  it.skipIf(process.platform === "win32")("the same model in another case is the same model: done, named as the stream spells it", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "zcode-match-"));
    const bin = await fakeZcode(dir, "GLM-5.4", path.join(dir, "env"));
    const adapter = new ZCodeAdapter({
      bin,
      mode: "plan",
      providerConfigFile: await roleFile(dir, "glm-5.4"),
      dataBaseRoot: path.join(dir, "sessions"),
      baseEnv: { PATH: process.env["PATH"]! },
    });
    const result = await adapter.runEpisode("probe", { cwd: dir, env: {} }, { max_duration_seconds: 20 });
    expect(result.status).toBe("done");
    expect(result.metadata["model"]).toBe("GLM-5.4");
    expect(result.metadata["model_fallback"]).toBe(false);
    expect(result.metadata["usage_source"]).toBe("turn.completed");
    expect(fs.readFileSync(path.join(dir, "env"), "utf8")).not.toContain("ZCODE_BUILTIN_PROVIDER_CONFIG_FILE");
  }, 30000);

  it.skipIf(process.platform === "win32")("a pinned catalog reaches the session through the CLI's own env", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "zcode-catalog-"));
    const bin = await fakeZcode(dir, "GLM-5.4", path.join(dir, "env"));
    const adapter = new ZCodeAdapter({
      bin,
      mode: "plan",
      providerConfigFile: await roleFile(dir, "GLM-5.4"),
      builtinProviderConfigFile: "/srv/zcode-builtin.json",
      dataBaseRoot: path.join(dir, "sessions"),
      baseEnv: { PATH: process.env["PATH"]! },
    });
    expect((await adapter.runEpisode("probe", { cwd: dir, env: {} }, { max_duration_seconds: 20 })).status).toBe("done");
    expect(fs.readFileSync(path.join(dir, "env"), "utf8")).toContain("ZCODE_BUILTIN_PROVIDER_CONFIG_FILE=/srv/zcode-builtin.json\n");
  }, 30000);

  it.skipIf(process.platform === "win32")("a session that ends with an empty final answer is not a success — the spend stays on record", async () => {
    // A live auditor spent 16,000 output tokens and returned nothing; that read as a verdict-less audit.
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "zcode-empty-"));
    const bin = await fakeZcodeLines(dir, [
      `printf '%s\\n' '{"type":"session.updated","payload":{"providerId":"account:bigmodel-individual-coding-plan","modelId":"GLM-5.3","messageCount":5}}'`,
      `printf '%s\\n' '{"type":"turn.completed","payload":{"usage":{"inputTokens":9000,"outputTokens":16000,"cacheReadTokens":1000}}}'`,
      `printf '%s\\n' '{"type":"result","response":"","usage":{"inputTokens":9000,"outputTokens":16000}}'`,
    ]);
    const result = await new ZCodeAdapter({ bin, mode: "plan", dataBaseRoot: path.join(dir, "sessions"), baseEnv: { PATH: process.env["PATH"]! } }).runEpisode(
      "audit",
      { cwd: dir, env: {} },
      { max_duration_seconds: 20 },
    );
    expect(result.status).toBe("error");
    expect(result.error).toMatch(/ended without a final answer \(16000 output tokens, nothing in its final message\)/);
    expect(result.metadata["usage"]).toMatchObject({ input_tokens: 8000, cached_tokens: 1000, output_tokens: 16000 });
    expect(result.metadata["model"]).toBe("GLM-5.3");
  }, 30000);

  it.skipIf(process.platform === "win32")("no session has git write the workspace behind its back", async () => {
    // `git status` refreshes .git/index unless git is told not to take optional locks; the
    // read-only guard then reports the audit as a mutation (seen live).
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "zcode-gitlocks-"));
    const seen = path.join(dir, "seen");
    const bin = await fakeZcodeLines(dir, [
      `env | grep '^GIT_OPTIONAL_LOCKS=' > "${seen}"; printf '%s\\n' '{"type":"result","response":"OK","usage":{"inputTokens":5,"outputTokens":1}}'`,
    ]);
    const run = (mode: "plan" | "yolo") =>
      new ZCodeAdapter({ bin, mode, dataBaseRoot: path.join(dir, "sessions"), baseEnv: { PATH: process.env["PATH"]! } }).runEpisode("x", { cwd: dir, env: {} }, { max_duration_seconds: 20 });
    await run("plan");
    expect(fs.readFileSync(seen, "utf8")).toBe("GIT_OPTIONAL_LOCKS=0\n");
    fs.rmSync(seen);
    await run("yolo");
    expect(fs.readFileSync(seen, "utf8")).toBe("GIT_OPTIONAL_LOCKS=0\n"); // an executor's git never writes behind a contract's back either
  }, 30000);

  it("the stream's model is read from session.updated; a stream that never names one reports null", () => {
    expect(parseStreamJson('{"type":"result","response":"x"}').model).toBeNull();
    expect(parseStreamJson('{"type":"result","response":"x"}').providerId).toBeNull();
  });
});
