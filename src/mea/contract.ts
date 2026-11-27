// Contract construction and validation (goal-v3 §2.3, §14 deliverable
// src/mea/contract.ts). The canonical implementation lives in
// `src/objective/contract.ts`; this module is the MEA-facing seam.

export { makeProvisionalContract, contractValidationMessage, ContractSchema } from "../objective/contract.ts";
export type { Contract } from "../mea/types.ts";

import { ContractSchema, type Contract } from "../mea/types.ts";
import { z } from "zod";

/** Validate a contract against the schema (goal §2.3: "Validated against a
 * JSON schema; invalid ⇒ one repair call, then fall back to the provisional
 * brief and log INTAKE_DEGRADED"). */
export function validateContract(candidate: unknown): Contract | null {
  const parsed = ContractSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

/** Restrictive wording ("do not change", "exact filename", "only use") is
 * preserved verbatim in acceptance sources, never relaxed into an easier
 * proxy (adapted from upstream TASK_CONTRACT_RULES). */
export function preserveRestrictiveWording(source: string): string {
  return source; // verbatim by construction — this function documents intent
}
