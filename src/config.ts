// zcode-horizon configuration loader — goal-v3 §1 ("All thresholds live in
// config/horizon.config.json, not in code").
//
// Loads and validates the three config files. Tests construct Config objects
// directly via makeTestConfig() with sandbox paths.

import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

const HorizonConfigFile = z.object({
  version: z.number(),
  chat: z.object({
    bot_min_interval_s: z.number(),
    max_questions_per_reply: z.number(),
    ack_deadline_ms: z.number(),
  }),
  allowed_senders: z.array(z.string()),
  secrets: z.object({
    hmac_secret_file: z.string().nullable(),
    zcode_credential_secret_file: z.string().nullable(),
  }),
  intake: z.object({
    expansion_model: z.string(),
    repair_calls: z.number(),
    /** Wall-time for ONE planner call of the intake expansion. A headless session
     * runs at the model's highest reasoning effort, which no role file can lower:
     * a tool-less GLM-5.4 call answered in 205s, and with tools it ran past 600s
     * (measured 2026-11-29). Each repair call gets the same budget again. */
    expansion_budget_s: z.number().default(600),
  }),
  amendments: z.object({
    amend_cooloff_min: z.number(),
    amend_ratify_results: z.number(),
  }),
  envelope: z.object({
    path_scopes: z.array(z.string()),
    forbidden_paths: z.array(z.string()),
    envelope_ceiling: z.object({ path_scopes_max: z.number() }),
    egress_mode: z.enum(["off", "monitor", "enforce"]),
    egress_write_allowlist: z.array(z.string()),
    use_reset_cards: z.enum(["never", "ask", "allow"]),
  }),
  runs: z.object({
    successor_policy: z.enum(["derive", "await", "none"]),
    max_successor_depth: z.number(),
  }),
  abandon: z.object({
    abandon_zero_yield_cycles: z.number(),
    abandon_spend_fraction: z.number(),
  }),
  mea: z.object({
    primary_model: z.string(),
    secondary_model: z.string(),
    adjudicator_model: z.enum(["other", "same"]),
    executor_budget_s: z.number(),
    director_budget_s: z.number(),
    adjudicator_budget_s: z.number(),
    /** Safety net for the Manage step (src/mea/director.ts): the most director
     * rounds one run may take. Each director-dispatched round is an executor
     * episode and an adjudication. */
    max_director_rounds: z.number().int().min(1).default(20),
    max_rounds_per_subgoal: z.number(),
    prompt_pack: z.object({
      role_verified_context_chars: z.number(),
      role_history_chars: z.number(),
      auditor_output_chars: z.number(),
      /** Budget for the read-only workspace capture put in the auditor's
       * prompt (src/adjudicator/evidence-packet.ts). A tool-less adjudicator
       * verifies the executor's report against it. */
      auditor_evidence_chars: z.number().default(24000),
      audit_report_compact_chars: z.number(),
      state_summary_chars: z.number(),
      action_guidance_chars: z.number(),
    }),
  }),
  claims: z.object({
    ttl_min: z.number(),
    heartbeat_s: z.number(),
    max_lease_lifetime_h: z.number(),
  }),
  budget: z.object({
    target_utilization: z.number(),
    global_daily_cap_pec: z.number().nullable(),
    poll_interval_s: z.number(),
    max_parallel: z.number(),
    peak_parallel: z.number(),
    peak_reserve_fraction: z.number(),
    peak_idle_policy: z.enum(["allow_standard", "strict"]),
    max_defer_min: z.number(),
    prestage_lead_min: z.number(),
    critical_flush_s: z.number(),
    prune_zero_yield_probes: z.number(),
    alloc_states: z.array(z.enum(["AMPLE", "TIGHT", "CRITICAL", "EXHAUSTED"])),
  }),
  usage_probe: z.object({
    quota_endpoint: z.boolean(),
    poll_interval_s: z.number(),
  }),
  calendar: z.object({
    calendar_min_samples: z.number(),
    calendar_tolerance: z.number(),
    calendar_ttl_days: z.number(),
  }),
  watchdog: z.object({
    no_result_cycles: z.number(),
    failed_rounds: z.number(),
    class_repeat: z.number(),
    max_trips: z.number(),
    out_of_envelope_escalate: z.number(),
  }),
  sandbox: z.object({
    resources: z.object({
      cpu: z.number(),
      mem_mb: z.number(),
      disk_mb: z.number(),
      wall_time_s: z.number(),
    }),
    idle_lane: z.enum(["off", "on"]),
    honeytokens: z.enum(["off", "on"]).default("off"),
  }),
  models: z
    .object({
      /** mock = offline gates; zcode-live = GLM via the supported ZCode CLI. */
      mode: z.enum(["mock", "zcode-live"]).default("mock"),
      /** Higher-intelligence planner/reviewer lane: any OpenAI-compatible or
       * Anthropic-compatible API (OpenAI, Claude, Gemini-compat). Tool-less:
       * text packets in, findings out — never an execution path. */
      premium: z
        .object({
          enabled: z.boolean().default(false),
          api_style: z.enum(["openai-chat", "anthropic-messages"]).default("openai-chat"),
          base_url: z.string().default("https://api.openai.com/v1"),
          model: z.string().default(""),
          api_key_env: z.string().default("HORIZON_PREMIUM_API_KEY"),
          /** Alternative to the env var for services without a persistent
           * environment: a private (0600), gitignored file holding the key —
           * e.g. secrets/openai.key. The env var wins when both are set. */
          api_key_file: z.string().default(""),
          max_output_tokens: z.number().default(4096),
          /** OpenAI chat-completions `reasoning_effort` (e.g. "xhigh"). Ignored by
           * the Anthropic style, whose thinking is a token budget instead.
           * Reasoning tokens count against max_output_tokens: at high effort the
           * answer is cut off unless that cap leaves room for them. */
          reasoning_effort: z.string().nullable().default(null),
          timeout_s: z.number().default(240),
          max_packet_chars: z.number().default(60000),
          roles: z
            .object({ planner: z.boolean().default(true), auditor: z.boolean().default(true) })
            .default({ planner: true, auditor: true }),
        })
        .default({ enabled: false }),
      zcode_live: z
        .object({
          /** ZCode CLI binary (name on PATH or absolute path). */
          bin: z.string().default("zcode"),
          /** ZCode personal provider config for executors (goal §8). It selects
           * the model AND says how the session authenticates: either
           * `config.defaultModelSelection` names a personal provider with a
           * non-empty `access.apiKey` (Settings → Providers → Use API Key), or
           * it names an `account:*` coding-plan provider written by
           * `zcode login` (then credentials_file + credential_secret_file are
           * required). Relative paths resolve against the harness root. */
          provider_config_file: z.string().default(""),
          /** Same for the adjudicator — point it at a copy whose default model is
           * the cheaper one (the CLI has no --model flag). Empty ⇒ the executor's. */
          adjudicator_provider_config_file: z.string().default(""),
          executor_mode: z.enum(["yolo", "plan"]).default("yolo"),
          adjudicator_mode: z.enum(["yolo", "plan"]).default("plan"),
          /** Space-separated ZCode tools an episode may not call. null ⇒ the
           * adapter default (interactive tools). */
          disallowed_tools: z.string().nullable().default(null),
          /** Per role, on top of `disallowed_tools`. null ⇒ the role's default —
           * planner: every tool; adjudicator: also nested calls and the web;
           * executor: also nested calls (src/models/zcode.ts roleDisallowedTools).
           * "" ⇒ nothing extra for that role. */
          planner_disallowed_tools: z.string().nullable().default(null),
          adjudicator_disallowed_tools: z.string().nullable().default(null),
          executor_disallowed_tools: z.string().nullable().default(null),
          /** `--locale` for every session. The CLI defaults to "auto"; the plan's
           * China endpoint then answers in Chinese as readily as in English. */
          locale: z.string().default("en-US"),
          /** Coding-plan login store (official CLI env ZCODE_CREDENTIALS_FILE;
           * must be an absolute path): the credentials.json written by
           * `zcode login`. An isolated session has its own HOME, so without
           * this it cannot see any login. Required for `account:*` providers. */
          credentials_file: z.string().default(""),
          /** The key for that store (official CLI env ZCODE_CREDENTIAL_SECRET_FILE):
           * a private (0600) 32–4096 byte file that stands in for the OS keyring
           * on a headless host. Required with credentials_file. */
          credential_secret_file: z.string().default(""),
          /** Pinned built-in provider catalog (official CLI env
           * ZCODE_BUILTIN_PROVIDER_CONFIG_FILE): the model list a session resolves
           * its selection against. Without it every fresh session starts from the
           * catalog bundled with the CLI and refreshes from the CDN only after it
           * has already resolved its model, so a model missing from the bundled
           * revision is silently swapped for another. Refresh with
           * `horizon catalog --refresh`. */
          builtin_provider_config_file: z.string().default(""),
          /** Per-session ZCode data dirs are created under this root (empty ⇒
           * <root>/state/zcode-sessions). */
          data_base_root: z.string().default(""),
          /** Defer deferrable probes during peak windows (goal §6.8) — the
           * off-peak credit discount applied to real dispatch. */
          offpeak_defer: z.boolean().default(true),
          /** Run the authenticated probe when serve/start boots in live mode
           * and refuse to start if it fails (one trivial call per boot). The
           * static checks alone cannot tell a revoked login from a live one. */
          probe_on_boot: z.boolean().default(false),
        })
        .default({}),
    })
    .default({}),
  toolchain: z.object({
    allowed_toolchains: z.array(z.string()),
    package_registries: z.array(z.string()),
  }),
  threshold_sources: z.record(z.string()).optional(),
  /** Gate-6 test-only override: names of guards to disable in mutation tests.
   * loadConfig REFUSES a non-empty list unless HORIZON_ALLOW_DISABLED_GUARDS=1
   * is set, so production checkouts fail closed. */
  test_only: z
    .object({
      disabled_guards: z.array(z.string()).max(16),
    })
    .optional(),
});

const RateCalendarFile = z.object({
  version: z.number(),
  plan_generation: z.enum(["credits", "legacy_v2", "legacy_v1", "team", "auto"]),
  formula: z.string(),
  credits_plan: z.object({
    models: z.record(
      z.object({
        m_in: z.number(),
        m_cached: z.number(),
        m_out: z.number(),
        confidence: z.string().optional(),
        source: z.string().optional(),
      }),
    ),
    peak_multiplier: z.number(),
    offpeak_multiplier: z.number(),
    source: z.string().optional(),
  }),
  legacy_v2_plan: z.object({ models: z.record(z.object({ offpeak: z.number(), peak: z.number() })) }),
  legacy_v1_plan: z.object({ models: z.record(z.object({ offpeak: z.number(), peak: z.number() })) }),
  team_plan: z.object({ models: z.record(z.object({ offpeak: z.number(), peak: z.number() })) }),
  peak_calendar: z.object({
    timezone: z.string(),
    peak_windows: z.array(
      z.object({ days: z.array(z.number().min(0).max(6)), start: z.string(), end: z.string() }),
    ),
    confidence: z.string(),
    notes: z.array(z.string()).optional(),
    source: z.string().optional(),
  }),
});

const DefaultEnvelopeFile = z.object({
  version: z.number(),
  path_scopes: z.array(z.string()),
  forbidden_paths: z.array(z.string()),
  egress_mode: z.enum(["off", "monitor", "enforce"]),
  egress_write_allowlist: z.array(z.string()),
  network_reads: z.string(),
  budget_cap_pec: z.number(),
  budget_cap_source: z.string().optional(),
  max_parallel: z.number(),
  allowed_toolchains: z.array(z.string()),
  use_reset_cards: z.enum(["never", "ask", "allow"]),
  successor_policy: z.enum(["derive", "await", "none"]),
});

export type HorizonConfig = z.infer<typeof HorizonConfigFile>;
export type RateCalendar = z.infer<typeof RateCalendarFile>;
export type DefaultEnvelope = z.infer<typeof DefaultEnvelopeFile>;

export interface Config {
  root: string;
  horizon: HorizonConfig;
  rateCalendar: RateCalendar;
  defaultEnvelope: DefaultEnvelope;
}

function readJson(file: string): unknown {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/** Deployment overrides, deep-merged over the tracked config: mode=live,
 * container paths, credential store. Kept out of git so the shipped file stays
 * at its zero-spend defaults (tests copy only shipped files and never see it). */
export const LOCAL_CONFIG_FILE = "horizon.local.json";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mergePlain(base: unknown, override: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(override)) return override;
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) out[key] = key in base ? mergePlain(base[key], value) : value;
  return out;
}

export function loadConfig(root: string): Config {
  const localFile = path.join(root, "config", LOCAL_CONFIG_FILE);
  const horizon = HorizonConfigFile.parse(
    fs.existsSync(localFile) ? mergePlain(readJson(path.join(root, "config/horizon.config.json")), readJson(localFile)) : readJson(path.join(root, "config/horizon.config.json")),
  );
  const disabled = horizon.test_only?.disabled_guards ?? [];
  if (disabled.length > 0 && process.env["HORIZON_ALLOW_DISABLED_GUARDS"] !== "1") {
    throw new Error(
      `config disables guards [${disabled.join(", ")}] but HORIZON_ALLOW_DISABLED_GUARDS=1 is not set — refusing to load (fail closed; gate 6 test-only override)`,
    );
  }
  const rateCalendar = RateCalendarFile.parse(readJson(path.join(root, "config/rate-calendar.json")));
  const defaultEnvelope = DefaultEnvelopeFile.parse(
    readJson(path.join(root, "autonomy/default-envelope.json")),
  );
  return { root, horizon, rateCalendar, defaultEnvelope };
}

/** Gate-6 guard registry. A guard disabled via the test-only flag must make
 * its guard test fail — that is the point of the mutation tests. */
export function guardEnabled(cfg: HorizonConfig, guard: string): boolean {
  return !(cfg.test_only?.disabled_guards ?? []).includes(guard);
}

/** Test helper: a minimal valid config rooted at `root` (all thresholds keep
 * the shipped defaults; tests override fields they care about). */
export function makeTestConfig(
  root: string,
  overrides?: { horizon?: Partial<HorizonConfig>; envelope?: Partial<DefaultEnvelope> },
): Config {
  const base = loadConfig(root);
  return {
    root,
    horizon: { ...base.horizon, ...overrides?.horizon },
    rateCalendar: base.rateCalendar,
    defaultEnvelope: { ...base.defaultEnvelope, ...overrides?.envelope },
  };
}

/** Resolve a path from the harness root. */
export function rootPath(cfg: Config, ...parts: string[]): string {
  return path.join(cfg.root, ...parts);
}
