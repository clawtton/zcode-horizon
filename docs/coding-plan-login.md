# Coding plan → headless episodes: what is wired, what was verified live, what to watch

How `zcode-live` episodes authenticate on a Z.ai / BigModel coding plan, how to
log the headless CLI in once, and the behaviours of the real CLI that the harness
now accounts for. Each "found live" note below was observed on 2026-11-29
against zcode 0.18.0 and the BigModel individual plan; the rest is from the ZCode
source and is marked as such.

## Why a login is needed at all

Every episode runs under its own `HOME` and `ZCODE_DATA_BASE_DIR` (goal §8
isolation). A login made in the desktop app lives in *its* credential store
(`~/.zcode/v2/credentials.json`, sealed with the OS keyring), so an episode
cannot see it. The harness hands each session its credentials through the CLI's
own environment variables:

| Env | What it is | Required when |
|---|---|---|
| `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` | Role file: selects the model (`config.defaultModelSelection`) | always |
| `ZCODE_CREDENTIALS_FILE` | Absolute path to the credential store written by `zcode login` | the selected provider is `account:*` |
| `ZCODE_CREDENTIAL_SECRET_FILE` | The key for that store: a private (0600) 32–4096 byte file that replaces the OS keyring | with the above |
| `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` | The model catalog sessions resolve against (see *Pin the catalog*) | account providers — strongly |

`ZCODE_CREDENTIALS_FILE` is the single entry point every credential reader in a
ZCode process uses; it is read at call time, so one store shared by many
isolated sessions works by design (source: `getCredentialsFilePath()`).

## Two ways a session can authenticate

The preflight refuses anything else — an empty key or an invisible login passes
`zcode --version` and then fails every episode.

1. **Coding-plan login** (`account:*` provider). `zcode login` stores OAuth
   tokens; at request time the CLI exchanges the access token for a short-lived
   project token. **The store holds no refresh token** (observed): when the
   access token expires the login has to be made again, and the boot probe is
   what makes that loud.
2. **API key in the role file** (personal provider, `access.type: "api-key"`
   with a non-empty `access.apiKey`). The CLI reads it inline; an empty key can
   never work. Do **not** copy the desktop's `provider_config.json` for this: a
   provider set up through the desktop keeps its key in the keyring, so the
   copy carries a blank `apiKey`.

## Procedure (once per host or container)

Run as the user the harness runs as, with a store that outlives container
restarts (the repo is bind-mounted at `/app`, so `secrets/` on the host is
`/app/secrets` inside):

```bash
STORE=/app/secrets/zcode-auth                 # gitignored
mkdir -p "$STORE/.zcode/v2" && chmod 700 "$STORE" "$STORE/.zcode" "$STORE/.zcode/v2"
# The store key: generate straight into a 0600 file. Never print it, never commit it.
# If the file already exists, REUSE it — a new key makes the old store unreadable.
node -e 'process.stdout.write(require("crypto").randomBytes(48).toString("hex"))' \
  | (set -o noclobber; cat > "$STORE/.zcode/v2/credential-secret")
chmod 600 "$STORE/.zcode/v2/credential-secret"

HOME="$STORE/login-home" ZCODE_DATA_BASE_DIR="$STORE" \
ZCODE_CREDENTIAL_SECRET_FILE="$STORE/.zcode/v2/credential-secret" \
zcode login bigmodel --no-browser           # or: zcode login zai
# → "Open this URL to sign in: https://bigmodel.cn/login?appId=zcode&…"
# → after you authorize in a browser (≈5-minute window):
#   Login successful as <you>.
#   Model: account:bigmodel-individual-coding-plan/<model>
#   Credentials: <STORE>/.zcode/v2/credentials.json
```

Then, in the harness:

```bash
npx tsx src/orchestrator/cli.ts catalog --refresh   # fetch and pin the current model catalog
npx tsx src/orchestrator/cli.ts preflight           # static checks + one authenticated call per role
npx tsx src/orchestrator/cli.ts serve …             # with probe_on_boot (or --probe) it repeats the probe at boot
```

Deployment settings live in the gitignored **`config/horizon.local.json`**
(deep-merged over the tracked config, which stays `mode: "mock"`):

```jsonc
{ "mea": { "primary_model": "GLM-5.4", "secondary_model": "GLM-5.3" },   // must match the role files
  "models": { "mode": "zcode-live",
  "zcode_live": {
    "bin": "/usr/local/bin/zcode",
    "provider_config_file": "secrets/zcode-provider-executor.json",
    "adjudicator_provider_config_file": "secrets/zcode-provider-adjudicator.json",
    "credentials_file": "/app/secrets/zcode-auth/.zcode/v2/credentials.json",   // absolute
    "credential_secret_file": "/app/secrets/zcode-auth/.zcode/v2/credential-secret",
    "builtin_provider_config_file": "/app/state/zcode-builtin.json",
    "locale": "en-US",
    "probe_on_boot": true } } }
```

A role file only selects a model — account providers are defined by the CLI's
catalog, not by the file:

```jsonc
// secrets/zcode-provider-executor.json
{ "schemaVersion": 1,
  "config": { "defaultModelSelection": { "providerId": "account:bigmodel-individual-coding-plan",
                                         "modelId": "GLM-5.4" } } }
```

One file per role because the CLI has no `--model` flag.

## Installing the CLI completely

The Node bundle needs its provider catalog **next to it** — copy the whole
`dist/`, not just the entry file:

```bash
ZCODE=~/ZCode-build/apps/zcode-cli/packages/cli/dist     # after: pnpm --filter @zcode/cli... build
mkdir -p /opt/zcode-cli && cp -r "$ZCODE/zcode.cjs" "$ZCODE/provider" /opt/zcode-cli/
printf '#!/bin/sh\nexec /opt/node24/bin/node /opt/zcode-cli/zcode.cjs "$@"\n' > /usr/local/bin/zcode
chmod +x /usr/local/bin/zcode
```

With `zcode.cjs` alone, `--version` works and every command that touches the
provider runtime (`-p`, `login`, `app-server`) dies with
`无法定位 CLI ZCode Built-in Provider Config`.

## Pin the catalog — a headless session runs only the FIRST-listed model

**Found live.** The CLI ships a bundled catalog (revision 44 when built) and
refreshes from the CDN only *after* a session has already resolved its model —
and every episode starts from a fresh data dir. A model missing from the bundled
revision is silently swapped:

- executor role file asked for **GLM-5.4** → the session ran **GLM-5.3** (44 had no GLM-5.4);
- the off-peak provider (`account:bigmodel-offpeak-idle-plan/GLM-5.3-Flash`) → the session ran the ordinary plan's **GLM-5.4**, on ordinary quota, exit 0, nothing in stderr.

And with the current catalog (revision 48) pinned, asking for GLM-5.3 or
GLM-5.3-Flash still ran GLM-5.4: **a `-p` session can only run the first model
listed for its provider** (moving GLM-5.3 to the front made GLM-5.3 run).

The harness therefore:

- pins one fetched catalog (`horizon catalog --refresh`; `models.zcode_live.builtin_provider_config_file`) and refuses to start if a role's model is not in it;
- writes each role that wants a non-first model its own copy of the catalog with that model listed first (`state/role-<provider>-<model>.json`);
- reads the model that actually ran from the stream (`session.updated`) and fails the episode if it differs from the one requested — the CLI substitutes silently, so nothing else would ever show it.

## Effort is always the model's highest

**Found live.** A headless session runs at the model's **highest** reasoning
level (GLM-5.4 and GLM-5.3: `max`). There is no flag for it, and a
`defaultModelSelection.options.reasoningLevel` in the role file is ignored:
`low`, `high` and unspecified all ran `max`. The CLI picks the last entry of the
model's level list when a selection names none (source:
`packages/provider/src/model-selection-config.ts`). So:

- every episode's cost is a max-effort cost — one word ("OK") cost up to 1,550 output tokens; a planning answer 6,700–23,600;
- the ledger records the level on every call (`reasoning_level`) so the cost is visible;
- budgets are wall-times, and they have to fit max effort: `intake.expansion_budget_s` (default 600), `mea.executor_budget_s`, `mea.adjudicator_budget_s`.

If a later CLI build lets a headless selection name a level, the role file is
where it goes; until then the stream's `reasoning_level` will say what ran.

## Each role gets only the tools its job needs

**Found live.** In plan mode with the full toolset, GLM-5.4 behaves as a planning
agent: for the one-sentence expansion it launched an **Explore subagent** that
spent five minutes and six model requests crawling the filesystem. The same
prompt, tool-less: one answer in 205 s. Nested agents also spend outside the
episode's accounting and outside the harness's claims, leases and read-only
guard. Defaults (`src/models/zcode.ts` `roleDisallowedTools`; per-role overrides
`models.zcode_live.<role>_disallowed_tools`):

| Role | Loses | Why |
|---|---|---|
| planner | every tool | the expansion needs none; it answers from the text |
| adjudicator | nested calls (`Agent`, session control), the web | it verifies the workspace read-only |
| executor | nested calls | its tools are the point; nested agents are not |

The intake prompt also states every field's type and asks for English and for
brevity; a planner answer that differs only in shape (a sentence where a boolean
flag goes, ambiguities as objects) is re-typed and the re-typing is recorded,
instead of discarding the plan and paying for a second one.

## What "off-peak" is worth on this plan

From `docs.bigmodel.cn/cn/coding-plan/overview` (page dated 2026-11-24):

- **Off-peak calls cost 50% of the base credits. Peak is Mon–Fri 14:00–18:00 (UTC+8)** — the same window the harness's calendar already encodes, so `offpeak_defer` moves deferrable probes into the half-price hours. This applies to ordinary calls, i.e. to these headless episodes.
- Published coefficients (credits per 10k tokens): GLM-5.4 input 4.6 / cached 1.1 / output 16; GLM-5.3 6.9 / 1.7 / 24; GLM-5.3-Flash 2.3 / 0.56 / 8 (halved by a promotion from 2026-11-24 to 12-24). `config/rate-calendar.json` carries them. **GLM-5.3 costs more than GLM-5.4 on this plan** — it is not the cheaper model.
- There is also a separate ticketed "idle task" lane (`account:bigmodel-offpeak-idle-plan`, server-side admission). A `-p` session cannot use it; reaching it would mean driving `zcode app-server` with tickets. **Not implemented.**

## Plan ceilings park the run

**Found live.** When the plan's 5-hour allowance is used up the provider answers
HTTP 429, code 1308: "已达到 5 小时的使用上限 … 将在 2026-11-29 18:22:56 重置".
That is a quota, not a rate limit. **Verified live:** the probe that found the
ceiling parked with the reset time, the budget gate held the next two before they
spent anything, and status read:

```
Budget: EXHAUSTED (off-peak) — 0/5000 PEC; plan quota resets at 2026-11-29 18:22 SGT Asia/Singapore; …
Next: 3 probe(s) parked until the plan quota resets at 2026-11-29 18:22 SGT Asia/Singapore; they resume by themselves then
```

"Resume by themselves" needed building: a parked probe was never looked at
again. The run now wakes at the reset the provider named (or re-checks every
five minutes when none was named), re-opens the probes it parked for the budget
(`BUDGET_RESUMED`) and dispatches them — tested end to end with a stand-in; the
timed wake itself has not been observed live yet. The boot probe treats the
ceiling the same way: the service starts, and episodes park. The allowance is
shared with everything else on the plan, including the ZCode desktop session.

## Run the service as your user

The container is bind-mounted over the checkout. Run as root, every file the
service writes — run directories, the ledger, the login store — comes out
root-owned on the host (you cannot edit or delete your own run results), and
git refuses any repository of yours it touches ("dubious ownership"). Run it as
your uid (`--user "$(id -u):$(id -g)"`, as in the `docker run` line in
[`rakazo-integration.md`](./rakazo-integration.md)).

The Node 24 runtime and the CLI bundle live **only inside the container** (under
`/opt`), so a recreated container needs them again. Done once on 2026-11-29:

```bash
docker cp zcode-horizon:/opt ./opt-backup                    # before removing the old container
docker create --name zcode-horizon --user "$(id -u):$(id -g)" --restart no \
  -p 8790:8790 -v "$PWD":/app -w /app node:22 \
  sh -c "npx tsx src/orchestrator/cli.ts serve --port 8790 --host 0.0.0.0"
docker cp ./opt-backup/. zcode-horizon:/opt/
docker cp ./opt-backup/wrapper/zcode zcode-horizon:/usr/local/bin/zcode
docker network connect "<bot-computer-network>" zcode-horizon --alias zcode-horizon
docker start zcode-horizon && docker update --restart unless-stopped zcode-horizon
# then, once running: docker exec -u 0 zcode-horizon sh -c 'mkdir -p /home/node; chown 1000:1000 /home/node; chmod -R a+rX /opt'
```

The boot probe proves the result: with an empty GLM allowance the two GLM probes
still reach the provider (they return the plan's 429, not a startup failure),
which means the CLI ran and authenticated as that user.

Also inside the container, also lost on recreate: the Python tooling every
coding executor needs. Without it each fresh session spends minutes and tens of
thousands of tokens installing it (one live round: 47k output tokens):

```bash
docker exec -u 0 zcode-horizon sh -c 'export DEBIAN_FRONTEND=noninteractive;
  apt-get update -qq && apt-get install -y -qq --no-install-recommends python3-venv python3-pip python3-pytest;
  rm -rf /var/lib/apt/lists/*'
```

## Costs observed (GLM-5.4 executor, GLM-5.3 adjudicator, max effort)

| Call | uncached / cached / output tokens | PEC (peak-equivalent) | time |
|---|---|---|---|
| Boot probe, one word (GLM-5.4) | 9.8k / 0.4k / 50–330 | ≈5 | 7–8 s |
| Intake expansion, tool-less, typed prompt | 3.3k / 0 / 6.7k | 12.3 | 55 s |
| Intake expansion, with tools (replay) | 35k / 47k / 23.6k | 59 | 402 s |
| Executor, one probe | 21k / 40k / 7.4k | 25.8 | 87 s |
| Executor, one *explore* probe | 64k / 301k / 30.2k | 111 | 8.6 min |
| Adjudicator (GLM-5.3), one audit | 8k / 1.5k / 16.2k | 44.7 | 3.4 min |

PEC are peak-equivalent; at off-peak hours half as many credits are deducted.

## Status

| | |
|---|---|
| Coding-plan login → headless episodes on the plan | **verified live**: bot → harness → planner → executor → adjudicator → verdict → stop, with priced ledger entries |
| Catalog pin, per-role copies, stream model check, effort recorded | **verified live** |
| Off-peak clock deferral of deferrable probes | implemented, tested offline; the 50% off-peak rate is the plan's published rule |
| Plan ceiling (429/1308): park, hold the rest, wake and resume | **verified live**: ceiling classified with its reset, next probes held by the gate, status line; the timed wake and resume are tested end to end with a stand-in |
| Auditor verdict header (GLM adjudicator) | **not reliable yet**: of three live audits one was clean, one was refused by the read-only guard (git refreshing `.git/index` — now prevented), one ended with an empty final message (now an error). Not re-run: this lane is used only when no premium lane is on. |
| OpenAI adjudicator against the workspace capture | **verified live: a valid verdict in all 9 audits of the two live runs** (13–34 s, 2.1–5.4k input tokens each), plus one replay of a real audit before the lane was wired in. In the run that met its objective it confirmed all four acceptance items from the capture — the package, the tests and the test runner's result file. A replay before the capture trusted a workspace owned by another uid showed it correctly refusing a bare listing as evidence. |
| Executor report parsing | fixed after a live run: GLM fences its report block three ways and the parser read only one, so finished work could not be confirmed (271-credit run above met its objective after the fix; the 454-credit run before it did not). |
| The Manage step (director) | **verified live**: the director scheduled the subtask and the run stopped itself with `objective met`. In the first live run the director itself routed "Have the supervisor run python -m pytest…" — there is no such step, so that round could only be refuted; the prompt now says how execution works, and the next live run's director routed a real subtask. |
| Ticketed off-peak lane from the harness | **not implemented** |

## Hygiene

- `secrets/`, `config/horizon.local.json`, `state/zcode-builtin.json`,
  `state/role-*.json` and `autonomy/usage-ledger.jsonl` are gitignored.
- The store is account-equivalent: anyone who can read it *and* the secret file
  can spend the plan's allowance. Keep both 0600 and owned by the harness user.
- The harness container runs as the user (see *Run the service as your user*).
  A container started as root leaves root-owned files under the checkout; fix
  ownership with `docker exec -u 0 zcode-horizon chown -R 1000:1000 /app/runs …`.
