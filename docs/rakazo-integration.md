# Long Zcoder / zcode-horizon — Rakazo integration guide

This is the step-by-step walkthrough for turning a self-hosted **Rakazo** (or any
Grok-bot-style agent platform with persistent bot chats) into the **control center**
for the zcode-horizon harness: chat messages in a bot conversation become harness
runs, status replies come back as 3–6 plain lines, and stop/amend/pause work from
the same chat even after crashes.

Everything below was executed and verified on a real Rakazo deployment (Docker
images, bot computers as ephemeral containers) — including the two networking
gotchas that will bite anyone replicating it. Read §2 before skipping steps.

---

## 0. Topology (what talks to what)

```
┌────────────────────────────┐         ┌─────────────────────────────────────┐
│ Rakazo stack (docker)      │         │ zcode-horizon harness               │
│  web:5173  api:3100        │         │  container "zcode-horizon"          │
│  postgres  worker          │         │  -v project:/app  -p 8790:8790      │
│                            │         │  serve --host 0.0.0.0               │
│  bot computer container    │         │                                     │
│  (/home/rakazo, python3)   │◄─HTTP──▶│  HMAC-signed API + bridge bootstrap │
│  bridge + hmac.key         │ signed  │  runs/<id>/ state (audit trail)     │
└────────────────────────────┘         └─────────────────────────────────────┘
         ▲
         │ chat (the only human surface)
    You / Josh
```

The **bot** is the chat surface and the thing that presses the bridge buttons.
The **harness** is the state machine that owns runs, evidence, and audits.
Neither fakes progress: the bot relays harness output verbatim and says plainly
what it cannot verify from where it sits.

---

## 1. Serve the harness somewhere bot computers can reach

Bot computers are **separate Docker containers on their own bridge networks**.
Two consequences:

- A harness bound to `127.0.0.1` on the host is invisible to them.
- Docker **blocks cross-bridge traffic by default**, so even a 0.0.0.0 host bind
  may time out from a bot container (icmplike silent drop via isolation rules).

The robust answer: run the harness itself as a container and **attach it to the
bot computer's network** by container name (Docker's embedded DNS resolves
`zcode-horizon` for anything on that network).

```bash
cd /path/to/zcode-horizon

# 1. allowlist the bot identity + pin the shared HMAC secret
python3 - <<'PY'
import json
cfg = json.load(open('config/horizon.config.json'))
cfg['allowed_senders'] = ['long-zcoder-bot', 'josh']   # your bot + you
json.dump(cfg, open('config/horizon.config.json', 'w'), indent=2)
PY
mkdir -p secrets
node -e "const fs=require('fs');const {randomBytes}=require('crypto');
  fs.writeFileSync('secrets/hmac.key', randomBytes(32).toString('hex'), {mode:0o600});"

# 2. run the harness as a container (bind-mount keeps runs/ on the host).
#    --user: as root, everything the service writes under the bind mount comes out
#    root-owned on the host, and git refuses the user's own repositories.
docker run -d --name zcode-horizon --restart unless-stopped \
  --user "$(id -u):$(id -g)" \
  -v "$PWD":/app -w /app -p 8790:8790 node:22 \
  sh -c "npx tsx src/orchestrator/cli.ts serve --port 8790 --host 0.0.0.0"

# 3. attach it to the bot computer's network (find the container name first)
docker ps --format '{{.Names}}' | grep rakazo-bot
BOT_NET=$(docker inspect <bot-computer-container> \
  --format '{{range $k,$_ := .NetworkSettings.Networks}}{{$k}}{{end}}')
docker network connect "$BOT_NET" zcode-horizon --alias zcode-horizon

# 4. verify from the bot computer (curl exists there)
docker exec <bot-computer-container> \
  curl -s http://zcode-horizon:8790/bridge/client.py | head -2
# expect: #!/usr/bin/env python3
```

> If you run everything on one machine with no containers, plain
> `npx tsx src/orchestrator/cli.ts serve --port 8790 --host 127.0.0.1` is enough.

---

## 1b. Turn on live mode (optional — spends plan quota; do this after §4 passes on mock)

Everything above runs the **mock adapter**: the harness goes through the motions, makes no
model calls and spends nothing. Live mode is one config switch with real prerequisites, and the
harness preflights every one of them before it will start — a missing piece exits non-zero
naming it, never a silent fallback to mock.

On the machine that runs `serve` (the container from §1, or a native checkout under the
`horizon` user with `deploy/zcode-horizon.service`):

1. **The headless ZCode CLI** — its runtime is Node 24.14 (zai-org/ZCode `mise.toml`),
   so build it from source (`pnpm install --frozen-lockfile && pnpm --filter @zcode/cli...
   build`) or build the single-binary SEA (`pnpm --filter @zcode/cli sea --target
   linux-x64`, which embeds Node). Copy the **whole** `dist/`: the bundle needs
   `provider/zcode-builtin.json` beside it — without it `zcode --version` prints a version
   and every `-p`/`login` call still dies (`无法定位 CLI ZCode Built-in Provider Config`). A
   plain `node:22` container cannot run the Node bundle, and a desktop-app `zcode` binary
   does not answer `-p` (that is what the upstream pilot hit). Point `models.zcode_live.bin`
   at the absolute path (or set `HORIZON_ZCODE_BIN`).
2. **A coding-plan login the isolated sessions can see.** Do **not** copy the desktop's
   `~/.zcode/v2/provider_config.json`: a provider set up through the desktop keeps its key in
   the OS keyring, so the copied file carries an *empty* `apiKey` and every episode fails
   authentication. Instead log the headless CLI in once, into a store on a persistent volume:
   `zcode login bigmodel --no-browser` with `ZCODE_DATA_BASE_DIR=<store>` and
   `ZCODE_CREDENTIAL_SECRET_FILE=<store>/.zcode/v2/credential-secret` (a private random file —
   full commands in [`docs/coding-plan-login.md`](./coding-plan-login.md)). Then write two tiny
   role files, `chmod 600`, that only select the `account:*` provider and a model —
   `secrets/zcode-provider-executor.json` and `secrets/zcode-provider-adjudicator.json`
   (the CLI has no `--model` flag, so one file per role).
3. Put the switch and the paths in **`config/horizon.local.json`** (gitignored; deep-merged
   over the tracked config, which stays at `mode: "mock"`) and restart `serve` — `docker
   restart` for the container from §1 or `systemctl restart zcode-horizon` for the unit:

```jsonc
// config/horizon.local.json — paths as seen by the process that serves
"models": {
  "mode": "zcode-live",
  "zcode_live": {
    "bin": "/usr/local/bin/zcode",
    "provider_config_file": "secrets/zcode-provider-executor.json",
    "adjudicator_provider_config_file": "secrets/zcode-provider-adjudicator.json",
    "credentials_file": "/app/secrets/zcode-auth/.zcode/v2/credentials.json",   // absolute
    "credential_secret_file": "/app/secrets/zcode-auth/.zcode/v2/credential-secret",
    "probe_on_boot": true                                         // refuse to start on a dead login
  }
}
```

Prove it before trusting it — `zcode --version` only proves the binary:

```bash
npx tsx src/orchestrator/cli.ts preflight
# PROBE executor: authenticated — <model> answered "OK" in <ms>ms (tokens in <n>, out <n>)
```

Then look for four banner lines in the log:

```
ADAPTER: live — zcode <version> (<bin>); executor yolo on <model>, adjudicator plan on <model>, planner plan on <model>.
AUTH: coding-plan login — account:bigmodel-individual-coding-plan/<model>, store <credentials_file>.
BUDGET: governor on — per-run cap 5000 PEC (envelope budget_cap_pec); ledger persisted to autonomy/usage-ledger.jsonl.
OFF-PEAK: deferral on — <peak|off-peak> now; peak_idle_policy=allow_standard.
```

One expectation to set: on the BigModel coding plan the "idle" boost is a **separate ticketed
provider**, not a cheaper rate on these calls — `offpeak_defer` shifts deferrable probes out of
peak hours, but `-p` episodes spend normal quota. See
[`docs/coding-plan-login.md`](./coding-plan-login.md#what-off-peak-is-on-a-coding-plan--and-what-it-is-not).

From the bot side a real run shows the same three facts in status:

```
Budget: AMPLE (off-peak) — 41.2/5000 PEC; peak window opens at 2026-11-30 14:00 SGT Asia/Singapore
Next: 2 probe(s) deferred to the next off-peak window; 4 pending record(s); 0 blocked
```

`python3 <bridge> "<objective>"` → the run id; `python3 <bridge> status <run_id>` → these
lines; `horizon budget` on the host sums the ledger (`autonomy/usage-ledger.jsonl`) by run and
shows the configured mode. Caps: `budget.global_daily_cap_pec` (null = per-run
`budget_cap_pec` instead). To stop spending: set `models.mode` back to `"mock"` and restart, or
`POST /stop-all`. Deferral off for one process: `serve --no-defer`.

The first live run **is** the live test: everything below was verified offline against a
stand-in CLI (`tests/live-mode.test.ts`), never against the real one. Check `state/events.jsonl`
for `MODEL_CALL` rows whose `model` is a real model name and `BUDGET_LEDGER` rows with positive
`pec`, and compare `autonomy/usage-ledger.jsonl` with the provider's own usage page.

---

## 2. Install the bridge on the bot's computer

The bridge is the bot's hands: a stdlib-only Python client that HMAC-signs and
calls the harness API. The script bootstraps over HTTP (it contains no secret);
**the secret never travels over the network** — copy it once, or store it in the
bot's secret vault and write it to disk at session start.

```bash
BOT=<bot-computer-container>

docker exec $BOT sh -c "mkdir -p /home/rakazo/zcode-horizon-bridge \
  && curl -s http://zcode-horizon:8790/bridge/client.py \
       -o /home/rakazo/zcode-horizon-bridge/horizon-bridge.py"
docker cp secrets/hmac.key $BOT:/home/rakazo/zcode-horizon-bridge/hmac.key

# smoke test from inside the bot computer
docker exec $BOT python3 /home/rakazo/zcode-horizon-bridge/horizon-bridge.py \
  status  # 404 for an unknown run is fine — auth passed
```

Bridge verbs (all print JSON or plain lines; failures go to stderr):

```bash
python3 /home/rakazo/zcode-horizon-bridge/horizon-bridge.py "<objective>"        # start → {"run_id":…, "status_lines":…}
python3 /home/rakazo/zcode-horizon-bridge/horizon-bridge.py status [run_id]
python3 /home/rakazo/zcode-horizon-bridge/horizon-bridge.py stop [run_id]
python3 /home/rakazo/zcode-horizon-bridge/horizon-bridge.py amend <run_id> <text>
```

Env overrides: `HORIZON_HOSTS` (comma list, default tries `zcode-horizon`,
`172.20.0.1`, `172.17.0.1`, `host.docker.internal`, `127.0.0.1`), `HORIZON_PORT`,
`HORIZON_SENDER`, `HORIZON_SECRET_FILE`.

---

## 3. Create the bot and paste its instructions

In the Rakazo web UI: **Create → New bot** → name (e.g. `Long Zcoder`). Open the
bot's **Settings → Instructions** and paste:

```text
You are <bot name> — the chat surface of the zcode-horizon long-horizon harness.
Every objective you receive becomes a harness run; you drive the harness and
report its audited state. You never improvise around it.

HOW TO CALL THE HARNESS (terminal on YOUR computer — the bridge is installed):
BR=/home/rakazo/zcode-horizon-bridge/horizon-bridge.py
- Start a run:  python3 $BR "<user objective verbatim>"  → prints {"run_id": ...}
    then `python3 $BR status <run_id>` → status_lines; relay run id + lines verbatim.
- Status:       python3 $BR status <run_id>
- Stop:         python3 $BR stop <run_id>
- Amend:        python3 $BR amend <run_id> <text>
If the bridge file is missing on a fresh computer, bootstrap the script (never
the secret):
  mkdir -p /home/rakazo/zcode-horizon-bridge && curl -s http://zcode-horizon:8790/bridge/client.py -o $BR
If /home/rakazo/zcode-horizon-bridge/hmac.key is missing, tell the operator the
bridge needs re-provisioning — never fetch or guess it.

RULES (project goal-v3.md, on the harness host):
1. Never fake progress (§1.3). You cannot read the harness host's filesystem from
   your computer — verify only through bridge output, and say plainly when
   something cannot be verified from where you sit.
2. A run ends only on stop / abandon criteria / budget cap / successor cap (§3.3).
   One blocked probe never ends a run.
3. Status replies: 3-6 plain lines from the bridge output. Never wait for a human
   to unblock a gate (§1.4).
4. Work that needs the harness host's filesystem or browser (evidence checks,
   screenshots on the host) is done by the operator on that machine — relay and
   verify via bridge, and cite the exact paths in your report.
```

**Gotcha we hit:** Rakazo may need a follow-up message in the chat before new
instructions take effect ("the platform needs a new run to apply them"). Send any
one-word message and ask the bot to confirm its instructions.

---

## 4. End-to-end verification (do this before real work)

Send in the bot chat:

```text
E2E test — start a harness run with objective: "E2E: confirm the chat-to-bridge-
to-harness loop; no further work needed." Relay run_id + status_lines verbatim,
then stop that run and confirm via status.
```

Verify **both sides agree**:

| Chat side (bot relays) | Harness host side |
|---|---|
| `run_id: r-…` | `runs/r-…/intake.json` has `sender_id` = the bridge sender |
| status lines incl. subgoal + Asia/Singapore boundary | `state/events.jsonl` shows INTAKE_RECEIVED → … → RUN_STOPPED |
| `{"stopped":true}` then status ends with "Run is stopped." | `final-report.md` reason: `explicit stop (by <sender>)` |

A real verified run also produced one finding worth knowing: the status lines'
pending-record counter was stale after a stop — fixed (stopped runs now say
"cancelled with it"). Replicate this class of cross-check on your own install.

---

## 5. Operating vocabulary (what to say to the bot)

- **Start**: paste a one-sentence objective. The bridge acks in <10s; expansion
  runs async; the bot relays `run_id` + status lines.
- **Status**: `status <run_id>` (or bare `status` for the latest).
- **Amend**: `amend <run_id> <text>` — durable constraint, applies immediately.
- **Stop**: `stop <run_id>` or `stop-all`. Halts dispatch, kills process groups,
  writes `final-report.md` from audited state only.
- **Never** ask the bot to bypass a gate or mark work done without evidence — the
  harness refuses, and the bot should refuse with it.

## 6. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Bot: "paths aren't on this computer" | instructions point at host paths; bot computer is a container | install the bridge on the bot computer (§2); fix instructions paths |
| Bridge: `harness unreachable` (timeouts) | Docker inter-bridge isolation | attach harness container to the bot network (§1 step 3) |
| Bot: "instructions rejected / need a new run to apply" | platform quirk | send any message; ask the bot to confirm its instructions |
| Bot writes fake progress | instructions too weak | add the never-fake-progress rules (§3); the harness events are ground truth |
| `EACCES .horizon-restore-*` in tests | root-owned staging dir from in-container runs | `docker exec zcode-horizon chown -R 1000:1000 /app/runs` |
| Status stale after stop | fixed in v0.1.1 | pull latest |

## 7. Why the bot must stay honest (design note)

The bot is an LLM agent with terminal access on its own computer — it could
hallucinate "done". The harness makes that structurally useless: progress is
defined as audited evidence on the harness host, status replies come from bridge
output (not the bot's imagination), and the run's event log is the ground truth
both sides can diff against. During our verified run the bot (a) refused to fake
paths it couldn't see, (b) independently fact-checked the operator's PRD against
live sites and found two real errors, and (c) flagged what it could not verify.
That is the intended division of labor: **the harness audits, the bot relays,
the human decides.**
