// Live runtime — builds the adapter set for `serve`/`start` from config
// `models.mode` (goal-v3 §5, §8): "mock" (default — zero model spend) or
// "zcode-live" (GLM through the supported ZCode CLI; spends plan quota). A live
// runtime also wires the budget governor (§6) and the off-peak scheduler (§6.8)
// into every run. The banner names what is running so mock can never pass for
// live, and a preflight failure exits non-zero instead of falling back to mock.

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Config } from "../config.ts";
import { BudgetGovernor } from "../budget/governor.ts";
import { OffpeakScheduler } from "../budget/offpeak-scheduler.ts";
import { peakStatusNow } from "../budget/window.ts";
import { MockAdapter } from "../models/mock.ts";
import { PremiumTextAdapter } from "../models/premium.ts";
import { ZCodeAdapter, DEFAULT_DISALLOWED_TOOLS } from "../models/zcode.ts";
import type { AgentAdapter } from "../models/adapter.ts";
import type { RunServiceOptions } from "../api/runs.ts";

export interface AdapterSet {
  primary: AgentAdapter;
  secondary: AgentAdapter;
  planner?: AgentAdapter;
  auditor?: AgentAdapter;
}

export interface RuntimeFlags {
  /** null ⇒ config (on when live, off when mock). */
  defer: boolean | null;
  zcodeBin?: string;
  executorProvider?: string;
  adjudicatorProvider?: string;
}

export interface RuntimeSelection {
  mode: "live" | "mock";
  adapters: AdapterSet;
  serviceOptions: RunServiceOptions;
  /** Printed at startup: adapter, budget, off-peak policy, lanes. */
  banner: string[];
  zcodeVersion?: string;
}

export function runtimeFlags(flags: Record<string, string>): RuntimeFlags {
  return {
    defer: flags["defer"] === "true" ? true : flags["no-defer"] === "true" ? false : null,
    zcodeBin: flags["zcode-bin"],
    executorProvider: flags["executor-provider"],
    adjudicatorProvider: flags["adjudicator-provider"],
  };
}

/** Environment a headless ZCode session needs merely to run: PATH, locale,
 * temp, proxies, CA bundles. HOME and ZCODE_* are deliberately absent — the
 * adapter sets those per session (goal §8 isolation). */
const BASE_ENV_KEYS =
  /^(PATH|LANG|LC_[A-Z]+|TMPDIR|TEMP|TMP|TERM|SSL_CERT_[A-Z_]+|NODE_EXTRA_CA_CERTS|HTTPS?_PROXY|https?_proxy|NO_PROXY|no_proxy|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|XDG_[A-Z_]+)$/;

export function minimalEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && BASE_ENV_KEYS.test(key)) out[key] = value;
  }
  return out;
}

/** Resolve the zcode binary to an absolute path (the child gets a scrubbed env,
 * so a bare name would not be found through it). */
export function resolveZcodeBin(bin: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (bin.includes("/")) return fs.existsSync(bin) ? path.resolve(bin) : null;
  for (const dir of (env["PATH"] ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, bin);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      /* keep looking */
    }
  }
  return null;
}

/** Preflight: `zcode --version` must exit 0 before any run may spend quota. */
export function zcodeVersion(bin: string, timeoutMs = 20_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(bin, ["--version"], { timeout: timeoutMs, env: { ...minimalEnv(), HOME: os.tmpdir() } }, (err, stdout, stderr) => {
      if (err) {
        const why = err.message.split("\n")[0] ?? String(err);
        reject(new Error(`zcode --version failed (${why}): ${(stderr || stdout).trim().slice(0, 300) || "no output"}`));
      } else {
        resolve(`${stdout}${stderr}`.trim().split("\n")[0] || "unknown version");
      }
    });
  });
}

export interface LiveConfig {
  zcodeBin: string;
  executorProvider: string | null;
  adjudicatorProvider: string | null;
  executorMode: "yolo" | "plan";
  adjudicatorMode: "yolo" | "plan";
  disallowedTools: string | null;
  dataBaseRoot: string | null;
  credentialSecretFile: string | null;
}

/** Precedence: CLI flag > environment > config models.zcode_live > built-in default. */
export function resolveLiveConfig(cfg: Config, flags: RuntimeFlags, env: NodeJS.ProcessEnv = process.env): LiveConfig {
  const z = cfg.horizon.models.zcode_live;
  const nonEmpty = (value: string | undefined): string | null => (value ? value : null);
  return {
    zcodeBin: flags.zcodeBin ?? env["HORIZON_ZCODE_BIN"] ?? z.bin ?? "zcode",
    executorProvider:
      nonEmpty(flags.executorProvider) ?? nonEmpty(env["HORIZON_ZCODE_PROVIDER_CONFIG_FILE"]) ?? nonEmpty(z.provider_config_file),
    adjudicatorProvider:
      nonEmpty(flags.adjudicatorProvider) ??
      nonEmpty(env["HORIZON_ZCODE_ADJUDICATOR_PROVIDER_CONFIG_FILE"]) ??
      nonEmpty(z.adjudicator_provider_config_file),
    executorMode: z.executor_mode ?? "yolo",
    adjudicatorMode: z.adjudicator_mode ?? "plan",
    disallowedTools: z.disallowed_tools === undefined || z.disallowed_tools === null ? DEFAULT_DISALLOWED_TOOLS : z.disallowed_tools,
    dataBaseRoot: nonEmpty(z.data_base_root),
    credentialSecretFile: nonEmpty(z.credential_secret_file),
  };
}

/** The premium lane (docs/two-lane-design.md): a tool-less planner/reviewer on
 * any OpenAI/Anthropic-compatible API. It overlays the planner and auditor
 * roles when enabled; a missing model or key disables the lane loudly here or
 * fails closed inside the adapter — never a silent fallback to another provider. */
export function premiumOverlay(adapters: AdapterSet, cfg: Config): { adapters: AdapterSet; note: string | null } {
  const prem = cfg.horizon.models.premium;
  if (!prem.enabled) return { adapters, note: null };
  try {
    const premium = new PremiumTextAdapter(prem);
    if (prem.roles.planner) adapters.planner = premium;
    if (prem.roles.auditor) adapters.auditor = premium;
    const roles = [prem.roles.planner ? "planner" : null, prem.roles.auditor ? "auditor" : null].filter(Boolean).join("+");
    return {
      adapters,
      note:
        `PREMIUM: ${roles} on ${prem.model} via ${prem.base_url} — spends on that provider; ` +
        "every call is logged in MODEL_CALL (lane=premium) and never priced in the GLM ledger.",
    };
  } catch (err) {
    console.error(`premium lane disabled: ${err instanceof Error ? err.message : String(err)}`);
    return { adapters, note: null };
  }
}

/** Pick the adapter set + budget/scheduler wiring for one `serve`/`start`.
 * Throws with an actionable message when live mode cannot run; never falls
 * back to mock silently. */
export async function selectRuntime(cfg: Config, flags: RuntimeFlags): Promise<RuntimeSelection> {
  const serviceOptions: RunServiceOptions = {};

  if (cfg.horizon.models.mode !== "zcode-live") {
    const base: AdapterSet = {
      primary: new MockAdapter({ model: cfg.horizon.mea.primary_model }),
      secondary: new MockAdapter({ model: cfg.horizon.mea.secondary_model }),
    };
    const { adapters, note } = premiumOverlay(base, cfg);
    if (flags.defer === true) serviceOptions.scheduler = (runDir) => new OffpeakScheduler(cfg.horizon, cfg.rateCalendar, { runDir });
    return {
      mode: "mock",
      adapters,
      serviceOptions,
      banner: [
        'ADAPTER: mock — no model calls, no plan spend. Set models.mode="zcode-live" in config/horizon.config.json to run ZCode episodes (spends plan quota).',
        ...(note ? [note] : []),
        ...(flags.defer === true ? ["OFF-PEAK: deferral forced on (--defer) for an offline check."] : []),
      ],
    };
  }

  const live = resolveLiveConfig(cfg, flags);
  const abs = (file: string): string => (path.isAbsolute(file) ? file : path.resolve(cfg.root, file));
  const bin = resolveZcodeBin(live.zcodeBin);
  if (!bin) {
    throw new Error(
      `live mode: zcode binary "${live.zcodeBin}" not found on PATH. This harness runs on Node ${process.version}; ` +
        "ZCode's runtime wants Node 24.14 (zai-org/ZCode mise.toml). Install the ZCode CLI or set models.zcode_live.bin to its absolute path.",
    );
  }
  const executorProvider = live.executorProvider ? abs(live.executorProvider) : null;
  const adjudicatorProvider = live.adjudicatorProvider ? abs(live.adjudicatorProvider) : executorProvider;
  const problems: string[] = [];
  if (!executorProvider) {
    problems.push("no executor provider config — set models.zcode_live.provider_config_file, HORIZON_ZCODE_PROVIDER_CONFIG_FILE or --executor-provider");
  } else if (!fs.existsSync(executorProvider)) {
    problems.push(`executor provider config not found: ${executorProvider}`);
  }
  if (adjudicatorProvider && !fs.existsSync(adjudicatorProvider)) {
    problems.push(`adjudicator provider config not found: ${adjudicatorProvider}`);
  }
  if (problems.length > 0) {
    throw new Error(
      `live mode: ${problems.join("; ")}. Every session runs under an isolated HOME (goal §8) and cannot see a host login; ` +
        'the provider config must carry the coding-plan API key (access.type "api-key").',
    );
  }

  const version = await zcodeVersion(bin);
  const shared = {
    bin,
    dataBaseRoot: live.dataBaseRoot ? abs(live.dataBaseRoot) : path.join(cfg.root, "state/zcode-sessions"),
    baseEnv: minimalEnv(),
    disallowedTools: live.disallowedTools,
    ...(live.credentialSecretFile ? { credentialSecretFile: abs(live.credentialSecretFile) } : {}),
  };
  const base: AdapterSet = {
    primary: new ZCodeAdapter(
      { ...shared, mode: live.executorMode, providerConfigFile: executorProvider ?? undefined, model: cfg.horizon.mea.primary_model },
      "-executor",
    ),
    secondary: new ZCodeAdapter(
      { ...shared, mode: live.adjudicatorMode, providerConfigFile: adjudicatorProvider ?? undefined, model: cfg.horizon.mea.secondary_model },
      "-adjudicator",
    ),
    // Without a premium planner the intake expansion runs on the GLM lane as
    // well — in plan mode, so the planner can never mutate the workspace.
    planner: new ZCodeAdapter(
      { ...shared, mode: "plan", providerConfigFile: executorProvider ?? undefined, model: cfg.horizon.mea.primary_model },
      "-planner",
    ),
  };
  const glmPlanner = base.planner;
  const { adapters, note } = premiumOverlay(base, cfg);

  const capGlobal = cfg.horizon.budget.global_daily_cap_pec;
  const perRunCap = cfg.defaultEnvelope.budget_cap_pec;
  if (capGlobal !== null) {
    serviceOptions.governor = new BudgetGovernor(cfg.horizon, cfg.rateCalendar, { capPec: capGlobal });
  } else {
    serviceOptions.governorForRun = () => new BudgetGovernor(cfg.horizon, cfg.rateCalendar, { capPec: perRunCap });
  }
  const defer = flags.defer ?? cfg.horizon.models.zcode_live.offpeak_defer ?? true;
  if (defer) serviceOptions.scheduler = (runDir) => new OffpeakScheduler(cfg.horizon, cfg.rateCalendar, { runDir });

  const peak = peakStatusNow(new Date(), cfg.rateCalendar);
  const sameModelFile = !live.adjudicatorProvider;
  const premiumPlanner = adapters.planner !== glmPlanner;
  return {
    mode: "live",
    adapters,
    serviceOptions,
    zcodeVersion: version,
    banner: [
      `ADAPTER: live — zcode ${version} (${bin}); executor ${live.executorMode} on ${cfg.horizon.mea.primary_model}, ` +
        `adjudicator ${live.adjudicatorMode} on ${cfg.horizon.mea.secondary_model}, planner ${premiumPlanner ? "premium" : `plan on ${cfg.horizon.mea.primary_model}`}.`,
      `BUDGET: governor on — ${
        capGlobal !== null ? `global daily cap ${capGlobal} PEC shared by all runs` : `per-run cap ${perRunCap} PEC (envelope budget_cap_pec)`
      }; ledger persisted to autonomy/usage-ledger.jsonl.`,
      `OFF-PEAK: deferral ${defer ? "on" : "OFF"} — ${peak.is_peak ? "peak now" : "off-peak now"} (${peak.label}); peak_idle_policy=${cfg.horizon.budget.peak_idle_policy}.`,
      ...(note ? [note] : []),
      ...(sameModelFile
        ? ["WARNING: no adjudicator provider config — the adjudicator runs on the executor's provider file (role separation by model is lost)."]
        : []),
    ],
  };
}
