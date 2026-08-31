# Smoke test

Everything in this extension is covered by automated tests that drive the real
spawn path against a fake `pi` binary. What those tests cannot cover is the live
TUI: overlays, confirmation prompts, notifications, and delivery into a real
session. This document is the manual pass — run it in a Pi session before
trusting a release.

Every check below spawns real child agents against your configured provider, so
it costs real tokens. Keep the agents cheap (see [Cost](#cost)) and expect the
whole pass to take 20–30 minutes.

## 1. Load the checkout, not the published copy

This is the step that invalidates every other result if you skip it. Global
settings currently install this extension from GitHub:

```json
{ "packages": ["git:github.com/amffz9/pi-subagents"] }
```

A Pi session with that entry loads the **published** extension, not your working
tree. Installing the checkout as well would register `subagent` twice. Swap it:

```bash
cd /path/to/pi-subagents
pi remove git:github.com/amffz9/pi-subagents
pi install .
pi list
```

Restart Pi, then confirm you are on the new code — the published copy has none
of these:

| Check | Expected |
| --- | --- |
| Type `/subagent` in the TUI | `/subagents`, `/subagent-usage`, `/subagent-cancel`, `/subagent-answer`, `/subagent-steer` |
| Ask Pi what subagent tools it has | `subagent`, `subagent_result`, `subagent_wait`, `subagent_send`, `subagent_stop` |

If `/subagent-answer` is missing, you are still on the published copy.

To go back afterwards: `pi remove .` then `pi install git:github.com/amffz9/pi-subagents`.

## 2. Install the smoke agents

```bash
cp docs/smoke/agents/*.md ~/.pi/agent/agents/
```

Four agents: `smoke-scout` (read-only), `smoke-writer` (write-capable),
`smoke-asker` (asks its supervisor a question), `smoke-echo` (minimal, for
persistent workers). None pins a model, so each child resolves your configured
default.

## Cost

Write `~/.pi/agent/pi-subagents.json` before you start, so a runaway smoke test
cannot spend more than you intended:

```json
{
  "defaultBudget": { "maxCostUsd": 2, "maxTurns": 40 },
  "workerDeadlineMs": 300000,
  "roles": { "cheap": { "model": "<a cheap model id>", "effort": "low" } }
}
```

Budgets are off by default, so this file is also check 8's fixture.

---

## The checks

Each check gives you something to say to Pi (it decides the tool call) or an
exact tool input if you want to drive it directly. "Watch for" is what proves
the feature; "Regression looks like" is what a broken build does instead.

### 1. Quiet completion (the default)

Say: *"Use a subagent to have smoke-scout summarize what src/jobs.ts does. Then
just tell me the job id — don't answer the question yourself."*

- **Watch for:** the tool returns a job id immediately; the status line shows an
  active job; when it finishes, **nothing** enters the conversation and the
  agent does not start talking on its own.
- **Then:** ask Pi to collect it with `subagent_wait`. Only now should the
  result appear.
- **Regression looks like:** the agent spontaneously answers when the job
  finishes — that is the duplicate-answer bug this release exists to fix.

### 2. Several jobs finishing at once

Start three background jobs in one turn (three different files for
`smoke-scout`). Wait quietly.

- **Watch for:** three completions, zero unsolicited turns, one status line
  counting them down.
- **Regression looks like:** three separate assistant messages.

### 3. `resume`: the delegation owns the answer

Say: *"Delegate this to two smoke-scout subagents with completion 'resume': one
maps src/store.ts, one maps src/outbox.ts. Don't answer yourself."*

- **Watch for:** the tool result tells the agent the delegation owns the answer
  and it should stop. When **both** finish, exactly **one** synthesis message
  arrives and triggers exactly **one** turn.
- **Regression looks like:** two turns, or the agent answering the mapping
  question itself before the jobs finish.
- **Also try:** start a resume job, then immediately ask Pi something unrelated.
  The result must arrive as a next-turn summary, not as an interruption of your
  new request.

### 4. `/subagents` overlay

Start a couple of jobs, then run `/subagents`.

- **Watch for:** an overlay (not a text dump) listing workflows with status,
  elapsed time and usage; `j`/`k` move, `enter` opens a worker detail view with
  a bounded output preview, `esc` closes, `c` cancels.
- **Check the redaction:** no thinking content, no system prompts, no full task
  bodies — previews only.
- **Also check the main screen:** a compact status count and nothing else. No
  task text above the editor.
- **Regression looks like:** the old text listing (means the overlay failed to
  open), or task text leaking onto the main screen.

### 5. Cancellation

Start a long job, then `/subagent-cancel <job-id>`.

- **Watch for:** the job flips to cancelled and the child process tree dies.
  Confirm with `ps` — no orphaned `pi` children.

### 6. Crash recovery

Start a long background job. Kill the Pi process hard (`kill -9`), then start Pi
again in the same project and resume the session.

- **Watch for:** the job shows as **interrupted** (not running, not vanished); a
  warning says jobs did not survive; `/subagent-usage` still reflects the spend
  from before the crash; no orphaned child processes remain (they were reaped on
  startup).
- **Regression looks like:** the job still listed as running, or orphan `pi`
  processes still alive.

### 7. Retrieval

With a finished parallel job, ask Pi to fetch one worker's full response by job
id and worker number, then to page through a long one with `offset`/`limit`.

### 8. Budgets

With `defaultBudget` set as above, run a job you expect to exceed it (a big
multi-file review with `maxCostUsd` set very low, e.g. `0.01`).

- **Watch for:** the workflow stops, the failure reason names the limit and the
  observed value, and siblings stop too rather than continuing to spend.

### 9. Worker asks a question

Say: *"Delegate to smoke-asker in the background: it should ask whether to use
approach A or approach B. Wait for it, answer its question yourself, and report
what it concluded."*

- **Watch for:** the agent's `subagent_wait` returning within seconds — not at
  its timeout — with the question and its id; the agent then calling
  `subagent_answer` and waiting again; the worker's final response saying it was
  told to take approach B. **No human command, and no copied question id.**
- **Then the human path:** run it again and answer with
  `/subagent-answer <id> use approach B` from the notification instead. Both must
  work, and answering twice must report that the first answer already won.
- **Regression looks like:** the worker reporting that `ask_supervisor` was not
  available; the wait sitting until its timeout instead of waking; or the agent
  emitting a literal `<question-id>` because it could not see the real one.

### 10. Persistent worker

Say: *"Start a keepAlive subagent job with smoke-echo and ask it to remember the
word 'pineapple'."* Then: *"Use subagent_send on that job to ask what word it was
told to remember."*

- **Watch for:** the second answer says "pineapple" — same process, context
  intact. Confirm with `ps` that one child `pi` stayed resident between the two
  prompts.
- **Then steer it:** start a longer task on that worker and, while it runs, run
  `/subagent-steer <job-id> stop and just say READY`. The steer should land
  inside the running turn.
- **Finally:** `subagent_stop` the job and confirm the process is gone. Also
  confirm that quitting Pi with a live persistent worker kills it.

### 11. Worktree isolation

Worktree isolation requires a clean tracked baseline, so it cannot be exercised
in a repository with uncommitted work — the refusal fires before anything
spawns. See that refusal once (it is a check in its own right), then do the rest
of this section either after committing, or in a scratch repository:

```bash
mkdir /tmp/wt-smoke && cd /tmp/wt-smoke && git init -b main
printf 'hello\n' > notes.md && git add -A && git commit -m init
```

Say: *"Run two smoke-writer subagents in parallel with writeMode 'worktree':
one adds a comment to the top of docs/roadmap.md, one creates docs/scratch.md.
Give each `paths` covering only its own file."*

- **Watch for:** a confirmation prompt per worker showing changed files, diff
  stat, and any files outside the declared `paths`. Accept one, **decline** the
  other.
- **Expected:** the accepted worker's change lands in your tree; the declined
  one does not, and its worktree path is reported so nothing is lost. Check
  `git status` and the reported path.
- **Then test the compare-and-swap:** start a worktree worker, edit a tracked
  file yourself while it runs, and accept the apply. It must refuse (the tree
  moved) and preserve the worktree instead of clobbering your edit.
- **Cleanup:** worktrees live in `../.pi-subagent-worktrees/<repo>/`. Empty ones
  from a dead session are removed at the next session start; ones holding
  changes are kept and reported.

### 12. Task dependencies and named outputs

Say: *"Run three parallel subagents: one maps src/scheduler.ts as id 'a', one
maps src/retry.ts as id 'b', and a third that needs both and reviews
{outputs.a} and {outputs.b} together."*

- **Watch for:** the third worker starts only after the first two finish, and
  its answer clearly reflects the other two's actual findings.
- **Then break it:** ask for a task that `needs` an id that does not exist. The
  whole job must be refused **before anything spawns** — no child processes, no
  spend.

### 13. Quorum

Say: *"Run three smoke-scout subagents on the same question with quorum 2."*

- **Watch for:** the job reports completed as soon as two succeed; the third is
  reported as stopped, not failed; total time is bounded by the second finisher,
  not the slowest.

### 14. Retries

Hard to trigger on purpose with a healthy provider — the automated suite covers
the policy. If you want to see it live, point `piCommand` at a script that exits
non-zero on its first run, or simply confirm a job with `retries: 2` behaves
identically to one without when nothing fails.

### 15. Role routing

With the `roles` map from [Cost](#cost) configured, run the same agent twice:
once with `role: "cheap"`, once with a role you have **not** configured.

- **Watch for:** the routed run reports the routed model in its usage line; the
  unconfigured role runs on the agent's own model. A role the model invents must
  never change which model runs.

### 16. Project-local agents

Copy one smoke agent into `.pi/agents/` in a test project and delegate with
`agentScope: "both"`.

- **Watch for:** a confirmation prompt before it runs (default policy). Set
  `"confirmProjectAgents": "never"` in the settings file and confirm the prompt
  disappears. Confirm the model **cannot** skip the prompt by passing
  `confirmProjectAgents` in the tool call — that parameter is deprecated and
  ignored.

---

## Reporting

For anything that misbehaves, capture: the job id, what `/subagents` showed, the
failure reason text, and the relevant part of the session file (`~/.pi/agent/sessions/`).
Session entries of type `subagents.state.v1` carry the durable workflow state and
are the fastest way to see what the extension thought was happening.
