# Two-lane model plan: premium intelligence + cheap GLM swarm

Goal-v3 §5 role separation, made concrete with a provider-agnostic capability
split. Rakazo (or any Grok-bot-style control center) remains the only human
surface; it relays signed commands and grounded status but never grants model
authority, permissions, or acceptance.

## Lanes

| Lane | Provider | Roles | Can do | Can never do |
|---|---|---|---|---|
| **Premium** (config `models.premium`) | Any OpenAI-compatible or Anthropic-compatible API (OpenAI, Claude, Gemini-compat endpoint, gateway) — one config block: `api_style`, `base_url`, `model`, `api_key_env` | **Planner** (intake analysis, setup plan, probe decomposition, replanning) and **Auditor** (independent verification of milestones/final deliverable) | Read versioned, redacted, size-bounded *text packets* assembled by the supervisor; return findings | Touch the filesystem, run commands, dispatch jobs, write acceptance state, change caps/permissions, see executor trajectories or raw host paths |
| **Execution** (config `models.mode=zcode-live`, `models.zcode_live`) | GLM via the supported ZCode CLI (`zcode -p`, stream-json) | **Executor** probes (scout, implement, run allowed tests, assemble evidence) and **cheap** ops (status summarization, classification) | Mutate only their scoped workspace attempt; run allowlisted tests; produce evidence artifacts | Accept their own work, touch the control plane or OpenAI credentials, egress beyond the envelope, escalate privileges |
| **Supervisor** (deterministic code, no model) | — | Routing, claims, budgets, scheduler, verifier invocation, state writes | The ONLY writer of audited task state; validates plans/results, runs local verifiers, enforces caps | Delegate judgment to any model; both lanes are advisory inputs |

## Why the split (measured)

The controlled case study (`paper/`) found **verified parity** between a single
strong-model session and the MEA loop on a short task, at **6.1× tokens** — the
audit structure's value is assurance and the verification-debt curve, not raw
capability. The economically rational split is therefore: spend premium tokens
on the *small, high-leverage* text stages (understanding a messy objective,
decomposing it, adversarially reviewing the result) and spend cheap GLM tokens
on the *long, mechanical* middle (implementation, evidence assembly, retries),
where per-step capability matters less than total coverage.

## Budgets and off-peak

- **Separate caps per lane**: OpenAI spend in its own currency/tokens; GLM in its
  provider units/windows. Never mix a discount assumption into a hard cap —
  verified discounts inform *scheduling preference* only.
- **Off-peak**: deferrable executor/audit work queues for verified off-peak
  windows (Asia/Singapore 14:00–18:00 weekday peak in the seed calendar);
  premium planning happens once at intake and replans only on refuted verdicts —
  it is `critical`/`cheap` class and never deferred.
- The premium lane is **opt-in**: `models.premium.enabled=true` plus
  `HORIZON_PREMIUM_API_KEY` in the environment. Missing key ⇒ the lane fails
  closed as a classified episode error (never a silent fallback to another
  provider, never a crash).

## Fallback rules

- Premium planner unavailable at intake → deterministic provisional contract +
  `INTAKE_DEGRADED` (already implemented); run proceeds on GLM.
- Premium auditor unavailable at review → fallback auditor (same model, fresh
  session) with a `degraded: true` note in the audit event; the verdict header
  still applies, and the final report flags the degraded assurance level.
- GLM/ZCode unavailable → probes park; the run waits or reroutes per §3.4; never
  falls back to an unsupported endpoint.

## Config

```jsonc
// config/horizon.config.json
"models": {
  "mode": "mock",              // or "zcode-live"
  "premium": {
    "enabled": false,          // opt-in; costs real money when on
    "api_style": "openai-chat",// or "anthropic-messages"
    "base_url": "https://api.openai.com/v1",
    "model": "",               // operator pins the exact model id
    "api_key_env": "HORIZON_PREMIUM_API_KEY",
    "max_output_tokens": 4096,
    "timeout_s": 240,
    "max_packet_chars": 60000,
    "roles": { "planner": true, "auditor": true }
  },
  "zcode_live": { "bin": "zcode", "provider_config_file": "", "credentials_file": "", "credential_secret_file": "", "data_base_root": "" }
  // credentials_file + credential_secret_file point at the store written by `zcode login`
  // (docs/coding-plan-login.md); deployment values belong in the gitignored config/horizon.local.json
}
```

`tests/premium-adapter.test.ts` proves: packet transmission, both API styles,
usage mapping, key-env fail-closed, HTTP-error classification, packet clipping.
