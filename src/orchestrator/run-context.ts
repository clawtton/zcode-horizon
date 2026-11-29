// Run context — shared per-run services handed to the MEA loop and API layer.

import path from "node:path";
import type { Config } from "../config.ts";
import type { EventLog } from "./event-log.ts";
import type { ClaimStore } from "./claims.ts";
import type { ControlBus } from "./control-bus.ts";
import type { TaskStateStore } from "../mea/task-state.ts";
import type { KnowledgeStore } from "../graph/knowledge.ts";
import type { FrontierStore } from "../frontier/frontier.ts";
import type { AgentAdapter } from "../models/adapter.ts";
import type { BudgetGovernor } from "../budget/governor.ts";
import type { OffpeakScheduler } from "../budget/offpeak-scheduler.ts";
import { appendAutonomyLine, appendEscalation } from "./autonomy.ts";

export interface RunCtx {
  runId: string;
  runDir: string;
  workspace: string;
  cfg: Config;
  events: EventLog;
  claims: ClaimStore;
  control: ControlBus;
  taskState: TaskStateStore;
  knowledge: KnowledgeStore;
  frontier: FrontierStore;
  adapters: { primary: AgentAdapter; secondary: AgentAdapter; planner?: AgentAdapter; auditor?: AgentAdapter };
  isStopped: () => boolean;
  isPaused: () => boolean;
  /** Live budget governor (goal §6); absent in mock mode ⇒ no ledger, no cap. */
  governor?: BudgetGovernor | null;
  /** Per-run off-peak scheduler (goal §6.8); absent ⇒ every probe dispatches now. */
  scheduler?: OffpeakScheduler | null;
  /** JSONL file live ledger entries are persisted to (goal §6.1); null ⇒ memory only. */
  ledgerFile?: string | null;
  /** Contract after expansion; provisional before. */
  contract: unknown;
  /** §3.6 autonomy audit-trail append. */
  autonomy: (line: string) => Promise<void>;
  /** Called when a probe parks because its budget is gone. `resetAt` is when
   * the provider said the allowance returns, if it said. The run wakes then and
   * re-opens what it parked — a parked probe is otherwise never looked at again. */
  onBudgetPark?: (resetAt: string | null) => void;
}

export function autonomyFile(cfg: Config): string {
  return path.join(cfg.root, "autonomy/autonomy.md");
}

export function escalationsFile(cfg: Config): string {
  return path.join(cfg.root, "autonomy/escalations.jsonl");
}

/** §3.6: autonomy.md logs every autonomous decision. */
export function makeAutonomyLogger(cfg: Config) {
  return {
    decision: (line: string) => appendAutonomyLine(autonomyFile(cfg), line),
    escalation: (subject: string, detail: string) => appendEscalation(escalationsFile(cfg), subject, detail),
  };
}
