// Model proxy — goal-v3 §11. ZCode inside the sandbox reaches the model only
// through this harness-owned loopback proxy; the plan credential is injected
// here, usage is recorded (§6.1), per-model rate limits are enforced, and the
// traffic is scanned for honeytokens. Plan terms restrict usage to officially
// supported tools: ALL model traffic must originate from ZCode — the harness
// never calls the coding endpoint directly.

import type { AgentAdapter } from "./adapter.ts";

export interface ModelCallGuardConfig {
  /** The only host:port the proxy accepts model traffic on. */
  proxyBaseUrl: string;
  /** Blocked direct-endpoint hosts (the coding endpoint itself). */
  blockedHosts: string[];
}

export const DEFAULT_MODEL_CALL_GUARD: ModelCallGuardConfig = {
  proxyBaseUrl: "http://127.0.0.1:8791",
  blockedHosts: ["api.z.ai", "open.bigmodel.cn", "api.anthropic.com", "api.openai.com"],
};

export class DirectModelCallError extends Error {}

/** Guard: a model call must be issued through a registered AgentAdapter (the
 * ZCode adapter, whose requests flow through the loopback proxy). Any direct
 * endpoint call — e.g. a harness component fetching the coding API itself —
 * throws. `disabled` is the test-only override (gate 6). */
export function assertModelTrafficViaAdapter(
  caller: { kind: "adapter"; adapter: AgentAdapter } | { kind: "direct"; host: string },
  opts: { guard?: ModelCallGuardConfig; disabled?: boolean } = {},
): void {
  if (opts.disabled) return;
  const guard = opts.guard ?? DEFAULT_MODEL_CALL_GUARD;
  if (caller.kind === "adapter") return; // adapters are the sanctioned path
  if (guard.blockedHosts.some((host) => caller.host === host || caller.host.endsWith(`.${host}`))) {
    throw new DirectModelCallError(
      `direct model call to ${caller.host} is blocked: all model traffic must originate from ZCode via ${guard.proxyBaseUrl} (goal §11)`,
    );
  }
  throw new DirectModelCallError(`direct model calls are not permitted from the harness (${caller.host})`);
}

/** The provider config handed to a ZCode session: model traffic is pinned to
 * the loopback proxy (goal §11 model-proxy clause). */
export function providerConfigForRun(opts: {
  proxyBaseUrl: string;
  runId: string;
  model: string;
}): Record<string, unknown> {
  return {
    api: { baseUrl: opts.proxyBaseUrl },
    model: opts.model,
    // Per-run isolation: each concurrent session gets its own data dir (§8).
    run_id: opts.runId,
  };
}
