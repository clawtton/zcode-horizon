// CLI — goal-v3 §14: mirrors the HTTP API plus `horizon start "<sentence>"`.

import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "../config.ts";
import { MockAdapter } from "../models/mock.ts";
import { RunService } from "../api/runs.ts";
import { createServer } from "./server.ts";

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
    "  horizon start \"<one-sentence objective>\" [--root DIR]   # gate-3 entry; returns a run id in <10s",
    "  horizon serve [--port 8790] [--root DIR]                # signed HTTP API for the Rakazo bridge",
    "  horizon status <run_id>",
    "  horizon handoff <run_id>",
    "  horizon amend <run_id> \"<amendment text>\"",
    "  horizon pause <run_id> | resume <run_id> | stop <run_id>",
    "  horizon stop-all",
    "  horizon budget",
    "",
    "All gates except `--live` run against the mock adapter (goal §15).",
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
      const text = args.positional.join(" ").trim();
      if (!text) {
        console.error('usage: horizon start "<one-sentence objective>"');
        return 2;
      }
      if (args.flags["live"]) {
        console.error("live mode requires the ZCode adapter + proxy (phase: src/models/zcode.ts); gate 8 is manual and spends budget");
        return 1;
      }
      const started = Date.now();
      const primary = new MockAdapter({ model: cfg.horizon.mea.primary_model });
      const secondary = new MockAdapter({ model: cfg.horizon.mea.secondary_model });
      const service = new RunService(cfg, { primary, secondary }, { runsRoot: path.join(root, "runs") });
      const handle = service.createOperatorRun({ text, chat_id: "cli", sender_id: "cli-operator" });
      // Fast ack already satisfied: print the run id immediately (goal §2.2).
      process.stdout.write(
        `${JSON.stringify({ run_id: handle.run_id, provisional_brief: { run_id: handle.run_id, text: handle.provisional_brief.text, workspace: handle.provisional_brief.workspace, workspace_kind: handle.provisional_brief.workspace_kind } }, null, 2)}\n`,
      );
      const ackMs = Date.now() - started;
      void service
        .waitForExpansion(handle.run_id)
        .then(async ({ degraded }) => {
          // Status goes to stderr so stdout stays pure JSON (the bridge reads
          // only the ack object from stdout; goal §2.2).
          const lines = await service.status(handle.run_id);
          process.stderr.write(
            [
              "",
              ...lines,
              "",
              `expansion: ${degraded ? "DEGRADED (provisional brief in use)" : "complete"}`,
              `ack latency: ${ackMs}ms (deadline ${cfg.horizon.chat.ack_deadline_ms}ms)`,
            ].join("\n") + "\n",
          );
          return service;
        })
        .then(() => 0)
        .catch((err: unknown) => {
          console.error(err instanceof Error ? err.stack : String(err));
          return 1;
        })
        .then((code) => process.exit(code ?? 0));
      return -1; // exit decided asynchronously
    }
    case "serve": {
      const service = new RunService(cfg, { primary: new MockAdapter({ model: cfg.horizon.mea.primary_model }), secondary: new MockAdapter({ model: cfg.horizon.mea.secondary_model }) }, { runsRoot: path.join(root, "runs") });
      const port = Number(args.flags["port"] ?? 8790);
      const host = args.flags["host"] ?? "127.0.0.1";
      createServer(cfg, service, { port, host });
      console.log(`zcode-horizon API listening on http://127.0.0.1:${port} (HMAC-signed; senders: ${cfg.horizon.allowed_senders.length ? cfg.horizon.allowed_senders.join(",") : "(none — config.allowed_senders is empty)"})`);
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
      void import("../budget/window.ts").then(({ nextWindowBoundary, peakStatusNow }) => {
        const now = new Date();
        console.log(JSON.stringify({ peak_or_offpeak: peakStatusNow(now, cfg.rateCalendar), next_window: nextWindowBoundary(now, cfg.rateCalendar) }, null, 2));
      });
      return 0;
    }
    case "help":
    default:
      console.log(usage());
      return 0;
  }
}

function coldService(cfg: ReturnType<typeof loadConfig>, root: string): RunService {
  return new RunService(cfg, { primary: new MockAdapter(), secondary: new MockAdapter() }, { runsRoot: path.join(root, "runs") });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const code = main(process.argv.slice(2));
  if (code >= 0) process.exit(code);
} else {
  // Imported (tests): expose main without executing.
  void main;
}
