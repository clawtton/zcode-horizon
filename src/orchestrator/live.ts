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
import {
  ALL_SESSION_TOOLS,
  DEFAULT_DISALLOWED_TOOLS,
  NESTED_CALL_TOOLS,
  WEB_TOOLS,
  ZCodeAdapter,
  readProviderAuth,
  roleDisallowedTools,
  type ProviderAuth,
} from "../models/zcode.ts";
import { isPremiumAdapter, type AgentAdapter } from "../models/adapter.ts";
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
  label: string;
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
  builtinProviderConfigFile: string | null;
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
    disallowedTools: z.disallowed_tools === undefined ? null : z.disallowed_tools,
    dataBaseRoot: nonEmpty(z.data_base_root),
    credentialsFile: nonEmpty(env["HORIZON_ZCODE_CREDENTIALS_FILE"]) ?? nonEmpty(z.credentials_file),
    credentialSecretFile: nonEmpty(z.credential_secret_file),
    builtinProviderConfigFile:
      nonEmpty(env["HORIZON_ZCODE_BUILTIN_PROVIDER_CONFIG_FILE"]) ?? nonEmpty(z.builtin_provider_config_file),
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

/** The CLI's built-in provider catalog (`zcode-builtin.json`): which models each
 * `account:*` provider offers, at this revision. */
export interface ProviderCatalog {
  revision: number | null;
  /** providerId → model ids (in the catalog's order; the first is what the CLI substitutes). */
  members: Map<string, string[]>;
}

export function readCatalog(file: string): ProviderCatalog | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  const root = parsed as { revision?: unknown; config?: { providerConfigRules?: { providerRules?: unknown } } } | null;
  const members = new Map<string, string[]>();
  const rules = root?.config?.providerConfigRules?.providerRules;
  if (Array.isArray(rules)) {
    for (const rule of rules as Record<string, unknown>[]) {
      if (typeof rule["providerId"] !== "string") continue;
      const ids = (rule["config"] as Record<string, unknown> | undefined)?.["builtinModelIds"];
      members.set(rule["providerId"], Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : []);
    }
  }
  return { revision: typeof root?.revision === "number" ? root.revision : null, members };
}

/** Providers a headless `-p` session cannot run as itself. Verified against the
 * real CLI: selecting the off-peak ("idle plan") provider does not error — the
 * session silently runs the plan's ordinary first model, on ordinary quota. */
const UNRUNNABLE_ACCOUNT_PROVIDER = /-(offpeak-idle-plan|highspeed-card)$/;

/** Model checks known before anything spends. `catalog` is null when none is
 * pinned, in which case membership cannot be checked here (the adapter still
 * fails the episode on the stream's model — after the spend). */
export function modelProblem(
  label: "executor" | "adjudicator",
  auth: ProviderAuth,
  roleLabel: string | undefined,
  catalog: ProviderCatalog | null,
): string | null {
  if (auth.kind === "unknown") return null;
  if (auth.kind === "account" && UNRUNNABLE_ACCOUNT_PROVIDER.test(auth.providerId)) {
    return (
      `${label} role file selects ${auth.providerId}/${auth.modelId}: a headless session cannot run that provider — ` +
      "the CLI silently substitutes the ordinary plan's first model and spends ordinary quota. Select the plan's individual-coding-plan provider instead."
    );
  }
  if (auth.kind === "account" && catalog) {
    const members = catalog.members.get(auth.providerId);
    if (!members) return `${label} role file selects "${auth.providerId}", which the pinned catalog (revision ${catalog.revision}) does not define`;
    if (!members.includes(auth.modelId)) {
      return (
        `${label} role file selects ${auth.providerId}/${auth.modelId}, but the pinned catalog (revision ${catalog.revision}) lists only ` +
        `[${members.join(", ")}] for it. Refresh the catalog (horizon catalog --refresh) or pick a listed model.`
      );
    }
  }
  // The banner and the prompts name the model through mea.*_model; the role
  // file is what is actually requested. If they disagree, one of them lies.
  if (roleLabel !== undefined && roleLabel.trim().toLowerCase() !== auth.modelId.toLowerCase()) {
    const key = label === "executor" ? "mea.primary_model" : "mea.secondary_model";
    return `${label} role file selects ${auth.modelId} but ${key} says "${roleLabel}" — make them agree, or the banner names a model that is not the one requested`;
  }
  return null;
}

/** What a role's list removes beyond the list every role shares, as a short phrase. */
function describeRemoved(roleList: string, base: string | null): string {
  const shared = new Set((base ?? DEFAULT_DISALLOWED_TOOLS).split(/\s+/).filter(Boolean));
  const extra = roleList.split(/\s+/).filter((tool) => tool && !shared.has(tool));
  if (extra.length === 0) return "nothing extra";
  const nested = extra.filter((t) => NESTED_CALL_TOOLS.split(/\s+/).includes(t)).length;
  const web = extra.filter((t) => WEB_TOOLS.split(/\s+/).includes(t)).length;
  const parts = [
    nested > 0 ? `${nested} nested-call/session tool${nested > 1 ? "s" : ""}` : "",
    web > 0 ? `${web} web tool${web > 1 ? "s" : ""}` : "",
    ...extra.filter((t) => !NESTED_CALL_TOOLS.includes(t) && !WEB_TOOLS.includes(t)),
  ].filter(Boolean);
  return parts.length > 12 ? `${extra.length} tools (every tool listed)` : parts.join(", ");
}

/** The premium lane (docs/two-lane-design.md): a tool-less planner/reviewer on
 * any OpenAI/Anthropic-compatible API. It overlays the planner and auditor
 * roles when enabled; a missing model or key disables the lane loudly here or
 * fails closed inside the adapter — never a silent fallback to another provider. */
export function premiumOverlay(adapters: AdapterSet, cfg: Config): { adapters: AdapterSet; note: string | null } {
  const prem = cfg.horizon.models.premium;
  if (!prem.enabled) return { adapters, note: null };
  try {
    // A relative key-file path resolves against the harness root, like every other path in config.
    const premium = new PremiumTextAdapter(prem.api_key_file ? { ...prem, api_key_file: path.resolve(cfg.root, prem.api_key_file) } : prem);
    if (prem.roles.planner) adapters.planner = premium;
    if (prem.roles.auditor) adapters.auditor = premium;
    const roles = [prem.roles.planner ? "planner" : null, prem.roles.auditor ? "auditor" : null].filter(Boolean).join("+");
    return {
      adapters,
      note:
        `PREMIUM: ${roles} on ${prem.model}${prem.reasoning_effort ? ` at ${prem.reasoning_effort} effort` : ""} via ${prem.base_url} — spends on that provider; ` +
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
  const catalogFile = live.builtinProviderConfigFile ? abs(live.builtinProviderConfigFile) : null;
  const catalog = catalogFile ? readCatalog(catalogFile) : null;
  if (catalogFile && !catalog) problems.push(`built-in provider catalog not found or not readable JSON: ${catalogFile}`);
  const hasAdjudicatorFile = Boolean(adjudicatorProvider && adjudicatorProvider !== executorProvider);
  let executorAuth: ProviderAuth = { kind: "unknown", reason: "not read" };
  let adjudicatorAuth: ProviderAuth = { kind: "unknown", reason: "not read" };
  if (executorProvider && fs.existsSync(executorProvider)) {
    executorAuth = readProviderAuth(executorProvider);
    const problem = authProblem("executor", executorProvider, store) ?? modelProblem("executor", executorAuth, cfg.horizon.mea.primary_model, catalog);
    if (problem) problems.push(problem);
  }
  if (hasAdjudicatorFile && fs.existsSync(adjudicatorProvider!)) {
    adjudicatorAuth = readProviderAuth(adjudicatorProvider!);
    const problem =
      authProblem("adjudicator", adjudicatorProvider!, store) ?? modelProblem("adjudicator", adjudicatorAuth, cfg.horizon.mea.secondary_model, catalog);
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
  const baseTools = live.disallowedTools;
  const zl = cfg.horizon.models.zcode_live;
  // Each role gets only the tools its job needs (src/models/zcode.ts roleDisallowedTools).
  const tools = {
    executor: roleDisallowedTools("executor", zl.executor_disallowed_tools, baseTools),
    adjudicator: roleDisallowedTools("adjudicator", zl.adjudicator_disallowed_tools, baseTools),
    planner: roleDisallowedTools("planner", zl.planner_disallowed_tools, baseTools),
  };
  const shared = {
    bin,
    dataBaseRoot: live.dataBaseRoot ? abs(live.dataBaseRoot) : path.join(cfg.root, "state/zcode-sessions"),
    baseEnv: minimalEnv(),
    locale: cfg.horizon.models.zcode_live.locale,
    ...(credentialsFile ? { credentialsFile } : {}),
    ...(credentialSecretFile ? { credentialSecretFile } : {}),
  };
  const executorCatalog = catalogFile && catalog ? catalogForRole(catalogFile, catalog, executorAuth) : null;
  const adjudicatorCatalog =
    catalogFile && catalog && hasAdjudicatorFile ? catalogForRole(catalogFile, catalog, adjudicatorAuth) : executorCatalog;
  const catalogOption = (c: { file: string } | null) => (c ? { builtinProviderConfigFile: c.file } : {});
  const base: AdapterSet = {
    primary: new ZCodeAdapter(
      { ...shared, ...catalogOption(executorCatalog), mode: live.executorMode, disallowedTools: tools.executor, providerConfigFile: executorProvider ?? undefined, model: cfg.horizon.mea.primary_model },
      "-executor",
    ),
    secondary: new ZCodeAdapter(
      { ...shared, ...catalogOption(adjudicatorCatalog), mode: live.adjudicatorMode, disallowedTools: tools.adjudicator, providerConfigFile: adjudicatorProvider ?? undefined, model: cfg.horizon.mea.secondary_model },
      "-adjudicator",
    ),
    // Without a premium planner the intake expansion runs on the GLM lane as
    // well — in plan mode, so the planner can never mutate the workspace.
    planner: new ZCodeAdapter(
      { ...shared, ...catalogOption(executorCatalog), mode: "plan", disallowedTools: tools.planner, providerConfigFile: executorProvider ?? undefined, model: cfg.horizon.mea.primary_model },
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
  const premiumPlanner = adapters.planner !== glmPlanner;
  const authLine =
    executorAuth.kind === "account"
      ? `AUTH: coding-plan login — ${executorAuth.providerId}/${executorAuth.modelId}, store ${credentialsFile}.`
      : executorAuth.kind === "api-key"
        ? `AUTH: API key in the provider config — ${executorAuth.providerId}/${executorAuth.modelId}.`
        : "AUTH: unresolved.";
  // Only account providers resolve against the catalog; a personal provider
  // lists its own models in the role file.
  const usesAccountProvider = executorAuth.kind === "account" || adjudicatorAuth.kind === "account";
  const catalogLines: string[] = catalogFile
    ? [
        `CATALOG: revision ${catalog?.revision ?? "?"} pinned — ${catalogFile}; sessions resolve their model against it.`,
        ...derivedCatalogNotes({ executorCatalog, adjudicatorCatalog: hasAdjudicatorFile ? adjudicatorCatalog : null }, { executorAuth, adjudicatorAuth }),
      ]
    : [];
  const catalogLine = catalogFile
    ? catalogLines.join("\n")
    : usesAccountProvider
      ? "WARNING: no catalog pinned (models.zcode_live.builtin_provider_config_file) — every session resolves its model against the catalog bundled with the CLI, which refreshes only after start; a model missing there is substituted, and the episode then fails on the stream's model after the spend."
      : "CATALOG: not needed — the selected providers list their own models in the role file.";

  const probeTargets: { label: AuthProbe["label"]; file: string; catalog: { file: string } | null }[] = [
    { label: "executor", file: executorProvider!, catalog: executorCatalog },
  ];
  if (adjudicatorProvider && adjudicatorProvider !== executorProvider) {
    probeTargets.push({ label: "adjudicator", file: adjudicatorProvider, catalog: adjudicatorCatalog });
  }
  // The premium lane is probed too: a wrong key, model id or reasoning effort is
  // caught here rather than at a run's first planning call.
  const premiumTargets = (["planner", "auditor"] as const)
    .map((role) => ({ role, adapter: role === "planner" ? adapters.planner : adapters.auditor }))
    .filter((t): t is { role: "planner" | "auditor"; adapter: AgentAdapter } => Boolean(t.adapter) && isPremiumAdapter(t.adapter!));
  const authProbe = async (): Promise<AuthProbe[]> => {
    const probes: AuthProbe[] = [];
    for (const target of premiumTargets) {
      const result = await target.adapter.runEpisode(AUTH_PROBE_PROMPT, { cwd: os.tmpdir(), env: {} }, { max_duration_seconds: 60 });
      probes.push({ label: `${target.role} (premium)`, providerFile: "(premium lane — no provider file)", result });
    }
    for (const target of probeTargets) {
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-horizon-probe-"));
      try {
        // The probe proves credentials and model, not tools: keep the tools every role has in common.
        const probe = new ZCodeAdapter(
          { ...shared, ...catalogOption(target.catalog), mode: "plan", disallowedTools: baseTools, providerConfigFile: target.file },
          "-probe",
        );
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
      catalogLine,
      `TOOLS: executor keeps its tools minus ${tools.executor === "" ? "nothing" : describeRemoved(tools.executor, baseTools)}; ` +
        `adjudicator minus ${describeRemoved(tools.adjudicator, baseTools)}; planner ${tools.planner === ALL_SESSION_TOOLS ? "gets none (the expansion needs none)" : `minus ${describeRemoved(tools.planner, baseTools)}`}.`,
      `BUDGET: governor on — ${
        capGlobal !== null ? `global daily cap ${capGlobal} PEC shared by all runs` : `per-run cap ${perRunCap} PEC (envelope budget_cap_pec)`
      }; ledger persisted to autonomy/usage-ledger.jsonl.`,
      `OFF-PEAK: deferral ${defer ? "on" : "OFF"} — ${peak.is_peak ? "peak now" : "off-peak now"} (${peak.label}); peak_idle_policy=${cfg.horizon.budget.peak_idle_policy}.`,
      ...(note ? [note] : []),
      ...(hasAdjudicatorFile
        ? []
        : ["WARNING: no adjudicator provider config — the adjudicator runs on the executor's provider file (role separation by model is lost)."]),
    ],
  };
}

/** Where `horizon catalog --refresh` lets the CLI fetch the current catalog: a
 * persistent data dir, so the download outlives the session that triggered it. */
export const CATALOG_SEED_DIR = "state/zcode-catalog-seed";
/** Where the catalog is pinned when models.zcode_live.builtin_provider_config_file is empty. */
export const DEFAULT_CATALOG_FILE = "state/zcode-builtin.json";

function newestFileUnder(root: string, name: string): string | null {
  const found: { file: string; mtime: number }[] = [];
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === name) found.push({ file: full, mtime: fs.statSync(full).mtimeMs });
    }
  };
  walk(root);
  found.sort((a, b) => b.mtime - a.mtime);
  return found[0]?.file ?? null;
}

function derivedCatalogNotes(
  catalogs: { executorCatalog: { file: string; derived: boolean } | null; adjudicatorCatalog: { file: string; derived: boolean } | null },
  auths: { executorAuth: ProviderAuth; adjudicatorAuth: ProviderAuth },
): string[] {
  const notes: string[] = [];
  for (const label of ["executor", "adjudicator"] as const) {
    const catalog = label === "executor" ? catalogs.executorCatalog : catalogs.adjudicatorCatalog;
    const auth = label === "executor" ? auths.executorAuth : auths.adjudicatorAuth;
    if (catalog?.derived) {
      notes.push(
        `CATALOG: the ${label} runs ${auth.kind === "account" ? auth.modelId : ""} through a copy with it listed first — ${catalog.file} ` +
          "(a headless session can only run the first-listed model of its provider).",
      );
    }
  }
  return notes;
}

function fileSafe(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]+/g, "_");
}

/** Same members, `first` moved to the front of `providerId`'s list. Written
 * atomically, and only when the target is missing or differs. */
export function writeCatalogWithFirst(pinned: string, target: string, providerId: string, first: string): void {
  const catalog = JSON.parse(fs.readFileSync(pinned, "utf8")) as {
    config: {
      providerConfigRules: { providerRules: { providerId: string; config: { builtinModelIds: string[] } }[] };
      modelConfigRules?: { builtinProviderModelRules?: { providerId: string; modelId: string }[] };
    };
  };
  for (const rule of catalog.config.providerConfigRules.providerRules) {
    if (rule.providerId !== providerId) continue;
    rule.config.builtinModelIds = [first, ...rule.config.builtinModelIds.filter((id) => id !== first)];
  }
  const modelRules = catalog.config.modelConfigRules?.builtinProviderModelRules;
  const rank = (rule: { providerId: string; modelId: string }): number => (rule.providerId !== providerId ? 0 : rule.modelId === first ? -1 : 1);
  modelRules?.sort((a, b) => rank(a) - rank(b));
  const text = JSON.stringify(catalog);
  if (fs.existsSync(target) && fs.readFileSync(target, "utf8") === text) return;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, target);
}

/** The catalog a role's sessions resolve against. A headless `-p` session can
 * only run the FIRST model listed for its provider — verified live (zcode
 * 0.18.0): with GLM-5.4 listed first, asking for GLM-5.3 or GLM-5.3-Flash ran
 * GLM-5.4; with GLM-5.3 listed first, GLM-5.3 ran. A role that wants another
 * model therefore gets its own copy of the pinned catalog with that model moved
 * to the front. */
export function catalogForRole(pinned: string, catalog: ProviderCatalog, auth: ProviderAuth): { file: string; derived: boolean } {
  if (auth.kind !== "account") return { file: pinned, derived: false };
  const members = catalog.members.get(auth.providerId);
  if (!members || members[0] === auth.modelId) return { file: pinned, derived: false };
  const file = path.join(path.dirname(pinned), `role-${fileSafe(auth.providerId)}-${fileSafe(auth.modelId)}.json`);
  writeCatalogWithFirst(pinned, file, auth.providerId, auth.modelId);
  return { file, derived: true };
}

/** Refresh the pinned catalog. One authenticated call in a persistent data dir
 * makes the CLI fetch the current catalog from the CDN there; the newest
 * catalog under that dir is then copied to the pinned path. Run it after
 * installing or upgrading the CLI and whenever a role file selects a newer
 * model. Costs one trivial call. */
export async function refreshCatalog(
  cfg: Config,
  flags: RuntimeFlags,
): Promise<{ path: string; from: number | null; to: number | null; call: EpisodeResult }> {
  const live = resolveLiveConfig(cfg, flags);
  const abs = (file: string): string => (path.isAbsolute(file) ? file : path.resolve(cfg.root, file));
  const bin = resolveZcodeBin(live.zcodeBin);
  if (!bin) throw new Error(`zcode binary "${live.zcodeBin}" not found`);
  const executorProvider = live.executorProvider ? abs(live.executorProvider) : null;
  if (!executorProvider || !fs.existsSync(executorProvider)) {
    throw new Error("no executor provider config — set models.zcode_live.provider_config_file");
  }
  const target = live.builtinProviderConfigFile ? abs(live.builtinProviderConfigFile) : abs(DEFAULT_CATALOG_FILE);
  const from = readCatalog(target)?.revision ?? null;
  const seedRoot = abs(CATALOG_SEED_DIR);
  fs.mkdirSync(seedRoot, { recursive: true });
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-horizon-catalog-"));
  let call: EpisodeResult;
  try {
    // No pinned catalog here on purpose: this session has to start from the
    // bundled one and fetch the current revision.
    const session = new ZCodeAdapter(
      {
        bin,
        mode: "plan",
        providerConfigFile: executorProvider,
        dataBaseRoot: seedRoot,
        baseEnv: minimalEnv(),
        locale: cfg.horizon.models.zcode_live.locale,
        disallowedTools: live.disallowedTools === null ? DEFAULT_DISALLOWED_TOOLS : live.disallowedTools,
        ...(live.credentialsFile ? { credentialsFile: abs(live.credentialsFile) } : {}),
        ...(live.credentialSecretFile ? { credentialSecretFile: abs(live.credentialSecretFile) } : {}),
      },
      "-catalog",
    );
    call = await session.runEpisode(AUTH_PROBE_PROMPT, { cwd, env: {} }, { max_duration_seconds: AUTH_PROBE_SECONDS });
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
  const fetched = newestFileUnder(seedRoot, "zcode-builtin.json");
  if (!fetched) throw new Error(`the CLI wrote no catalog under ${seedRoot} (${call.status}: ${call.error ?? "no error reported"})`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(fetched, target);
  return { path: target, from, to: readCatalog(target)?.revision ?? null, call };
}

/** `horizon catalog`: what is pinned, and whether each role's model resolves to itself. */
export function catalogReport(cfg: Config, flags: RuntimeFlags): { lines: string[]; ok: boolean } {
  const live = resolveLiveConfig(cfg, flags);
  const abs = (file: string): string => (path.isAbsolute(file) ? file : path.resolve(cfg.root, file));
  if (!live.builtinProviderConfigFile) {
    return {
      lines: [
        "CATALOG: none pinned — set models.zcode_live.builtin_provider_config_file. Until then every session resolves its model against the catalog bundled with the CLI, which refreshes only after start.",
      ],
      ok: false,
    };
  }
  const file = abs(live.builtinProviderConfigFile);
  const catalog = readCatalog(file);
  if (!catalog) return { lines: [`CATALOG: ${file} not found or not readable — run: horizon catalog --refresh`], ok: false };
  const lines = [`CATALOG: revision ${catalog.revision} — ${file}`];
  let ok = true;
  const roles: ["executor" | "adjudicator", string | null, string][] = [
    ["executor", live.executorProvider, cfg.horizon.mea.primary_model],
    ["adjudicator", live.adjudicatorProvider || live.executorProvider, cfg.horizon.mea.secondary_model],
  ];
  for (const [label, provider, roleLabel] of roles) {
    if (label === "adjudicator" && !live.adjudicatorProvider) {
      lines.push("  adjudicator: no separate provider config — runs on the executor's file");
      continue;
    }
    const providerFile = provider ? abs(provider) : null;
    if (!providerFile || !fs.existsSync(providerFile)) {
      lines.push(`  ${label}: provider config not found`);
      ok = false;
      continue;
    }
    const auth = readProviderAuth(providerFile);
    const problem = modelProblem(label, auth, roleLabel, catalog);
    if (problem) {
      lines.push(`  ${label}: ${problem}`);
      ok = false;
    } else if (auth.kind === "unknown") {
      lines.push(`  ${label}: selection unresolved`);
    } else {
      const via = catalogForRole(file, catalog, auth);
      lines.push(
        `  ${label}: ${auth.providerId}/${auth.modelId} — resolves to that model` +
          (via.derived ? ` (through a copy with it listed first: ${via.file})` : " (listed first)"),
      );
    }
  }
  return { lines, ok };
}
