// Similarity store — goal-v3 §10: a similarity index over past contracts;
// each new probe gets a `keep | revise | delete` decision against
// near-duplicates. Deterministic (content-hash + token Jaccard), never a
// model call.

import { createHash } from "node:crypto";
import { writeAtomic } from "../mea/types.ts";

export interface SimRecord {
  id: string;
  probe_id: string;
  contract_digest: string;
  tokens: Set<string>;
  created_at: string;
  outcome?: "SUPPORTED" | "REFUTED" | "INCONCLUSIVE";
}

export type SimDecision = "keep" | "revise" | "delete";

export interface SimMatch {
  record: SimRecord;
  similarity: number;
  decision: SimDecision;
  rationale: string;
}

function tokenize(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length > 3),
  );
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const t of a) if (b.has(t)) intersection += 1;
  return intersection / (a.size + b.size - intersection);
}

export class SimStore {
  private records: SimRecord[] = [];

  constructor(private readonly file: string) {}

  /** Index a past contract. Identical contracts dedup by content hash. */
  add(probeId: string, contractText: string, outcome?: SimRecord["outcome"]): SimRecord {
    const digest = createHash("sha256").update(contractText).digest("hex");
    const existing = this.records.find((r) => r.contract_digest === digest);
    if (existing) {
      if (outcome) existing.outcome = outcome;
      return existing;
    }
    const record: SimRecord = {
      id: `sim-${this.records.length + 1}`,
      probe_id: probeId,
      contract_digest: digest,
      tokens: tokenize(contractText),
      created_at: new Date().toISOString(),
      outcome,
    };
    this.records.push(record);
    return record;
  }

  /** Decide `keep | revise | delete` for a new probe against near-duplicates. */
  decide(probeId: string, contractText: string, similarityThreshold = 0.6): SimMatch | null {
    const tokens = tokenize(contractText);
    let best: { record: SimRecord; similarity: number } | null = null;
    for (const record of this.records) {
      if (record.probe_id === probeId) continue;
      const similarity = jaccard(tokens, record.tokens);
      if (!best || similarity > best.similarity) best = { record, similarity };
    }
    if (!best || best.similarity < similarityThreshold) return null;
    const { record, similarity } = best;
    if (similarity >= 0.92 && record.outcome === "SUPPORTED") {
      return { record, similarity, decision: "delete", rationale: `>=92% duplicate of ${record.probe_id} (already SUPPORTED) — drop the near-duplicate probe` };
    }
    if (record.outcome === "REFUTED" || record.outcome === "INCONCLUSIVE") {
      return { record, similarity, decision: "revise", rationale: `${Math.round(similarity * 100)}% of ${record.probe_id} (${record.outcome}) — revise the contract to attack the prior gap` };
    }
    return { record, similarity, decision: "keep", rationale: `${Math.round(similarity * 100)}% of ${record.probe_id} (SUPPORTED) — keep, complements prior art` };
  }

  async save(): Promise<void> {
    await writeAtomic(
      this.file,
      JSON.stringify(
        this.records.map((r) => ({ ...r, tokens: [...r.tokens].slice(0, 256) })),
        null,
        2,
      ) + "\n",
    );
  }
}
