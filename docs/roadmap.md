# Workflow and Agent-Team Roadmap

This document records design proposals rather than committed compatibility guarantees. The detached completion migration is implemented: background delegation defaults to resume, while explicit synchronous execution remains a constrained compatibility path. The proposed SQLite-backed agent registry, cross-process message queue, progress model, transcript inspection, and cooperative pause/resume design is detailed in [sqlite-agent-registry-plan.md](sqlite-agent-registry-plan.md).

## Design goals

- Keep the main Pi conversation responsive while delegated work runs.
- Produce one intentional final synthesis instead of an early answer followed by a second answer for each worker completion.
- Preserve deterministic sequential and parallel workflows without making their internal waits block the user interface.
- Make context sharing, result delivery, writes, cost, and cancellation explicit.
- Evolve toward persistent agent teams without forcing simple one-shot tasks into a heavyweight team runtime.

## Execution model

### Detached at the conversation boundary

Interactive TUI and RPC delegation should always return a job or workflow ID immediately. A user message must not cancel detached workers. The public `background: false` option should be deprecated for interactive use.

Waiting remains useful *inside* a detached workflow. For example, a detached workflow may run a scout, wait for its result, pass that result to an implementer, and then run a reviewer. The workflow is asynchronous to the main conversation even though its dependency edges are sequential.

Synchronous one-shot execution may remain as an explicit compatibility feature for print/JSON sessions, testing, and internal workflow composition. It should not be the default mechanism exposed to the main interactive agent.

### Context policy

Workers should declare how much parent context they receive:

- `isolated`: agent prompt plus task only; the safe and cache-friendly default.
- `summary`: a bounded, purpose-built summary of relevant parent context.
- `fork`: an immutable snapshot of relevant parent conversation state.

A fork is independent after creation. It does not share a live transcript or mutable session with the parent; later communication uses explicit messages. Full forks should be opt-in because they cost more, may disclose unrelated context, and can carry confusing historical tool traces.

## Completion and answer ownership

### Current problem

A background tool call returns immediately, so the main agent may provide a final answer before its workers finish. Each completion currently uses `sendMessage(..., { deliverAs: "followUp", triggerTurn: true })`. That can start another main-agent turn and produce the answer again. Multiple independently completing jobs can cause multiple unsolicited synthesis turns.

### Proposed delivery policies

Every workflow should have an explicit completion policy:

- `resume`: the default. It owns the final answer, stops the delegating turn immediately, and emits one barriered synthesis packet.
- `nextTurn`: place a bounded completion summary in context for the next user-initiated turn, using Pi's `deliverAs: "nextTurn"`; do not trigger a turn.
- `notify`: update the TUI/inbox without starting an LLM turn. This is explicit detached work and may be waited with `subagent_wait`.

A `resume` workflow should:

1. Return a progress acknowledgement, not a claimed final answer, when it starts.
2. Group all of its workers under one workflow ID.
3. Collect completions in an inbox rather than triggering once per worker.
4. Trigger the main agent once, only after all required workers reach terminal states or the workflow policy permits partial completion.
5. Deliver one bounded synthesis packet containing result handles, failures, and provenance.
6. Mark the packet consumed so reloads or duplicate callbacks cannot trigger another synthesis.

The main agent is the default answer owner. Worker `ask_supervisor` questions are batched into hidden follow-ups for the main agent, which responds with `subagent_answer` without a main-thread wait; users are never asked to relay worker questions. Questions have no default timeout and remain blocked until answered or cancelled. Synchronous calls have no ask channel because they cannot safely yield to this mediation.

### User activity and races

A user message takes priority over automatic resumption. If the user speaks while a `resume` workflow is pending, the extension should not steer or interrupt the active turn. It should queue a single synthesis packet for a safe boundary, or downgrade it to `nextTurn` according to policy. Completion batching must occur at workflow scope, not with a timer for each child.

## Persistent agent teams

One-shot JSON child processes cannot receive later messages. Long-lived teammates require persistent Pi RPC processes supervised by the extension.

An initial team architecture should include:

- A session-scoped `TeamManager` with stable team and worker identities.
- One isolated RPC process per teammate, with serialized writes and bounded event history.
- Supervisor-owned mailboxes with validated senders and recipients.
- Worker tools such as `team_send`, `team_receive`, and optionally `team_broadcast`.
- Parent operations such as `team_start`, `team_send`, `team_status`, and `team_stop`.
- Explicit idle, turn, token, cost, mailbox, and restart limits.
- Shutdown cleanup and process-tree termination.

Ordinary messages should be queued as RPC follow-ups. Steering should be reserved for intentional interruption. A custom external server is unnecessary until teams need cross-session durability, remote workers, or multiple clients.

## Useful workflow capabilities

### Dependencies and control flow

- DAG workflows, not only fixed chains and flat parallel groups.
- Named outputs instead of positional `{previous}` substitution.
- Conditional steps based on success, failure, or structured result fields.
- Fan-out/fan-in and an explicit reducer or synthesizer stage.
- Retries with backoff and retryable failure classifications.
- Required versus optional workers and partial-success policies.

### Structured results and provenance

- Optional output schemas for findings, patches, test results, and decisions.
- Result handles for large artifacts instead of injecting full responses into context.
- Source-agent, model, task, timestamps, and workflow-step provenance.
- A distinction between evidence, recommendation, generated artifact, and final synthesis.
- Consensus or review gates where several agents assess the same artifact without blindly concatenating answers.

### User control

- Inspect, pause, resume, reprioritize, steer, retry, or cancel a workflow or individual worker.
- Send a message to a running teammate without restarting it.
- Choose `notify`, `nextTurn`, or `resume` completion behavior.
- Approve risky steps before writes, commands, network use, or publishing.
- Subscribe only to important milestones rather than every child completion.

### Workspace safety

- Declare workers as read-only or write-capable.
- Serialize conflicting writers by default.
- Optional per-worker git worktrees with an explicit merge/review stage.
- File ownership or path-level write scopes for concurrent workers.
- Preserve trust checks for project-controlled agent definitions and validate them again when creating persistent workers.

### Scheduling
- Priority queues and global/provider-specific concurrency limits.
- Fail-fast, best-effort, and quorum completion strategies.
- Dynamic spawning with depth and total-worker limits to prevent recursive explosions.
- Model routing based on role, complexity, or latency.

### Durability and observability

- Persist workflow metadata, inbox state, consumed completion packets, and aggregate usage.
- Restore completed state after reload without pretending dead processes are still running.
- A timeline showing prompts, messages, state transitions, retries, artifacts, usage, and failure reasons.
- Exportable workflow reports suitable for code review or CI artifacts.
- Deterministic workflow IDs and idempotency keys where replay safety matters.

## Proposed implementation phases

1. **Completion correctness**
   - Introduce workflow-scoped completion policies.
   - Default ad hoc jobs to non-triggering notification.
   - Batch `resume` results and trigger at most one synthesis turn.
   - Persist consumed completion state and add race-focused integration tests.
2. **Async-only interactive boundary**
   - Deprecate interactive `background: false`.
   - Keep sequential waits internal to detached workflows.
   - Add explicit workflow waiting/retrieval primitives where needed.
3. **Workflow model**
   - Add named steps, dependencies, reducers, structured outputs, policies.
   - Add steering, retries, approval gates, and richer status UI.
4. **Context snapshots**
   - Add `isolated`, then bounded `summary`, then opt-in `fork` after privacy and cost behavior are tested.
5. **Persistent teams**
   - Add an RPC worker transport, team manager, mailboxes, and team lifecycle operations.
   - Keep the one-shot transport for simple jobs and noninteractive compatibility.
6. **Workspace isolation and durability**
   - Add optional worktrees, merge gates, durable team metadata, and recovery semantics.

## Decisions still needed

- Should `notify` or `nextTurn` be the default completion policy?
- Should `resume` be selected by the user only, or may the main agent request it?
- How should Pi display a progress acknowledgement so it cannot be mistaken for the final answer?
- What parent messages are safe and useful to include in `summary` and `fork` modes?
- Should synchronous execution remain publicly available in print/JSON mode?
- Which workflow and team state belongs in the Pi session versus an extension-owned store?
