// Event log — goal-v3 §14.
//
// `state/events.jsonl`, one JSON object per line:
//   - JSON-schema validated (zod envelope + per-type payload requirements)
//   - `schema_version` on every line
//   - per-run monotonic `seq`
//   - single writer (the orchestrator process holds the host pidfile; the log
//     additionally serializes appends in-process)
//   - fsync per append

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

export const EVENT_NAMES = [
  "INTAKE_RECEIVED",
  "INTAKE_REJECTED",
  "INTAKE_DEGRADED",
  "BRIEF_EXPANDED",
  "RUN_STARTED",
  "PROBE_PROPOSED",
  "CONTRACT_ISSUED",
  "DISPATCH",
  "CLAIM",
  "HEARTBEAT",
  "LEASE_EXPIRED",
  "COLLISION",
  "PROBE_KILLED",
  "EXECUTOR_REPORT",
  "RESULT_WRITTEN",
  "AUDIT_REPORT",
  "DIRECTOR_DECISION",
  "INTEGRITY_VIOLATION",
  "ADJUDICATED",
  "STATE_UPDATED",
  "REPLICATION_REQUIRED",
  "MERGED",
  "PRUNED",
  "TRANSFER_NOTE",
  "TOOLCHAIN_UNAVAILABLE",
  "TOOLCHAIN_PROVISIONED",
  "ENVELOPE_SUBSTITUTE",
  "OUT_OF_ENVELOPE",
  "AMENDMENT_PROPOSED",
  "AMENDMENT_RATIFIED",
  "AMENDMENT_ROLLED_BACK",
  "AMENDMENT_VETOED",
  "CONTROL_COMMAND",
  "CONTROL_RECEIPT",
  "SUCCESSOR_OBJECTIVE",
  "OBJECTIVE_ABANDONED",
  "BUDGET_STATE",
  "USAGE_PROBE_FAIL",
  "PROVIDER_FAILURE",
  "MODEL_CALL",
  "BUDGET_LEDGER",
  "BUDGET_EXHAUSTED",
  "BUDGET_RESUMED",
  "OFFPEAK_DEFERRED",
  "OFFPEAK_PROMOTED",
  "OFFPEAK_PRESTAGED",
  "OFFPEAK_WINDOW_OPEN",
  "OFFPEAK_WINDOW_CLOSED",
  "RATE_CALENDAR_UPDATED",
  "IDLE_EXHAUSTED",
  "WATCHDOG_TRIP",
  "HONEYTOKEN_TOUCHED",
  "BLOCKED",
  "CHECKPOINT",
  "DREAM_SYNC",
  "SIM_RECORD",
  "HANDOFF",
  "PAUSED",
  "RESUMED",
  "ESCALATION",
  "RUN_STOPPED",
] as const;

export type EventName = (typeof EVENT_NAMES)[number];

export const EVENT_SCHEMA_VERSION = 1;

export const EventEnvelopeSchema = z.object({
  schema_version: z.literal(EVENT_SCHEMA_VERSION),
  seq: z.number().int().nonnegative(),
  ts: z.string(),
  run_id: z.string().min(1),
  type: z.enum(EVENT_NAMES),
  payload: z.record(z.unknown()),
});

export type Event = z.infer<typeof EventEnvelopeSchema>;

/** Core events carry mandatory payload keys; validation fails closed on append. */
const PAYLOAD_REQUIRED: Partial<Record<EventName, string[]>> = {
  INTAKE_RECEIVED: ["sender_id", "chat_id", "text"],
  INTAKE_REJECTED: ["reason"],
  RUN_STARTED: ["workspace"],
  BRIEF_EXPANDED: ["intake_model"],
  CONTRACT_ISSUED: ["contract_sha256"],
  PROBE_PROPOSED: ["probe_id", "probe_class", "anchor"],
  DISPATCH: ["probe_id", "role"],
  CLAIM: ["probe_id", "lease_expires_at"],
  EXECUTOR_REPORT: ["probe_id", "outcome"],
  AUDIT_REPORT: ["probe_id", "completion"],
  ADJUDICATED: ["probe_id", "verdict"],
  STATE_UPDATED: ["records_updated"],
  INTEGRITY_VIOLATION: ["paths"],
  RUN_STOPPED: ["reason"],
  CONTROL_COMMAND: ["command", "revision"],
  CONTROL_RECEIPT: ["command", "revision", "status"],
  CHECKPOINT: ["epoch"],
  PAUSED: ["by"],
  RESUMED: ["by"],
  WATCHDOG_TRIP: ["rule"],
  MODEL_CALL: ["model", "role", "input_tokens", "output_tokens", "cached_tokens"],
  BUDGET_STATE: ["state"],
  BUDGET_LEDGER: ["probe_id", "role", "model", "pec"],
  BUDGET_EXHAUSTED: ["probe_id"],
  BUDGET_RESUMED: ["probe_id"],
  DIRECTOR_DECISION: ["round", "route"],
  OFFPEAK_DEFERRED: ["probe_id", "probe_class", "reason"],
  OFFPEAK_PROMOTED: ["probe_id", "reason"],
  OFFPEAK_WINDOW_OPEN: ["boundary"],
  OFFPEAK_WINDOW_CLOSED: ["boundary"],
  HANDOFF: ["reason"],
  ESCALATION: ["subject"],
  SUCCESSOR_OBJECTIVE: ["successor_id", "depth"],
};

export class EventPayloadError extends Error {}

export interface EventOptions {
  ts?: Date;
}

/** Append-only, fsync-per-append event log for one run. */
export class EventLog {
  private readonly file: string;
  private handle: fs.promises.FileHandle | null = null;
  private lastSeq = 0;
  private queue: Promise<void> = Promise.resolve();
  private readonly runId: string;

  constructor(runDir: string, runId: string) {
    this.file = path.join(runDir, "state/events.jsonl");
    this.runId = runId;
  }

  /** Scan existing log to recover the seq counter. Call before first append. */
  async open(): Promise<void> {
    await fsp.mkdir(path.dirname(this.file), { recursive: true });
    try {
      const raw = await fsp.readFile(this.file, "utf8");
      const lines = raw.split("\n");
      let lastGoodEnd = 0;
      let scanned = 0;
      for (const line of lines) {
        scanned += line.length + 1;
        const trimmed = line.trim();
        if (!trimmed) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          // Torn tail from a crash mid-write: truncate the file back to the
          // last complete record so the next append cannot follow garbage.
          continue;
        }
        const seq = (parsed as { seq?: unknown }).seq;
        if (typeof seq === "number" && seq > this.lastSeq) this.lastSeq = seq;
        lastGoodEnd = scanned;
      }
      if (raw.length > lastGoodEnd) {
        const handle = await fsp.open(this.file, "r+");
        try {
          await handle.truncate(lastGoodEnd);
        } finally {
          await handle.close();
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }

  /** Append one event; assigns the next monotonic seq and fsyncs. */
  async append(type: EventName, payload: Record<string, unknown>, opts: EventOptions = {}): Promise<Event> {
    const required = PAYLOAD_REQUIRED[type];
    if (required) {
      const missing = required.filter((key) => payload[key] === undefined);
      if (missing.length > 0) {
        throw new EventPayloadError(`${type} missing payload keys: ${missing.join(", ")}`);
      }
    }
    const base = {
      schema_version: EVENT_SCHEMA_VERSION,
      ts: (opts.ts ?? new Date()).toISOString(),
      run_id: this.runId,
      type,
      payload,
    };
    // Seq is allocated inside the write queue so concurrent appends can never
    // observe the same counter (seq allocation was previously outside).
    const run = this.queue.then(async () => {
      const event = EventEnvelopeSchema.parse({ ...base, seq: this.lastSeq + 1 });
      await this.writeLine(event);
      return event;
    });
    // Keep the chain alive on failure so one bad append cannot swallow the rest;
    // the error still propagates to this caller.
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return await run;
  }

  private async writeLine(event: Event): Promise<void> {
    if (!this.handle) {
      this.handle = await fsp.open(this.file, "a");
    }
    this.lastSeq = event.seq;
    await this.handle.write(JSON.stringify(event) + "\n");
    await this.handle.sync();
  }

  async close(): Promise<void> {
    await this.queue;
    if (this.handle) {
      await this.handle.close();
      this.handle = null;
    }
  }

  async readAll(): Promise<Event[]> {
    const raw = await fsp.readFile(this.file, "utf8");
    const events: Event[] = [];
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parsed = EventEnvelopeSchema.safeParse(JSON.parse(trimmed));
      if (parsed.success) events.push(parsed.data);
    }
    return events;
  }

  get seq(): number {
    return this.lastSeq;
  }
}

/** Validate an already-serialized event line against the schema (used by
 * tests and by the resume path to reject corrupt logs). */
export function validateEventLine(line: string): Event | null {
  const parsed = EventEnvelopeSchema.safeParse(JSON.parse(line));
  return parsed.success ? parsed.data : null;
}
