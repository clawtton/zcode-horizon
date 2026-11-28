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
import { ZCodeAdapter, DEFAULT_DISALLOWED_TOOLS, readProviderAuth } from "../models/zcode.ts";
import type { AgentAdapter } from "../models/adapter.ts";
import type { EpisodeResult } from "../mea/types.ts";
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
  /** Printed at startup: adapter, auth, budget, off-peak policy, lanes. */
  banner: string[];
  zcodeVersion?: string;
  /** Live only: one authenticated call per distinct provider file, through the
   * exact session environment episodes get. Spends a trivial amount of quota;
   * it is the only proof that "live" can reach a model. */
  authProbe?: () => Promise<AuthProbe[]>;
}

export interface AuthProbe {
  label: "executor" | "adjudicator";
  providerFile: string;
  result: EpisodeResult;
}

/** Short and tool-free by instruction, in plan mode: the cheapest call that proves authentication. */
export const AUTH_PROBE_PROMPT = "Reply with exactly the word OK and nothing else. Do not read files and do not use any tools.";
export const AUTH_PROBE_SECONDS = 120;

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
  credentialsFile: string | null;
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
    credentialsFile: nonEmpty(env["HORIZON_ZCODE_CREDENTIALS_FILE"]) ?? nonEmpty(z.credentials_file),
    credentialSecretFile: nonEmpty(z.credential_secret_file),
  };
}

/** Static credential check: the session's provider config must be able to
 * authenticate before a run may be called live. `zcode --version` proves the
 * binary, not this — an empty key or a login the isolated session cannot see
 * passes that and then fails every episode. */
export function authProblem(
  label: "executor" | "adjudicator",
  file: string,
  store: { credentialsFile: string | null; credentialSecretFile: string | null },
): string | null {
  const auth = readProviderAuth(file);
  if (auth.kind === "api-key") {
    return auth.hasKey
      ? null
      : `${label} provider config selects "${auth.providerId}" (${auth.modelId}) with an EMPTY access.apiKey — the CLI reads that key inline, so every episode would fail authentication`;
  }
  if (auth.kind === "account") {
    const missing = !store.credentialsFile
      ? "models.zcode_live.credentials_file"
      : !store.credentialSecretFile
        ? "models.zcode_live.credential_secret_file"
        : null;
    return missing
      ? `${label} provider config selects the coding-plan account provider "${auth.providerId}" (${auth.modelId}): set ${missing} — an isolated session cannot see a host login`
      : null;
  }
  return `${label} provider config ${file}: ${auth.reason}`;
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
  // The CLI refuses a relative ZCODE_CREDENTIALS_FILE, and the store must outlive every session.
  const credentialsFile = live.credentialsFile ? abs(live.credentialsFile) : null;
  const credentialSecretFile = live.credentialSecretFile ? abs(live.credentialSecretFile) : null;
  const problems: string[] = [];
  if (!executorProvider) {
    problems.push("no executor provider config — set models.zcode_live.provider_config_file, HORIZON_ZCODE_PROVIDER_CONFIG_FILE or --executor-provider");
  } else if (!fs.existsSync(executorProvider)) {
    problems.push(`executor provider config not found: ${executorProvider}`);
  }
  if (adjudicatorProvider && !fs.existsSync(adjudicatorProvider)) {
    problems.push(`adjudicator provider config not found: ${adjudicatorProvider}`);
  }
  if (credentialsFile && !fs.existsSync(credentialsFile)) {
    problems.push(`credentials store not found: ${credentialsFile} (log in against it — see docs/coding-plan-login.md)`);
  }
  if (credentialSecretFile && !fs.existsSync(credentialSecretFile)) {
    problems.push(`credential secret file not found: ${credentialSecretFile}`);
  }
  const store = { credentialsFile, credentialSecretFile };
  if (executorProvider && fs.existsSync(executorProvider)) {
    const problem = authProblem("executor", executorProvider, store);
    if (problem) problems.push(problem);
  }
  if (adjudicatorProvider && adjudicatorProvider !== executorProvider && fs.existsSync(adjudicatorProvider)) {
    const problem = authProblem("adjudicator", adjudicatorProvider, store);
    if (problem) problems.push(problem);
  }
  if (problems.length > 0) {
    throw new Error(
      `live mode: ${problems.join("; ")}. Every session runs under an isolated HOME (goal §8) and cannot see a host login: ` +
        "the provider config must select either a personal provider with a non-empty access.apiKey, " +
        "or an `account:*` coding-plan provider backed by models.zcode_live.credentials_file + credential_secret_file (written by `zcode login`).",
    );
  }

  const version = await zcodeVersion(bin);
  const shared = {
    bin,
    dataBaseRoot: live.dataBaseRoot ? abs(live.dataBaseRoot) : path.join(cfg.root, "state/zcode-sessions"),
    baseEnv: minimalEnv(),
    disallowedTools: live.disallowedTools,
    ...(credentialsFile ? { credentialsFile } : {}),
    ...(credentialSecretFile ? { credentialSecretFile } : {}),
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
  const executorAuth = readProviderAuth(executorProvider!);
  const authLine =
    executorAuth.kind === "account"
      ? `AUTH: coding-plan login — ${executorAuth.providerId}/${executorAuth.modelId}, store ${credentialsFile}.`
      : executorAuth.kind === "api-key"
        ? `AUTH: API key in the provider config — ${executorAuth.providerId}/${executorAuth.modelId}.`
        : "AUTH: unresolved.";

  const probeTargets: { label: AuthProbe["label"]; file: string }[] = [{ label: "executor", file: executorProvider! }];
  if (adjudicatorProvider && adjudicatorProvider !== executorProvider) probeTargets.push({ label: "adjudicator", file: adjudicatorProvider });
  const authProbe = async (): Promise<AuthProbe[]> => {
    const probes: AuthProbe[] = [];
    for (const target of probeTargets) {
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-horizon-probe-"));
      try {
        const probe = new ZCodeAdapter({ ...shared, mode: "plan", providerConfigFile: target.file }, "-probe");
        const result = await probe.runEpisode(AUTH_PROBE_PROMPT, { cwd, env: {} }, { max_duration_seconds: AUTH_PROBE_SECONDS });
        probes.push({ label: target.label, providerFile: target.file, result });
      } finally {
        fs.rmSync(cwd, { recursive: true, force: true });
      }
    }
    return probes;
  };

  return {
    mode: "live",
    adapters,
    serviceOptions,
    zcodeVersion: version,
    authProbe,
    banner: [
      `ADAPTER: live — zcode ${version} (${bin}); executor ${live.executorMode} on ${cfg.horizon.mea.primary_model}, ` +
        `adjudicator ${live.adjudicatorMode} on ${cfg.horizon.mea.secondary_model}, planner ${premiumPlanner ? "premium" : `plan on ${cfg.horizon.mea.primary_model}`}.`,
      authLine,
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
