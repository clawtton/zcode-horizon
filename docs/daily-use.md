# Daily use: getting long-horizon work done from Rakazo

How you use zcode-horizon day to day, what it can and cannot work on, and who
can use it. Setup lives in [`rakazo-integration.md`](./rakazo-integration.md)
and [`coding-plan-login.md`](./coding-plan-login.md); this page is about using
it. Numbers below were measured live on 2026-11-29 unless marked otherwise.

## The picture in one paragraph

You give a **one-sentence objective** to the **Long Zcoder** bot in Rakazo. The
harness turns it into a plan and a contract (GPT‑6.2 Sol), then runs a loop:
a **director** (GPT‑6.2 Sol) decides the next step, a GLM executor does that
piece of work in a workspace, an adjudicator (GPT‑6.2 Sol) checks the result
against the contract and the workspace evidence, and only a clean check lets a
piece count as done. The loop repeats until every required piece is done — the
run then stops by itself — or until you stop it, its budget runs out, or it
gives up by the contract's own abandon criteria. You can ask for status at any
time and get a few plain lines back.

## Every day, in the Long Zcoder chat

**Start.** Type the objective as one sentence. Nothing else is needed:

> Build a Python script that deduplicates the CSV files in this workspace and add tests for it.

The bot answers with a run id and a few status lines. In the live runs that
reply came 1.5–2 minutes after the message, most of it the bot's own turn; on
the harness side the run starts within seconds and planning takes about 24 s.
A status request is answered at once, even while planning.

**Check in.** Any time:

> status r-mx1l2vwm-5nriy

Four lines: the subgoal, the last verdict, the budget, and what happens next.

**Steer.** Add a constraint without restarting:

> amend r-… keep the existing column order and do not touch dates

**It finishes by itself.** Once every required acceptance item is confirmed by
a clean audit, the run stops and writes its final report. Status then ends
with `Objective met — all N required acceptance item(s) are completed by a
clean audit. The run is stopped; its report is final-report.md.` It also stops
on its own when it keeps failing (the contract's abandon criteria) or when its
round budget is used up; status then says `Run is stopped by the director —
<why>`. The same lines are given after a service restart.

**When it asks you something.** If the director needs a decision only you can
make, the run waits. Status shows:

```
Waiting for you — the director asks: Which repository should the work anchor to?
To answer: amend r-… <your answer>
```

Answer with `amend` and the run carries on with your answer in hand.

**Stop.** When it is going the wrong way, or you have what you need early:

> stop r-…

This writes `runs/<run_id>/final-report.md` on the harness host, answered only
from audited state.

**Read the result.** In the chat (status lines, the bot's summary) and on the
harness host, in `~/Documents/zcode-horizon/runs/<run_id>/`: `workspace/` is
where the work is, `final-report.md` the summary, `state/events.jsonl` the full
audit trail. Ask the bot for the paths; it cannot read the harness host itself.

## What it can work on — and what it cannot (yet)

- **By default every run works in a fresh, empty workspace** of its own (a new
  git repository under `runs/<run_id>/workspace`). This is deliberate: the
  executor runs with full tool access, so it is confined to a sandbox.
- **It cannot yet change your real projects.** To let a run work on an existing
  folder, that folder's parent has to be listed in `envelope.path_scopes`
  (deployment override) and the objective has to name the folder's absolute
  path. The run then edits that folder **in place**. Do not point it at
  anything you would not let an autonomous agent edit: use a clone made for the
  run. Ask for this to be set up; it is a decision about what the harness may
  touch, not a default.
- It cannot see your browser, your Rakazo files, or anything outside the
  workspace and the paths above.

## What makes a good objective

| Good | Why |
|---|---|
| One sentence, one outcome, checkable | The planner writes acceptance checks from it |
| "…and add tests that prove it" | Gives the adjudicator something to verify |
| Names the files/format involved ("a Python script", "a CSV report") | The contract carries them verbatim and never relaxes them |

| Avoid | What happens |
|---|---|
| Vague ("improve my business") | It plans around the largest ambiguities, which may not be yours |
| Several unrelated goals in one sentence | One run, one contract: split them into separate runs |
| Anything needing your accounts, browser or paid services | It has no access; say so up front and it will list it as a question |

## How long it takes, and what it costs

Measured on 2026‑11‑29 through the Long Zcoder bot (planner, director and
adjudicator on GPT‑6.2 Sol at xhigh; executor on GLM‑5.4). Every row is the
run that met its objective, `r-mx1q2bjp-398b4`:

| Step | Measured |
|---|---|
| The harness has your objective | 6 – 17 s after you post; the bot's first reply came 1.5 – 2 min after the message |
| Planning | 24 s — 442 input / 1,915 output tokens |
| One exploration probe (read-only) | 2.9 – 4.4 min, 61 – 101 GLM credits at peak rate |
| One director decision | 24 s — 1,972 input / 1,962 output tokens |
| One executor subtask | 1.9 min, 40 GLM credits |
| One adjudication | 18 – 34 s, 2.4 – 5.4k input / 1.4 – 3.0k output tokens |
| **The whole run, objective met** | **15.4 min — 271 GLM credits at peak rate (136 off-peak), 16.4k input + 12.5k output tokens on OpenAI** |

The spread, from the run before it (same objective, harder rounds, no confirmed
result): an exploration probe 1.6 – 4.8 min and 35 – 45 credits; an executor
subtask 5.3 min / 96 credits and 7.2 min / 233 credits; an adjudication 13 –
28 s. Over 24.3 minutes it spent 453.6 GLM credits and 18.7k input + 13.5k
output tokens on OpenAI.

- A run stops spending at **5,000 peak-equivalent credits** (`budget_cap_pec`)
  unless you raise it. OpenAI calls are separate and not in that cap.
- A run takes at most **20 director rounds** (`mea.max_director_rounds`); each is
  one executor episode and one adjudication.
- Credits are "peak-equivalent"; calls are half price off peak, so the small run
  above cost about 136 credits of the plan's allowance.
- The `Budget:` line of a status opens with a projection word — AMPLE, TIGHT,
  CRITICAL or EXHAUSTED — for whether spending could go on at the rate of the
  last ten minutes until the allowance resets at midnight Singapore time.
  `TIGHT` next to `271/5000 PEC` is that projection (it is frozen there on a
  finished run), not a nearly-empty cap; the figures after the dash are the
  facts — credits spent of the cap.
- The GLM plan has a **5-hour allowance**; when it runs out, the run parks and
  resumes by itself when it resets. Status says when.
- Calls are **half price outside Mon–Fri 14:00–18:00 Singapore time**; long
  deferrable work is scheduled into those hours automatically.

## Who can use it: Long Zcoder, or any chat?

The harness has one door: a signed HTTP API on the harness host. The only key
that opens it lives on the **Long Zcoder** bot's computer. That gives three
ways for other chats to benefit:

**1. You, in the Long Zcoder chat.** Works today.

**2. Any other bot, by handing work to Long Zcoder.** Rakazo bots can message
each other. In any bot's chat you can say:

> Ask Long Zcoder to start a harness run with this objective: "<objective>". Then tell me the run id it reports.

Nothing to install. The run and its status live in the Long Zcoder chat; the
other bot only relays the run id. **Not yet tested**: no second bot has handed
work over live so far. If the run id does not come back, say so and the path
will be wired up.

**3. Another bot with its own bridge.** For a bot that should start and watch
runs directly, three things are needed, and none of them is a default:

1. the bridge script and a copy of the signing key on **that bot's computer**
   (the script is public; the key is copied by hand and never travels over the
   network);
2. that bot's sender id in `allowed_senders` (deployment override);
3. its instructions, the same as Long Zcoder's with its own sender id.

Ask for this and it will be set up for the bot you name. A separate bot is
worth it when two people or automations should run work independently.

## When something is wrong

| What you see | What it means | What to do |
|---|---|---|
| Status: "plan quota exhausted … resets at …" | The GLM 5-hour allowance is used up | Wait; it resumes by itself |
| Status: "the planner is still expanding the objective" | Planning is running | Usually under a minute |
| Bot: "the bridge needs re-provisioning" | The bot's computer was rebuilt and lost the key | Ask for it to be re-provisioned (one command on the harness host) |
| Status: probes parked, nothing moving | Budget cap reached, or parked on a quota that has no reset time | Check the Budget line; raise the cap or stop the run |
| Verdicts keep coming back INCONCLUSIVE | The adjudicator could not confirm the evidence | Read the audit in `runs/<id>/state/reports/<probe>.audit.json`; narrow the objective |

## Before you rely on it

Ask for `horizon preflight` on the harness host: it makes one small call per
role (OpenAI planner, OpenAI adjudicator, GLM executor, GLM adjudicator) and
says exactly which lane is healthy. It runs at every service start.

## The first live runs (2026‑11‑29)

**Run that met its objective.** Objective: *"create a Python package named
greeter with a function greet(name) that returns 'Hello, <name>!' and a pytest
test file that proves it for at least three names; the tests must pass."*
Plan in 24 s, four acceptance items. Three read-only explorations. The director
scheduled one subtask ("Implement greet(name) in greeter/__init__.py…", all
four items). The executor wrote the package, the tests and the test runner's own
result file; the adjudicator read them from the capture and returned
`complete / clean / aligned`; all four items completed; the run stopped itself:
`objective met`. Status now ends: *Objective met — all 4 required acceptance
item(s) are completed by a clean audit.*

**The run just before it did not — and showed why.** Same objective, 24
minutes, ended by the contract's abandon rule (two director rounds without a
confirmed result) although the work was done. Three causes, all fixed after it:
the executor's report block was fenced in a way the parser did not read, so its
claims were lost; the director asked "the supervisor" to run the tests — a step
that does not exist; and every fresh executor had to install `pip` and `pytest`
first (the container now has them).

## Known limits, stated plainly

- **Evidence of "tests pass" is a file, not a run.** The adjudicator cannot
  execute anything. It reads the test runner's result file from the capture —
  written by the executor's command, which the executor chose and could fake.
  It is told to weigh that. Stronger verification means letting the harness run
  the contract's check commands itself; that is a decision to take deliberately.
- **Exploration is expensive at max effort.** The three intake probes took
  11.0 of the 15.4 minutes and 231 of the 271 GLM credits of the successful run.
  For small objectives they are mostly overhead; a setting to skip or shorten
  them does not exist yet.
- **The GLM adjudicator lane** (used only when no premium lane is on) gave a
  valid verdict in one of three live audits before its fixes; those fixes have
  not been re-verified live. The OpenAI adjudicator returned a valid verdict in
  all nine audits of the two live runs.
- A headless GLM session always runs at maximum effort: capable, slow, and
  dearer than the plan's base rate suggests.
- The workspace-evidence capture is bounded (24,000 characters): very large
  changes are summarised by their diff, not shown whole.
- **Resuming after the plan's 5-hour allowance resets** is tested end to end
  with a stand-in provider, not yet observed live: the run parks correctly (seen
  live) and is woken by a timer that has not fired for real yet.
- Each run works in a fresh, empty workspace; pointing one at an existing folder
  needs a deployment setting that is not switched on.
