// Evidence records — goal-v3 §9.1: admissible evidence lives under
// `<run>/state/evidence/<probe_id>/` with command, runner and interpreter
// version, hashed inputs, raw output, seeds, git sha, timestamp, and
// distributions for repeated runs. Mandatory for a verdict.

import { createHash } from "node:crypto";
import type { ToolchainResolution } from "../toolchain/detect.ts";
import { writeAtomic } from "../mea/types.ts";

export interface EvidenceRecord {
  probe_id: string;
  timestamp: string;
  command: string;
  runner: string;
  interpreter_version: string | null;
  manifest_path: string | null;
  lockfile_hash: string | null;
  git_sha: string | null;
  workspace: string;
  input_hashes: Record<string, string>;
  raw_output: string;
  seeds?: (number | string)[];
  /** Distribution for repeated runs (goal §9.1). */
  distribution?: { runs: number; values: (number | string)[]; statistic?: string };
  executor_report_ref?: string;
  executor_report_sha256?: string | null;
}

export function hashInput(name: string, contents: string | Buffer): string {
  return createHash("sha256").update(contents).digest("hex").slice(0, 16);
}

export interface EvidenceBuilderInput {
  probeId: string;
  command: string;
  toolchain: ToolchainResolution | null;
  gitSha: string | null;
  workspace: string;
  inputs?: { name: string; contents: string | Buffer }[];
  rawOutput: string;
  seeds?: (number | string)[];
  distribution?: EvidenceRecord["distribution"];
}

export function buildEvidence(input: EvidenceBuilderInput): EvidenceRecord {
  const inputHashes: Record<string, string> = {};
  for (const item of input.inputs ?? []) inputHashes[item.name] = hashInput(item.name, item.contents);
  return {
    probe_id: input.probeId,
    timestamp: new Date().toISOString(),
    command: input.command,
    runner: input.toolchain?.runner ?? "direct",
    interpreter_version: input.toolchain?.interpreter_version ?? null,
    manifest_path: input.toolchain?.manifest_path ?? null,
    lockfile_hash: input.toolchain?.lockfile_hash ?? null,
    git_sha: input.gitSha,
    workspace: input.workspace,
    input_hashes: inputHashes,
    raw_output: input.rawOutput.slice(-100_000),
    ...(input.seeds ? { seeds: input.seeds } : {}),
    ...(input.distribution ? { distribution: input.distribution } : {}),
  };
}

export async function writeEvidence(runDir: string, record: EvidenceRecord): Promise<string> {
  const file = `${runDir}/state/evidence/${record.probe_id}/evidence.json`;
  await writeAtomic(file, JSON.stringify(record, null, 2) + "\n");
  return file;
}
