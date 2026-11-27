// Lifecycle — goal-v3 §12.1 (ported from upstream supervisor/lifecycle.py
// semantics): resume epochs. Each resume increments `resume_epoch` so stale
// workers from an earlier epoch cannot write. A single orchestrator process
// per host is enforced with a pidfile lock (goal §7).

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { writeAtomic } from "../mea/types.ts";

export interface LifecycleState {
  resume_epoch: number;
  last_resumed_at: string;
  live_runs: string[];
}

export class Lifecycle {
  private readonly file: string;
  private readonly pidFile: string;

  constructor(private readonly root: string) {
    this.file = path.join(root, "state/lifecycle.json");
    this.pidFile = path.join(root, "state/orchestrator.pid");
  }

  async load(): Promise<LifecycleState> {
    try {
      return JSON.parse(await fsp.readFile(this.file, "utf8")) as LifecycleState;
    } catch {
      return { resume_epoch: 0, last_resumed_at: new Date(0).toISOString(), live_runs: [] };
    }
  }

  /** Each resume increments the epoch (goal §12.1); workers carry the epoch
   * they were spawned under and refuse to write with a stale one. */
  async onResume(liveRuns: string[], now: Date = new Date()): Promise<LifecycleState> {
    const state = await this.load();
    state.resume_epoch += 1;
    state.last_resumed_at = now.toISOString();
    state.live_runs = liveRuns;
    await writeAtomic(this.file, JSON.stringify(state, null, 2) + "\n");
    await writeAtomic(this.pidFile, JSON.stringify({ pid: process.pid, epoch: state.resume_epoch }) + "\n");
    return state;
  }

  /** Stale-epoch guard: a writer whose epoch is older than the current one is
   * rejected (§12.1). */
  static assertFreshEpoch(writerEpoch: number, currentEpoch: number): void {
    if (writerEpoch < currentEpoch) {
      throw new Error(`stale worker epoch ${writerEpoch} < current ${currentEpoch}: write rejected (§12.1)`);
    }
  }

  /** Single orchestrator per host: O_EXCL pidfile with a live-pid check. */
  async acquireHostLock(): Promise<void> {
    if (fs.existsSync(this.pidFile)) {
      try {
        const { pid } = JSON.parse(await fsp.readFile(this.pidFile, "utf8")) as { pid: number };
        if (pid !== process.pid) {
          try {
            process.kill(pid, 0);
            throw new Error(`another orchestrator holds the host lock (pid ${pid}) — goal §7`);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ESRCH") {
              await fsp.rm(this.pidFile, { force: true }); // stale pidfile
            } else if (!(err instanceof Error && err.message.includes("host lock"))) {
              throw err;
            } else {
              throw err;
            }
          }
        }
      } catch (err) {
        if (err instanceof Error && err.message.includes("host lock")) throw err;
        // Malformed or unreadable pidfile: steal it.
        await fsp.rm(this.pidFile, { force: true });
      }
    }
    fs.mkdirSync(path.dirname(this.pidFile), { recursive: true });
    const handle = await fsp.open(this.pidFile, "wx");
    await handle.write(JSON.stringify({ pid: process.pid, epoch: 0 }));
    await handle.sync();
    await handle.close();
  }
}
