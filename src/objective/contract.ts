// Contract defaults and validation — goal-v3 §2.3. Validated against a JSON
// schema (zod); restrictive wording is preserved verbatim, never relaxed.

import { z } from "zod";
import { ContractSchema, type Contract } from "../mea/types.ts";

export { ContractSchema };

/** Deterministic template contract for the fast path / degraded fallback
 * (goal §2.2–2.3). */
export function makeProvisionalContract(text: string): Contract {
  return ContractSchema.parse({
    objective: text,
    success_signals: ["Every acceptance constraint verified by an adjudicated audit with clean integrity"],
    quality_bars: [],
    non_goals: [],
    artifacts_expected: [],
    done_definition: "all",
    abandon_criteria: {
      abandon_zero_yield_cycles: 8,
      abandon_spend_fraction: 0.4,
      signals_unreachable: false,
    },
    successor_policy: "derive",
    budget_cap_pec: null,
    acceptance: [
      {
        id: "A1",
        source: text,
        required_condition: "The stated objective is satisfied as written.",
        verification_method: "adjudicated audit with clean integrity",
        blocking: true,
      },
    ],
  });
}

/** Repair validation errors into readable form for the repair call. */
export function contractValidationMessage(err: z.ZodError): string {
  return err.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
}
