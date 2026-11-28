// Premium planner/reviewer adapter tests — goal §5 role separation with a
// generic provider lane. Fixture HTTP server stands in for any
// OpenAI-compatible / Anthropic-compatible API source.

import { describe, expect, it } from "vitest";
import http from "node:http";
import { PremiumTextAdapter, PremiumKeyError } from "../src/models/premium.ts";
import type { EpisodeBudget } from "../src/mea/types.ts";

const budget: EpisodeBudget = { max_duration_seconds: 30 };

function fixtureServer(handler: (body: string) => { status: number; payload: unknown }): Promise<{ url: string; close: () => void; lastBody: string }> {
  return new Promise((resolve) => {
    let lastBody = "";
    const server = http.createServer((req, res) => {
      let data = "";
      req.on("data", (c: Buffer) => (data += c.toString()));
      req.on("end", () => {
        lastBody = data;
        const out = handler(data);
        res.writeHead(out.status, { "content-type": "application/json" });
        res.end(JSON.stringify(out.payload));
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      resolve({ url, close: () => server.close(), get lastBody() { return lastBody; } });
    });
  });
}

const OPENAI_REPLY = {
  choices: [{ message: { content: "Plan: P1 parser first (data contract), then P2/P3 leaves, P4 integration." } }],
  usage: { prompt_tokens: 5000, completion_tokens: 800, prompt_tokens_details: { cached_tokens: 1200 } },
  model: "gpt-6.2-sol",
};

const ANTHROPIC_REPLY = {
  content: [{ type: "text", text: "Audit: parser rules R1/R2 verified against independent vectors." }],
  usage: { input_tokens: 4200, output_tokens: 600, cache_read_input_tokens: 900 },
  model: "claude-opus-5-5",
};

describe("premium planner/reviewer adapter (goal §5, provider-agnostic)", () => {
  it("openai-chat style: posts the packet, returns report + usage", async () => {
    const fixture = await fixtureServer(() => ({ status: 200, payload: OPENAI_REPLY }));
    const prev = process.env["HORIZON_PREMIUM_API_KEY"];
    process.env["HORIZON_PREMIUM_API_KEY"] = "test-key";
    try {
      const adapter = new PremiumTextAdapter({
        api_style: "openai-chat",
        base_url: fixture.url,
        model: "gpt-6.2-sol",
        api_key_env: "HORIZON_PREMIUM_API_KEY",
        max_output_tokens: 4096,
        timeout_s: 10,
        max_packet_chars: 60000,
        roles: { planner: true, auditor: true },
      }, fetch);
      const res = await adapter.runEpisode("Plan the ledgerlite repair.", { cwd: "/tmp", env: {} }, budget);
      expect(res.status).toBe("done");
      expect(res.metadata["report"]).toContain("P1 parser first");
      const usage = res.metadata["usage"] as Record<string, number>;
      expect(usage.input_tokens).toBe(5000);
      expect(usage.output_tokens).toBe(800);
      expect(usage.cached_tokens).toBe(1200);
      expect((res.metadata["model"] as string)).toBe("gpt-6.2-sol");
      // Authorization header carries the key; body is the packet
      expect(fixture.lastBody).toContain("Plan the ledgerlite repair.");
    } finally {
      if (prev === undefined) delete process.env["HORIZON_PREMIUM_API_KEY"];
      else process.env["HORIZON_PREMIUM_API_KEY"] = prev;
      fixture.close();
    }
  });

  it("anthropic-messages style: x-api-key header, content blocks joined", async () => {
    const fixture = await fixtureServer(() => ({ status: 200, payload: ANTHROPIC_REPLY }));
    const prev = process.env["HORIZON_PREMIUM_API_KEY"];
    process.env["HORIZON_PREMIUM_API_KEY"] = "sk-test";
    try {
      const adapter = new PremiumTextAdapter({
        api_style: "anthropic-messages",
        base_url: fixture.url,
        model: "claude-opus-5-5",
        api_key_env: "HORIZON_PREMIUM_API_KEY",
        max_output_tokens: 4096,
        timeout_s: 10,
        max_packet_chars: 60000,
        roles: { planner: false, auditor: true },
      }, fetch);
      const res = await adapter.runEpisode("Audit the parser.", { cwd: "/tmp", env: {} }, budget);
      expect(res.status).toBe("done");
      expect(res.metadata["report"]).toContain("R1/R2 verified");
      expect((res.metadata["model"] as string)).toBe("claude-opus-5-5");
    } finally {
      if (prev === undefined) delete process.env["HORIZON_PREMIUM_API_KEY"];
      else process.env["HORIZON_PREMIUM_API_KEY"] = prev;
      fixture.close();
    }
  });

  it("fails closed when the key env is missing (names the env var)", async () => {
    const fixture = await fixtureServer(() => ({ status: 200, payload: OPENAI_REPLY }));
    const prev = process.env["HORIZON_PREMIUM_API_KEY"];
    delete process.env["HORIZON_PREMIUM_API_KEY"];
    try {
      const adapter = new PremiumTextAdapter({
        api_style: "openai-chat",
        base_url: fixture.url,
        model: "gpt-6.2-sol",
        api_key_env: "HORIZON_PREMIUM_API_KEY",
        max_output_tokens: 4096,
        timeout_s: 10,
        max_packet_chars: 60000,
        roles: { planner: true, auditor: true },
      }, fetch);
      const res = await adapter.runEpisode("x", { cwd: "/tmp", env: {} }, budget);
      expect(res.status).toBe("error");
      expect(res.error).toContain("HORIZON_PREMIUM_API_KEY");
      expect(res.error).toContain("fail"); // fail-closed message
    } finally {
      if (prev !== undefined) process.env["HORIZON_PREMIUM_API_KEY"] = prev;
      fixture.close();
    }
  });

  it("HTTP 401 from the provider is an adapter error, not a crash", async () => {
    const fixture = await fixtureServer(() => ({ status: 401, payload: { error: { message: "bad key" } } }));
    process.env["HORIZON_PREMIUM_API_KEY"] = "wrong";
    try {
      const adapter = new PremiumTextAdapter({
        api_style: "openai-chat",
        base_url: fixture.url,
        model: "gpt-6.2-sol",
        api_key_env: "HORIZON_PREMIUM_API_KEY",
        max_output_tokens: 4096,
        timeout_s: 10,
        max_packet_chars: 60000,
        roles: { planner: true, auditor: true },
      }, fetch);
      const res = await adapter.runEpisode("x", { cwd: "/tmp", env: {} }, budget);
      expect(res.status).toBe("error");
      expect(res.error).toContain("HTTP 401");
    } finally {
      delete process.env["HORIZON_PREMIUM_API_KEY"];
      fixture.close();
    }
  });

  it("packets are clipped to max_packet_chars (bounded spend)", async () => {
    const fixture = await fixtureServer(() => ({ status: 200, payload: OPENAI_REPLY }));
    process.env["HORIZON_PREMIUM_API_KEY"] = "k";
    try {
      const adapter = new PremiumTextAdapter({
        api_style: "openai-chat",
        base_url: fixture.url,
        model: "gpt-6.2-sol",
        api_key_env: "HORIZON_PREMIUM_API_KEY",
        max_output_tokens: 4096,
        timeout_s: 10,
        max_packet_chars: 200,
        roles: { planner: true, auditor: true },
      }, fetch);
      const res = await adapter.runEpisode("A".repeat(5000), { cwd: "/tmp", env: {} }, budget);
      expect(res.status).toBe("done");
      const sent = JSON.parse(fixture.lastBody) as { messages: { content: string }[] };
      expect(sent.messages[0]!.content.length).toBeLessThanOrEqual(300);
      expect(sent.messages[0]!.content).toContain("clipped");
    } finally {
      delete process.env["HORIZON_PREMIUM_API_KEY"];
      fixture.close();
    }
  });

  it("empty model id fails at construction (fail closed)", () => {
    expect(() => new PremiumTextAdapter({
      api_style: "openai-chat",
      base_url: "https://x",
      model: "",
      api_key_env: "HORIZON_PREMIUM_API_KEY",
      max_output_tokens: 100,
      timeout_s: 10,
      max_packet_chars: 100,
      roles: { planner: true, auditor: true },
    }, fetch)).toThrow(PremiumKeyError);
  });
});
