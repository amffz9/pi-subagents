# Changelog

All notable changes to this project will be documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and releases use [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed

- **Breaking:** Background job completions are quiet by default (`completion: "notify"`). A finished job only updates the TUI status; it no longer sends a message that enters the model's context or triggers an agent turn, so several jobs finishing in a row can no longer each provoke a separate unsolicited answer. Opt into a bounded next-turn summary with `completion: "nextTurn"`.
- **Breaking:** `confirmProjectAgents` is no longer a model-settable `subagent` tool parameter; it is deprecated and ignored. Confirmation gating for project-local agents (`agentScope: "project"`/`"both"`) is now user policy, controlled by `confirmProjectAgents` in the new `pi-subagents.json` settings file (default `"always"`). In a session with no interactive UI, project-local agents are now refused unless the setting is `"never"`.
- **Breaking:** An agent's `tools: []` now means `--no-tools` (no tools at all) instead of collapsing to "unset", which previously granted Pi's full default toolset. This also changes worker cache identity: `tools: []` and an absent `tools` field are now distinct children.
- Isolate each worker's child process from globally discovered extensions, skills, prompt templates, and context files (`--no-extensions --no-skills --no-prompt-templates --no-context-files`), so a globally installed copy of this extension no longer loads inside its own children and cannot recursively delegate; the child-reporter extension still loads explicitly via `--extension`.
- Pass the delegated task to each child on stdin instead of argv, so prompts no longer appear in `ps` output and a chained step's interpolated `{previous}` output can no longer overflow `ARG_MAX`.
- Enforce a per-worker wall-clock deadline (default 15 minutes, configurable); a worker that exceeds it now fails with a new `timeout` reason instead of running unbounded.
- Bound completion messages to per-worker summaries instead of embedding full child message traces and stderr in session-file details; full responses remain retrievable through `subagent_result`.
- Remove the above-editor job widget; the main screen now shows only a compact status count, with task text, agent names, and job descriptions available on demand through `/subagents`.
- Preserve asynchronous background jobs in persistent TUI/RPC sessions and reject them with a reason in print/JSON sessions.
- Report concrete worker failure reasons, actual model metadata, normalized effort, and complete nested token/cost usage.
- Limit expanded TUI blocks to the end of final agent responses and keep internal traces out of model-visible content.
- Require project trust before loading project-local agent definitions.
- Harden agent frontmatter parsing and cross-platform process-tree cancellation.
- Use deterministic ephemeral child session IDs to enable provider prompt-cache reuse without persisting worker sessions.
- Organize runtime code, tests, and design documentation under `src/`, `test/`, and `docs/`.

### Added

- Task dependencies with named outputs for parallel jobs. A task can take an `id`, declare `needs` on its siblings, and interpolate a dependency's output with `{outputs.<id>}`; tasks start as soon as their dependencies succeed, so independent branches still run concurrently. A graph with an unknown dependency, a duplicate or malformed id, or a cycle is refused before any child is spawned, and a task whose dependency failed never runs and is reported with a `dependency` failure naming what it was waiting on.
- `quorum` for parallel jobs: how many tasks must succeed for the job to count as successful. Once the quorum is met the remaining workers are stopped and unstarted tasks are skipped, each reported as stopped rather than failed, and the job is recorded as completed even though some siblings did not finish.
- `retries` (0–3, default 0) for a task, chain step, or single job, with exponential backoff and jitter. Only transient failures are retried — spawn failures, process exits, and provider errors. Timeouts, budget breaches, cancellations, unknown agents and configuration errors are never retried, and a cancellation during the backoff ends the attempts immediately.
- Per-role model routing. A task may carry a `role` label, and the new `roles` map in the settings file decides which model and effort that role runs on. The delegating model can only pick the role name, so it can never promote itself onto a costlier model than the user configured.
- Persistent workers. `subagent` accepts `keepAlive: true` for a single-agent job, which runs it on a `pi --mode rpc` child that stays alive between prompts. `subagent_send` continues the conversation on the same process, with the worker's earlier context intact — with `delivery: "steer"` (or `/subagent-steer`) to interrupt a worker mid-turn rather than waiting for it — and `subagent_stop` releases it. Session shutdown stops any that are still running, so a persistent worker can never outlive its session.
- A worker ask/answer channel. A delegated agent can call `ask_supervisor` to ask the supervising session a blocking question, and either the main agent or the user can answer it: `subagent_wait` returns as soon as a worker asks — carrying the question and its id into context — and `subagent_answer` delivers the reply, while `/subagent-answer <question-id> <text>` does the same from the TUI. Both share one implementation and the first answer wins. A blocked worker is still running, so "waiting for supervisor" is derived state rather than a worker status. Each worker gets a private 0700 directory, with both questions and answers written atomically, question and answer bodies capped, and a bounded number of questions per worker. Note that Pi's `--tools` allowlist covers extension tools, so a worker with a restricted tool list has `ask_supervisor` added to its allowlist; a worker configured with `tools: []` (`--no-tools`) cannot have a channel at all and is told so rather than being handed one nothing will read.
- Opt-in worktree isolation for parallel writers. A task may declare `writeMode: "worktree"` and `paths` ownership globs; the worker then runs in its own git worktree outside the repository, and its changes are only applied after an explicit confirmation showing the changed files, diff stat, and any files that fell outside its declared paths. Applying is a compare-and-swap against the current HEAD and is serialized across a workflow's workers; a refusal, a conflict, or a session that cannot prompt all preserve the worktree rather than losing the work. Worktrees left behind by a session that died are cleaned up at the next session start, but only for workflows that session owned, and only when they are empty: one still holding unapplied changes is kept and its path reported.
- A `/subagents` overlay backed by a bounded, redacted read model: at most 50 workflows and 200 events each, 20-line output previews, and no thinking content, system prompts, or full task bodies retained anywhere. Sessions without an interactive UI get an equivalent text listing.
- `completion: "resume"` for delegations whose answer belongs to the subagent. The spawning tool result states that ownership and asks the agent to stop; when every resume delegation from that turn has finished, the extension delivers one synthesis message and triggers exactly one turn. N parallel jobs can never produce N answers, and a result that arrives after the user has moved on is downgraded to next-turn delivery rather than interrupting the new request.
- Durable workflow state persisted as session entries (`subagents.state.v1`), outside the model's context. Workflows still running when a session dies are restored as `interrupted` rather than silently vanishing, and background spend survives a parent crash within one debounce interval.
- A completion outbox with at-least-once delivery and transcript-based deduplication. A packet is marked in-flight before it is sent, so a send interrupted by a crash is retried on the next session start instead of being swallowed, and a packet already present in the transcript is never delivered twice — including across a session fork.
- Process leases so a parent that dies without a clean shutdown reaps its orphaned worker trees on the next session start. A lease is only acted on when the live command line still contains that worker's session marker, so a recycled PID belonging to an unrelated process is never signalled. A forked session never reaps, because its source session may still own those processes.
- Optional per-workflow spend budgets (cost, tokens, turns, wall-clock), configurable as `defaultBudget` in the settings file. Empty by default: an unasked-for cap would silently kill long delegations.
- `subagent_wait` tool to block until named background jobs finish, or every active job when `jobIds` is omitted, with `mode: "all"`/`"any"` and a bounded `timeoutMs` (default 120000ms, max 600000ms) that reports progress instead of failing.
- User-controlled settings file at `<pi agent dir>/pi-subagents.json` for `confirmProjectAgents`, `workerDeadlineMs`, `maxStderrBytes`, `maxMessageBytes`, `maxChainPreviousBytes`, and `piCommand`, each falling back to a documented default when missing or malformed.
- Bounded resource retention, configurable via the new settings file: a rolling 8 KiB stderr tail, a 2 MiB cap on retained child messages per worker (tool results evicted first, their usage still counted), and a 256 KiB cap on chain `{previous}` interpolation.
- Regression coverage for malformed definitions, lifecycle policy, failure reasons, usage aggregation, capped rendering, chain output, and process-tree cancellation on Linux and Windows.
- Session-scoped `subagent_result` retrieval with per-worker availability and UTF-8 byte pagination, including access to fast parallel workers while siblings continue.
- A separately reported, session-persisted background usage ledger with exactly-once worker accounting and `/subagent-usage`.
- A workflow and persistent-agent-team roadmap covering completion batching, answer ownership, context forks, messaging, budgets, workspace safety, and richer control flow.

### Fixed

- `subagent_wait` no longer returns before a finished job's result has been recorded and delivered. A job's status is assigned while its run promise settles, but the completion hooks run afterwards in the same chain, so waiting on status alone could report a job as finished while its result was still in flight.
- A resume delegation that finished before a sibling from the same turn was even started no longer loses the sibling's result. The barrier used to close early and the second result reused the already-delivered packet id, which the outbox correctly refused — silently discarding the work. Late results are now folded into a packet that has not gone out yet, or given a packet of their own if it has.
- Preserve later parallel responses with fair per-worker context budgets and literal chain placeholder substitution.
- Include nested tool-result usage and routed response-model metadata.
- Bound failed Windows cancellation and fall back when `taskkill` exits nonzero.
- Reject invalid configured effort instead of silently downgrading it.

## [0.1.0] - 2026-07-24

### Added

- Initial installable Pi package for single, parallel, and chained subagent workflows.
- Background job management, completion notifications, cancellation, and TUI status.
- Agent discovery from user and trusted project configuration directories.
- Type checking, unit tests, package validation, and GitHub Actions CI.

[Unreleased]: https://github.com/amffz9/pi-subagents/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/amffz9/pi-subagents/releases/tag/v0.1.0
