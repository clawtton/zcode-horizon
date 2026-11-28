# Coding-plan login for headless episodes

How `zcode-live` episodes authenticate, how to log the headless CLI into a
Z.ai / BigModel coding plan once, and what the off-peak boost actually is.

Everything below was read from the ZCode CLI source (zai-org/ZCode:
`apps/zcode-cli/packages/{cli,bootstrap}/src`, `packages/shared/src`,
`packages/services/src/session/offPeak*.ts`). The `login` command and the
missing-catalog failure were reproduced against the real CLI; the rest is
source-derived and tested in this repo against a stand-in CLI. **A completed
login and an authenticated episode have not yet been observed** — the status
table at the end says exactly what is and is not verified.

## Why a login is needed at all

Every episode runs under its own `HOME` and `ZCODE_DATA_BASE_DIR` (goal §8
isolation). A login you made in the desktop app lives in *its* credential store
(`~/.zcode/v2/credentials.json`, sealed with the OS keyring), so an episode
cannot see it. The harness therefore has to hand each session its credentials
explicitly, through the CLI's own environment variables:

| Env | What it is | Required when |
|---|---|---|
| `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` | The personal provider config: selects the model (`config.defaultModelSelection`) | always |
| `ZCODE_CREDENTIALS_FILE` | Absolute path to the credential store written by `zcode login` | the selected provider is `account:*` |
| `ZCODE_CREDENTIAL_SECRET_FILE` | The key for that store: a private (0600) 32–4096 byte file that replaces the OS keyring | with the above (headless hosts) |

`ZCODE_CREDENTIALS_FILE` is the single entry point every credential reader in a
ZCode process uses (`getCredentialsFilePath()`); it is read at call time, so a
store shared by many isolated sessions works by design.

## Two ways a session can authenticate

The preflight refuses anything else — an empty key or an invisible login passes
`zcode --version` and then fails every episode.

1. **Coding-plan login** (`account:*` provider, `access.type: "zhipu-account"`).
   `zcode login` stores OAuth tokens in the credential store; at request time
   the CLI exchanges the access token for a short-lived project token. This is
   the route for a coding plan.
2. **API key in the provider config** (personal provider, `access.type:
   "api-key"` with a non-empty `access.apiKey`). The CLI reads that key inline
   (`packages/provider/src/resolver.ts`); there is no store lookup, so an empty
   `apiKey` can never work.

## Procedure (once per host or container)

Run this **as the user the harness runs as**, with a store that outlives
container restarts (the repo is bind-mounted into the container at `/app`
here, so `secrets/` on the host is `/app/secrets` inside):

```bash
STORE=/app/secrets/zcode-auth                 # gitignored; lives on the bind mount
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
#   Model selection: <STORE>/.zcode/v2/provider_config.json
```

The store's `credential-secret` must stay private: the CLI rejects a default
secret with group/other bits set, and both managed-secret envs at once is an
error.

Then point the harness at the store in **`config/horizon.local.json`** (the
gitignored deployment override — the tracked `horizon.config.json` stays at
`mode: "mock"`):

```jsonc
{ "models": { "mode": "zcode-live",
  "zcode_live": {
    "bin": "/usr/local/bin/zcode",
    "provider_config_file": "secrets/zcode-provider-executor.json",
    "adjudicator_provider_config_file": "secrets/zcode-provider-adjudicator.json",
    "credentials_file": "/app/secrets/zcode-auth/.zcode/v2/credentials.json",   // absolute
    "credential_secret_file": "/app/secrets/zcode-auth/.zcode/v2/credential-secret",
    "probe_on_boot": true } } }
```

The role files only need to select a model — account providers are defined by
the CLI's bundled catalog, not by the file:

```jsonc
// secrets/zcode-provider-executor.json
{ "schemaVersion": 1,
  "config": { "defaultModelSelection": { "providerId": "account:bigmodel-individual-coding-plan",
                                         "modelId": "GLM-5.4" } } }
```

One file per role because the CLI has no `--model` flag; the adjudicator's
copy names its own model.

## Prove it

`zcode --version` only proves the binary. The authenticated probe is one
plan-mode call per provider file through the exact session environment episodes
get:

```bash
npx tsx src/orchestrator/cli.ts preflight     # static checks + the probe; non-zero on failure
# PROBE executor: authenticated — <model> answered "OK" in <ms>ms (tokens in <n>, out <n>)   ← shape of a pass
# PROBE executor: FAILED — <error>  /  stderr: <tail>                                ← shape of a failure
```

`probe_on_boot: true` (or `serve --probe`) runs it when the service boots and
refuses to start if it fails, so a revoked login is loud at restart instead of
a run full of authentication failures. It costs one trivial call per boot.

## Installing the CLI completely

The Node bundle needs its provider catalog **next to it**. Copy the whole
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

## What "off-peak" is on a coding plan — and what it is not

The harness's `offpeak_defer` treats off-peak as a clock window (Mon–Fri
14:00–18:00 Asia/Singapore is peak; off-peak bills 0.5×, per the Z.ai devpack
docs). That describes the **Z.ai plan's billing discount**. On the BigModel
coding plan the "idle" boost is a different thing:

- It is a **separate, hidden provider**: `account:bigmodel-offpeak-idle-plan`
  (`access.mode: "off-peak"`, endpoint `zcode.z.ai/api/v1/off-peak/anthropic`),
  with the same model members as the plan.
- Admission is a **ticket queue**, server-side (`<zcode api origin>/api/v1/off-peak/…`):
  `GET /ticket/availability` → `{can_take_number, next_take_at}`; `POST /ticket` takes a
  number (`3101` = not eligible, `3103` = take-number limit); state `queued` → `ready` →
  `active`; model calls then carry `X-Off-Peak-Ticket-ID` (with the login JWT as bearer and
  `X-Coding-Plan-Api-Key`); finally `POST /ticket/:id/settle`. There is no guaranteed
  start time; the server alone decides when a ticket is admitted.
- The standalone headless runtime (`zcode -p`) **does not support it**: its
  account-auth port accepts only `access.mode === "individual-coding-plan"`,
  and the off-peak model needs a per-execution auth source that only the
  desktop host injects (`modelExecution.requestAuth` / `offPeak`).

So a `-p` episode rides the **normal** plan quota; `offpeak_defer` still shifts
*deferrable* probes out of peak hours, which matters for plans that bill by
window, but it does not reach the ticketed idle lane. Reaching that lane from
the harness means driving `zcode app-server` over stdio with a ticket obtained
from the off-peak API — not implemented.

| Status | |
|---|---|
| Coding-plan login → headless episodes on normal quota | implemented and tested offline; **not yet observed live** |
| Static preflight + authenticated probe (`horizon preflight`) | implemented, tested offline; the static refusal was reproduced on the real deployment |
| Off-peak clock deferral of deferrable probes | implemented, tested offline (calendar is the Z.ai window) |
| Ticketed off-peak lane from the harness | **not implemented** — source analysis above |

## Hygiene

- `secrets/` and `config/horizon.local.json` are gitignored. Role files hold no
  keys; the store is sealed with `credential-secret`.
- `zcode logout` clears the store's coding-plan entries. Rotating the login:
  log in again against the same store (same secret file).
- The store is account-equivalent: anyone who can read it *and* the secret file
  can spend the plan's quota. Keep both 0600 and owned by the harness user.
