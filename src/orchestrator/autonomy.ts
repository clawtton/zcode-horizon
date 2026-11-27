// Autonomy audit trail and escalations — goal-v3 §3.6. `autonomy.md` logs
// every autonomous decision; `escalations.jsonl` collects what a human should
// eventually see. Rakazo pings only on the hard trips (§3.6) and never waits.

import fsp from "node:fs/promises";
import path from "node:path";

export async function appendAutonomyLine(file: string, line: string): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const stamped = `- ${new Date().toISOString()} ${line}\n`;
  await fsp.appendFile(file, stamped, "utf8");
}

export async function appendEscalation(file: string, subject: string, detail: string): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const record = { ts: new Date().toISOString(), subject, detail };
  await fsp.appendFile(file, JSON.stringify(record) + "\n", "utf8");
}
