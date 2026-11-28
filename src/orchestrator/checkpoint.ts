// Checkpoints — goal-v3 §7/§12: "Checkpoint every cycle; `--resume`
// reconstructs state exactly from task-state.json, rounds/, and events.jsonl".
// A checkpoint is a hash manifest of the run's authoritative state files; a
// resume re-reads them from disk alone (goal §1.6: a cold process resumes
// from disk alone) and verifies the manifest matches byte-for-byte.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { writeAtomic } from "../mea/types.ts";

export const CHECKPOINT_FILES = [
  "state/task-state.json",
  "state/events.jsonl",
  "state/graph/frontier.json",
  "state/graph/knowledge.json",
  "state/handoff.json",
] as const;

export interface CheckpointManifest {
  epoch: number;
  written_at: string;
  files: Record<string, string>; // rel path → sha256
  bytes: Record<string, number>; // rel path → size at checkpoint time
}

export function hashStateTree(runDir: string, files: readonly string[] = CHECKPOINT_FILES): string {
  const hash = createHash("sha256");
  for (const rel of files) {
    const file = path.join(runDir, rel);
    hash.update(rel);
    hash.update(fs.existsSync(file) ? fs.readFileSync(file) : Buffer.alloc(0));
  }
  return hash.digest("hex");
}

export class CheckpointStore {
  constructor(private readonly runDir: string) {}

  /** Write the manifest (atomic, fsync'd) and return it. */
  async write(epoch: number, now: Date = new Date()): Promise<CheckpointManifest> {
    const manifest: CheckpointManifest = { epoch, written_at: now.toISOString(), files: {}, bytes: {} };
    for (const rel of CHECKPOINT_FILES) {
      const file = path.join(this.runDir, rel);
      if (fs.existsSync(file)) {
        const contents = await fsp.readFile(file);
        manifest.files[rel] = createHash("sha256").update(contents).digest("hex");
        manifest.bytes[rel] = contents.length;
      } else {
        manifest.files[rel] = "absent";
        manifest.bytes[rel] = 0;
      }
    }
    await writeAtomic(path.join(this.runDir, "state/checkpoints/latest.json"), JSON.stringify(manifest, null, 2) + "\n");
    return manifest;
  }

  /** Cold resume: verify the on-disk state still matches the last manifest
   * (or was advanced coherently afterwards — events may have grown). */
  async verifyOnResume(): Promise<{ ok: boolean; matches: boolean; manifest: CheckpointManifest | null }> {
    const file = path.join(this.runDir, "state/checkpoints/latest.json");
    let manifest: CheckpointManifest;
    try {
      manifest = JSON.parse(await fsp.readFile(file, "utf8")) as CheckpointManifest;
    } catch {
      return { ok: false, matches: false, manifest: null };
    }
    for (const [rel, digest] of Object.entries(manifest.files)) {
      const file2 = path.join(this.runDir, rel);
      const expectedBytes = manifest.bytes[rel] ?? -1;
      if (!fs.existsSync(file2)) {
        if (digest === "absent") continue;
        return { ok: false, matches: false, manifest };
      }
      const currentBuf = await fsp.readFile(file2);
      const current = createHash("sha256").update(currentBuf).digest("hex");
      if (digest === "absent" || expectedBytes < 0) {
        return { ok: false, matches: false, manifest };
      }
      if (currentBuf.length === expectedBytes) {
        // Same size: full digest must match.
        if (current !== digest) return { ok: false, matches: false, manifest };
      } else if (rel === "state/events.jsonl" && currentBuf.length > expectedBytes) {
        // The append-only event log may have grown after the last checkpoint;
        // the recorded prefix must match byte-for-byte (§7).
        const prefix = createHash("sha256").update(currentBuf.subarray(0, expectedBytes)).digest("hex");
        if (prefix !== digest) return { ok: false, matches: false, manifest };
      } else {
        // Shrunk, or a rewritten (non-append-only) file changed content.
        return { ok: false, matches: false, manifest };
      }
    }
    return { ok: true, matches: true, manifest };
  }
}
