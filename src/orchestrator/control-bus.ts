// Portions derived from LongHorizon-Harness (MIT), src/lh_harness/supervisor/control_bus.py @ 6340303; see NOTICE.
//
// Control bus (goal-v3 §7): chat commands append to control/commands.jsonl
// with a monotonic revision; the worker writes one terminal receipt
// (applied | rejected | failed | cancelled) per command. A command without a
// receipt is replayed after restart, so stop/pause/amend survive crashes.
//
// Upstream serializes appends with an exclusive flock() on a separate lock
// file. Node has no fcntl flock, so the same mutual exclusion is provided by
// an O_EXCL lockfile carrying {pid, ts} with stale-lock takeover.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

export const CommandKindSchema = z.enum([
  "amend",
  "status",
  "pause",
  "resume",
  "stop",
  "envelope",
  "new_run",
]);
export type CommandKind = z.infer<typeof CommandKindSchema>;

export const CommandSchema = z.object({
  revision: z.number().int().nonnegative(),
  id: z.string(),
  kind: CommandKindSchema,
  sender: z.string(),
  issued_at: z.string(),
  /** Natural-language or structured body depending on kind. */
  body: z.union([z.string(), z.record(z.unknown())]),
});
export type Command = z.infer<typeof CommandSchema>;

export type ReceiptStatus = "applied" | "rejected" | "failed" | "cancelled";

export const ReceiptSchema = z.object({
  command_id: z.string(),
  revision: z.number().int().nonnegative(),
  status: z.enum(["applied", "rejected", "failed", "cancelled"]),
  detail: z.string(),
  ts: z.string(),
});
export type Receipt = z.infer<typeof ReceiptSchema>;

const LOCK_STALE_MS = 10_000;

export class Lockfile {
  private readonly lockPath: string;

  constructor(private readonly target: string) {
    this.lockPath = `${target}.lock`;
  }

  /** Acquire the lock with bounded retry; steals a lock held by a dead process
   * or older than LOCK_STALE_MS. */
  async acquire(timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        const handle = await fsp.open(this.lockPath, "wx");
        await handle.writeFile(JSON.stringify({ pid: process.pid, ts: Date.now() }));
        await handle.sync();
        await handle.close();
        return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        // Stale check.
        try {
          const raw = JSON.parse(await fsp.readFile(this.lockPath, "utf8")) as { pid: number; ts: number };
          const holderAlive = raw.pid === process.pid || (await processAlive(raw.pid));
          if (!holderAlive || Date.now() - raw.ts > LOCK_STALE_MS * 100) {
            await fsp.rm(this.lockPath, { force: true });
            continue;
          }
        } catch {
          await fsp.rm(this.lockPath, { force: true });
          continue;
        }
        if (Date.now() > deadline) throw new Error(`lock timeout: ${this.lockPath}`);
        await new Promise((r) => setTimeout(r, 25));
      }
    }
  }

  async release(): Promise<void> {
    await fsp.rm(this.lockPath, { force: true });
  }

  async withLock<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      await this.release();
    }
  }
}

async function processAlive(pid: number): Promise<boolean> {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Crash-safe command/receipt log for one run. */
export class ControlBus {
  private readonly commandsFile: string;
  private readonly receiptsFile: string;
  private readonly lock: Lockfile;
  private nextRevision = 0;

  constructor(runDir: string) {
    const controlDir = path.join(runDir, "control");
    fs.mkdirSync(controlDir, { recursive: true });
    this.commandsFile = path.join(controlDir, "commands.jsonl");
    this.receiptsFile = path.join(controlDir, "receipts.jsonl");
    this.lock = new Lockfile(this.commandsFile);
    this.nextRevision = this.maxRevision() + 1;
  }

  private maxRevision(): number {
    let max = -1;
    try {
      for (const line of fs.readFileSync(this.commandsFile, "utf8").split("\n")) {
        if (!line.trim()) continue;
        const parsed = CommandSchema.safeParse(JSON.parse(line));
        if (parsed.success && parsed.data.revision > max) max = parsed.data.revision;
      }
    } catch {
      /* fresh bus */
    }
    return max;
  }

  /** Append a command under the lock with a monotonic revision. */
  async push(kind: CommandKind, sender: string, body: Command["body"]): Promise<Command> {
    return this.lock.withLock(async () => {
      const command: Command = CommandSchema.parse({
        revision: this.nextRevision++,
        id: `cmd-${this.nextRevision}-${Math.random().toString(36).slice(2, 8)}`,
        kind,
        sender,
        issued_at: new Date().toISOString(),
        body,
      });
      const handle = await fsp.open(this.commandsFile, "a");
      await handle.write(JSON.stringify(command) + "\n");
      await handle.sync();
      await handle.close();
      return command;
    });
  }

  /** One terminal receipt per command (goal §7). */
  async pushReceipt(receipt: Omit<Receipt, "ts"> & { ts?: string }): Promise<Receipt> {
    const full: Receipt = ReceiptSchema.parse({ ...receipt, ts: receipt.ts ?? new Date().toISOString() });
    const handle = await fsp.open(this.receiptsFile, "a");
    await handle.write(JSON.stringify(full) + "\n");
    await handle.sync();
    await handle.close();
    return full;
  }

  commands(): Command[] {
    try {
      return fs
        .readFileSync(this.commandsFile, "utf8")
        .split("\n")
        .filter((l) => l.trim())
        .map((l) => CommandSchema.parse(JSON.parse(l)));
    } catch {
      return [];
    }
  }

  receipts(): Receipt[] {
    try {
      return fs
        .readFileSync(this.receiptsFile, "utf8")
        .split("\n")
        .filter((l) => l.trim())
        .map((l) => ReceiptSchema.parse(JSON.parse(l)));
    } catch {
      return [];
    }
  }

  /** Commands without a terminal receipt — replayed after restart (goal §7). */
  unreceipted(): Command[] {
    const seen = new Set(this.receipts().map((r) => r.command_id));
    return this.commands().filter((c) => !seen.has(c.id));
  }
}
