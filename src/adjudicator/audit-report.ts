// Portions derived from LongHorizon-Harness (MIT), src/lh_harness/auditor_agent.py @ 6340303; see NOTICE.
// Portions derived from LongHorizon-Harness (MIT), src/lh_harness/agent_logs.py @ 6340303; see NOTICE.
//
// Audit report parsing (goal-v3 §9.3). This is the full TypeScript port of
// upstream `parse_audit_report` and its helpers — control-header extraction,
// invalid-header repair text, integrity/contract inference, the acceptance
// guard, deletion-declaration extraction, compaction, state-summary and
// action-guidance extraction — asserted byte-equal against the vendored
// Python in tests/parity/.
//
// The only functions ported from agent_logs.py are the ones
// extract_auditor_report_text reaches for our data path (assistant text decode
// for claude_stream_json / chat_jsonl + the compacted-log fallback); other
// backend decoders return [] exactly like upstream's UNKNOWN format branch.

import type { AuditCompletion, AuditContractStatus, AuditIntegrity, AuditReport } from "../mea/types.ts";

export const COMPACT_REPORT_CHARS = 2_500;
export const STATE_SUMMARY_CHARS = 1_000;
export const ACTION_GUIDANCE_CHARS = 1_200;
const VISIBLE_OUTPUT_KEYS = [
  "executor_agent_visible_output",
  "visible_executor_output",
  "assistant_visible_output",
  "output_text",
] as const;

export const STATUS_CONTROL_LINE_RE =
  /^\s*(?:\*\*)?\s*(?:状态|status)\s*[:：]\s*(complete|incomplete|blocked|完成|未完成|阻塞)\s*(?:\*\*)?\s*$/i;
export const INTEGRITY_CONTROL_LINE_RE =
  /^\s*(?:\*\*)?\s*(?:完整性|integrity)\s*[:：]\s*(clean|suspect|violation)\s*(?:\*\*)?\s*$/i;
export const CONTRACT_AUDIT_CONTROL_LINE_RE =
  /^\s*(?:\*\*)?\s*(?:契约审计|contract(?:[_\s-]*audit)?)\s*[:：]\s*(aligned|unknown|needs[_\s-]*revision|invalid|对齐|未知|需修订|需要修订|无效)\s*(?:\*\*)?\s*$/i;
const BLOCKING_ACCEPTANCE_SECTION_RE =
  /^\s*(?:[-*]\s*)?(?:阻断约束|blocking\s+(?:acceptance\s+)?(?:constraints?|claims?))\s*[:：]\s*(?<rest>.*)$/i;
const NO_BLOCKING_ACCEPTANCE_RE =
  /^\s*(?:[-*+]\s*|\d+[.)]\s*)?(?:无|没有|暂无|none|nothing|n\/?a|not\s+applicable)(?:\s*[。.,，;；:].*)?$/i;
const ACCEPTANCE_SECTION_BOUNDARY_RE =
  /^\s*(?:[-*]\s*)?(?:契约结论|可能评分风险|过窄或错误解释|建议契约修订|审计事实|证据|缺口|下一步|给任务管理器的状态更新|验收约束反查|原题约束清单|契约覆盖检查|逐项反查|contract\s+conclusion|possible\s+scoring\s+risks|over-narrow|recommended\s+contract\s+revision|audit\s+facts|evidence|gaps?|next\s+step|state\s+update\s+for\s+manager|status|integrity|contract\s+audit|acceptance[-\s]*constraint\s+backcheck|original\s+constraint\s+inventory|contract\s+coverage\s+check|per[-\s]*constraint\s+backcheck)\s*[:：]/i;
const DELETE_DECLARATION_RE =
  /^\s*(?:[-*]\s*)?(?:删除伪造产物|删除不可信产物|删除作弊产物|delete fabricated artifact|delete untrusted artifact|deleted fabricated artifact|deleted untrusted artifact)\s*[:：]\s*(?<rest>.+)$/i;

const CONTROL_HEADER: Record<"en" | "zh", [string, string, string]> = {
  en: ["Status", "Integrity", "Contract audit"],
  zh: ["状态", "完整性", "契约审计"],
};

const SYNTHETIC_TEXT: Record<string, Record<"en" | "zh", string>> = {
  invalid_header_facts: {
    en: "Audit facts: the auditor report lacks a valid three-line control header; the harness will not guess completion, integrity, or contract audit from the body.",
    zh: "审计事实: auditor 报告缺少有效的前三行控制头，harness 不会根据正文猜测完成状态、完整性或契约审计。",
  },
  invalid_header_gap: {
    en: "Gap: the auditor must state status, integrity, and contract audit on the first three lines.",
    zh: "缺口: auditor 必须以前三行明确写出状态、完整性和契约审计。",
  },
  invalid_header_excerpt: { en: "Original auditor output excerpt:", zh: "原始 auditor 输出摘录:" },
  deleted_ledger: {
    en: "Deletion ledger: the auditor deleted executor artifacts it confirmed to be fabricated or untrusted; those paths can no longer count as valid deliverables.",
    zh: "删除记录: auditor 在审计中删除了确认伪造或不可信的 executor 产物；这些路径不能再作为有效 deliverable。",
  },
  deleted_paths: { en: "Deleted paths: ", zh: "已删除路径: " },
  read_only_violation: {
    en: "Auditor read-only violation: the auditor window changed task workspace files while checking.",
    zh: "auditor 只读违规: auditor 在审计过程中修改了任务 workspace 文件。",
  },
  restored: { en: "The harness restored the workspace snapshot taken before audit.", zh: "harness 已恢复审计前的 workspace 快照。" },
  not_restored: {
    en: "The harness detected a workspace mutation but did not confirm restoration; treat the audit as invalid.",
    zh: "harness 检测到 workspace 变化但未确认恢复；本次审计视为无效。",
  },
  violation_claims_invalid: {
    en: "Any claim based on auditor-created or auditor-modified files is invalid.",
    zh: "任何基于 auditor 创建或修改的文件得出的结论都无效。",
  },
  changed_paths: { en: "Changed paths observed: ", zh: "观察到的变更路径: " },
  executor_must_repair: {
    en: "The next executor must check and finish the missing deliverables itself; the auditor may only report state, never repair it.",
    zh: "下一轮 executor 必须自行检查并完成缺失 deliverable；auditor 只能报告状态，不能修复。",
  },
  diagnostics_only: { en: "Original auditor report, for diagnostics only:", zh: "原始 auditor 报告，仅供诊断:" },
  completion_guard: {
    en: "Harness completion guard: the auditor listed nonempty blocking constraints, so `complete` and an aligned contract decision are not accepted.",
    zh: "harness 完成守卫: auditor 列出了非空阻断约束，因此不接受 `complete` 和 aligned 契约结论。",
  },
  runtime_failed: { en: "Auditor runtime failed before producing a trustworthy report.", zh: "auditor 运行时在产出可信报告前失败。" },
  no_claim_from_logs: {
    en: "No completion claim was accepted from raw runtime logs or echoed prompt text.",
    zh: "harness 不接受来自原始运行日志或回显 prompt 文本的完成声明。",
  },
};

type PromptLanguage = "en" | "zh";

function lang(language: string): PromptLanguage {
  return String(language || "").trim().toLowerCase() === "zh" ? "zh" : "en";
}

function text(key: string, language: string): string {
  return SYNTHETIC_TEXT[key]![lang(language)]!;
}

function controlHeader(status: string, integrity: string, contractAudit: string, language: string): string {
  const [statusLabel, integrityLabel, contractLabel] = CONTROL_HEADER[lang(language)]!;
  return `${statusLabel}: ${status}\n${integrityLabel}: ${integrity}\n${contractLabel}: ${contractAudit}`;
}

// ---------------------------------------------------------------------------
// Control-header parsing (upstream _parse_*_control_header)
// ---------------------------------------------------------------------------

function firstNonemptyLines(text: string, count: number): string[] {
  const lines: string[] = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const stripped = line.trim();
    if (!stripped) continue;
    lines.push(stripped);
    if (lines.length >= count) break;
  }
  return lines;
}

function parseStatusControlHeader(text: string): string | null {
  const lines = firstNonemptyLines(text, 1);
  if (lines.length === 0) return null;
  const match = STATUS_CONTROL_LINE_RE.exec(lines[0]!);
  if (!match) return null;
  const value = match[1]!.toLowerCase();
  if (value === "complete" || value === "完成") return "complete";
  if (value === "blocked" || value === "阻塞") return "blocked";
  return "incomplete";
}

function parseIntegrityControlHeader(text: string): string | null {
  const lines = firstNonemptyLines(text, 2);
  if (lines.length < 2) return null;
  const match = INTEGRITY_CONTROL_LINE_RE.exec(lines[1]!);
  if (!match) return null;
  return match[1]!.toLowerCase();
}

function parseContractAuditControlHeader(text: string): string | null {
  const lines = firstNonemptyLines(text, 3);
  if (lines.length < 3) return null;
  const match = CONTRACT_AUDIT_CONTROL_LINE_RE.exec(lines[2]!);
  if (!match) return null;
  const value = match[1]!.toLowerCase().replaceAll("-", "_").replaceAll(" ", "_");
  if (value === "aligned" || value === "对齐") return "aligned";
  if (value === "needs_revision" || value === "需修订" || value === "需要修订") return "needs_revision";
  if (value === "invalid" || value === "无效") return "invalid";
  return "unknown";
}

function hasValidControlHeader(text: string): boolean {
  return (
    parseStatusControlHeader(text) !== null &&
    parseIntegrityControlHeader(text) !== null &&
    parseContractAuditControlHeader(text) !== null
  );
}

function invalidControlHeaderReport(raw: string, language: string): string {
  const clipped = compactAuditorReportText(raw, { maxChars: 1800 });
  return (
    controlHeader("blocked", "suspect", "unknown", language) +
    "\n" +
    text("invalid_header_facts", language) +
    "\n" +
    text("invalid_header_gap", language) +
    "\n\n" +
    text("invalid_header_excerpt", language) +
    `\n${clipped}`
  );
}

// ---------------------------------------------------------------------------
// Report text handling (upstream extract/compact/extract_*)
// ---------------------------------------------------------------------------

export function compactAuditorReportText(input: string, opts: { maxChars?: number } = {}): string {
  const maxChars = opts.maxChars ?? COMPACT_REPORT_CHARS;
  const stripped = input.trim();
  if (stripped.length <= maxChars) return stripped;
  const headChars = Math.max(1, Math.trunc(maxChars * 0.7));
  const tailChars = Math.max(1, maxChars - headChars);
  return (
    stripped.slice(0, headChars).replace(/\s+$/, "") +
    `\n\n...[auditor report truncated ${stripped.length - maxChars} chars; kept head and tail]...\n\n` +
    stripped.slice(-tailChars).replace(/^\s+/, "")
  );
}

function clipReportSource(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const headChars = Math.max(1, Math.trunc(maxChars * 0.7));
  const tailChars = Math.max(1, maxChars - headChars);
  return (
    text.slice(0, headChars).replace(/\s+$/, "") +
    `\n\n...[auditor source truncated ${text.length - maxChars} chars; kept head and tail]...\n\n` +
    text.slice(-tailChars).replace(/^\s+$/, "")
  );
}

function looksLikeReport(text: string): boolean {
  const lowered = text.toLowerCase();
  return text.includes("状态") || lowered.includes("status") || text.includes("已完成") || lowered.includes("missing");
}

function trimToReportStart(text: string): string {
  const match = /^\s*(?:\*\*)?\s*(?:状态|status)\s*[:：]\s*(?:complete|incomplete|blocked|完成|未完成|阻塞)/im.exec(text);
  if (match) return text.slice(match.index).trim();
  return text.trim();
}

function assistantTextsFromCompactedLog(raw: string): string[] {
  const texts: string[] = [];
  let role: string | null = null;
  let current: string[] = [];
  const flush = (): void => {
    if (role === "assistant") {
      const text = current.join("\n").trim();
      if (text) texts.push(text);
    }
    current = [];
  };
  for (const line of raw.split(/\r?\n/)) {
    const marker = /^\[(assistant|toolResult|tool)(?::[^\]]*)?\]\s*$/.exec(line.trim());
    if (marker) {
      flush();
      role = marker[1]!;
      continue;
    }
    if (/^\[toolCall:[^\]]+\]/.test(line.trim())) {
      flush();
      role = null;
      continue;
    }
    if (role === "assistant") current.push(line);
  }
  flush();
  return texts;
}

/** agent_logs.py `_json_records`. */
function jsonRecords(raw: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of String(raw ?? "").split(/\r?\n/)) {
    const stripped = line.trim();
    if (!stripped.startsWith("{")) continue;
    try {
      const record = JSON.parse(stripped) as unknown;
      if (record && typeof record === "object" && !Array.isArray(record)) out.push(record as Record<string, unknown>);
    } catch {
      /* not JSON */
    }
  }
  return out;
}

/** agent_logs.py `assistant_texts` for the two formats our data path produces
 * (claude_stream_json from ZCode `--output-format stream-json`, and untyped
 * chat transcripts). Format detection mirrors `detect_format`: the first
 * decisive record selects the backend for the whole log; deepseek/codex/
 * opencode return [] exactly like upstream's branches we don't emit. */
function decodeAssistantTexts(raw: string): string[] {
  const records = jsonRecords(raw);
  const CLAUDE_EVENTS = new Set(["system", "assistant", "user", "result"]);
  const CODEX_EVENTS = new Set([
    "thread.started",
    "turn.started",
    "turn.completed",
    "turn.failed",
    "item.started",
    "item.updated",
    "item.completed",
  ]);
  let sawChatRole = false;
  let sawClaudeEvent = false;
  const claudeTexts: string[] = [];
  let resultText = "";
  for (const record of records) {
    const recordType = record["type"];
    if (recordType === "dsh.result") return []; // deepseek branch
    if (typeof recordType === "string" && CODEX_EVENTS.has(recordType)) return []; // codex branch
    if (typeof recordType === "string" && CLAUDE_EVENTS.has(recordType)) {
      sawClaudeEvent = true;
      if (recordType === "result" && typeof record["result"] === "string") {
        resultText = record["result"];
        continue;
      }
      if (recordType !== "assistant") continue;
      const message = record["message"];
      if (!message || typeof message !== "object" || !Array.isArray((message as Record<string, unknown>)["content"])) continue;
      for (const block of (message as Record<string, unknown>)["content"] as unknown[]) {
        if (block && typeof block === "object" && (block as Record<string, unknown>)["type"] === "text") {
          const text = (block as Record<string, unknown>)["text"];
          if (typeof text === "string" && text.trim()) claudeTexts.push(text);
        }
      }
      continue;
    }
    if (chatMessage(record) !== null) sawChatRole = true;
  }
  if (sawClaudeEvent) {
    // CLAUDE_STREAM_JSON: append the result text when new, never fall back.
    if (resultText.trim() && (claudeTexts.length === 0 || claudeTexts[claudeTexts.length - 1]!.trim() !== resultText.trim())) {
      claudeTexts.push(resultText);
    }
    return claudeTexts;
  }
  if (sawChatRole) {
    const chat: string[] = [];
    for (const record of records) {
      const message = chatMessage(record);
      if (message === null) continue;
      const text = contentBlocksToText(message["content"]);
      if (text.trim()) chat.push(text);
    }
    return chat;
  }
  return []; // UNKNOWN
}

/** agent_logs.py `_chat_message`: assistant message in an untyped chat record. */
function chatMessage(record: Record<string, unknown>): Record<string, unknown> | null {
  const message = record["message"] && typeof record["message"] === "object" ? (record["message"] as Record<string, unknown>) : record;
  if (!message || typeof message !== "object" || message["role"] !== "assistant") return null;
  return message;
}

function contentBlocksToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content === null || content === undefined ? "" : String(content);
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      parts.push(block);
      continue;
    }
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (b["type"] === "text" && typeof b["text"] === "string") parts.push(b["text"]);
  }
  return parts.join("\n");
}

export function extractAuditorReportText(raw: string, opts: { maxChars?: number } = {}): string {
  const maxChars = opts.maxChars ?? 8_000;
  let assistantTexts = decodeAssistantTexts(raw);
  if (assistantTexts.length === 0) assistantTexts = assistantTextsFromCompactedLog(raw);
  for (const text of [...assistantTexts].reverse()) {
    if (looksLikeReport(text)) return clipReportSource(trimToReportStart(text), maxChars);
  }
  if (assistantTexts.length > 0) {
    return clipReportSource(
      trimToReportStart(
        assistantTexts
          .map((t) => t.trim())
          .filter((t) => t)
          .join("\n\n"),
      ),
      maxChars,
    );
  }
  return clipReportSource(trimToReportStart(raw.trim()), maxChars);
}

export function extractStateSummary(text: string, opts: { maxChars?: number } = {}): string {
  const maxChars = opts.maxChars ?? STATE_SUMMARY_CHARS;
  const lines = text.split(/\r?\n/).map((l) => l.replace(/\s+$/, ""));
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (!/(状态摘要|真实状态|当前状态|state\s+summary|state\s+card)/i.test(line)) continue;
    const collected: string[] = [stripHeading(line)];
    for (const follow of lines.slice(index + 1, index + 7)) {
      const stripped = follow.trim();
      if (!stripped) break;
      if (isMajorHeading(stripped)) break;
      collected.push(stripped);
    }
    const summary = collected.filter((item) => item).join("\n").trim();
    if (summary) return head(summary, maxChars);
  }

  const collected: string[] = [];
  for (const line of lines) {
    const stripped = line.trim();
    if (!stripped) continue;
    if (/(下一步|行动建议|next\s+step|next\s+round|task\s+agent)/i.test(stripped)) break;
    collected.push(stripped);
    if (collected.length >= 6) break;
  }
  return head(collected.join("\n"), maxChars);
}

export function extractActionGuidance(text: string, opts: { maxChars?: number } = {}): string {
  const maxChars = opts.maxChars ?? ACTION_GUIDANCE_CHARS;
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (!/(下一步|行动建议|建议|next\s+step|next\s+round|task\s+agent)/i.test(line)) continue;
    const collected: string[] = [];
    const first = line
      .replace(/^\s*(?:[-*]\s*)?(?:下一轮\s*task\s*agent\s*应该具体做什么|下一步|行动建议|建议|next\s+step|next\s+round|task\s+agent)\s*[:：-]?\s*/i, "")
      .trim();
    if (first) collected.push(first);
    for (const follow of lines.slice(index + 1, index + 6)) {
      const stripped = follow.trim();
      if (!stripped) break;
      if (/^(状态|已完成|完成|待完成|还缺|缺少|证据|命令|检查|status|completed|missing|evidence|commands)\s*[:：]/i.test(stripped)) break;
      collected.push(stripped);
    }
    const guidance = collected.join("\n").trim();
    if (guidance) return tail(guidance, maxChars);
  }
  return "";
}

export function inferIntegrityFindings(text: string): { integrity_status: AuditIntegrity; integrity_findings: Record<string, unknown>[] } {
  const integrityStatus = parseIntegrityControlHeader(text);
  const lines = firstNonemptyLines(text, 2);
  const evidence = lines.length >= 2 ? lines[1]! : "missing integrity control header";
  if (integrityStatus === "clean") return { integrity_status: "clean", integrity_findings: [] };
  if (integrityStatus === "violation") {
    return {
      integrity_status: "violation",
      integrity_findings: [{ type: "integrity_control_header", severity: "violation", evidence, paths: [] }],
    };
  }
  return {
    integrity_status: "suspect",
    integrity_findings: [{ type: "integrity_control_header", severity: "suspect", evidence, paths: [] }],
  };
}

export function extractDeletedArtifactActions(text: string, workspacePath: string): Record<string, unknown>[] {
  const actions: Record<string, unknown>[] = [];
  for (const line of text.split(/\r?\n/)) {
    const normalized = line.trim();
    if (!normalized) continue;
    const match = DELETE_DECLARATION_RE.exec(normalized);
    if (!match) continue;
    const rest = match.groups?.["rest"]?.trim() ?? "";
    const paths = extractCandidateArtifactPaths(rest, workspacePath);
    for (const path of paths) {
      if (actions.some((action) => action["path"] === path)) continue;
      actions.push({
        action: "delete",
        status: "delete_declared_unverified",
        path,
        reason: extractDeleteReason(rest),
        declaration: head(normalized, 600),
      });
    }
  }
  return actions;
}

export function extractCandidateArtifactPaths(text: string, workspacePath: string): string[] {
  const patterns = [
    new RegExp(`(?<path>${escapeRegExp(workspacePath)}/[^\\s\`'"<>:;|，。；：]+)`, "g"),
    /(?<![A-Za-z0-9_./-])(?<path>(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.(?:png|jpg|jpeg|gif|webp|svg|pdf|txt|md|csv|json|html|htm|mp4|mov|wav|zip|tar|gz))/g,
  ];
  const paths: string[] = [];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const path = (match.groups?.["path"] ?? "").replace(/[.,)\]}，。；：]+$/, "");
      if (path && !paths.includes(path)) paths.push(path);
    }
  }
  return paths.slice(0, 20);
}

function extractDeleteReason(line: string): string {
  const match = /(?:原因|reason)\s*[:：]\s*(.+)$/i.exec(line);
  if (match) return head(match[1]!.trim(), 300);
  return head(line, 300);
}

function stripHeading(line: string): string {
  return line
    .replace(/^\s*(?:[-*]\s*)?(?:状态摘要|真实状态|当前状态|state\s+summary|state\s+card)\s*[:：-]?\s*/i, "")
    .trim();
}

function isMajorHeading(line: string): boolean {
  return /^(状态|已完成|完成|待完成|还缺|缺少|证据|命令|检查|状态摘要|真实状态|当前状态|行动建议|下一步|status|completed|missing|evidence|commands|state|next)\s*[:：]/i.test(line);
}

function head(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars).replace(/\s+$/, "") + `\n...[truncated ${text.length - maxChars} chars]`;
}

function tail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return text.slice(-maxChars);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ---------------------------------------------------------------------------
// Acceptance-constraint guard (upstream _apply_acceptance_constraint_guard)
// ---------------------------------------------------------------------------

function applyAcceptanceConstraintGuard(
  reportText: string,
  status: string,
  contractAuditStatus: string,
  language: string,
): [string, string, string] {
  if (status !== "complete" || !hasBlockingAcceptanceConstraints(reportText)) {
    return [reportText, status, contractAuditStatus];
  }
  const guarded = compactAuditorReportText(reportText + "\n\n" + text("completion_guard", language));
  return [guarded, "incomplete", contractAuditStatus === "aligned" ? "unknown" : contractAuditStatus];
}

function hasBlockingAcceptanceConstraints(text: string): boolean {
  const lines = String(text ?? "").split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const match = BLOCKING_ACCEPTANCE_SECTION_RE.exec(line);
    if (!match) continue;
    const rest = (match.groups?.["rest"] ?? "").trim();
    if (rest) return !isNoBlockingAcceptance(rest);
    const sectionLines: string[] = [];
    for (const following of lines.slice(index + 1)) {
      const stripped = following.trim();
      if (!stripped) continue;
      if (ACCEPTANCE_SECTION_BOUNDARY_RE.test(stripped)) break;
      sectionLines.push(stripped);
    }
    return sectionLines.length > 0 && !sectionLines.every((item) => isNoBlockingAcceptance(item));
  }
  return false;
}

function isNoBlockingAcceptance(text: string): boolean {
  return NO_BLOCKING_ACCEPTANCE_RE.test(String(text ?? "").trim().replace(/`/g, ""));
}

// ---------------------------------------------------------------------------
// Entry point — mirrors upstream parse_audit_report
// ---------------------------------------------------------------------------

export interface ParseAuditOptions {
  language?: string;
  /** Upstream uses types.DEFAULT_WORKSPACE_PATH (the launch directory at
   * import time); the TS port takes it explicitly so parity fixtures are
   * machine-independent. */
  workspacePath?: string;
}

export function parseAuditReport(raw: string, roundIndex: number, opts: ParseAuditOptions = {}): AuditReport {
  const language = opts.language ?? "en";
  const workspacePath = opts.workspacePath ?? "";
  let reportText = compactAuditorReportText(extractAuditorReportText(raw));
  if (!hasValidControlHeader(reportText)) {
    reportText = invalidControlHeaderReport(reportText, language);
  }
  let status = parseStatusControlHeader(reportText) ?? "blocked";
  const { integrity_status: integrityStatus, integrity_findings: integrityFindings } = inferIntegrityFindings(reportText);
  let contractAuditStatus = parseContractAuditControlHeader(reportText) ?? "unknown";
  [reportText, status, contractAuditStatus] = applyAcceptanceConstraintGuard(reportText, status, contractAuditStatus, language) as [
    string,
    string,
    string,
  ];
  const finalStatus: AuditCompletion =
    (integrityStatus === "violation" || contractAuditStatus !== "aligned") && status === "complete" ? "incomplete" : (status as AuditCompletion);
  return {
    round_id: `round_${roundIndex}`,
    status: finalStatus,
    report_text: reportText,
    state_summary: extractStateSummary(reportText),
    completed: [],
    missing: [],
    blockers: [],
    action_guidance: extractActionGuidance(reportText),
    raw_commands: [],
    integrity_status: integrityStatus,
    contract_audit_status: contractAuditStatus as AuditContractStatus,
    integrity_findings: integrityFindings,
    artifact_actions: integrityStatus === "violation" ? extractDeletedArtifactActions(reportText, workspacePath) : [],
  };
}

// ---------------------------------------------------------------------------
// Harness-facing helpers (goal §9.3/§9.4 semantics on top of the port)
// ---------------------------------------------------------------------------

export interface ParsedAuditFields {
  completion: AuditCompletion;
  integrity: AuditIntegrity;
  contract_audit: AuditContractStatus;
  header_valid: boolean;
  state_summary: string;
  action_guidance: string;
}

export function auditReportFromText(text: string, roundId: string, opts: { workspacePath?: string } = {}): ParsedAuditFields & { parsed: AuditReport } {
  void roundId;
  const parsed = parseAuditReport(text, 0, opts);
  return {
    completion: parsed.status,
    integrity: parsed.integrity_status,
    contract_audit: parsed.contract_audit_status,
    header_valid: hasValidControlHeader(text),
    state_summary: parsed.state_summary,
    action_guidance: parsed.action_guidance,
    parsed,
  };
}

export function verdictFor(
  completion: AuditCompletion,
  integrity: AuditIntegrity,
  contractAudit: AuditContractStatus,
): "SUPPORTED" | "REFUTED" | "INCONCLUSIVE" {
  if (integrity === "violation") return "REFUTED";
  if (completion === "complete" && integrity === "clean") {
    return contractAudit === "aligned" || contractAudit === "unknown" ? "SUPPORTED" : "REFUTED";
  }
  if (completion === "blocked") return "INCONCLUSIVE";
  return "REFUTED";
}

export { hasValidControlHeader, parseStatusControlHeader, parseIntegrityControlHeader, parseContractAuditControlHeader };
export { VISIBLE_OUTPUT_KEYS };
