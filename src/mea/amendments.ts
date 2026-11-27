// Harness amendments — goal-v3 §2.5. The run may revise its own contract from
// evidence (including an auditor's contract_audit: needs_revision); such
// amendments auto-ratify after `amend_cooloff_min` (60) or
// `amend_ratify_results` (5) adjudicated results, whichever comes first, with
// a rollback record. A human message can veto one at any time.

import type { Contract } from "./types.ts";
import { writeAtomic } from "./types.ts";

export type AmendmentStatus = "proposed" | "ratified" | "rolled_back" | "vetoed";

export interface HarnessAmendment {
  id: string;
  origin: "harness" | "human";
  reason: string;
  proposed_at: string;
  /** Contract patch applied on ratification. */
  contract_patch: Partial<Contract>;
  ratify_after_results: number;
  ratify_after_min: number;
  status: AmendmentStatus;
  adjudicated_results_since_proposal: number;
  ratified_at?: string;
  rolled_back_at?: string;
}

export interface AmendmentEvents {
  onProposed: (amendment: HarnessAmendment) => Promise<void>;
  onRatified: (amendment: HarnessAmendment) => Promise<void>;
  onRolledBack: (amendment: HarnessAmendment, reason: string) => Promise<void>;
  onVetoed: (amendment: HarnessAmendment, by: string) => Promise<void>;
}

export class AmendmentTracker {
  private amendments = new Map<string, HarnessAmendment>();

  constructor(
    private readonly events: AmendmentEvents,
    private readonly runDir: string,
  ) {}

  async propose(reason: string, patch: Partial<Contract>, opts: { cooloffMin?: number; ratifyResults?: number } = {}): Promise<HarnessAmendment> {
    const amendment: HarnessAmendment = {
      id: `am-h-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      origin: "harness",
      reason,
      proposed_at: new Date().toISOString(),
      contract_patch: patch,
      ratify_after_results: opts.ratifyResults ?? 5,
      ratify_after_min: opts.cooloffMin ?? 60,
      status: "proposed",
      adjudicated_results_since_proposal: 0,
    };
    this.amendments.set(amendment.id, amendment);
    await writeAtomic(`${this.runDir}/amendments/${amendment.id}.json`, JSON.stringify(amendment, null, 2) + "\n");
    await this.events.onProposed(amendment);
    return amendment;
  }

  /** Whichever comes first: cooloff minutes elapsed or N adjudicated results. */
  async onAdjudicatedResult(amendmentId: string, now: Date = new Date()): Promise<HarnessAmendment | null> {
    const amendment = this.amendments.get(amendmentId);
    if (!amendment || amendment.status !== "proposed") return null;
    amendment.adjudicated_results_since_proposal += 1;
    const resultsMet = amendment.adjudicated_results_since_proposal >= amendment.ratify_after_results;
    const timeMet = now.getTime() - new Date(amendment.proposed_at).getTime() >= amendment.ratify_after_min * 60_000;
    if (resultsMet || timeMet) {
      amendment.status = "ratified";
      amendment.ratified_at = now.toISOString();
      await writeAtomic(`${this.runDir}/amendments/${amendment.id}.json`, JSON.stringify(amendment, null, 2) + "\n");
      await this.events.onRatified(amendment);
    }
    return amendment;
  }

  async rollback(amendmentId: string, reason: string): Promise<HarnessAmendment> {
    const amendment = this.amendments.get(amendmentId);
    if (!amendment) throw new Error(`unknown amendment ${amendmentId}`);
    amendment.status = "rolled_back";
    amendment.rolled_back_at = new Date().toISOString();
    await writeAtomic(`${this.runDir}/amendments/${amendment.id}.json`, JSON.stringify(amendment, null, 2) + "\n");
    await this.events.onRolledBack(amendment, reason);
    return amendment;
  }

  async veto(amendmentId: string, by: string): Promise<HarnessAmendment> {
    const amendment = this.amendments.get(amendmentId);
    if (!amendment) throw new Error(`unknown amendment ${amendmentId}`);
    amendment.status = "vetoed";
    await writeAtomic(`${this.runDir}/amendments/${amendment.id}.json`, JSON.stringify(amendment, null, 2) + "\n");
    await this.events.onVetoed(amendment, by);
    return amendment;
  }

  get(id: string): HarnessAmendment | undefined {
    return this.amendments.get(id);
  }
}
