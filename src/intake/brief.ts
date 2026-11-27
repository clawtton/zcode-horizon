// Provisional brief — goal-v3 §2.2: returned within 10s, deterministic
// template (verbatim text, defaults applied, workspace resolved). No model
// call sits on this path.

import path from "node:path";
import type { Contract } from "../mea/types.ts";
import { makeProvisionalContract } from "../objective/contract.ts";

export interface ProvisionalBrief {
  run_id: string;
  text: string;
  chat_id: string;
  sender_id: string;
  received_at: string;
  workspace: string;
  workspace_kind: "fresh" | "anchor";
  defaults_applied: string[];
  provisional_contract: Contract;
}

export function makeProvisionalBrief(opts: {
  runId: string;
  text: string;
  chatId: string;
  senderId: string;
  workspace: string;
  workspaceKind: "fresh" | "anchor";
  defaultEnvelopeNote: string;
}): ProvisionalBrief {
  return {
    run_id: opts.runId,
    text: opts.text,
    chat_id: opts.chatId,
    sender_id: opts.senderId,
    received_at: new Date().toISOString(),
    workspace: path.resolve(opts.workspace),
    workspace_kind: opts.workspaceKind,
    defaults_applied: [opts.defaultEnvelopeNote],
    provisional_contract: makeProvisionalContract(opts.text),
  };
}
