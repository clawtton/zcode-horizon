import { describe, expect, it } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EventLog, EventPayloadError, EVENT_NAMES, validateEventLine } from "../src/orchestrator/event-log.ts";

async function tmpRun(): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "evlog-"));
  return dir;
}

describe("event log", () => {
  it("assigns per-run monotonic seq and fsyncs every append", async () => {
    const runDir = await tmpRun();
    const log = new EventLog(runDir, "r-1");
    await log.open();
    const e1 = await log.append("INTAKE_RECEIVED", { sender_id: "s", chat_id: "c", text: "t" });
    const e2 = await log.append("RUN_STARTED", { workspace: "/w" });
    expect(e1.seq).toBe(1);
    expect(e2.seq).toBe(2);
    await log.close();
    const raw = fs.readFileSync(path.join(runDir, "state/events.jsonl"), "utf8");
    const lines = raw.trim().split("\n");
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(validateEventLine(line)).not.toBeNull();
  });

  it("recovers the seq counter after restart (torn line tolerated)", async () => {
    const runDir = await tmpRun();
    const log = new EventLog(runDir, "r-1");
    await log.open();
    await log.append("INTAKE_RECEIVED", { sender_id: "s", chat_id: "c", text: "t" });
    await log.append("RUN_STARTED", { workspace: "/w" });
    await log.close();
    // Simulate a torn final write.
    fs.appendFileSync(path.join(runDir, "state/events.jsonl"), '{"schema_version":1,"seq":3,"ts":"x","run_i');
    const reopened = new EventLog(runDir, "r-1");
    await reopened.open();
    const e = await reopened.append("CHECKPOINT", { epoch: 0 });
    expect(e.seq).toBe(3);
    await reopened.close();
  });

  it("rejects events missing required payload keys (fail closed)", async () => {
    const runDir = await tmpRun();
    const log = new EventLog(runDir, "r-1");
    await log.open();
    await expect(log.append("RUN_STOPPED", {})).rejects.toBeInstanceOf(EventPayloadError);
    await expect(log.append("NOT_A_TYPE" as never, {})).rejects.toThrow();
    await log.close();
  });

  it("validates schema_version on every line", () => {
    expect(validateEventLine(JSON.stringify({ schema_version: 1, seq: 1, ts: "2026-11-28T00:00:00Z", run_id: "r", type: "CHECKPOINT", payload: { epoch: 1 } }))!.type).toBe("CHECKPOINT");
    expect(validateEventLine(JSON.stringify({ schema_version: 99, seq: 1, ts: "2026-11-28T00:00:00Z", run_id: "r", type: "CHECKPOINT", payload: {} }))).toBeNull();
  });

  it("declares all 59 event names (56 from the goal + 3 live budget/off-peak trail kinds)", () => {
    expect(EVENT_NAMES.length).toBe(59);
    for (const name of ["BUDGET_LEDGER", "BUDGET_EXHAUSTED", "OFFPEAK_PROMOTED"]) {
      expect(EVENT_NAMES).toContain(name);
    }
    for (const name of ["HONEYTOKEN_TOUCHED", "OFFPEAK_DEFERRED", "RATE_CALENDAR_UPDATED", "DREAM_SYNC", "RUN_STOPPED"]) {
      expect(EVENT_NAMES).toContain(name);
    }
  });
});
