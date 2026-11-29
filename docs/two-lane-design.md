# Two-lane model plan: premium intelligence + cheap GLM swarm

Goal-v3 §5 role separation, made concrete with a provider-agnostic capability
split. Rakazo (or any Grok-bot-style control center) remains the only human
surface; it relays signed commands and grounded status but never grants model
authority, permissions, or acceptance.

## Lanes

| Lane | Provider | Roles | Can do | Can never do |
|---|---|---|---|---|
| **Premium** (config `models.premium`) | Any OpenAI-compatible or Anthropic-compatible API (OpenAI, Claude, Gemini-compat endpoint, gateway) — one config block: `api_style`, `base_url`, `model`, `api_key_env` / `api_key_file` | **Planner** (intake analysis: the run brief, contract, acceptance criteria, ambiguities) and **Auditor** (independent review of a probe's result) | Read the *text packet* the supervisor assembles (prompt, executor report, task state, and a read-only capture of what the executor changed in the workspace); return findings | Touch the filesystem, run commands, dispatch jobs, write acceptance state, change caps/permissions, see executor trajectories or raw host paths |
| **Execution** (config `models.mode=zcode-live`, `models.zcode_live`) | GLM on the coding plan, through the supported ZCode CLI (`zcode -p`, stream-json) | **Executor** probes (scout, implement, run allowed tests, assemble evidence); when no premium lane is on, also planner and adjudicator | Mutate only their scoped workspace attempt; run allowlisted tests; produce evidence artifacts | Accept their own work, touch the control plane or the premium credentials, egress beyond the envelope, escalate privileges |
| **Supervisor** (deterministic code, no model) | — | Routing, claims, budgets, scheduler, verifier invocation, state writes | The ONLY writer of audited task state; validates plans/results, runs local verifiers, enforces caps | Delegate judgment to any model; both lanes are advisory inputs |

## Why the split (measured)

The controlled case study (`paper/`) found **verified parity** between a single
strong-model session and the MEA loop on a short task, at **6.1× tokens** — the
audit structure's value is assurance and the verification-debt curve, not raw
capability. The economically rational split is therefore: spend premium tokens
on the *small, high-leverage* text stages (understanding a messy objective,
decomposing it, adversarially reviewing the result) and spend cheap GLM tokens
on the *long, mechanical* middle (implementation, evidence assembly, retries).

What live running added (2026-11-29, `docs/coding-plan-login.md`): a headless
GLM session always runs at the model's **highest** effort and no role file can
lower it, so GLM planning calls are both slower and dearer than they look
(55 s to 400 s and 12 to 59 PEC for one intake expansion). On the premium lane
the effort *is* a setting. That tilts the planner role further toward premium.

## Using OpenAI credits for the brain (GPT‑6.2 Sol at xhigh)

**What each role becomes.**

- **Planner → OpenAI: a clean fit — verified live (2026-11-29).** The intake
  expansion is text in, JSON out, with no tools — exactly what the premium lane
  is. GPT‑6.2 Sol at `xhigh` returned a valid 2,119-character brief on the first
  try, in English, in 19 s: **420 input and 1,520 output tokens** for the whole
  planning call (GLM‑5.4 at max effort took 55 s and 6,732 output tokens for the
  same job; with tools, 402 s).
- **Adjudicator → OpenAI: works, against a capture.** The premium lane is
  tool-less by design, so the supervisor now takes a read-only capture of the
  workspace after the executor finishes — `git status`, the diff since the
  state the executor started from, and the contents of new files, bounded by
  `mea.prompt_pack.auditor_evidence_chars` — and puts it in the auditor's
  prompt as **Workspace evidence** (`src/adjudicator/evidence-packet.ts`; the
  capture is proven to write nothing). An OpenAI adjudicator verifies the
  report against that capture; a GLM adjudicator still opens the workspace
  itself and uses the capture as a starting point. What the capture cannot do:
  run the code or the tests — if the executor's report claims "12 tests pass",
  the adjudicator reads the claim and the diff, not a test run.
- **Executor stays on GLM.** It is the role that acts, and the coding plan is
  reached only through the ZCode CLI.

**Cost.** Premium calls are not in the PEC ledger (GLM rates do not describe
them). Every call is a `MODEL_CALL` event with `lane: "premium"` and OpenAI's
own input/output token counts in `runs/<run_id>/state/events.jsonl`; dollars are
on OpenAI's usage page. Two settings bound each call: `max_output_tokens`
(reasoning tokens count against it — 4096 is too small for xhigh planning;
32000 leaves room) and `timeout_s`.

**Setup (four steps; the key never enters the repo or a chat).**

1. *Give the harness the key.* Either the environment variable
   `HORIZON_PREMIUM_API_KEY` on the service process, or — simpler in a
   container — a private file:

   ```bash
   umask 077; mkdir -p secrets; cat > secrets/openai.key   # paste the key, press Enter, Ctrl-D
   chmod 600 secrets/openai.key                            # secrets/ is gitignored
   ```

2. *Turn the lane on* in `config/horizon.local.json` (the gitignored deployment
   override):

   ```jsonc
   "models": { "premium": {
     "enabled": true,
     "api_style": "openai-chat",
     "base_url": "https://api.openai.com/v1",
     "model": "gpt-6.2-sol",
     "reasoning_effort": "xhigh",
     "api_key_env": "HORIZON_PREMIUM_API_KEY",
     "api_key_file": "secrets/openai.key",
     "max_output_tokens": 32000,
     "timeout_s": 600,
     "roles": { "planner": true, "auditor": true } } }
   ```

3. *Prove it before a run needs it:*

   ```bash
   npx tsx src/orchestrator/cli.ts preflight
   # PROBE planner (premium): authenticated — ran gpt-6.2-sol (requested gpt-6.2-sol); answered "OK" in 1834ms (tokens in 21, out 413)
   ```

   This is also where a wrong model id or an effort value OpenAI does not
   accept for that model shows up, as `HTTP 400` — change `reasoning_effort`
   accordingly. With `probe_on_boot` the same probe runs at every restart.

4. *Restart `serve`.* The banner names the lane:

   ```
   PREMIUM: planner on gpt-6.2-sol at xhigh effort via https://api.openai.com/v1 — spends on that provider; every call is logged in MODEL_CALL (lane=premium) and never priced in the GLM ledger.
   ```

**If OpenAI is unavailable** (key, quota, network, timeout) the premium auditor
is replaced by the GLM adjudicator for that probe and the `AUDIT_REPORT` event
carries `degraded: true` with the auditor that ran; a premium planner that fails
at intake leaves the run on the provisional brief (`INTAKE_DEGRADED`, with the
reason). Neither is a silent success.

`reasoning_effort` is sent as OpenAI chat-completions `reasoning_effort`, and
the token cap as `max_completion_tokens`; the Anthropic style ignores
`reasoning_effort` (its thinking is a token budget).

## Budgets and off-peak

- **Separate caps per lane**: premium spend in its provider's tokens; GLM in the
  plan's credits. Never mix a discount assumption into a hard cap — verified
  discounts inform *scheduling preference* only.
- **Off-peak on the BigModel plan**: calls cost 50% of the base credits outside
  Mon–Fri 14:00–18:00 (UTC+8), the window the calendar already encodes.
  Deferrable executor work queues for it; planning happens once at intake and is
  `critical`/`cheap` class, never deferred. A plan's time ceiling (HTTP 429,
  code 1308) parks the run until the reset the provider names.
- The premium lane is **opt-in**: `models.premium.enabled=true` plus a key (env
  or file). A missing key fails closed as a classified episode error — never a
  silent fallback to another provider, never a crash.

## Config

```jsonc
// config/horizon.config.json (defaults) — deployment values go in the gitignored config/horizon.local.json
"models": {
  "mode": "mock",              // or "zcode-live"
  "premium": {
    "enabled": false,          // opt-in; costs real money when on
    "api_style": "openai-chat",// or "anthropic-messages"
    "base_url": "https://api.openai.com/v1",
    "model": "",               // operator pins the exact model id
    "api_key_env": "HORIZON_PREMIUM_API_KEY",
    "api_key_file": "",        // or a private file, e.g. secrets/openai.key
    "reasoning_effort": null,  // openai-chat only, e.g. "xhigh"
    "max_output_tokens": 4096, // includes reasoning tokens
    "timeout_s": 240,
    "max_packet_chars": 60000,
    "roles": { "planner": true, "auditor": true }
  },
  "zcode_live": { /* see docs/coding-plan-login.md */ }
}
```

`tests/premium-adapter.test.ts` proves: packet transmission, both API styles,
usage mapping, key from env or file (env wins) and fail-closed without either,
HTTP-error classification, packet clipping, `reasoning_effort` +
`max_completion_tokens`.
