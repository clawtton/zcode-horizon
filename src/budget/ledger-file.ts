// Usage-ledger persistence — goal-v3 §6.1/§12.1. The live ledger lives in
// memory; every entry is also appended to autonomy/usage-ledger.jsonl so spend
// survives a serve restart and can be summed outside the harness.

import fs from "node:fs";
import path from "node:path";
import type { LedgerEntry } from "./credits.ts";

export function ledgerFile(root: string): string {
  return path.join(root, "autonomy/usage-ledger.jsonl");
}

/** Read persisted entries (a torn last line after a crash is skipped). */
export function readLedgerEntries(file: string): LedgerEntry[] {
  if (!fs.existsSync(file)) return [];
  const out: LedgerEntry[] = [];
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const entry = JSON.parse(trimmed) as LedgerEntry;
      if (typeof entry.pec === "number" && typeof entry.run_id === "string") out.push(entry);
    } catch {
      /* torn last line after a crash — skip */
    }
  }
  return out;
}

export function appendLedgerEntry(file: string, entry: LedgerEntry): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(entry) + "\n");
}
