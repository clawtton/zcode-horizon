// Run service — goal-v3 §2–§3. Ties intake, expansion, the MEA round, status
// rendering, and the control bus together. The HTTP API and CLI are thin
// layers over this class.

import fsp from "node:fs/promises";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import type { Config } from "../config.ts";
import { EventLog } from "../orchestrator/event-log.ts";
import { safeRunDir } from "../orchestrator/run-boundary.ts";
import { ControlBus } from "../orchestrator/control-bus.ts";
import { ClaimStore } from "../orchestrator/claims.ts";
import { KnowledgeStore } from "../graph/knowledge.ts";
import { FrontierStore } from "../frontier/frontier.ts";
import { TaskStateStore, initTaskStateFile } from "../mea/task-state.ts";
import { makeProvisionalBrief, type ProvisionalBrief } from "../intake/brief.ts";
import { runExpansion, writeIntakeFiles } from "../intake/expand.ts";
import { dispatchProbe, type ProbeOutcome, type ProbeSpec } from "../mea/loop.ts";
import type { AgentAdapter } from "../models/adapter.ts";
import type { Contract } from "../mea/types.ts";
import { writeAtomic } from "../mea/types.ts";
import { makeAutonomyLogger } from "../orchestrator/run-context.ts";
import { guardEnabled } from "../config.ts";
import { nextWindowBoundary, peakStatusNow } from "../budget/window.ts";

const execFileAsync = promisify(execFile);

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
  expansionDone: Promise<{ degraded: boolean }>;
  stopRequested: boolean;
  paused: boolean;
  stopping: boolean;
  inflight: Promise<unknown> | null;
}

export class RunService {
  private readonly runs = new Map<string, RunState>();
  private readonly runsRoot: string;

  constructor(
    private readonly cfg: Config,
    private readonly adapters: { primary: AgentAdapter; secondary: AgentAdapter; planner?: AgentAdapter; auditor?: AgentAdapter },
    opts: { runsRoot?: string } = {},
  ) {
    this.runsRoot = opts.runsRoot ?? path.join(cfg.root, "runs");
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

    const workspace = this.resolveWorkspace(input.text, runDir);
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
      expansionDone: Promise.resolve({ degraded: false }),
      stopRequested: false,
      paused: false,
      stopping: false,
      inflight: null,
    };
    this.runs.set(runId, state);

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
  private resolveWorkspace(text: string, runDir: string): string {
    const anchor = this.findAnchorPath(text);
    if (anchor) return anchor;
    const workspace = path.join(runDir, "workspace");
    fs.mkdirSync(workspace, { recursive: true });
    execFileAsync("git", ["init", "-q"], { cwd: workspace }).catch(() => {});
    fs.writeFileSync(path.join(workspace, "PROBE.md"), `# Run workspace\n\nCreated by zcode-horizon intake.\n`);
    execFileAsync("git", ["add", "-A"], { cwd: workspace }).catch(() => {});
    execFileAsync(
      "git",
      ["-c", "user.email=horizon@localhost", "-c", "user.name=horizon", "commit", "-q", "-m", "workspace init"],
      { cwd: workspace },
    ).catch(() => {});
    return workspace;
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

    // Planner lane: premium planner when configured, else the primary model.
    const { output, degraded } = await runExpansion(this.adapters.planner ?? this.adapters.primary, brief, {
      repairCalls: this.cfg.horizon.intake.repair_calls,
    });
    if (degraded) {
      await state.events.append("INTAKE_DEGRADED", { reason: "expansion failed validation after repair; provisional brief used" });
    }
    const receivedAt = brief.received_at;
    const { contractSha256, contract } = await writeIntakeFiles(state.runDir, brief, output, receivedAt);
    state.contract = contract;

    await initTaskStateFile(state.runDir, runId);
    await state.taskState.initFromContract(contract);
    await state.events.append("BRIEF_EXPANDED", { intake_model: output.intake_model, degraded });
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

    await state.events.append("RUN_STARTED", { workspace: brief.workspace, workspace_kind: brief.workspace_kind });
    await this.writeHandoff(runId);
    await state.events.append("CHECKPOINT", { epoch: state.events.seq });

    // Dispatch the first probes (gate 3) unless stopped meanwhile.
    for (const probeId of probeIds) {
      if (state.stopRequested || state.paused) break;
      const node = (await state.frontier.load()).nodes.find((n) => n.id === probeId);
      if (!node) continue;
      const spec: ProbeSpec = {
        probeId: probeId,
        goal: node.title,
        probeClass: "deferrable",
        anchorKnowledgeId: source.node.id,
        frontierNodeId: probeId,
      };
      await dispatchProbe(this.ctx(runId, state), spec);
    }
    await this.writeHandoff(runId);
    return { degraded };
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
      contract: state.contract ?? state.brief.provisional_contract,
      autonomy: this.autonomy.bind(this),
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
      budget: {
        state: "AMPLE",
        note: "phase-1: live budget governor lands with the budget phase",
        peak_or_offpeak: peakStatusNow(now, this.cfg.rateCalendar),
      },
      next_window: boundary,
      escalations: [] as string[],
      offpeak_queue_depth: 0,
      stop_requested: state.stopRequested,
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
        `- Budget: ${handoff.budget.state} (${handoff.budget.peak_or_offpeak.label}); next window: ${boundary.label} at ${boundary.at_sgt} Asia/Singapore`,
        `- What's next: ${records.some((r) => r.status === "pending") ? "dispatch probes against pending records" : "await successor policy"}`,
        `- Open escalations: ${handoff.escalations.length}`,
      ].join("\n") + "\n",
    );
    await state.events.append("HANDOFF", { reason: "refresh", seq: state.events.seq });
  }

  /** 3–6 plain-language lines (goal §2.6). */
  async status(runId: string): Promise<string[]> {
    const state = this.runs.get(runId);
    if (!state) {
      // Cold read from disk.
      try {
        const handoff = JSON.parse(await fsp.readFile(this.runDirFor(runId) + "/state/handoff.json", "utf8")) as {
          current_subgoal: string;
          last_adjudicated: string;
          budget: { state: string; peak_or_offpeak: { label: string } };
          next_window: { label: string; at_sgt: string };
        };
        return [
          `Subgoal: ${handoff.current_subgoal}`,
          `Last adjudicated: ${handoff.last_adjudicated}`,
          `Budget: ${handoff.budget.state} (${handoff.budget.peak_or_offpeak.label})`,
          `Next window: ${handoff.next_window.label} at ${handoff.next_window.at_sgt} Asia/Singapore`,
        ];
      } catch {
        return [`Unknown run ${runId}`];
      }
    }
    await state.expansionDone;
    const boundary = nextWindowBoundary(new Date(), this.cfg.rateCalendar);
    const records = state.taskState.records;
    const lines = [
      `Subgoal: ${state.contract?.objective ?? state.brief.text}`,
      `Last adjudicated: ${lastAdjudicated(state)}`,
      `Budget: AMPLE (${peakStatusNow(new Date(), this.cfg.rateCalendar).label}); ${boundary.label} at ${boundary.at_sgt} Asia/Singapore`,
    ];
    if (state.stopRequested) {
      lines.push(
        `Run is stopped. ${records.filter((r) => r.status === "pending").length} pending record(s) cancelled with it.`,
      );
    } else {
      lines.push(
        `Next: ${records.filter((r) => r.status === "pending").length} pending record(s) to dispatch; ${records.filter((r) => r.status === "blocked").length} blocked`,
      );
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
    const runDir = this.runDirFor(runId);
    const records = state.taskState.records;
    const summary = [
      `# Final report — ${runId}`,
      ``,
      `- Reason: ${reason} (by ${by})`,
      `- Objective: ${state.contract?.objective ?? state.brief.text}`,
      `- Records: ${records.filter((r) => r.status === "completed").length} completed / ${records.length} total`,
      `- Answered from audited task state only (goal §3.3).`,
    ].join("\n") + "\n";
    await writeAtomic(path.join(runDir, "final-report.md"), summary);
    await state.events.append("CONTROL_RECEIPT", { command: "stop", revision: command.revision, status: "applied" });
    await state.events.append("RUN_STOPPED", { reason, by });
    await this.autonomy(`run ${runId} stopped by ${by}: ${reason}`);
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

export function contractSha(contract: Contract): string {
  return createHash("sha256").update(JSON.stringify(contract)).digest("hex");
}
