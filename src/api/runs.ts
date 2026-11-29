// Run service — goal-v3 §2–§3. Ties intake, expansion, the MEA round, status
// rendering, and the control bus together. The HTTP API and CLI are thin
// layers over this class.

import fsp from "node:fs/promises";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import type { Config } from "../config.ts";
import { EventLog } from "../orchestrator/event-log.ts";
import { safeRunDir } from "../orchestrator/run-boundary.ts";
import { ControlBus } from "../orchestrator/control-bus.ts";
import { ClaimStore } from "../orchestrator/claims.ts";
import { KnowledgeStore } from "../graph/knowledge.ts";
import { FrontierStore, type FrontierNode } from "../frontier/frontier.ts";
import { TaskStateStore, initTaskStateFile } from "../mea/task-state.ts";
import { makeProvisionalBrief, type ProvisionalBrief } from "../intake/brief.ts";
import { runExpansion, writeIntakeFiles, fallbackExpansion, type ExpansionOutput } from "../intake/expand.ts";
import { dispatchProbe, accountModelCall, PARKED_FOR_BUDGET, type ProbeOutcome, type ProbeSpec } from "../mea/loop.ts";
import {
  acceptanceStatusLines,
  buildDirectorPrompt,
  digestRounds,
  objectiveSatisfied,
  runDirector,
  trailingZeroYield,
  type RoundDigest,
} from "../mea/director.ts";
import { isPremiumAdapter, type AgentAdapter } from "../models/adapter.ts";
import type { Contract } from "../mea/types.ts";
import { writeAtomic } from "../mea/types.ts";
import { makeAutonomyLogger } from "../orchestrator/run-context.ts";
import { guardEnabled } from "../config.ts";
import { nextWindowBoundary, peakStatusNow, sgtParts } from "../budget/window.ts";
import { BudgetGovernor } from "../budget/governor.ts";
import { OffpeakScheduler, type ProbeClass } from "../budget/offpeak-scheduler.ts";
import { readRunEnd, stoppedStatusLine } from "./status.ts";
import { readLedgerEntries } from "../budget/ledger-file.ts";


export class IntakeRejectedError extends Error {}

export interface CreateRunInput {
  text: string;
  chat_id: string;
  sender_id: string;
}

export interface RunHandle {
  run_id: string;
  provisional_brief: ProvisionalBrief;
}

interface RunState {
  runDir: string;
  brief: ProvisionalBrief;
  events: EventLog;
  claims: ClaimStore;
  control: ControlBus;
  taskState: TaskStateStore;
  knowledge: KnowledgeStore;
  frontier: FrontierStore;
  contract: Contract | null;
  /** Resolves when the fresh workspace's own git repository exists (immediately for an anchor). */
  workspaceReady: Promise<void>;
  expansionDone: Promise<{ degraded: boolean }>;
  /** True once the planner phase of the intake has ended, however it ended. NOT the
   * same as `expansionDone`: that promise also covers dispatching the first probes,
   * which runs whole executor and auditor episodes. */
  intakeSettled: boolean;
  expansionStartedAt: number;
  stopRequested: boolean;
  paused: boolean;
  stopping: boolean;
  inflight: Promise<unknown> | null;
  /** Per-run off-peak scheduler (goal §6.8); null ⇒ every probe dispatches now. */
  scheduler: OffpeakScheduler | null;
  /** Probe rounds in flight, by probe class (scheduling context, goal §6.8). */
  runningByClass: Record<ProbeClass, number>;
  drainTimer: NodeJS.Timeout | null;
  /** Wake-up for probes parked by an exhausted budget (separate from the off-peak drain). */
  quotaTimer: NodeJS.Timeout | null;
  /** True while the Manage step (the director loop) is running for this run. */
  directing: boolean;
  directorRounds: number;
  /** Protocol/completion correction handed to the director's next round. */
  directorFeedback: string | null;
  directorDoneRefusals: number;
  /** Set when the director routed ask/blocked: the run waits for an amendment. */
  waitingFor: { kind: "ask" | "blocked"; text: string } | null;
  /** Off-peak deferrals cancelled by a stop, for the final report. */
  deferredCancelled: number;
  /** Why the run ended, once it has, and who ended it (the director, or the
   * sender of a stop). */
  endReason: string | null;
  endBy: string | null;
}

export interface RunServiceOptions {
  runsRoot?: string;
  /** Live budget governor shared by every run (goal §6) — used when a global
   * daily cap is configured. Omit in mock mode: no ledger, no cap. */
  governor?: BudgetGovernor | null;
  /** Per-run governor — used when no global cap is configured, so the default
   * envelope's per-run budget_cap_pec is the cap. */
  governorForRun?: ((runId: string) => BudgetGovernor) | null;
  /** Per-run off-peak scheduler factory (goal §6.8). Omit ⇒ every probe
   * dispatches immediately. */
  scheduler?: ((runDir: string) => OffpeakScheduler) | null;
  /** JSONL file the live ledger is persisted to (default:
   * autonomy/usage-ledger.jsonl under the harness root). null disables it. */
  ledgerFile?: string | null;
}

export class RunService {
  private readonly runs = new Map<string, RunState>();
  private readonly runsRoot: string;
  private readonly runGovernors = new Map<string, BudgetGovernor>();
  private readonly opts: RunServiceOptions;
  private readonly ledgerFile: string | null;

  constructor(
    private readonly cfg: Config,
    private readonly adapters: { primary: AgentAdapter; secondary: AgentAdapter; planner?: AgentAdapter; auditor?: AgentAdapter },
    opts: RunServiceOptions = {},
  ) {
    this.opts = opts;
    this.runsRoot = opts.runsRoot ?? path.join(cfg.root, "runs");
    this.ledgerFile = opts.ledgerFile === undefined ? path.join(cfg.root, "autonomy/usage-ledger.jsonl") : opts.ledgerFile;
    // Ledger continuity across serve restarts (goal §6.1). Only the shared
    // governor restores; per-run governors start with their run. The cap is
    // daily, so only entries from the current Singapore day count again.
    if (opts.governor && this.ledgerFile !== null) {
      const dayStart = nextSgtMidnight(new Date()).getTime() - 86_400_000;
      opts.governor.ledger.restore(readLedgerEntries(this.ledgerFile).filter((e) => new Date(e.ts).getTime() >= dayStart));
    }
  }

  // -------------------------------------------------------------------------
  // Fast ack path — no model call sits on this path (goal §2.2)
  // -------------------------------------------------------------------------

  createRun(input: CreateRunInput): RunHandle {
    // Guard: sender allowlist (goal §2.1). Gate-6 test-only flag disables it.
    const allowlistOn = guardEnabled(this.cfg.horizon, "sender_allowlist");
    if (allowlistOn && !this.cfg.horizon.allowed_senders.includes(input.sender_id)) {
      throw new IntakeRejectedError(`sender not allowlisted: ${input.sender_id}`);
    }
    return this.createRunInternal(input);
  }

  /** Operator path (CLI on the host): the human surface is chat; the CLI is
   * trusted host tooling and skips the chat allowlist (goal §0, §14). */
  createOperatorRun(input: CreateRunInput): RunHandle {
    return this.createRunInternal(input);
  }

  private createRunInternal(input: CreateRunInput): RunHandle {
    if (!input.text.trim()) {
      throw new IntakeRejectedError("empty message");
    }
    const runId = `r-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const runDir = safeRunDir(this.runsRoot, runId);
    if (!runDir) throw new IntakeRejectedError(`invalid run id/path: ${runId}`);
    this.ensureRunTree(runDir);

    const { workspace, workspaceReady } = this.resolveWorkspace(input.text, runDir);
    const brief = makeProvisionalBrief({
      runId,
      text: input.text,
      chatId: input.chat_id,
      senderId: input.sender_id,
      workspace,
      workspaceKind: this.workspaceWasAnchor(input.text) ? "anchor" : "fresh",
      defaultEnvelopeNote: "autonomy/default-envelope.json applied (goal §2.7)",
    });

    const events = new EventLog(runDir, runId);
    const state: RunState = {
      runDir,
      brief,
      events,
      claims: new ClaimStore(runDir),
      control: new ControlBus(runDir),
      taskState: new TaskStateStore(path.join(runDir, "state/task-state.json"), runId),
      knowledge: new KnowledgeStore(runDir, runId),
      frontier: new FrontierStore(runDir, runId),
      contract: null,
      workspaceReady,
      expansionDone: Promise.resolve({ degraded: false }),
      intakeSettled: false,
      expansionStartedAt: Date.now(),
      stopRequested: false,
      paused: false,
      stopping: false,
      inflight: null,
      scheduler: this.opts.scheduler ? this.opts.scheduler(runDir) : null,
      runningByClass: { critical: 0, cheap: 0, standard: 0, deferrable: 0 },
      drainTimer: null,
      quotaTimer: null,
      directing: false,
      directorRounds: 0,
      directorFeedback: null,
      directorDoneRefusals: 0,
      waitingFor: null,
      deferredCancelled: 0,
      endReason: null,
      endBy: null,
    };
    this.runs.set(runId, state);
    if (!this.opts.governor && this.opts.governorForRun) {
      this.runGovernors.set(runId, this.opts.governorForRun(runId));
    }

    // Expansion runs immediately after the ack (goal §2.2), async.
    const expansion = this.expandAndDispatch(runId);
    state.inflight = expansion;
    state.expansionDone = expansion.catch((err) => {
      void this.autonomy(`expansion failed for ${runId}: ${err instanceof Error ? err.message : String(err)}`);
      return { degraded: true };
    });

    return { run_id: runId, provisional_brief: brief };
  }

  private ensureRunTree(runDir: string): void {
    for (const sub of [
      "amendments",
      "successors",
      "control",
      "state/graph",
      "state/rounds",
      "state/claims",
      "state/evidence",
      "state/reports",
      "state/blockers",
      "state/checkpoints",
      "learn",
    ]) {
      fs.mkdirSync(path.join(runDir, sub), { recursive: true });
    }
  }

  private workspaceWasAnchor(text: string): boolean {
    return this.findAnchorPath(text) !== null;
  }

  private findAnchorPath(text: string): string | null {
    for (const scope of this.cfg.horizon.envelope.path_scopes) {
      const matches = text.match(/(?:\/[\w.@+-]+)+/g) ?? [];
      for (const match of matches) {
        const candidate = path.resolve(match);
        if (!candidate.startsWith(path.resolve(scope))) continue;
        try {
          if (fs.statSync(candidate).isDirectory()) return candidate;
        } catch {
          /* not an existing dir */
        }
      }
    }
    return null;
  }

  /** Where the work happens (goal §0): named repo inside path_scopes is the
   * anchor; otherwise a fresh git repo under the run. */
  private resolveWorkspace(text: string, runDir: string): { workspace: string; workspaceReady: Promise<void> } {
    const anchor = this.findAnchorPath(text);
    if (anchor) return { workspace: anchor, workspaceReady: Promise.resolve() };
    const workspace = path.join(runDir, "workspace");
    fs.mkdirSync(workspace, { recursive: true });
    // The workspace's own repository is the boundary that keeps git commands in a
    // run from reaching the harness checkout it sits under — so it must exist
    // before the first episode runs, not "soon".
    const workspaceReady = git(workspace, ["init", "-q"])
      .then(() => fsp.writeFile(path.join(workspace, "PROBE.md"), `# Run workspace\n\nCreated by zcode-horizon intake.\n`))
      .then(() => git(workspace, ["add", "-A"]))
      .then(() => git(workspace, ["-c", "user.email=horizon@localhost", "-c", "user.name=horizon", "commit", "-q", "-m", "workspace init"]))
      .catch(() => undefined); // no git, or no commit identity: the workspace still works, unversioned
    return { workspace, workspaceReady };
  }

  // -------------------------------------------------------------------------
  // Expansion pass + initial dispatch (goal §2.3)
  // -------------------------------------------------------------------------

  private async expandAndDispatch(runId: string): Promise<{ degraded: boolean }> {
    const state = this.runs.get(runId);
    if (!state) return { degraded: true };
    const { brief } = state;
    await state.events.open();
    await state.events.append("INTAKE_RECEIVED", {
      sender_id: brief.sender_id,
      chat_id: brief.chat_id,
      text: brief.text,
      workspace: brief.workspace,
      workspace_kind: brief.workspace_kind,
    });

    // Planner lane: premium planner when configured, else the GLM lane in plan
    // mode. The expansion is a live run's first model call, so it is accounted
    // like every other (goal §6.1) — and never made while the budget is
    // EXHAUSTED (§6.3: quota halts dispatch; the degraded path is not a failure).
    const planner = this.adapters.planner ?? this.adapters.primary;
    const governor = this.governorFor(runId);
    let output: ExpansionOutput;
    let degraded: boolean;
    let degradedReason = "";
    // Why, when degraded; and what the harness re-typed to accept a planner's answer.
    let expansionDetail: { expansion_error: string | null; normalized: string[]; planner_calls: number } = {
      expansion_error: null,
      normalized: [],
      planner_calls: 0,
    };
    const snapshot = governor?.snapshot(new Date(), null);
    if (snapshot && snapshot.state === "EXHAUSTED") {
      await state.events.append("BUDGET_EXHAUSTED", {
        probe_id: "expansion",
        pec_spent: Math.round(snapshot.pec_spent * 100) / 100,
        pec_cap: snapshot.pec_cap,
      });
      output = fallbackExpansion(brief);
      degraded = true;
      degradedReason = "budget EXHAUSTED at intake — no planner call was made; provisional brief used";
    } else {
      // Every planner answer is kept, used or refused: the reason a brief was
      // refused used to be lost with the answer that was refused.
      const reportsDir = path.join(state.runDir, "state/reports");
      await fsp.mkdir(reportsDir, { recursive: true });
      const expanded = await runExpansion(planner, brief, {
        repairCalls: this.cfg.horizon.intake.repair_calls,
        budgetSeconds: this.cfg.horizon.intake.expansion_budget_s,
        onAnswer: async (answer) => {
          const reportRef = answer.report === null ? null : `state/reports/expansion.planner.attempt-${answer.attempt}.md`;
          if (answer.report !== null) await fsp.writeFile(path.join(state.runDir, reportRef!), answer.report);
          const { report, ...rest } = answer;
          await fsp.appendFile(
            path.join(reportsDir, "expansion.planner.jsonl"),
            JSON.stringify({ ...rest, report_chars: report?.length ?? 0, report_ref: reportRef }) + "\n",
          );
        },
        onModelCall: (result, adapter) =>
          accountModelCall({
            events: state.events,
            runId,
            governor,
            ledgerFile: this.ledgerFile,
            probeId: "expansion",
            role: "planner",
            result,
            fallbackModel: adapter.name,
            probeClass: "critical",
            priced: !isPremiumAdapter(adapter),
          }),
      });
      output = expanded.output;
      degraded = expanded.degraded;
      if (degraded) degradedReason = `expansion failed after ${expanded.repairCallsUsed + 1} planner call(s): ${expanded.lastError}; provisional brief used`;
      expansionDetail = { expansion_error: expanded.lastError || null, normalized: expanded.normalized, planner_calls: expanded.repairCallsUsed + 1 };
    }
    state.intakeSettled = true; // the planner phase is over; what follows is the run itself
    if (degraded) {
      await state.events.append("INTAKE_DEGRADED", { reason: degradedReason });
    }
    const receivedAt = brief.received_at;
    const { contractSha256, contract } = await writeIntakeFiles(state.runDir, brief, output, receivedAt);
    state.contract = contract;

    await initTaskStateFile(state.runDir, runId);
    await state.taskState.initFromContract(contract);
    await state.events.append("BRIEF_EXPANDED", {
      intake_model: output.intake_model,
      degraded,
      ...expansionDetail,
    });
    await state.events.append("CONTRACT_ISSUED", { contract_sha256: contractSha256 });

    // Knowledge source node anchored on the verbatim message (goal §4.2/4.4).
    const source = await state.knowledge.addNode("source", "Intake message", brief.text, { chat_id: brief.chat_id });

    // Root subgoal + three ambiguities as read-only exploration probes
    // (goal §2.3: nothing mutates the final artifact until resolved).
    const subgoal = await state.frontier.addNode({
      id: "sg-1",
      kind: "subgoal",
      title: contract.objective,
      status: "open",
      probe_class: "standard",
      depends_on: [],
    });
    const probeIds: string[] = [];
    for (let i = 0; i < output.ambiguities.length; i++) {
      const ambiguity = output.ambiguities[i]!;
      const probeNode = await state.frontier.addNode({
        id: `p-${i + 1}`,
        kind: "probe",
        title: `Explore: ${ambiguity}`,
        status: "open",
        probe_class: "deferrable",
        depends_on: [],
        anchor: { knowledge_node_id: source.node.id },
        meta: { exploration: true },
      });
      probeIds.push(probeNode.id);
      state.frontier.registerAnchor({ frontier_node_id: probeNode.id, knowledge_node_id: source.node.id });
      await state.frontier.addEdge(subgoal.id, probeNode.id, "decomposes");
      await state.events.append("PROBE_PROPOSED", {
        probe_id: probeNode.id,
        probe_class: "deferrable",
        anchor: { knowledge_node_id: source.node.id },
        title: probeNode.title,
        read_only: true,
      });
    }

    // A stop during the expansion is final. The planner's answer stays on disk for
    // the record, but the run does not start after its own RUN_STOPPED.
    if (state.stopRequested) {
      await this.writeHandoff(runId);
      return { degraded };
    }
    await state.events.append("RUN_STARTED", { workspace: brief.workspace, workspace_kind: brief.workspace_kind });
    await this.writeHandoff(runId);
    await state.events.append("CHECKPOINT", { epoch: state.events.seq });

    await state.workspaceReady;
    // Dispatch the first probes (gate 3) unless stopped meanwhile.
    for (const probeId of probeIds) {
      if (state.stopRequested || state.paused) break;
      const node = (await state.frontier.load()).nodes.find((n) => n.id === probeId);
      if (!node) continue;
      await this.dispatchScheduled(runId, state, this.specForNode(state, node));
    }
    // The Manage step (goal-v3 §5): now that the exploration rounds have
    // settled, the director routes the next one — and keeps doing so after
    // every settled round until the objective is met, abandoned, or stopped.
    await this.directAndContinue(runId, state);
    if (!state.stopRequested) await this.writeHandoff(runId); // a finished run ends at RUN_STOPPED
    return { degraded };
  }

  /** Every settled round as the director sees it: the audit reports on disk
   * plus what each probe was. */
  private async settledRounds(state: RunState): Promise<RoundDigest[]> {
    const reportsDir = path.join(state.runDir, "state/reports");
    let files: string[] = [];
    try {
      files = (await fsp.readdir(reportsDir)).filter((f) => f.endsWith(".audit.json")).sort();
    } catch {
      return [];
    }
    const reports: { probeId: string; completion: string; integrity: string; contract_audit: string; state_summary?: string; action_guidance?: string }[] = [];
    for (const file of files) {
      try {
        const r = JSON.parse(await fsp.readFile(path.join(reportsDir, file), "utf8")) as Record<string, unknown>;
        reports.push({
          probeId: String(r["probe_id"]),
          completion: String(r["completion"]),
          integrity: String(r["integrity"]),
          contract_audit: String(r["contract_audit"]),
          state_summary: typeof r["state_summary"] === "string" ? r["state_summary"] : undefined,
          action_guidance: typeof r["action_guidance"] === "string" ? r["action_guidance"] : undefined,
        });
      } catch {
        /* a half-written report is not a settled round */
      }
    }
    const titles = new Map(
      (await state.frontier.load())
        .nodes.filter((n) => n.kind === "probe")
        .map((n) => [n.id, { title: String((n.meta?.["goal"] as string | undefined) ?? n.title), exploration: n.meta?.["exploration"] === true }]),
    );
    return digestRounds(reports, titles, this.cfg.horizon.mea.prompt_pack.audit_report_compact_chars);
  }

  /** The Manage step. One director loop per run; it yields whenever a probe is
   * still queued, parked or running — that probe's completion comes back here. */
  private async directAndContinue(runId: string, state: RunState): Promise<void> {
    if (state.directing || state.stopRequested || state.paused || state.waitingFor) return;
    state.directing = true;
    try {
      for (let step = 0; step < 10_000; step++) {
        if (state.stopRequested || state.paused || state.waitingFor) return;
        const unsettled = (await state.frontier.load()).nodes.filter((n) => n.kind === "probe" && (n.status === "open" || n.status === "dispatched"));
        if (unsettled.length > 0) return;
        if (!(await this.directOnce(runId, state))) return;
      }
    } finally {
      state.directing = false;
      // A finished run's last event is RUN_STOPPED (finishRun wrote the handoff).
      if (!state.stopRequested) await this.writeHandoff(runId);
    }
  }

  /** One director round. Returns true when the loop should go around again. */
  private async directOnce(runId: string, state: RunState): Promise<boolean> {
    const contract = state.contract;
    if (!contract) return false;
    const mea = this.cfg.horizon.mea;
    // An exhausted budget is not the director's to work around: nothing it can
    // route would run. The run comes back here when the budget does.
    if (this.governorFor(runId)?.snapshot(new Date(), null).state === "EXHAUSTED") return false;
    const rounds = await this.settledRounds(state);
    const dispatched = rounds.filter((r) => !r.exploration).length;

    // Abandon criteria are the contract's own. Only director-dispatched rounds
    // count for yield: the intake's exploration rounds explore, they do not deliver.
    const criteria = contract.abandon_criteria;
    const zeroYield = trailingZeroYield(rounds);
    const snapshot = this.governorFor(runId)?.snapshot(new Date(), null);
    const spentFraction = snapshot && snapshot.pec_cap > 0 ? snapshot.pec_spent / snapshot.pec_cap : 0;
    const abandoned =
      zeroYield > 0 && zeroYield >= criteria.abandon_zero_yield_cycles
        ? `abandon criteria: ${zeroYield} director-dispatched round(s) in a row without a supported result (contract allows ${criteria.abandon_zero_yield_cycles})`
        : criteria.abandon_spend_fraction < 1 && spentFraction >= criteria.abandon_spend_fraction
          ? `abandon criteria: ${Math.round(spentFraction * 100)}% of the budget spent (contract allows ${Math.round(criteria.abandon_spend_fraction * 100)}%)`
          : null;
    if (abandoned) {
      await state.events.append("OBJECTIVE_ABANDONED", { reason: abandoned, rounds: rounds.length });
      await this.finishRun(runId, state, abandoned, "director");
      return false;
    }

    const round = state.directorRounds + 1;
    if (round > mea.max_director_rounds) {
      await this.finishRun(runId, state, `director round budget exhausted after ${dispatched} director-dispatched round(s); the objective is not met`, "director");
      return false;
    }
    const records = state.taskState.records;
    const satisfied = objectiveSatisfied(records, contract);
    // Audited state decides "met" — with or without the director's say-so, and
    // without spending a director call on a question already answered.
    if (satisfied.met) {
      await state.events.append("DIRECTOR_DECISION", { round: state.directorRounds, route: "done", accepted: true, missing: [], decided_by: "audited state" });
      await this.finishRun(runId, state, `objective met: every required acceptance item completed by a clean audit after ${dispatched} director-dispatched round(s)`, "director");
      return false;
    }
    state.directorRounds = round;
    const taskState = records.map((r) => `- [${r.kind}/${r.status}] ${r.id}: ${r.title}${r.acceptance_id ? ` (acceptance ${r.acceptance_id})` : ""}`).join("\n") || "(empty)";
    const prompt = buildDirectorPrompt({
      runId,
      round,
      maxRounds: mea.max_director_rounds,
      objective: state.brief.text,
      contract,
      taskState,
      acceptanceStatus: acceptanceStatusLines(records, contract),
      rounds,
      feedback: state.directorFeedback,
      historyChars: mea.prompt_pack.role_history_chars,
    });
    const acceptanceIds = contract.acceptance.map((a) => a.id);
    const { decision, model, report } = await runDirector(this.ctx(runId, state), { prompt, round, contractAcceptanceIds: acceptanceIds });
    await fsp.mkdir(path.join(state.runDir, "state/reports"), { recursive: true });
    await writeAtomic(path.join(state.runDir, "state/reports", `director.round-${round}.md`), `${prompt}\n\n---\n\n${report || "(the director produced no answer)"}\n`);

    if (!decision) {
      state.directorFeedback =
        "Your last answer did not follow the protocol. It must contain `Current task state:`, `Dependency assessment:`, and exactly one route line — `Next: cli` with `Task:` and `Acceptance criteria:`, `Next: ask` with `Question:`, `Next: done`, or `Next: blocked`.";
      await state.events.append("DIRECTOR_DECISION", { round, route: "invalid", model });
      return true;
    }
    state.directorFeedback = null;

    if (decision.route === "done") {
      state.directorDoneRefusals += 1;
      await state.events.append("DIRECTOR_DECISION", { round, route: "done", accepted: false, missing: satisfied.missing, model });
      const why = `You routed done, but ${satisfied.missing.length} required acceptance item(s) are NOT completed by a clean audit: ${satisfied.missing.join(", ")}. Route a cli subtask that addresses them, or route ask / blocked and say why.`;
      if (state.directorDoneRefusals >= 3) {
        await this.waitForHuman(
          runId,
          state,
          "blocked",
          `The director declared the objective met ${state.directorDoneRefusals} times, but these required acceptance items are not completed by a clean audit: ${satisfied.missing.join(", ")}.`,
        );
        return false;
      }
      state.directorFeedback = why;
      return true;
    }
    if (decision.route === "ask" || decision.route === "blocked") {
      await state.events.append("DIRECTOR_DECISION", { round, route: decision.route, model });
      const text = decision.route === "ask" ? (decision.question ?? "") : decision.rationale || "";
      await this.waitForHuman(runId, state, decision.route, text || "(the director gave no reason)");
      return false;
    }

    // cli: one subtask, one full round — on the frontier like any other probe:
    // under the run's subgoal, anchored to the knowledge node the intake's
    // probes are anchored to.
    const graph = await state.frontier.load();
    const probeId = `p-${graph.nodes.filter((n) => n.kind === "probe").length + 1}`;
    const knowledgeNodeId = graph.nodes.find((n) => n.kind === "probe" && n.anchor)?.anchor?.knowledge_node_id ?? "";
    const node = await state.frontier.addNode({
      id: probeId,
      kind: "probe",
      title: (decision.task ?? "").slice(0, 140),
      status: "open",
      probe_class: "standard",
      depends_on: [],
      ...(knowledgeNodeId ? { anchor: { knowledge_node_id: knowledgeNodeId } } : {}),
      meta: { goal: decision.task, acceptance: decision.acceptanceIds, director_round: round },
    });
    if (knowledgeNodeId) state.frontier.registerAnchor({ frontier_node_id: probeId, knowledge_node_id: knowledgeNodeId });
    const subgoal = graph.nodes.find((n) => n.kind === "subgoal");
    if (subgoal) await state.frontier.addEdge(subgoal.id, probeId, "decomposes");
    await state.events.append("PROBE_PROPOSED", {
      probe_id: probeId,
      probe_class: "standard",
      anchor: node.anchor ?? null,
      title: node.title,
      read_only: false,
      source: "director",
      director_round: round,
      acceptance: decision.acceptanceIds,
    });
    await state.events.append("DIRECTOR_DECISION", { round, route: "cli", probe_id: probeId, acceptance: decision.acceptanceIds, model });
    await this.dispatchScheduled(runId, state, this.specForNode(state, node));
    return true;
  }

  /** The director needs a human: the run waits where it is until amended. */
  private async waitForHuman(runId: string, state: RunState, kind: "ask" | "blocked", text: string): Promise<void> {
    state.waitingFor = { kind, text: text.slice(0, 600) };
    await this.autonomy(`run ${runId} waits for a human (${kind}): ${text.slice(0, 300)}`);
    await this.writeHandoff(runId);
  }

  /** Terminal state: flags down, the final report from audited state only,
   * then RUN_STOPPED. Never waits on in-flight work (the director calls this
   * from inside its own loop). */
  private async finishRun(runId: string, state: RunState, reason: string, by: string, receipt?: { command: string; revision: number }): Promise<void> {
    state.stopRequested = true;
    state.stopping = true;
    if (state.drainTimer) {
      clearTimeout(state.drainTimer);
      state.drainTimer = null;
    }
    if (state.quotaTimer) {
      clearTimeout(state.quotaTimer);
      state.quotaTimer = null;
    }
    state.waitingFor = null;
    const records = state.taskState.records;
    const contract = state.contract;
    const acceptance = (contract?.acceptance ?? []).map((a) => `${a.id}: ${records.find((r) => r.acceptance_id === a.id)?.status ?? "pending"}`);
    const deferred = state.deferredCancelled || state.scheduler?.queueDepth() || 0;
    const summary = [
      `# Final report — ${runId}`,
      ``,
      `- Reason: ${reason} (by ${by})`,
      `- Objective: ${contract?.objective ?? state.brief.text}`,
      `- Records: ${records.filter((r) => r.status === "completed").length} completed / ${records.length} total`,
      ...(acceptance.length > 0 ? [`- Acceptance: ${acceptance.join("; ")}`] : []),
      `- Director rounds: ${state.directorRounds} of at most ${this.cfg.horizon.mea.max_director_rounds}`,
      ...(deferred > 0 ? [`- Off-peak deferrals cancelled: ${deferred}`] : []),
      `- Answered from audited task state only (goal §3.3).`,
    ].join("\n") + "\n";
    state.endReason = reason;
    state.endBy = by;
    await writeAtomic(path.join(state.runDir, "final-report.md"), summary);
    await this.writeHandoff(runId);
    if (receipt) await state.events.append("CONTROL_RECEIPT", { command: receipt.command, revision: receipt.revision, status: "applied" });
    await state.events.append("RUN_STOPPED", { reason, by });
    await this.autonomy(`run ${runId} stopped: ${reason} (by ${by})`);
  }


  private runDirFor(runId: string): string {
    const dir = safeRunDir(this.runsRoot, runId);
    if (!dir) throw new Error(`invalid run path: ${runId}`);
    return dir;
  }

  private ctx(runId: string, state: RunState) {
    return {
      runId,
      runDir: state.runDir,
      workspace: state.brief.workspace,
      cfg: this.cfg,
      events: state.events,
      claims: state.claims,
      control: state.control,
      taskState: state.taskState,
      knowledge: state.knowledge,
      frontier: state.frontier,
      adapters: this.adapters,
      isStopped: () => state.stopRequested,
      isPaused: () => state.paused,
      governor: this.governorFor(runId),
      scheduler: state.scheduler,
      ledgerFile: this.ledgerFile,
      contract: state.contract ?? state.brief.provisional_contract,
      autonomy: this.autonomy.bind(this),
      onBudgetPark: (resetAt: string | null) => this.scheduleQuotaWake(runId, state, resetAt),
    };
  }

  private readonly autonomy = (line: string): Promise<void> => {
    const logger = makeAutonomyLogger(this.cfg);
    return logger.decision(line);
  };

  // -------------------------------------------------------------------------
  // Handoff + status (goal §2.6, §12.2)
  // -------------------------------------------------------------------------

  private async writeHandoff(runId: string): Promise<void> {
    const state = this.runs.get(runId);
    if (!state) return;
    const runDir = state.runDir;
    const records = state.taskState.records;
    const completed = records.filter((r) => r.status === "completed").length;
    const now = new Date();
    const boundary = nextWindowBoundary(now, this.cfg.rateCalendar);
    const handoff = {
      run_id: runId,
      updated_at: now.toISOString(),
      current_subgoal: state.contract?.objective ?? state.brief.text,
      last_adjudicated: lastAdjudicated(state),
      budget: this.budgetSummary(runId, now),
      next_window: boundary,
      escalations: [] as string[],
      offpeak_queue_depth: state.scheduler?.queueDepth() ?? 0,
      stop_requested: state.stopRequested,
      // The end of a run, for a status read after a restart.
      ...(state.endReason ? { end_reason: state.endReason, end_by: state.endBy } : {}),
      required_acceptance: state.contract ? state.contract.acceptance.filter((a) => a.blocking).length : null,
      task_state: {
        total: records.length,
        completed,
        pending: records.filter((r) => r.status === "pending").length,
        blocked: records.filter((r) => r.status === "blocked").length,
        untrusted: records.filter((r) => r.status === "untrusted").length,
      },
    };
    await writeAtomic(path.join(runDir, "state/handoff.json"), JSON.stringify(handoff, null, 2) + "\n");
    await writeAtomic(
      path.join(runDir, "state/handoff.md"),
      [
        `# Handoff — ${runId}`,
        ``,
        `- Current subgoal: ${handoff.current_subgoal}`,
        `- Last adjudicated: ${handoff.last_adjudicated}`,
        `- Budget: ${handoff.budget.state} (${handoff.budget.peak_or_offpeak.label})${budgetSuffix(handoff.budget)}; next window: ${boundary.label} at ${boundary.at_sgt} Asia/Singapore`,
        `- What's next: ${
          state.stopRequested ? `nothing — the run is stopped (${state.endReason})` : records.some((r) => r.status === "pending") ? "dispatch probes against pending records" : "await successor policy"
        }`,
        `- Open escalations: ${handoff.escalations.length}`,
      ].join("\n") + "\n",
    );
    await state.events.append("HANDOFF", { reason: "refresh", seq: state.events.seq });
  }

  /** 3–6 plain-language lines (goal §2.6). */
  async status(runId: string): Promise<string[]> {
    const state = this.runs.get(runId);
    if (!state) {
      // Cold read from disk (a restart, or a run this process never held).
      const runDir = this.runDirFor(runId);
      try {
        const handoff = JSON.parse(await fsp.readFile(runDir + "/state/handoff.json", "utf8")) as {
          current_subgoal: string;
          last_adjudicated: string;
          budget: { state: string; peak_or_offpeak: { label: string }; pec_spent?: number; pec_cap?: number };
          next_window: { label: string; at_sgt: string };
          task_state?: { pending?: number };
        };
        const now = new Date();
        const boundary = nextWindowBoundary(now, this.cfg.rateCalendar);
        const lines = [
          `Subgoal: ${handoff.current_subgoal}`,
          `Last adjudicated: ${handoff.last_adjudicated}`,
          // The window and the rate are read for now, not as they were when the handoff was written.
          `Budget: ${handoff.budget.state} (${peakStatusNow(now, this.cfg.rateCalendar).label})${budgetSuffix(handoff.budget)}; ${boundary.label} at ${boundary.at_sgt} Asia/Singapore`,
        ];
        // A run that ended before a restart says why it ended, the same as one still in memory.
        const end = await readRunEnd(runDir, handoff);
        lines.push(end ? stoppedStatusLine(end, handoff.task_state?.pending ?? 0) : `Next window: ${handoff.next_window.label} at ${handoff.next_window.at_sgt} Asia/Singapore`);
        return lines;
      } catch {
        return [`Unknown run ${runId}`];
      }
    }
    const now = new Date();
    // Never wait on the intake expansion. On a live planner it runs for minutes,
    // and a control center asking for status must get an answer now (the bot's
    // request used to hang for the whole expansion; mock runs never showed it).
    if (!state.intakeSettled) {
      const budget = this.budgetSummary(runId, now);
      const boundary = nextWindowBoundary(now, this.cfg.rateCalendar);
      const waited = Math.round((now.getTime() - state.expansionStartedAt) / 1000);
      return [
        `Subgoal: ${state.brief.text}`,
        `Last adjudicated: none yet — the planner is still expanding the objective (${waited}s so far)`,
        `Budget: ${budget.state} (${budget.peak_or_offpeak.label})${budgetSuffix(budget)}; ${boundary.label} at ${boundary.at_sgt} Asia/Singapore`,
        "Next: the first probes dispatch when the expansion ends; a stop is acknowledged within 30s and the run then never starts.",
      ];
    }
    const boundary = nextWindowBoundary(now, this.cfg.rateCalendar);
    const records = state.taskState.records;
    const budget = this.budgetSummary(runId, now);
    const deferred = state.scheduler?.queueDepth() ?? 0;
    const pending = records.filter((r) => r.status === "pending").length;
    const blocked = records.filter((r) => r.status === "blocked").length;
    const lines = [
      `Subgoal: ${state.contract?.objective ?? state.brief.text}`,
      `Last adjudicated: ${lastAdjudicated(state)}`,
      `Budget: ${budget.state} (${budget.peak_or_offpeak.label})${budgetSuffix(budget)}; ${boundary.label} at ${boundary.at_sgt} Asia/Singapore`,
    ];
    // Probes parked by an exhausted budget are neither pending nor dispatched: say
    // so, and when they come back by themselves.
    const parkedForBudget = (await state.frontier.load()).nodes.filter((n) => n.status === "parked" && n.dead_reason?.startsWith(PARKED_FOR_BUDGET)).length;
    const resetAt = budget.quota_resets_at ? Date.parse(budget.quota_resets_at) : Number.NaN;
    if (state.stopRequested) {
      // A stop fences off the round in flight first (up to 30s); only then is the reason on record.
      lines.push(
        state.endReason
          ? stoppedStatusLine(
              { reason: state.endReason, by: state.endBy, requiredAcceptance: state.contract ? state.contract.acceptance.filter((a) => a.blocking).length : null },
              pending,
            )
          : "Stopping — the round in flight is fenced off; the final report follows within 30s.",
      );
    } else if (state.waitingFor) {
      lines.push(`Waiting for you — the director ${state.waitingFor.kind === "ask" ? "asks" : "is blocked"}: ${state.waitingFor.text.slice(0, 280)}`);
      lines.push(`To answer: amend ${runId} <your answer>`);
    } else if (parkedForBudget > 0 && budget.state === "EXHAUSTED") {
      lines.push(
        `Next: ${parkedForBudget} probe(s) parked until the plan quota resets${Number.isFinite(resetAt) ? ` at ${sgtParts(new Date(resetAt)).iso_sgt} Asia/Singapore` : ""}; they resume by themselves then`,
      );
    } else if (deferred > 0) {
      lines.push(`Next: ${deferred} probe(s) deferred to the next off-peak window; ${pending} pending record(s); ${blocked} blocked`);
    } else {
      lines.push(`Next: ${pending} pending record(s) to dispatch; ${blocked} blocked`);
    }
    return lines;
  }

  // -------------------------------------------------------------------------
  // Control (goal §2.5, §7)
  // -------------------------------------------------------------------------

  async stop(runId: string, by: string, reason = "explicit stop"): Promise<void> {
    const state = this.runs.get(runId);
    if (!state) throw new Error(`unknown run ${runId}`);
    const command = await state.control.push("stop", by, { reason });
    state.stopRequested = true;
    state.stopping = true;
    if (state.drainTimer) {
      clearTimeout(state.drainTimer);
      state.drainTimer = null;
    }
    if (state.quotaTimer) {
      clearTimeout(state.quotaTimer);
      state.quotaTimer = null;
    }
    state.waitingFor = null;
    // Off-peak deferrals die with the run: the queue file keeps the history.
    const deferred = state.scheduler?.queueDepth() ?? 0;
    state.scheduler?.clear();
    state.deferredCancelled = deferred;
    await state.events.append("CONTROL_COMMAND", { command: "stop", revision: command.revision, by });
    // §1.1: halt dispatch promptly, then fence in-flight work. The worker
    // observes stopRequested between stages; give it up to 30s to settle so
    // no late result commits after the terminal report.
    if (state.inflight) {
      await Promise.race([
        state.inflight.catch(() => undefined),
        new Promise((r) => setTimeout(r, 30_000)),
      ]);
    }
    // Stop condition §3.3: write final report, reply.
    await this.finishRun(runId, state, reason, by, { command: "stop", revision: command.revision });
  }

  async pause(runId: string, by: string): Promise<void> {
    const state = this.runs.get(runId);
    if (!state) throw new Error(`unknown run ${runId}`);
    const command = await state.control.push("pause", by, {});
    state.paused = true;
    await state.events.append("CONTROL_COMMAND", { command: "pause", revision: command.revision, by });
    await state.events.append("PAUSED", { by });
    await state.events.append("CONTROL_RECEIPT", { command: "pause", revision: command.revision, status: "applied" });
  }

  async resume(runId: string, by: string): Promise<void> {
    const state = this.runs.get(runId);
    if (!state) throw new Error(`unknown run ${runId}`);
    const command = await state.control.push("resume", by, {});
    state.paused = false;
    await state.events.append("CONTROL_COMMAND", { command: "resume", revision: command.revision, by });
    await state.events.append("RESUMED", { by });
    await state.events.append("CONTROL_RECEIPT", { command: "resume", revision: command.revision, status: "applied" });
    // Anything deferred while paused gets a fresh scheduling decision now.
    if ((state.scheduler?.queueDepth() ?? 0) > 0) this.drainDeferredSoon(runId);
    else void this.directAndContinue(runId, state);
  }

  // -------------------------------------------------------------------------
  // Live budget + off-peak scheduling (goal §6.3, §6.8) — inert in mock mode
  // -------------------------------------------------------------------------

  private governorFor(runId: string): BudgetGovernor | null {
    return this.opts.governor ?? this.runGovernors.get(runId) ?? null;
  }

  /** What handoff/status say about spend: computed from the ledger when a
   * governor is wired; the phase-1 label otherwise. */
  private budgetSummary(runId: string, now: Date): BudgetSummary {
    const governor = this.governorFor(runId);
    const peakOrOffpeak = peakStatusNow(now, this.cfg.rateCalendar);
    if (!governor) {
      return {
        state: "AMPLE",
        state_source: "label",
        note: "mock adapter: no model calls, no plan spend; governor not wired",
        peak_or_offpeak: peakOrOffpeak,
      };
    }
    const snapshot = governor.snapshot(now, nextSgtMidnight(now));
    return {
      state: snapshot.state,
      state_source: snapshot.state_source,
      note: "computed from the usage ledger (goal §6.3)",
      ...(snapshot.quota_resets_at ? { quota_resets_at: snapshot.quota_resets_at } : {}),
      pec_spent: round2(snapshot.pec_spent),
      pec_cap: Number.isFinite(snapshot.pec_cap) ? round2(snapshot.pec_cap) : undefined,
      burn_per_minute: round2(snapshot.burn_per_minute),
      peak_or_offpeak: peakOrOffpeak,
    };
  }

  /** Queued (deferred) probes for a run — 0 without a scheduler. */
  deferredCount(runId: string): number {
    return this.runs.get(runId)?.scheduler?.queueDepth() ?? 0;
  }

  /** GET /budget view (goal §6.3): one row per governor. */
  budgetSnapshot(now = new Date()) {
    if (!this.opts.governor && !this.opts.governorForRun) {
      return { mode: "mock" as const, note: "no governor wired (mock adapter): no model calls, no plan spend" };
    }
    const governors = [
      ...(this.opts.governor ? [{ run_id: "*", governor: this.opts.governor }] : []),
      ...[...this.runGovernors.entries()].map(([run_id, governor]) => ({ run_id, governor })),
    ];
    const resetAt = nextSgtMidnight(now);
    return {
      mode: "live" as const,
      peak_or_offpeak: peakStatusNow(now, this.cfg.rateCalendar),
      next_window: nextWindowBoundary(now, this.cfg.rateCalendar),
      runs: governors.map(({ run_id, governor }) => ({ run_id, ...governor.snapshot(now, resetAt) })),
      ledger_entries: governors.reduce((n, g) => n + g.governor.ledger.all().length, 0),
    };
  }

  private specForNode(state: RunState, node: FrontierNode): ProbeSpec {
    const meta = node.meta ?? {};
    return {
      probeId: node.id,
      // A director-dispatched probe carries its whole subtask; the intake's
      // exploration probes carry only their title.
      goal: typeof meta["goal"] === "string" ? meta["goal"] : node.title,
      probeClass: node.probe_class ?? "deferrable",
      anchorKnowledgeId: node.anchor?.knowledge_node_id ?? "",
      frontierNodeId: node.id,
      ...(Array.isArray(meta["acceptance"]) ? { acceptanceIds: meta["acceptance"].filter((id): id is string => typeof id === "string") } : {}),
      ...(meta["exploration"] === true ? { readOnly: true } : {}),
    };
  }

  /** Gate-3 dispatch behind the off-peak scheduler (goal §6.8). A deferred
   * probe is queued and re-decided when the window opens — nothing is lost. */
  private async dispatchScheduled(runId: string, state: RunState, spec: ProbeSpec): Promise<ProbeOutcome> {
    if (state.stopRequested) return skipped(probeIdOf(spec), "stop requested");
    if (state.paused) {
      this.scheduleDrain(runId, state, "paused");
      return skipped(probeIdOf(spec), "run paused; probe re-decided on resume");
    }
    const now = new Date();
    const scheduler = state.scheduler;
    if (scheduler) {
      const decision = scheduler.decide(spec.probeClass, now, {
        runningByClass: state.runningByClass,
        runOtherwiseIdle: Object.values(state.runningByClass).every((n) => n === 0),
        deferredOldestTs: scheduler.items()[0]?.ts ?? null,
      });
      if (decision.action === "defer") {
        const nextWindow = scheduler.nextBoundary(now);
        await scheduler.defer({ probe_id: spec.probeId, probe_class: spec.probeClass, est_pec: 0, reason: decision.reason }, now);
        await state.events.append("OFFPEAK_DEFERRED", {
          probe_id: spec.probeId,
          probe_class: spec.probeClass,
          reason: decision.reason,
          next_window: nextWindow,
        });
        this.scheduleDrain(runId, state, decision.reason);
        return skipped(spec.probeId, `deferred to the ${nextWindow.label} window: ${decision.reason}`);
      }
      if (decision.action === "promote") {
        scheduler.remove(spec.probeId);
        // The policy promotes the highest-yield queued probe. If that is a
        // different probe, run it now and queue this one in its place.
        const top = scheduler.highestYieldDeferred();
        if (top && top.probe_id !== spec.probeId) {
          scheduler.remove(top.probe_id);
          const topNode = (await state.frontier.load()).nodes.find((n) => n.id === top.probe_id);
          if (topNode && topNode.status === "open") {
            await scheduler.defer(
              { probe_id: spec.probeId, probe_class: spec.probeClass, est_pec: 0, reason: `swapped for ${top.probe_id} (${decision.reason})` },
              now,
            );
            await state.events.append("OFFPEAK_PROMOTED", { probe_id: top.probe_id, swapped_out: spec.probeId, reason: decision.reason });
            await this.runProbe(runId, state, this.specForNode(state, topNode));
            return skipped(spec.probeId, `deferred: swapped for ${top.probe_id}`);
          }
        }
        await state.events.append("OFFPEAK_PROMOTED", { probe_id: spec.probeId, reason: decision.reason });
      }
    }
    return this.runProbe(runId, state, spec);
  }

  private async runProbe(runId: string, state: RunState, spec: ProbeSpec): Promise<ProbeOutcome> {
    state.runningByClass[spec.probeClass] += 1;
    try {
      return await dispatchProbe(this.ctx(runId, state), spec);
    } finally {
      state.runningByClass[spec.probeClass] -= 1;
    }
  }

  /** Wake the run when the next off-peak window opens (or for a capacity retry). */
  private scheduleDrain(runId: string, state: RunState, reason: string): void {
    if (state.drainTimer || state.stopRequested || !state.scheduler) return;
    const now = Date.now();
    const boundary = new Date(state.scheduler.nextBoundary(new Date(now)).at).getTime();
    const windowWait = !/max_parallel|paused/.test(reason);
    const delayMs = windowWait ? Math.min(Math.max(boundary - now + 5_000, 1_000), 8 * 3_600_000) : 60_000;
    const timer = setTimeout(() => {
      state.drainTimer = null;
      this.drainDeferredSoon(runId);
    }, delayMs);
    timer.unref?.();
    state.drainTimer = timer;
  }

  private drainDeferredSoon(runId: string): void {
    void this.drainDeferred(runId).catch((err) => {
      void this.autonomy(`off-peak drain failed for ${runId}: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  /** Wake the run when an exhausted budget may be back: at the reset the
   * provider named, or every five minutes when it named none. Separate from the
   * off-peak drain timer, which keeps its own schedule. */
  private scheduleQuotaWake(runId: string, state: RunState, resetAt: string | null): void {
    if (state.stopRequested) return;
    const reset = resetAt ? Date.parse(resetAt) : Number.NaN;
    const delayMs = Number.isFinite(reset)
      ? Math.min(Math.max(reset - Date.now() + 15_000, 1_000), 12 * 3_600_000)
      : 5 * 60_000;
    if (state.quotaTimer) clearTimeout(state.quotaTimer);
    const timer = setTimeout(() => {
      state.quotaTimer = null;
      void this.reviveBudgetParked(runId).catch((err) => {
        void this.autonomy(`budget wake failed for ${runId}: ${err instanceof Error ? err.message : String(err)}`);
      });
    }, delayMs);
    timer.unref?.();
    state.quotaTimer = timer;
    state.events
      .append("BUDGET_STATE", {
        state: "EXHAUSTED",
        parked_until: Number.isFinite(reset) ? resetAt : null,
        note: Number.isFinite(reset) ? "probes park until the plan's reset; the run wakes then" : "probes park; the run re-checks every 5 minutes",
      })
      .catch((err: unknown) => {
        // Never swallowed: a run that thinks it will wake, and will not, is the worst outcome here.
        void this.autonomy(`budget state event failed for ${runId}: ${err instanceof Error ? err.message : String(err)}`);
      });
  }

  /** Re-open the probes that parked for their budget — but only once the budget
   * is really back — and dispatch them. Public so an operator — or a test — can
   * force the check. Returns how many probes resumed. */
  async reviveBudgetParked(runId: string): Promise<number> {
    const state = this.runs.get(runId);
    if (!state || state.stopRequested) return 0;
    const governor = this.governorFor(runId);
    const snapshot = governor?.snapshot(new Date(), null);
    if (snapshot?.state === "EXHAUSTED") {
      this.scheduleQuotaWake(runId, state, snapshot.quota_resets_at ?? null); // not yet: look again later
      return 0;
    }
    let resumed = 0;
    for (const node of (await state.frontier.load()).nodes) {
      if (state.stopRequested) break;
      if (node.kind !== "probe" || node.status !== "parked" || !node.dead_reason?.startsWith(PARKED_FOR_BUDGET)) continue;
      // `undefined` is dropped by the store's merge, so the marker is replaced, not kept.
      await state.frontier.setStatus(node.id, "open", { dead_reason: undefined });
      await state.events.append("BUDGET_RESUMED", { probe_id: node.id });
      resumed += 1;
      const fresh = (await state.frontier.load()).nodes.find((n) => n.id === node.id);
      if (fresh) await this.dispatchScheduled(runId, state, this.specForNode(state, fresh));
    }
    if (resumed > 0) await this.directAndContinue(runId, state);
    if (!state.stopRequested) await this.writeHandoff(runId);
    return resumed;
  }

  /** Re-decide every queued probe now. Public so resume — or a test — can force it. */
  async drainDeferred(runId: string): Promise<number> {
    const state = this.runs.get(runId);
    if (!state?.scheduler || state.stopRequested) return 0;
    let decided = 0;
    for (const item of state.scheduler.items()) {
      if (state.stopRequested) break;
      state.scheduler.remove(item.probe_id);
      const node = (await state.frontier.load()).nodes.find((n) => n.id === item.probe_id);
      if (!node || node.status !== "open") continue;
      decided += 1;
      await this.dispatchScheduled(runId, state, this.specForNode(state, node));
    }
    await this.directAndContinue(runId, state);
    if (!state.stopRequested) await this.writeHandoff(runId);
    return decided;
  }

  /** Human amendments apply immediately and stack on the immutable intake
   * (goal §2.5); every classified message gets a receipt. */
  async amend(runId: string, sender: string, amendmentText: string): Promise<{ amendmentId: string }> {
    const state = this.runs.get(runId);
    if (!state) throw new Error(`unknown run ${runId}`);
    const command = await state.control.push("amend", sender, { amendment: amendmentText });
    const amendmentId = `am-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    await writeAtomic(
      path.join(this.runDirFor(runId), `amendments/${amendmentId}.json`),
      JSON.stringify({ id: amendmentId, sender, text: amendmentText, applied_at: new Date().toISOString() }, null, 2) + "\n",
    );
    // A human answer is a durable constraint: mark contradicted facts untrusted
    // (goal §2.5). Phase-1 matching: the amendment text must overlap the fact.
    const untrustedIds = await state.taskState.markFactsUntrusted(
      (title) => amendmentText.split(/\s+/).some((w) => w.length > 6 && title.includes(w)),
      `contradicted by amendment ${amendmentId}`,
    );
    await state.events.append("CONTROL_COMMAND", { command: "amend", revision: command.revision, by: sender });
    await state.events.append("STATE_UPDATED", { records_updated: untrustedIds, reason: "amendment untrusted-marking" });
    await state.events.append("CONTROL_RECEIPT", { command: "amend", revision: command.revision, status: "applied" });
    // A director waiting on ask/blocked re-routes with the amendment in hand.
    if (state.waitingFor) {
      state.waitingFor = null;
      state.directorFeedback = `The operator amended the run:\n"${amendmentText}"\nRe-evaluate the route with this in hand.`;
    }
    void this.directAndContinue(runId, state).catch((err) => {
      void this.autonomy(`director loop failed after an amendment for ${runId}: ${err instanceof Error ? err.message : String(err)}`);
    });
    return { amendmentId };
  }

  async waitForExpansion(runId: string): Promise<{ degraded: boolean }> {
    const state = this.runs.get(runId);
    if (!state) throw new Error(`unknown run ${runId}`);
    return state.expansionDone;
  }

  getRunIds(): string[] {
    return [...this.runs.keys()];
  }

  getContract(runId: string): Contract | null {
    return this.runs.get(runId)?.contract ?? null;
  }

  getBrief(runId: string): ProvisionalBrief | undefined {
    return this.runs.get(runId)?.brief;
  }

  taskState(runId: string) {
    return this.runs.get(runId)?.taskState;
  }

  probeOutcomes(runId: string): ProbeOutcome[] {
    void runId;
    return [];
  }
}

function lastAdjudicated(state: RunState): string {
  try {
    const file = path.join(state.runDir, "state/events.jsonl");
    const raw = fs.readFileSync(file, "utf8");
    let last = "none yet";
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const event = JSON.parse(line) as { type: string; payload: Record<string, unknown> };
        if (event.type === "ADJUDICATED") {
          last = `${event.payload["probe_id"]}: ${event.payload["verdict"]}`;
        }
      } catch {
        /* torn line */
      }
    }
    return last;
  } catch {
    return "none yet";
  }
}

// ---------------------------------------------------------------------------
// Live budget rendering helpers
// ---------------------------------------------------------------------------

interface BudgetSummary {
  state: string;
  state_source: string;
  note: string;
  pec_spent?: number;
  pec_cap?: number;
  burn_per_minute?: number;
  peak_or_offpeak: { is_peak: boolean; label: string };
  quota_resets_at?: string | null;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** " — 12.3/5000 PEC" when spend is ledger-backed; nothing for the mock label. */
function budgetSuffix(budget: { pec_spent?: number; pec_cap?: number; quota_resets_at?: string | null }): string {
  if (typeof budget.pec_spent !== "number") return "";
  const cap = typeof budget.pec_cap === "number" && Number.isFinite(budget.pec_cap) ? `/${round2(budget.pec_cap)}` : "";
  // The provider's own reset time for an exhausted plan allowance, in the operator's clock.
  const reset = budget.quota_resets_at ? Date.parse(budget.quota_resets_at) : Number.NaN;
  const until = Number.isFinite(reset) ? `; plan quota resets at ${sgtParts(new Date(reset)).iso_sgt} Asia/Singapore` : "";
  return ` — ${round2(budget.pec_spent)}${cap} PEC${until}`;
}

/** git in `cwd`, or a rejected promise when git is absent — callers decide whether that matters. */
function git(cwd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, timeout: 30_000 }, (err) => (err ? reject(err) : resolve()));
  });
}

function skipped(probeId: string, note: string): ProbeOutcome {
  return { probe_id: probeId, verdict: "SKIPPED", completion: "blocked", integrity: "clean", contract_audit: "unknown", note };
}

function probeIdOf(spec: ProbeSpec): string {
  return spec.probeId;
}

/** The governor's cap is daily: the next reset is the next Singapore midnight. */
function nextSgtMidnight(now: Date): Date {
  const SGT_OFFSET_MS = 8 * 3_600_000;
  const shifted = now.getTime() + SGT_OFFSET_MS;
  const sgtDayStart = Math.floor(shifted / 86_400_000) * 86_400_000;
  return new Date(sgtDayStart + 86_400_000 - SGT_OFFSET_MS);
}

export function contractSha(contract: Contract): string {
  return createHash("sha256").update(JSON.stringify(contract)).digest("hex");
}
