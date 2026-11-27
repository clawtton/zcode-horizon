// Portions derived from LongHorizon-Harness (MIT), src/lh_harness/provider_errors.py @ 6340303; see NOTICE.
// Portions derived from LongHorizon-Harness (MIT), src/lh_harness/runtime_signals.py @ 6340303; see NOTICE.
//
// Failure classification for the ZCode adapter (goal-v3 §8): quota vs
// authentication vs model_unavailable vs rate_limit vs network vs task
// failure. Only runtime-level signals count as hard failures; a traceback
// inside tool output is task evidence, not an adapter failure.
//
// Goal-specific routing: `quota` sets the governor to EXHAUSTED (never a probe
// failure); `authentication` escalates; `model_unavailable` switches to the
// other model (§5).

export type ProviderFailureKind =
  | "timeout"
  | "quota"
  | "authentication"
  | "model_unavailable"
  | "rate_limit"
  | "network"
  | "provider_error";

export interface ProviderFailure {
  kind: ProviderFailureKind;
  abort_reason: string;
  message: string;
}

const CLASSIFIERS: { kind: ProviderFailureKind; pattern: RegExp }[] = [
  {
    kind: "model_unavailable",
    pattern: /(?:model.{0,80}(?:not supported|unsupported|not found|does not exist|unavailable|invalid|not available|access denied|no access)|(?:not supported|unsupported|not found|does not exist|unavailable|invalid).{0,80}model|模型.{0,40}(?:不支持|不存在|不可用|无权限|无访问权限|无效))/is,
  },
  {
    kind: "authentication",
    pattern: /(?:\b401\b|unauthori[sz]ed|not logged in|login required|authentication (?:failed|required)|invalid (?:api[ _-]?key|auth|token)|missing (?:api[ _-]?key|auth|token)|oauth.{0,40}(?:expired|invalid))/is,
  },
  {
    kind: "quota",
    // Z.ai credit-plan wording added (goal §6.1/§8): credit balance, spend cap.
    pattern: /(?:insufficient[_ -]?quota|quota exceeded|credit balance|billing.{0,40}(?:required|disabled|limit)|spend limit|usage limit|insufficient credit|credits? exhausted|额度(?:不足|已用尽|超限)|计费.{0,20}(?:限制|禁用))/is,
  },
  {
    kind: "rate_limit",
    pattern: /(?:\b429\b|rate[ _-]?limit|too many requests|overloaded|请求过多|限流|过载)/i,
  },
  {
    kind: "network",
    pattern: /(?:connection (?:error|failed|reset|closed)|stream disconnected|network (?:error|unreachable)|timed? out|dns|name resolution|tls|certificate)/i,
  },
];

const SECRET_VALUE_RE = /\b(api[_-]?key|auth[_-]?token|access[_-]?token|password|secret)(\s*[=:]\s*)(\S+)/gi;

export function redactSecrets(text: string): string {
  return text.replace(SECRET_VALUE_RE, (_m, key: string, sep: string) => `${key}${sep}***REDACTED***`);
}

/** Harness-local failure markers appended by our adapters (goal §8 adapter). */
export const GUARD_REJECTION_MESSAGE =
  "Auditor workspace read-only guard could not inspect every path; the audit was rejected fail-closed.";

export interface FailureCandidate {
  status: "done" | "timeout" | "error" | "cancelled";
  error?: string | null;
  actions_log: string;
  /** Exit code from the CLI process (ZCode adapter). */
  exit_code?: number;
}

/** Classify a failed episode. Returns null when the episode is a healthy
 * round (status done, no hard runtime signal) — a traceback inside tool
 * output stays task evidence. */
export function classifyProviderFailure(candidate: FailureCandidate): ProviderFailure | null {
  const hardStatus = candidate.status === "error" || candidate.status === "timeout" || candidate.status === "cancelled";
  const hardExit = candidate.exit_code !== undefined && candidate.exit_code !== 0 && ![130, 143, 129].includes(candidate.exit_code);
  if (!hardStatus && !hardExit) return null;

  const cancelledExit = [130, 143, 129].includes(candidate.exit_code ?? 0);
  if (candidate.status === "cancelled" || cancelledExit) {
    return { kind: "provider_error", abort_reason: "cancelled", message: redactSecrets(clean(candidate.error ?? "episode cancelled", 1200)) };
  }
  const combined = redactSecrets(clean([candidate.error ?? "", candidate.actions_log].filter(Boolean).join("\n"), 4000));
  if (candidate.status === "timeout") {
    return { kind: "timeout", abort_reason: "provider_timeout", message: clean(candidate.error ?? "episode timed out", 1200) };
  }
  for (const { kind, pattern } of CLASSIFIERS) {
    if (pattern.test(combined)) {
      return { kind, abort_reason: `provider_${kind}`, message: firstLine(combined) };
    }
  }
  return { kind: "provider_error", abort_reason: "provider_error", message: firstLine(candidate.error ?? combined) || "agent runtime failed" };
}

/** Routing per goal §8: what the harness does with a classified failure. */
export function routingFor(failure: ProviderFailure): "exhausted" | "escalate" | "switch_model" | "retry_probe" | "fail_round" {
  switch (failure.kind) {
    case "quota":
      return "exhausted"; // governor EXHAUSTED, never a probe failure
    case "authentication":
      return "escalate";
    case "model_unavailable":
      return "switch_model";
    case "rate_limit":
    case "network":
      return "retry_probe";
    default:
      return "fail_round";
  }
}

function clean(text: string, limit: number): string {
  return text.split(/\r?\n/).filter((l) => l.trim()).join(" ").slice(0, limit);
}

function firstLine(text: string): string {
  return text.split(/\r?\n/).find((l) => l.trim())?.trim().slice(0, 300) ?? "";
}

void GUARD_REJECTION_MESSAGE;
