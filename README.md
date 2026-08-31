# Pi Subagents

A [Pi](https://github.com/earendil-works/pi) extension that delegates work to specialized agents running in isolated Pi processes. Jobs run in the background by default, so the main agent can continue working while scouts and reviewers run concurrently.

## Features

- Single-agent, parallel, and sequential chain workflows
- Background jobs that are quiet by default, an optional bounded next-turn summary, `subagent_wait` for on-demand collection, and an optional synchronous mode
- Up to 8 tasks per parallel workflow, with 4 child processes running concurrently
- Live TUI status, job inspection, cancellation, and height-limited expanded result previews
- Concrete failure reasons for unknown agents, process exits, timeouts, cancellations, and model errors
- Per-agent model, normalized thinking effort, tool, and system-prompt configuration
- User-level agents by default, with trusted-project opt-in support for project agents
- Cross-platform process-tree cancellation and per-agent token/cost usage reporting
- Stable, isolated child session identities for provider prompt-cache reuse
- Isolated child processes with per-worker wall-clock deadlines and bounded stderr/message/chain-output retention
- Persistent workers (`keepAlive`) that stay alive between prompts, continued with `subagent_send`
- A worker ask/answer channel: a delegated agent can ask a blocking question, and either the main agent or the user can answer it
- Opt-in git worktree isolation for parallel writers, with a confirmed compare-and-swap apply
- Task dependencies with named outputs, quorum/partial success, bounded retries, and user-controlled per-role model routing
- A `/subagents` overlay over a bounded, redacted read model, with a text fallback where there is no TUI
- User-controlled settings file (`pi-subagents.json`) for confirmation policy, budgets, and resource bounds

## Requirements

- Pi 0.84.x with extension package support
- Node.js 22.19 or newer when developing or installing with npm
- At least one agent definition in `~/.pi/agent/agents/` or `.pi/agents/`

## Install

### From GitHub

After the repository is published:

```bash
pi install git:github.com/amffz9/pi-subagents
```

Pin a release tag for reproducible installs:

```bash
pi install git:github.com/amffz9/pi-subagents@v0.1.0
```

Try it for one Pi invocation without adding it to settings:

```bash
pi -e git:github.com/amffz9/pi-subagents
```

### From a local checkout

```bash
git clone https://github.com/amffz9/pi-subagents.git
cd pi-subagents
npm install
pi install .
```

Use `pi install -l .` instead to add the package to the current project's `.pi/settings.json`.

### From npm (once published)

```bash
pi install npm:@amffz9/pi-subagents
```

Pi discovers `src/index.ts` through the `pi.extensions` manifest in `package.json`; no build step is required.

## Define agents

Create Markdown files in `~/.pi/agent/agents/`:

```markdown
---
name: scout
description: Quickly maps a codebase and returns concise findings
tools: read, grep, find, ls
model: anthropic/claude-haiku-4-5
effort: low
---

Inspect the requested area without editing files. Return relevant paths,
important symbols, risks, and a concise recommendation.
```

Supported frontmatter:

| Field | Required | Description |
| --- | --- | --- |
| `name` | Yes | Name passed to the `subagent` tool |
| `description` | Yes | Short purpose shown during discovery |
| `tools` | No | Comma-separated Pi tool names or a YAML string array; omitted means Pi's defaults, an empty list means no tools (`--no-tools`) |
| `model` | No | Pi model selector passed to the child process |
| `effort` | No | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max` |

The Markdown body is appended to the child agent's system prompt.

Project-controlled definitions can be placed in `.pi/agents/`. They are ignored by default and can only run when Pi considers the project trusted. A tool call must set `agentScope` to `project` or `both`. Whether that prompts for confirmation is user policy, not something the model controls: the `confirmProjectAgents` setting in [`pi-subagents.json`](#settings) defaults to `"always"`, which asks before every project-agent run; set it to `"never"` to accept repository-controlled agents unattended. The `subagent` tool's own `confirmProjectAgents` parameter is deprecated and ignored. In a session with no interactive UI, project-local agents are refused unless the setting is `"never"`.

## Usage

Ask Pi naturally, or have it call the `subagent` tool directly.

### Single background job

```json
{
  "agent": "scout",
  "task": "Map the authentication flow",
  "description": "Map authentication"
}
```

The default `background: true` returns a job ID immediately. The optional `completion` parameter controls how the finished job reports back:

- `"notify"` (default) — the TUI status and job list update; nothing enters the model's context and no turn is triggered, so several jobs finishing in a row can no longer each provoke a separate unsolicited answer.
- `"nextTurn"` — additionally attaches one bounded summary to the user's next turn, using Pi's `deliverAs: "nextTurn"` delivery, which still never wakes the agent on its own.
- `"resume"` — for delegations whose answer belongs to the subagent rather than the main agent. The tool result says so explicitly and asks the agent to stop rather than answer the delegated question itself. When every resume delegation started by that turn has finished, the extension delivers one synthesis message and triggers exactly one turn. Three parallel resume jobs produce one answer, not three. If the user has started something else in the meantime, the result is downgraded to next-turn delivery instead of interrupting the new request; if the agent is busy, it waits for a safe moment.

Either way, call `subagent_wait` to block until jobs finish, or `subagent_result` to read a finished worker's full response — that's how delegated work gets collected now that completions are quiet. Completion messages persisted to the session file carry only bounded per-worker summaries (about 2 KiB each), never the full child message trace or stderr; the full response stays retrievable through `subagent_result`. Background execution requires a persistent TUI or RPC session; print and JSON sessions reject background calls with instructions to retry using `background: false`.

Each child uses Pi 0.84.x's supported `--no-session --session-id <stable-id>` mode. The deterministic, OpenAI-safe ID is based on its resolved cwd, parent session identity, agent name and prompt, explicit model (when configured), and tools—not its task. An agent without `model` lets the child CLI resolve its own default, so its ID deliberately uses a stable child-default marker rather than claiming the parent model. An empty `tools` list and an omitted `tools` field are likewise distinct child configurations and do not share a cached session identity. A temporary directory is used only for an appended system-prompt file and is removed after completion.

### Wait for background jobs

```json
{
  "jobIds": ["sa-example-1"],
  "mode": "all",
  "timeoutMs": 120000
}
```

`subagent_wait` blocks until the named jobs finish, or every currently active job when `jobIds` is omitted. `mode: "all"` (default) waits for every requested job; `"any"` returns as soon as one finishes. `timeoutMs` defaults to 120000 and is capped at 600000; a timeout reports progress instead of failing, and the jobs keep running in the background — call `subagent_wait` again to keep waiting.

### Synchronous job

```json
{
  "agent": "reviewer",
  "task": "Review the current diff for regressions",
  "background": false
}
```

### Parallel jobs

```json
{
  "tasks": [
    {
      "agent": "scout",
      "task": "Find the API entry points",
      "description": "Map API"
    },
    {
      "agent": "reviewer",
      "task": "Inspect tests for missing edge cases",
      "description": "Review tests"
    }
  ]
}
```

Parallel workers finish independently. The aggregate result includes a bounded excerpt from every worker instead of allowing an early large response to hide later responses. While siblings are still running, the main thread can call `subagent_result` with the returned `jobId` and a one-based `worker` number to retrieve any completed response. Large responses support UTF-8 byte pagination through `offset` and `limit`.

```json
{
  "jobId": "sa-example-1",
  "worker": 2,
  "offset": 0,
  "limit": 32768
}
```

Omit `worker` to list response availability. Job responses are retained only for the current Pi runtime and may expire as older completed jobs are pruned.

### Dependent tasks

A parallel task can name itself with `id` and wait for siblings with `needs`, and interpolate a dependency's output with `{outputs.<id>}`:

```json
{
  "tasks": [
    { "agent": "scout", "task": "Map the session implementation", "id": "map" },
    { "agent": "scout", "task": "List the auth entry points", "id": "auth" },
    {
      "agent": "reviewer",
      "task": "Given this map:\n\n{outputs.map}\n\nand these entry points:\n\n{outputs.auth}\n\nprioritize the risks",
      "needs": ["map", "auth"]
    }
  ]
}
```

Independent tasks still run concurrently; a task starts as soon as everything it needs has succeeded, so an unrelated branch never waits behind one it does not depend on. A dependency's output is capped the same way a chain's `{previous}` is, so no graph can build an unbounded prompt.

The whole job is refused before anything is spawned if a `needs` names an unknown id, an id is duplicated or malformed, or the dependencies form a cycle — a graph that cannot run costs nothing. If a dependency fails at runtime, its dependents never run and are reported with a `dependency` failure naming what they were waiting on, while unrelated tasks carry on.

### Quorum

```json
{
  "tasks": [
    { "agent": "scout", "task": "Find the bug — approach A" },
    { "agent": "scout", "task": "Find the bug — approach B" },
    { "agent": "scout", "task": "Find the bug — approach C" }
  ],
  "quorum": 2
}
```

`quorum` says how many tasks must succeed for the job to count as successful. Once that many have, the workers still running are stopped and any not yet started are skipped, each reported as stopped rather than failed. Use it when several tasks are attempts at the same answer; leave it unset (the default) when every task is a distinct piece of work and all of them must land.

### Retries

Any task, chain step, or single job may set `retries` (0–3, default 0). Only transient failures are retried — a child that could not spawn, one whose process died, or a provider error. A timeout, a budget breach, a cancellation, an unknown agent and a configuration error are never retried: the second attempt would fail identically, at double the cost. Retries back off exponentially with jitter, and a cancellation during the backoff ends the attempts immediately. A result that needed retries records how many.

### Role routing

A task may carry a `role` label, and the user's settings decide what that role runs on:

```json
{ "roles": { "reviewer": { "model": "anthropic/claude-opus-4-5", "effort": "high" } } }
```

```json
{ "agent": "reviewer", "task": "Review the diff", "role": "reviewer" }
```

The split is deliberate: the delegating model picks a role *name*, and only your settings file maps that name to a model, so a delegation can never promote itself onto a more expensive model. A role your settings do not mention changes nothing, and a route that sets only `model` leaves the agent's own `effort` alone (and vice versa).

### Sequential chain

Use `{previous}` to insert the preceding agent's output:

```json
{
  "chain": [
    {
      "agent": "scout",
      "task": "Map the session implementation"
    },
    {
      "agent": "reviewer",
      "task": "Review these findings and prioritize risks:\n\n{previous}"
    }
  ],
  "background": false
}
```

Each task may set `cwd`. Single mode can set `cwd` at the top level.

### Persistent worker

```json
{
  "agent": "reviewer",
  "task": "Review src/auth for injection risks",
  "keepAlive": true
}
```

`keepAlive: true` runs a single-agent job on a child that stays alive between prompts, so `subagent_send` can continue the conversation with the worker's earlier context intact:

```json
{ "jobId": "sa-example-1", "text": "Now check the session handling too" }
```

`subagent_send` also accepts `delivery: "steer"`, which interrupts a worker that is running right now: the message is delivered after its current tool calls and before its next model call, and the call returns immediately instead of waiting for a reply. Steering an idle worker is refused rather than silently queued, since the child would swallow it. From the TUI, `/subagent-steer <job-id> <text>` does the same thing.

Call `subagent_stop` with the job id when you are done — a persistent worker's process stays resident until it is stopped, its idle timeout expires, or the session ends. `keepAlive` applies to single-agent jobs only; a parallel or chain job has no single worker for `subagent_send` to address.

### Asking the supervising session a question

A delegated agent can call `ask_supervisor` to ask a blocking question when its task is genuinely ambiguous. Either the main agent or you can answer it.

For the main agent, `subagent_wait` returns as soon as a worker asks — it does not wait for the timeout — carrying the question and its id into context. The loop is: wait, answer with `subagent_answer`, wait again.

```json
{ "jobId": "sa-example-1", "questionId": "14nr-1", "text": "use approach B" }
```

`questionId` is optional when the job has exactly one worker waiting; when several are, the tool lists them rather than guessing. For you, `/subagent-answer <question-id> <text>` does the same thing from the TUI, and the question also appears in `/subagents` with its id. Both paths share one implementation, and the first answer wins — a second one is told the question is already answered rather than writing a reply nobody reads.

A worker blocked this way is still running and still owns its deadline, so "waiting for supervisor" is shown as derived state rather than a worker status; nothing downstream treats it as finished. Note that a **synchronous** job (`background: false`) blocks the main agent inside the tool call, so only you can answer that one.

Each worker gets a private channel directory; questions and answers are size-capped and bounded in number. Pi's `--tools` allowlist covers extension tools, so an agent that restricts its `tools` gets `ask_supervisor` added to its allowlist automatically. An agent configured with `tools: []` runs with `--no-tools`, which disables every tool including this one, so it gets no channel and is told so rather than waiting on an answer that could never arrive.

### Isolated parallel writers

```json
{
  "tasks": [
    { "agent": "fixer", "task": "Fix the auth tests", "writeMode": "worktree", "paths": ["test/auth/**"] },
    { "agent": "fixer", "task": "Fix the parser tests", "writeMode": "worktree", "paths": ["test/parser/**"] }
  ]
}
```

`writeMode: "worktree"` runs a worker in its own git worktree, created outside the repository so a child cannot discover it recursively. The repository must have no tracked modifications when the workflow starts, or the worker is refused before anything is spawned.

When the worker finishes, you are shown its changed files, diff stat, and any files that fell outside its declared `paths`, and asked whether to apply. Applying is a compare-and-swap against the current HEAD and is serialized across the workflow's workers, so two disjoint writers can both land while a tree that moved unexpectedly blocks the apply. Declining, a conflict, a stale tree, or a session with no interactive UI all preserve the worktree instead of losing the work — the path is reported back so you can recover it by hand.

A worktree left behind by a session that died is not deleted on sight. At session start the extension only considers worktrees belonging to workflows it inherited from that session — never another Pi session's — and removes one only if it is empty; a worktree that still holds unapplied changes is kept and its path reported.

`writeMode` defaults to `"shared"`, which is the previous behaviour: the worker runs directly in the parent's working directory. Chain steps are always shared, since a chain's steps work against one evolving tree by design.

## Settings

Pi has no extension-settings API, so this extension reads its own JSON file at `<pi agent dir>/pi-subagents.json`. The file is optional; a missing, unreadable, or malformed file — or an individual malformed field — falls back to the documented default rather than breaking a session.

| Field | Default | Clamp | Description |
| --- | --- | --- | --- |
| `confirmProjectAgents` | `"always"` | `"always"` \| `"never"` | Whether running a project-local agent (`agentScope: "project"` or `"both"`) asks for confirmation. `"never"` accepts repository-controlled agents unattended. |
| `workerDeadlineMs` | `900000` (15 minutes) | at most `86400000` (24 hours) | Per-worker wall-clock deadline. A worker that exceeds it fails with a `timeout` reason. |
| `maxStderrBytes` | `8192` (8 KiB) | at most `1048576` (1 MiB) | Rolling stderr tail retained per worker. |
| `maxMessageBytes` | `2097152` (2 MiB) | at most `67108864` (64 MiB) | Cap on retained in-memory child messages per worker; tool results are evicted first once the cap is hit, but their usage is still counted. |
| `maxChainPreviousBytes` | `262144` (256 KiB) | at most `8388608` (8 MiB) | Cap on `{previous}` interpolation in a sequential chain. |
| `piCommand` | unset | — | Optional explicit path/command for the child `pi` executable. |
| `roles` | `{}` | — | Maps a role name (as named by a task's `role`) to a `model` and/or `effort` override. Role names are matched exactly and case-sensitively; malformed entries are dropped individually. |
| `defaultBudget` | `{}` (no budget) | see below | Spend ceiling applied to any workflow that does not name its own. Accepts `maxCostUsd`, `maxTokens`, `maxTurns`, and `maxWallMs`; each is dropped if it is not a finite number greater than zero, and clamped to 1000 USD / 1e9 tokens / 10000 turns / 24 hours. A workflow that breaches its budget is cancelled with a `budget` failure reason naming the limit and the observed value. |

```json
{
  "confirmProjectAgents": "never",
  "workerDeadlineMs": 600000,
  "maxStderrBytes": 16384,
  "defaultBudget": { "maxCostUsd": 5, "maxTurns": 60 }
}
```

Only the fields you want to override need to be present.

## Commands

| Command | Purpose |
| --- | --- |
| `/subagents` | Open the job overlay (active/recent workflows, workers, and usage); falls back to a text listing where there is no TUI |
| `/subagent-usage` | Show extension-tracked background token and cost totals |
| `/subagent-cancel <job-id>` | Cancel an active job and its child process tree |
| `/subagent-answer <question-id> <text>` | Answer a question a worker is blocking on |
| `/subagent-steer <job-id> <text>` | Interrupt a running persistent worker with a new instruction |

The main screen shows only a compact status count — active job/worker counts and background usage totals — with no task text, agent names, or job descriptions; `/subagents` shows that detail on demand.

Click or use Pi's tool-expansion keybinding on a completed result to inspect a height-limited preview that fairly preserves the end of each final response, together with its failure reason, actual model, effective/configured thinking effort, and token/cost usage. Internal tool traces are retained as structured details but are not sent back to the main model.

### Background usage totals

Pi 0.84.2 counts `usage` returned by a tool execution in the parent session. Synchronous subagent calls use that supported path. A background call returns before child usage exists, and its later completion is delivered through `pi.sendMessage()`, whose supported API has no `usage` field.

The extension therefore keeps a separate, session-scoped background ledger. Each background worker is accounted exactly once, including completed workers from failed or cancelled multi-worker jobs. Totals include input, output, cache reads/writes, tokens, and cost; they appear in `/subagents`, `/subagent-usage`, and the status line. Ledger snapshots are persisted as TUI-only custom session entries and restored after reload/resume. They are deliberately not added to Pi's official totals, so synchronous usage is not double-counted.

## Durability

Workflow state is persisted as custom session entries, which Pi stores in the session file but never puts into the model's context. If the parent session dies without a clean shutdown, the next session start restores that state: workflows that were still running are marked `interrupted` rather than disappearing, background spend recorded before the crash is preserved, and orphaned worker process trees are reaped.

Reaping is deliberately conservative. A recorded process lease is only acted on when the live command line still contains that worker's session marker, so a PID that has since been recycled by an unrelated process is never signalled. A forked session never reaps at all, because the session it was forked from may still own those processes.

Completion delivery is at-least-once with transcript-based deduplication. A packet is marked in-flight before it is sent, so a send interrupted by a crash is retried on the next start rather than being silently lost, and a packet whose id already appears in the transcript is never delivered a second time. A packet restored from a dead process is always downgraded to next-turn delivery: the request it belonged to is over.

## Security and concurrency

Extensions and delegated agents run with your user permissions. Review agent prompts before use, especially repository-controlled `.pi/agents/*.md` files.

Background agents that can edit files may race with the main agent or with each other. Prefer read-only tools for unattended scouts and reviewers. Use `background: false` or a sequential chain when a worker must modify the same files as another process, or `writeMode: "worktree"` to give each writer its own tree and land its changes behind an explicit confirmation.

Worktree changes are never applied without one. A session that cannot prompt — no interactive UI — keeps the worktree and reports its path instead of writing to your repository, and an apply is refused outright if the tree moved since the workflow's baseline.

A worker's ask/answer channel is a private directory created with mode 0700 under the system temp directory, holding only that worker's questions and their answers. Question and answer bodies are size-capped, the number of questions per worker is bounded, and identifiers are validated against a strict character set so a child cannot name a path outside its own channel. A channel is removed as soon as its workflow finishes, and session shutdown closes any that are somehow still open.

Each worker's child process is launched with `--no-extensions --no-skills --no-prompt-templates --no-context-files`, isolating it from whatever extensions, skills, prompt templates, and context files are globally discovered on the machine — so a globally installed copy of this extension no longer loads inside its own children and cannot recursively delegate. The explicit child-reporter extension used for completion reporting still loads via `--extension`. The delegated task itself travels on the child's stdin rather than in argv, so it never appears in `ps` output and a chained step's interpolated `{previous}` output can no longer overflow `ARG_MAX`.

## Development

```bash
npm install
npm run check
```

Development dependencies are pinned to Pi 0.84.2. Pi's host-provided core packages remain wildcard optional peers, as required for Pi packages. Runtime extension code lives in `src/`, tests in `test/`, and design documents in `docs/`. `npm run check` runs strict TypeScript checking and the Node test suite. Test the extension from the checkout with:

```bash
pi -e ./src/index.ts
```

The package intentionally ships TypeScript source because Pi loads extensions with Jiti.

See [docs/roadmap.md](docs/roadmap.md) for further phases: resumable interactive delegation, completion batching across sibling jobs, context forks, richer workflows, and persistent agent teams. Quiet-by-default completions (`completion: "notify"`) already remove the risk this phase targeted — several background jobs each triggering their own unsolicited answer; the roadmap covers what comes after.

### Smoke testing a checkout

Automated tests drive the real spawn path against a fake `pi` binary, but they cannot exercise the live TUI: overlays, confirmation prompts, notifications, and delivery into a real session. [`docs/smoke-test.md`](docs/smoke-test.md) is the manual pass for those, with ready-made agent definitions in `docs/smoke/agents/`.

Read its first section before anything else: if this extension is already installed globally from GitHub, a Pi session loads that published copy rather than your checkout, and every result you get is about the wrong code.

### Replace a stale global extension copy

This checkout does **not** modify the active legacy copy at `~/.pi/agent/extensions/subagent`. After reviewing and testing this checkout, stop Pi, back up the legacy copy, and install the checkout through Pi's package manager:

```bash
set -eu
cd "$(git rev-parse --show-toplevel)"
active="$HOME/.pi/agent/extensions/subagent"
backup="$HOME/.pi/agent/extensions/subagent.backup-$(date +%Y%m%d%H%M%S)"
mv "$active" "$backup"
if ! pi install .; then
  mv "$backup" "$active"
  exit 1
fi
```

Then restart Pi and verify the extension before deleting `$backup`. `pi install .` installs only the package's declared files and records it in global settings, avoiding an untracked source-tree copy.

## Publishing

Create and push a release tag, then install that tag through Pi:

```bash
git tag v0.1.0
git push origin main --tags
```

For npm publishing, the scoped package requires public access on its first release:

```bash
npm publish --access public
```

## License

MIT. This project is based on the subagent extension example from Pi; see [LICENSE](LICENSE) for attribution.
