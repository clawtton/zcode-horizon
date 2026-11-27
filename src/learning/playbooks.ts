// Playbooks and meta — goal-v3 §10. A tactic is promoted after 3 SUPPORTED
// uses and demoted after 2 REFUTED. `learn/meta.md` is updated each
// checkpoint with what's working at the strategy level, including yield per
// PEC by probe class and hour bucket.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { writeAtomic } from "../mea/types.ts";

export interface PlaybookTactic {
  domain: string;
  name: string;
  supported: number;
  refuted: number;
  status: "candidate" | "promoted" | "demoted";
}

export const PROMOTE_AFTER_SUPPORTED = 3;
export const DEMOTE_AFTER_REFUTED = 2;

export class PlaybookStore {
  private tactics = new Map<string, PlaybookTactic>();

  constructor(private readonly runDir: string) {}

  private key(tactic: { domain: string; name: string }): string {
    return `${tactic.domain}/${tactic.name}`;
  }

  async record(tactic: { domain: string; name: string }, verdict: "SUPPORTED" | "REFUTED"): Promise<PlaybookTactic> {
    const key = this.key(tactic);
    const current = this.tactics.get(key) ?? { domain: tactic.domain, name: tactic.name, supported: 0, refuted: 0, status: "candidate" as const };
    if (verdict === "SUPPORTED") current.supported += 1;
    else current.refuted += 1;
    if (current.supported >= PROMOTE_AFTER_SUPPORTED) current.status = "promoted";
    if (current.refuted >= DEMOTE_AFTER_REFUTED) current.status = "demoted";
    this.tactics.set(key, current);
    await this.persist();
    return current;
  }

  get(tactic: { domain: string; name: string }): PlaybookTactic | undefined {
    return this.tactics.get(this.key(tactic));
  }

  all(): PlaybookTactic[] {
    return [...this.tactics.values()];
  }

  /** Promoted playbooks are copied to the shared `learn/` for later runs
   * (goal §10). */
  async copyPromotedToShared(sharedLearnDir: string): Promise<string[]> {
    const copied: string[] = [];
    for (const tactic of this.all()) {
      if (tactic.status !== "promoted") continue;
      const source = path.join(this.runDir, `learn/playbooks/${tactic.domain}.md`);
      const targetDir = path.join(sharedLearnDir, "playbooks");
      await fsp.mkdir(targetDir, { recursive: true });
      const body = fs.existsSync(source)
        ? await fsp.readFile(source, "utf8")
        : `# ${tactic.domain}\n\n## ${tactic.name}\n\npromoted after ${tactic.supported} SUPPORTED uses.\n`;
      await writeAtomic(path.join(targetDir, `${tactic.domain}.md`), body);
      copied.push(targetDir);
    }
    return copied;
  }

  private async persist(): Promise<void> {
    const file = path.join(this.runDir, "learn/playbooks/index.json");
    await writeAtomic(file, JSON.stringify(this.all(), null, 2) + "\n");
  }
}

export interface MetaEntry {
  checkpoint: number;
  note: string;
  yield_per_1000_pec: Record<string, number>;
}

/** `learn/meta.md` — updated each checkpoint (goal §10). */
export async function appendMeta(runDir: string, entry: MetaEntry): Promise<string> {
  const file = path.join(runDir, "learn/meta.md");
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const byClass = Object.entries(entry.yield_per_1000_pec)
    .map(([cls, value]) => `${cls}: ${value.toFixed(2)}`)
    .join(", ");
  const line = `- checkpoint ${entry.checkpoint}: ${entry.note} | yield/1000PEC by class: ${byClass}\n`;
  await fsp.appendFile(file, line, "utf8");
  return file;
}
