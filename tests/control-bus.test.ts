import { describe, expect, it } from "vitest";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ControlBus } from "../src/orchestrator/control-bus.ts";

async function tmpRunDir(): Promise<string> {
  return fsp.mkdtemp(path.join(os.tmpdir(), "ctrlbus-"));
}

describe("control bus (goal §7)", () => {
  it("appends commands with monotonic revisions and one terminal receipt each", async () => {
    const runDir = await tmpRunDir();
    const bus = new ControlBus(runDir);
    const c1 = await bus.push("stop", "rakazo", { reason: "operator" });
    const c2 = await bus.push("amend", "rakazo", { amendment: "use bun instead" });
    expect(c2.revision).toBeGreaterThan(c1.revision);
    await bus.pushReceipt({ command_id: c1.id, revision: c1.revision, status: "applied", detail: "stopped" });
    expect(bus.commands()).toHaveLength(2);
    expect(bus.receipts()).toHaveLength(1);
    expect(bus.unreceipted().map((c) => c.id)).toEqual([c2.id]);
  });

  it("replays unreceipted commands after restart (crash survival)", async () => {
    const runDir = await tmpRunDir();
    const first = new ControlBus(runDir);
    const cmd = await first.push("pause", "rakazo", {});
    // No receipt written — process "crashes".
    const second = new ControlBus(runDir); // fresh instance, recovers revision counter
    const next = await second.push("resume", "rakazo", {});
    expect(next.revision).toBeGreaterThan(cmd.revision);
    expect(second.unreceipted().map((c) => c.kind)).toEqual(["pause", "resume"]);
  });

  it("rejects unknown command kinds (schema fail-closed)", async () => {
    const runDir = await tmpRunDir();
    const bus = new ControlBus(runDir);
    await expect(bus.push("explode" as never, "rakazo", {})).rejects.toThrow();
  });
});
