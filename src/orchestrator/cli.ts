// CLI — goal-v3 §14: mirrors the HTTP API plus `horizon start "<sentence>"`.
//
// Adapter selection lives in ./live.ts and follows config `models.mode`: mock
// by default (zero model spend), "zcode-live" for real ZCode episodes with the
// budget governor and off-peak deferral wired in. The banner printed at startup
// names the adapter so a mock run can never be mistaken for a live one.

import fs from "node:fs";
import path from "node:path";
import { loadConfig, type Config } from "../config.ts";
import { MockAdapter } from "../models/mock.ts";
import { RunService } from "../api/runs.ts";
import { createServer } from "./server.ts";
import { catalogReport, refreshCatalog, runtimeFlags, selectRuntime, type RuntimeSelection } from "./live.ts";
import { classifyProviderFailure } from "../models/failure-classify.ts";
import { ledgerFile, readLedgerEntries } from "../budget/ledger-file.ts";
import { nextWindowBoundary, peakStatusNow, sgtParts } from "../budget/window.ts";

interface CliArgs {
  command: string;
  positional: string[];
  flags: Record<string, string>;
}

function parseArgs(argv: string[]): CliArgs {
  const [command = "help", ...rest] = argv;
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq > 0) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const value = rest[i + 1];
        if (value !== undefined && !value.startsWith("--")) {
          flags[arg.slice(2)] = value;
          i++;
        } else {
          flags[arg.slice(2)] = "true";
        }
      }
    } else {
      positional.push(arg);
    }
  }
  return { command: command!, positional, flags };
}

function usage(): string {
  return [
    "zcode-horizon CLI",
    "",
    '  horizon start "<one-sentence objective>" [--root DIR]   # gate-3 entry; returns a run id in <10s',
    "  horizon serve [--port 8790] [--host ADDR] [--root DIR]    # signed HTTP API for the Rakazo bridge",
    "  horizon status <run_id>,",
    "  horizon handoff <run_id>,",
    '  horizon amend <run_id> "<amendment text>"',
    "  horizon pause <run_id> | resume <run_id> | stop <run_id>",
    "  horizon stop-all",
    "  horizon budget",
    "  horizon preflight               # live mode: binary, provider config, credentials, + one authenticated call",
    "  horizon catalog [--refresh]     # the pinned model catalog; --refresh fetches the current one (one small call)",
    "",
    "Execution mode is a config switch, not a flag: config/horizon.config.json → models.mode.",
    '  "mock" (default)      offline gates on the mock adapter: zero model spend (goal §15).',
    '  "zcode-live"         every episode is a headless ZCode session (spends plan quota); the budget',
    "                       governor and off-peak deferral are wired in, and the startup banner says so.",
    "                       Requires models.zcode_live.provider_config_file (coding-plan login or API key —",
    "                       see docs/coding-plan-login.md).",
    "  --zcode-bin PATH                 zcode binary for this process (default: models.zcode_live.bin, then PATH)",
    "  --executor-provider FILE         ZCode personal provider config for executors",
    "  --adjudicator-provider FILE      same for the adjudicator (the other model)",
    "  --probe                          before serve/start: one authenticated call per provider file; refuse to run if it fails",
    "  --no-defer / --defer             off-peak deferral off / on (default: config, on when live)",
    "",
    "  HORIZON_ZCODE_BIN, HORIZON_ZCODE_PROVIDER_CONFIG_FILE, HORIZON_ZCODE_ADJUDICATOR_PROVIDER_CONFIG_FILE,",
    "  HORIZON_ZCODE_CREDENTIALS_FILE   same overrides via the environment (flags win).",
  ].join("\n");
}

export function main(argv: string[]): number {
  const args = parseArgs(argv);
  const root = path.resolve(args.flags["root"] ?? process.env["HORIZON_ROOT"] ?? process.cwd());
  if (!fs.existsSync(path.join(root, "config/horizon.config.json"))) {
    console.error(`no config under ${root}; pass --root or set HORIZON_ROOT`);
    return 2;
  }
  const cfg = loadConfig(root);

  switch (args.command) {
    case "start": {
      if (args.flags["live"]) {
        console.error('live execution is a config switch: models.mode="zcode-live" (+ models.zcode_live.*) in config/horizon.config.json — not a CLI flag; costs real quota');
        return 1;
      }
      void startCommand(args, cfg, root).then(
        (code) => process.exit(code),
        (err: unknown) => {
          console.error(err instanceof Error ? err.stack : String(err));
          process.exit(1);
        },
      );
      return -1; // exit decided asynchronously
    }
    case "serve": {
      if (args.flags["live"]) {
        console.error('live execution is a config switch: models.mode="zcode-live" (+ models.zcode_live.*) in config/horizon.config.json — not a CLI flag; costs real quota');
        return 1;
      }
      void serveCommand(args, cfg, root).catch((err: unknown) => {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      });
      return -1; // keep serving until signal
    }
    case "dry-run": {
      void import("./dry-run.ts").then(({ dryRun }) => dryRun()).then((code) => process.exit(code));
      return -1;
    }
    case "simulate": {
      const rest = process.argv.slice(process.argv.indexOf("simulate") + 1);
      void import("./simulate.ts").then(({ simulateCli }) => simulateCli(rest)).then((code) => process.exit(code));
      return -1;
    }
    case "status": {
      const service = coldService(cfg, root);
      void service
        .status(args.positional[0] ?? "")
        .then((lines) => {
          process.stdout.write(lines.join("\n") + "\n");
          process.exit(0);
        })
        .catch((err: unknown) => {
          console.error(String(err));
          process.exit(1);
        });
      return -1;
    }
    case "stop": {
      console.error("stop requires a live service in-process; use `serve` + POST /runs/:id/stop, or stop-all via the supervisor");
      return 1;
    }
    case "budget": {
      const now = new Date();
      const entries = readLedgerEntries(ledgerFile(root));
      const sgtShift = 8 * 3_600_000;
      const dayStart = Math.floor((now.getTime() + sgtShift) / 86_400_000) * 86_400_000 - sgtShift;
      const today = entries.filter((e) => new Date(e.ts).getTime() >= dayStart);
      const sum = (list: typeof entries, key: "pec" | "billed_credits"): number =>
        Math.round(list.reduce((n, e) => n + e[key], 0) * 10_000) / 10_000;
      const byRun: Record<string, number> = {};
      for (const e of entries) byRun[e.run_id] = Math.round(((byRun[e.run_id] ?? 0) + e.pec) * 10_000) / 10_000;
      console.log(
        JSON.stringify(
          {
            mode: entries.length > 0 ? "live ledger found" : "mock (no ledger entries — no model calls recorded)",
            config_mode: cfg.horizon.models.mode,
            peak_or_offpeak: peakStatusNow(now, cfg.rateCalendar),
            next_window: nextWindowBoundary(now, cfg.rateCalendar),
            caps: {
              global_daily_cap_pec: cfg.horizon.budget.global_daily_cap_pec,
              per_run_cap_pec: cfg.defaultEnvelope.budget_cap_pec,
            },
            ledger: {
              entries: entries.length,
              pec_total: sum(entries, "pec"),
              billed_credits_total: sum(entries, "billed_credits"),
              entries_today_sgt: today.length,
              pec_today_sgt: sum(today, "pec"),
              by_run: byRun,
            },
          },
          null,
          2,
        ),
      );
      return 0;
    }
    case "preflight": {
      void preflightCommand(args, cfg).then(
        (code) => process.exit(code),
        (err: unknown) => {
          console.error(err instanceof Error ? err.message : String(err));
          process.exit(1);
        },
      );
      return -1; // exit decided asynchronously
    }
    case "catalog": {
      void catalogCommand(args, cfg)
        .then((code) => process.exit(code))
        .catch((err: unknown) => {
          console.error(err instanceof Error ? err.message : String(err));
          process.exit(1);
        });
      return -1; // exit decided asynchronously
    }
    case "help":
    default:
      console.log(usage());
      return 0;
  }
}

/** Select the runtime or fail loudly; never a silent fallback to mock. */
async function selectOrExit(args: CliArgs, cfg: Config): Promise<RuntimeSelection | null> {
  try {
    return await selectRuntime(cfg, runtimeFlags(args.flags));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return null;
  }
}

/** One authenticated call per provider file. Returns true only when the probe
 * ran and failed. `zcode --version` and the static checks prove the binary and
 * the files, not that a session can reach a model AS the requested model — the
 * CLI substitutes silently, so the stream's model is what counts. */
export async function runAuthProbe(runtime: RuntimeSelection, log: (line: string) => void): Promise<boolean> {
  let failed = false;
  for (const probe of await runtime.authProbe!()) {
    const { result } = probe;
    const passed = result.status === "done" && !result.error;
    // A plan whose allowance is used up is not a broken credential: episodes park
    // until the provider's reset, which the governor tracks by itself. Anything
    // else that fails here refuses to run.
    const failure = passed
      ? null
      : classifyProviderFailure({
          status: result.status,
          error: result.error,
          actions_log: result.actions_log,
          exit_code: typeof result.metadata["exit_code"] === "number" ? (result.metadata["exit_code"] as number) : undefined,
        });
    const parked = failure?.kind === "quota";
    if (!passed && !parked) failed = true;
    const usage = result.metadata["usage"] as { input_tokens?: number; output_tokens?: number; cached_tokens?: number } | undefined;
    const ran = String(result.metadata["model"] ?? "an unreported model");
    const requested = String(result.metadata["requested_model"] ?? result.metadata["model"] ?? "unspecified");
    const answer = JSON.stringify(String(result.metadata["report"] ?? "").trim().slice(0, 40));
    const resetAt = failure?.reset_at ? Date.parse(failure.reset_at) : Number.NaN;
    log(
      parked
        ? `PROBE ${probe.label}: plan quota exhausted — episodes park until the provider's reset` +
            (Number.isFinite(resetAt) ? ` at ${sgtParts(new Date(resetAt)).iso_sgt} Asia/Singapore` : "") +
            ` (${failure?.message ?? ""})`
        : passed
        ? `PROBE ${probe.label}: authenticated — ran ${ran} (requested ${requested}); answered ${answer} in ${result.duration_ms}ms` +
            (usage ? ` (tokens in ${usage.input_tokens ?? 0}, cached ${usage.cached_tokens ?? 0}, out ${usage.output_tokens ?? 0})` : "")
        : `PROBE ${probe.label}: FAILED — ${result.error ?? result.status}` +
            `\n  requested ${requested}; the stream reports ${ran}` +
            `\n  provider file: ${probe.providerFile}\n  stderr: ${String(result.metadata["stderr_tail"] ?? "").trim().slice(-600)}`,
    );
  }
  if (failed) log("PREFLIGHT: FAILED — these credentials cannot run the requested models; refusing to run as live.");
  return failed;
}

/** `horizon catalog [--refresh]`: the pinned catalog and whether each role's model resolves to itself. */
async function catalogCommand(args: CliArgs, cfg: Config): Promise<number> {
  if (args.flags["refresh"] === "true") {
    const refreshed = await refreshCatalog(cfg, runtimeFlags(args.flags));
    console.log(
      `CATALOG: refreshed — revision ${refreshed.from ?? "none"} → ${refreshed.to ?? "?"}; pinned at ${refreshed.path} ` +
        `(trigger call ${refreshed.call.status}${refreshed.call.error ? `: ${refreshed.call.error}` : ""}).`,
    );
  }
  const report = catalogReport(cfg, runtimeFlags(args.flags));
  for (const line of report.lines) console.log(line);
  return report.ok ? 0 : 1;
}

/** `horizon preflight`: the static checks plus the authenticated call. */
async function preflightCommand(args: CliArgs, cfg: Config): Promise<number> {
  const runtime = await selectOrExit(args, cfg);
  if (!runtime) return 1;
  for (const line of runtime.banner) console.log(line);
  if (!runtime.authProbe) {
    console.log('PREFLIGHT: mock — nothing to authenticate. Set models.mode="zcode-live" to probe a real provider.');
    return 0;
  }
  return (await runAuthProbe(runtime, console.log)) ? 1 : 0;
}

/** --probe (or models.zcode_live.probe_on_boot) before serve/start in live mode. */
async function probeOrFail(runtime: RuntimeSelection, args: CliArgs, cfg: Config, log: (line: string) => void): Promise<boolean> {
  const wanted = args.flags["probe"] === "true" || cfg.horizon.models.zcode_live.probe_on_boot;
  return runtime.mode === "live" && wanted && runtime.authProbe ? runAuthProbe(runtime, log) : false;
}

async function startCommand(args: CliArgs, cfg: Config, root: string): Promise<number> {
  const text = args.positional.join(" ").trim();
  if (!text) {
    console.error('usage: horizon start "<one-sentence objective>"');
    return 2;
  }
  const runtime = await selectOrExit(args, cfg);
  if (!runtime) return 1;
  for (const line of runtime.banner) console.error(line);
  if (await probeOrFail(runtime, args, cfg, console.error)) return 1;

  const started = Date.now();
  const service = new RunService(cfg, runtime.adapters, { runsRoot: path.join(root, "runs"), ...runtime.serviceOptions });
  const handle = service.createOperatorRun({ text, chat_id: "cli", sender_id: "cli-operator" });
  // Fast ack already satisfied: print the run id immediately (goal §2.2).
  process.stdout.write(
    `${JSON.stringify({ run_id: handle.run_id, provisional_brief: { run_id: handle.run_id, text: handle.provisional_brief.text, workspace: handle.provisional_brief.workspace, workspace_kind: handle.provisional_brief.workspace_kind } }, null, 2)}\n`,
  );
  const ackMs = Date.now() - started;
  const { degraded } = await service.waitForExpansion(handle.run_id);
  // Status goes to stderr so stdout stays pure JSON (the bridge reads
  // only the ack object from stdout; goal §2.2).
  const lines = await service.status(handle.run_id);
  process.stderr.write(
    ["", ...lines, "", `expansion: ${degraded ? "DEGRADED (provisional brief in use)" : "complete"}`, `ack latency: ${ackMs}ms (deadline ${cfg.horizon.chat.ack_deadline_ms}ms)`].join("\n") + "\n",
  );
  const deferred = service.deferredCount(handle.run_id);
  if (deferred > 0) {
    process.stderr.write(`${deferred} probe(s) are deferred to the next off-peak window; this process exits now — run \`serve\` to keep them alive.\n`);
  }
  return 0;
}

async function serveCommand(args: CliArgs, cfg: Config, root: string): Promise<void> {
  const runtime = await selectOrExit(args, cfg);
  if (!runtime) process.exit(1);
  for (const line of runtime.banner) console.log(line);
  if (await probeOrFail(runtime, args, cfg, console.log)) process.exit(1);
  const service = new RunService(cfg, runtime.adapters, { runsRoot: path.join(root, "runs"), ...runtime.serviceOptions });
  const port = Number(args.flags["port"] ?? 8790);
  const host = args.flags["host"] ?? "127.0.0.1";
  await createServer(cfg, service, { port, host });
  console.log(
    `zcode-horizon API listening on http://${host}:${port} (adapter: ${runtime.mode}; HMAC-signed; senders: ${
      cfg.horizon.allowed_senders.length ? cfg.horizon.allowed_senders.join(",") : "(none — config.allowed_senders is empty)"
    })`,
  );
}

function coldService(cfg: Config, root: string): RunService {
  return new RunService(cfg, { primary: new MockAdapter(), secondary: new MockAdapter() }, { runsRoot: path.join(root, "runs") });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const code = main(process.argv.slice(2));
  if (code >= 0) process.exit(code);
} else {
  // Imported (tests): expose main without executing.
  void main;
}
