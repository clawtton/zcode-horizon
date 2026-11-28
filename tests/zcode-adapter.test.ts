// Offline tests for the ZCode adapter pieces that don't need the live CLI
// (gate 8, `models.mode="zcode-live"`, is manual and spends budget): stream-json parsing, exit
// classification, and failure routing (goal §8).

import { describe, expect, it } from "vitest";
import { parseStreamJson, ZCodeAdapter } from "../src/models/zcode.ts";
import { classifyProviderFailure, routingFor, redactSecrets } from "../src/models/failure-classify.ts";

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
    expect(parsed.usage).toEqual({ input_tokens: 9000, output_tokens: 1200, cached_tokens: 3000, model: undefined });
    expect(parsed.usageSource).toBe("usage");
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
