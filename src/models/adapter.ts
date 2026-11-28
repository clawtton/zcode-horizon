// AgentAdapter — adapted from upstream `adapters/base.py` AgentAdapter shape
// (`runEpisode(prompt, env, budget) → EpisodeResult`), per goal-v3 §8.

import type { EpisodeBudget, EpisodeResult } from "../mea/types.ts";

export interface EpisodeEnv {
  cwd: string;
  env: Record<string, string>;
}

export interface AgentAdapter {
  readonly name: string;
  runEpisode(prompt: string, env: EpisodeEnv, budget: EpisodeBudget): Promise<EpisodeResult>;
}

/** Premium lane (docs/two-lane-design.md): tool-less planner/reviewer on any
 * provider. Its calls are accounted in that provider's tokens, never in PEC —
 * the GLM rate calendar does not describe them. */
export function isPremiumAdapter(adapter: AgentAdapter): boolean {
  return adapter.name.startsWith("premium:");
}

/** Machine-readable role header embedded at the top of every role prompt.
 * The mock adapter and logging key off it; ZCode simply sees it as text. */
export function roleHeader(fields: Record<string, string>): string {
  const body = Object.entries(fields)
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
  return `HORIZON-ROLE ${body}`;
}

export function parseRoleHeader(prompt: string): Record<string, string> {
  const match = /^HORIZON-ROLE (.+)$/m.exec(prompt);
  const fields: Record<string, string> = {};
  if (!match) return fields;
  for (const pair of match[1]!.split(/\s+/)) {
    const eq = pair.indexOf("=");
    if (eq > 0) fields[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return fields;
}
