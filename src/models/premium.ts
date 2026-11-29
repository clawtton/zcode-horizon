// Premium planner/reviewer adapter — goal-v3 §5 role separation with a
// capability split: a higher-intelligence model plans and reviews; cheap GLM
// via ZCode executes. This adapter is deliberately **tool-less**: it sends one
// text packet and returns one text response. It cannot read the filesystem,
// run commands, dispatch jobs, or spend anything beyond its own call.
//
// Works with any OpenAI-compatible or Anthropic-compatible API source
// (OpenAI, Claude, Gemini via its OpenAI-compatible endpoint, or a gateway).
// The API key is read from an environment variable named in config — never
// stored in the repo or passed to executors.

import fs from "node:fs";
import { type AgentAdapter, type EpisodeEnv } from "./adapter.ts";
import type { EpisodeBudget, EpisodeResult } from "../mea/types.ts";
import { clipMiddle } from "../mea/prompt-pack.ts";

export interface PremiumConfig {
  api_style: "openai-chat" | "anthropic-messages";
  base_url: string;
  model: string;
  api_key_env: string;
  /** Absolute path of a private file holding the key, for when `api_key_env` is unset. */
  api_key_file?: string;
  max_output_tokens: number;
  /** openai-chat only: `reasoning_effort` ("low" | "medium" | "high" | "xhigh" …). */
  reasoning_effort?: string | null;
  timeout_s: number;
  max_packet_chars: number;
  roles: { planner: boolean; auditor: boolean };
}

export class PremiumKeyError extends Error {}

interface PremiumResponse {
  report: string;
  usage: { input_tokens: number; output_tokens: number; cached_tokens: number; model: string };
}

export class PremiumTextAdapter implements AgentAdapter {
  readonly name: string;

  constructor(
    private readonly cfg: PremiumConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    if (!cfg.model) throw new PremiumKeyError("premium lane enabled but models.premium.model is empty");
    this.name = `premium:${cfg.model}`;
  }

  private apiKey(): string {
    const fromEnv = process.env[this.cfg.api_key_env]?.trim();
    if (fromEnv) return fromEnv;
    if (this.cfg.api_key_file) {
      try {
        const fromFile = fs.readFileSync(this.cfg.api_key_file, "utf8").trim();
        if (fromFile) return fromFile;
      } catch {
        /* unreadable: reported below with the env name, never with the path's contents */
      }
    }
    const where = this.cfg.api_key_file ? ` (or the file ${this.cfg.api_key_file})` : "";
    throw new PremiumKeyError(`premium lane fails closed: env ${this.cfg.api_key_env} is empty${where} — set it or disable models.premium`);
  }

  async runEpisode(prompt: string, _env: EpisodeEnv, budget: EpisodeBudget): Promise<EpisodeResult> {
    const started = Date.now();
    // Tool-less by construction: one packet in, one response out. The packet is
    // clipped to the configured size so a planner/reviewer call can never
    // balloon (goal §5 bounded prompt packs).
    const packet = clipMiddle(prompt, this.cfg.max_packet_chars);
    // Fail closed as a classified episode error (§8): a missing key is a
    // provider failure the harness records, never a crash or a silent fallback.
    let key: string;
    try {
      key = this.apiKey();
    } catch (err) {
      return {
        status: "error",
        actions_log: "",
        error: err instanceof Error ? err.message : String(err),
        duration_ms: Date.now() - started,
        metadata: { role: "premium", model: this.cfg.model },
      };
    }
    const timeoutMs = Math.min(budget.max_duration_seconds, this.cfg.timeout_s) * 1000;

    let res: Response;
    try {
      res = await this.fetchImpl(this.endpoint(), {
        method: "POST",
        headers: this.headers(key),
        body: JSON.stringify(this.body(packet)),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      return {
        status: "error",
        actions_log: "",
        error: `premium call failed: ${err instanceof Error ? err.message : String(err)}`,
        duration_ms: Date.now() - started,
        metadata: { role: "premium", model: this.cfg.model },
      };
    }
    if (!res.ok) {
      const text = (await res.text().catch(() => "")).slice(0, 500);
      return {
        status: "error",
        actions_log: "",
        error: `premium API HTTP ${res.status}: ${text}`,
        duration_ms: Date.now() - started,
        metadata: { role: "premium", model: this.cfg.model },
      };
    }

    let parsed: PremiumResponse;
    try {
      parsed = this.parse(await res.json());
    } catch (err) {
      return {
        status: "error",
        actions_log: "",
        error: `premium response unparseable: ${err instanceof Error ? err.message : String(err)}`,
        duration_ms: Date.now() - started,
        metadata: { role: "premium", model: this.cfg.model },
      };
    }
    return {
      status: "done",
      actions_log: "",
      duration_ms: Date.now() - started,
      metadata: {
        role: "premium",
        report: parsed.report,
        model: parsed.usage.model,
        usage: {
          input_tokens: parsed.usage.input_tokens,
          output_tokens: parsed.usage.output_tokens,
          cached_tokens: parsed.usage.cached_tokens,
          model: parsed.usage.model,
        },
      },
    };
  }

  private endpoint(): string {
    const base = this.cfg.base_url.replace(/\/$/, "");
    return this.cfg.api_style === "anthropic-messages" ? `${base}/messages` : `${base}/chat/completions`;
  }

  private headers(key: string): Record<string, string> {
    if (this.cfg.api_style === "anthropic-messages") {
      return {
        "content-type": "application/json",
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
      };
    }
    return { "content-type": "application/json", authorization: `Bearer ${key}` };
  }

  private body(packet: string): Record<string, unknown> {
    if (this.cfg.api_style === "anthropic-messages") {
      return {
        model: this.cfg.model,
        max_tokens: this.cfg.max_output_tokens,
        messages: [{ role: "user", content: packet }],
      };
    }
    // `max_completion_tokens` is the parameter OpenAI's chat completions accept
    // for reasoning models (`max_tokens` is refused by them), and it includes
    // the reasoning tokens.
    return {
      model: this.cfg.model,
      max_completion_tokens: this.cfg.max_output_tokens,
      ...(this.cfg.reasoning_effort ? { reasoning_effort: this.cfg.reasoning_effort } : {}),
      messages: [{ role: "user", content: packet }],
    };
  }

  private parse(payload: unknown): PremiumResponse {
    const p = payload as Record<string, unknown>;
    if (this.cfg.api_style === "anthropic-messages") {
      const content = Array.isArray(p["content"]) ? (p["content"] as Record<string, unknown>[]) : [];
      const report = content
        .filter((b) => b["type"] === "text" && typeof b["text"] === "string")
        .map((b) => b["text"] as string)
        .join("\n");
      const usage = (p["usage"] ?? {}) as Record<string, unknown>;
      return {
        report,
        usage: {
          input_tokens: Number(usage["input_tokens"] ?? 0),
          output_tokens: Number(usage["output_tokens"] ?? 0),
          cached_tokens: Number((usage as Record<string, unknown>)["cache_read_input_tokens"] ?? 0),
          model: String(p["model"] ?? this.cfg.model),
        },
      };
    }
    const choices = Array.isArray(p["choices"]) ? (p["choices"] as Record<string, unknown>[]) : [];
    const message = (choices[0]?.["message"] ?? {}) as Record<string, unknown>;
    const usage = (p["usage"] ?? {}) as Record<string, unknown>;
    return {
      report: String(message["content"] ?? ""),
      usage: {
        input_tokens: Number(usage["prompt_tokens"] ?? 0),
        output_tokens: Number(usage["completion_tokens"] ?? 0),
        cached_tokens: Number((usage["prompt_tokens_details"] as Record<string, unknown> | undefined)?.["cached_tokens"] ?? 0),
        model: String(p["model"] ?? this.cfg.model),
      },
    };
  }
}
