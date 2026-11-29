// Bounded prompt packs — goal-v3 §5. Assembled under character budgets from
// config; the static prefix comes first to maximise cached-input pricing.
// Phase 1 provides the assembler + bounded sections; the full role prompt
// texts (port of role_prompts.py) land with the MEA phase.

import { roleHeader } from "../models/adapter.ts";
import type { HorizonConfig } from "../config.ts";

export interface PromptSection {
  title: string;
  body: string;
  /** Budget in characters; sections clip oldest-first when over budget. */
  maxChars?: number;
}

export interface AssembledPrompt {
  text: string;
  sections: { title: string; chars: number; clipped: boolean }[];
  totalChars: number;
}

export function clipMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const keep = Math.floor(maxChars / 2) - 8;
  return `${text.slice(0, keep)}\n[...clipped ${text.length - maxChars} chars...]\n${text.slice(text.length - keep)}`;
}

export function assemblePrompt(
  fields: Record<string, string>,
  sections: PromptSection[],
): AssembledPrompt {
  const header = roleHeader(fields);
  // The plan's China endpoint answers in Chinese about as readily as in English
  // (a brief came back with Chinese probe titles and success signals, 2026-11-29).
  const out: string[] = [header, "Respond in English. Keep identifiers, paths, commands and quoted wording exactly as they are."];
  const report: AssembledPrompt["sections"] = [];
  let total = header.length;
  for (const section of sections) {
    const clipped = section.maxChars !== undefined && section.body.length > section.maxChars;
    const body = clipped ? clipMiddle(section.body, section.maxChars!) : section.body;
    const block = `## ${section.title}\n${body}`;
    out.push(block);
    report.push({ title: section.title, chars: body.length, clipped });
    total += block.length;
  }
  return { text: out.join("\n\n"), sections: report, totalChars: total };
}

/** Guard: packs stay below ZCode's auto-compaction point (goal §5). */
export function assertBelowCompaction(prompt: AssembledPrompt, cfg: HorizonConfig): void {
  const { role_verified_context_chars: ctx, role_history_chars: history } = cfg.mea.prompt_pack;
  const limit = ctx + history;
  if (prompt.totalChars > limit) {
    throw new Error(`prompt pack ${prompt.totalChars} chars exceeds compaction guard ${limit}`);
  }
}
