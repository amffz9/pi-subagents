# SQLite Agent Registry, Messaging, and Transcript Plan

## Status

Design plan only. This document does not commit the project to a compatibility guarantee or implementation schedule.

## Motivation

Subagents are separate Pi child processes. Today, agent discovery, workflow state, live process state, worker questions, persistent-worker messages, and retained child output are represented by several unrelated in-memory maps, session entries, and per-worker filesystem files. That works, but it makes agent inspection, message acknowledgement, transcript browsing, pause/resume controls, deduplication, and diagnostics harder than necessary.

A small SQLite-backed coordination layer can provide one source of truth for:

- available agent definitions and metadata;
- concrete agent runs and their current state;
- source-to-destination messages and acknowledgement state;
- progress events and bounded transcript records;
- relationships among parent sessions, workflows, workers, and persistent processes.

SQLite is preferred over a purely in-memory structure because workers are separate processes. It provides atomic cross-process state transitions without introducing a daemon or network service.

## Goals

1. Represent discovered agents separately from concrete running agent instances.
2. Route messages using explicit source and destination endpoints.
3. Record whether a message is queued, delivered, acknowledged, addressed, cancelled, or failed.
4. Make live and historical run metadata available to inspection tools.
5. Support bounded, redacted transcript inspection without treating child transcripts as main Pi sessions.
6. Provide a foundation for cooperative pause, resume, steer, stop, and periodic check-in reminders.
7. Preserve reliable process cancellation, process leases, worktree isolation, and completion delivery.
8. Keep child execution independent: SQLite coordinates workers but does not replace Pi's internal model context.

## Non-goals

- Reimplement Pi's session manager or model-context construction.
- Store credentials, provider secrets, hidden reasoning, or unrestricted tool payloads.
- Allow arbitrary cross-session messaging by default.
- Add a network server or remote-agent protocol.
- Make SQLite the source of truth for git worktree contents or generated artifacts.
- Automatically suspend operating-system processes as the first version of pause.

## Storage scope and lifecycle

Use one private database per parent Pi session.

- Create it in a session-specific directory with mode `0700`.
- Create the database and sidecar files with user-only permissions.
- Pass the database path and a scoped worker identity/token through environment variables.
- Use WAL mode when supported, a busy timeout, foreign keys, and short transactions.
- Remove the database on clean shutdown after all child processes have stopped.
- Let existing process-lease recovery reap orphan processes after a crash.
- Initially treat a database left by a crash as diagnostic/recovery data, with startup cleanup governed by the same ownership rules as process leases.

Before implementation, verify `node:sqlite` behavior on every supported Node version. If the built-in module is not sufficiently stable across the supported range, isolate the database API behind an adapter so the driver can change without affecting workflow code.

## Identity model

Do not conflate an agent definition with a running worker.

### Agent definition

An agent definition is discovered configuration such as `reviewer` or `implementer`.

Identity should include:

- stable definition ID derived from scope and canonical definition path;
- name and description;
- user/project scope;
- canonical source path and content fingerprint;
- configured provider/model/effort/tools;
- capabilities inferred from configuration;
- discovery diagnostics;
- first-seen and last-seen timestamps.

### Agent run

An agent run is one concrete worker execution.

Identity should include:

- session ID;
- workflow/job ID;
- zero-based worker index;
- attempt number;
- agent-definition ID;
- child session marker and PID when available;
- execution mode (`oneshot` or `rpc`);
- lifecycle state and current activity;
- start, update, settle, and exit timestamps.

A persistent RPC process may serve several turns. Model this as one process/run identity with multiple turns, not as unrelated agents.

## Proposed schema

The exact SQL belongs in migrations, but the logical schema should be:

### `schema_migrations`

- `version` primary key
- `applied_at`

### `sessions`

- `id` primary key
- `parent_pi_session_id`
- `state` (`active`, `shutting_down`, `closed`, `interrupted`)
- `created_at`, `updated_at`, `closed_at`

### `agents`

- `id` primary key
- `name`
- `description`
- `scope` (`user`, `project`)
- `definition_path`
- `definition_fingerprint`
- `provider`, `model`, `effort`
- `tools_json`
- `capabilities_json`
- `diagnostics_json`
- `first_seen_at`, `last_seen_at`

Use a uniqueness constraint over the canonical source identity rather than name alone, because user and project agents may share a name.

### `workflows`

- `id` primary key
- `session_id` foreign key
- `mode` (`single`, `parallel`, `chain`)
- `completion_policy`
- `description`
- `state`
- `created_at`, `updated_at`, `completed_at`
- `error_summary`

### `agent_runs`

- `id` primary key
- `workflow_id` foreign key
- `agent_id` foreign key
- `worker_index`
- `attempt`
- `execution_mode`
- `child_session_marker`
- `pid`
- `state` (`queued`, `starting`, `running`, `waiting`, `pausing`, `paused`, `stopping`, `completed`, `failed`, `cancelled`, `interrupted`)
- `current_activity`
- `progress_summary`
- `selected_provider`, `selected_model`, `selected_effort`
- `started_at`, `updated_at`, `settled_at`, `exited_at`
- `failure_kind`, `failure_message`

Use a uniqueness constraint over `(workflow_id, worker_index, attempt)`.

### `turns`

- `id` primary key
- `agent_run_id` foreign key
- `ordinal`
- `request_id`
- `state`
- `prompt_summary`
- `response_summary`
- `started_at`, `completed_at`
- usage columns required for display and accounting

### `messages`

- `id` primary key
- `session_id` foreign key
- `workflow_id` nullable foreign key
- `source_kind` (`supervisor`, `agent_run`, `system`)
- `source_id`
- `destination_kind` (`supervisor`, `agent_run`, `workflow`)
- `destination_id`
- `kind` (`question`, `answer`, `instruction`, `steer`, `pause`, `resume`, `stop`, `reminder`, `status`)
- `reply_to` nullable foreign key to `messages`
- `dedupe_key` nullable unique key within a session
- `body`
- `body_truncated`
- `state` (`queued`, `claimed`, `delivered`, `acknowledged`, `addressed`, `cancelled`, `failed`)
- `created_at`, `claimed_at`, `delivered_at`, `acknowledged_at`, `addressed_at`
- `failure_message`

Answers should be new rows linked through `reply_to`. Creating an answer and marking its question addressed must occur in one transaction. A conditional update (`... WHERE state NOT IN ('addressed', 'cancelled')`) enforces first-answer-wins.

### `run_events`

- `id` integer primary key
- `agent_run_id` foreign key
- `sequence`
- `kind`
- `summary`
- `details_json`
- `created_at`

This provides a bounded diagnostic timeline without requiring a full transcript.

### `transcript_entries`

- `id` integer primary key
- `agent_run_id` foreign key
- `turn_id` nullable foreign key
- `sequence`
- `role` (`user`, `assistant`, `tool_result`, `system_event`)
- `content_redacted`
- `content_bytes`
- `truncated`
- provider/model and usage metadata when applicable
- `created_at`

Do not store hidden reasoning or secrets. Tool calls/results need a per-tool redaction policy before persistence.

### `artifacts`

Optional later table for file/worktree/result references rather than file contents:

- `id`, `agent_run_id`, `kind`, `path_or_uri`, `metadata_json`, timestamps

## Messaging protocol

### Registration

1. The supervisor creates the database and session row.
2. Agent discovery upserts `agents` rows.
3. Starting a workflow inserts its workflow and run rows before spawning.
4. The child receives its run ID, database path, and an unguessable scoped token.
5. The child may update only its own heartbeat/progress and insert messages whose source is its run ID.

SQLite itself does not provide row-level authorization. The extension must validate scoped identities in its adapter, and the database must remain private to the same OS user. Treat a compromised worker as capable of reading the database; therefore never place secrets or unrelated parent transcript content in it.

### Delivery

Consumers poll messages addressed to them. Claim messages atomically in a transaction before delivery. A crash after claiming but before acknowledging must be recoverable by a lease/claim timestamp or startup reconciliation.

Suggested transitions:

```text
queued -> claimed -> delivered -> acknowledged
                          \-> failed
queued/claimed/delivered -> cancelled
question acknowledged -> addressed (when an answer is inserted)
```

Do not use a single boolean such as `handled`; timestamps and explicit states make retries and diagnostics unambiguous.

### Deduplication

- Every producer supplies a stable message ID.
- Optional `dedupe_key` prevents duplicate supervisor wake-ups and repeated heartbeat/check-in messages.
- Hidden Pi follow-ups include the database message IDs they represent.
- A delivered question is not re-announced unless its delivery claim expires without transcript evidence.

### Notifications

The database does not eliminate polling by itself. Start with a short unref'ed poll interval because it is portable and already matches current behavior. A later optimization may combine SQLite with an OS-local notification primitive, but correctness must not depend on notifications.

## Questions and answers

Migrate `ask_supervisor` first:

1. Worker inserts a `question` addressed to the supervisor.
2. Supervisor claims all queued questions and sends one hidden follow-up containing their IDs.
3. `subagent_answer` inserts an `answer` addressed to the originating run and atomically marks the question addressed.
4. Worker polls for an answer whose `reply_to` matches its question.
5. Cancellation marks the question cancelled and unblocks the worker.

This replaces per-worker `q-*.json`/`a-*.json` files, `pendingQuestions`, and `announcedQuestions` after a compatibility period.

## Pause, resume, steer, and stop

### Cooperative pause

Implement pause as a protocol state before considering OS-level suspension:

1. Supervisor inserts a `pause` instruction.
2. A persistent worker receives it at the next safe model/tool boundary.
3. Worker acknowledges and transitions to `paused`.
4. No new prompt is started while paused.
5. `resume` returns it to idle/running as appropriate.

A one-shot worker that cannot consume instructions must report pause as unsupported; it may still be stopped. Do not claim that queued text has paused a process until the worker acknowledges it.

### Steer

Represent steer as a high-priority instruction with delivery and acknowledgement state. Continue using Pi RPC's supported steer mechanism; SQLite records intent and outcome rather than replacing the RPC protocol.

### Stop

Stop remains an explicit supervisor action that terminates the process tree. Record the request and final state, but process-tree APIs remain authoritative.

### Reminders

A reminder is not a deadline and never terminates work. A scheduler may insert a deduplicated `reminder` after a run has had no meaningful progress update for a configurable display interval, initially 15 minutes. Deliver reminders to the supervisor only when it is safe to do so, and rate-limit them per run. This feature should be opt-in or conservative to avoid unsolicited model turns.

## Progress reporting

Progress must distinguish observed facts from model-authored summaries.

Observed fields include:

- process alive/exited;
- current turn and last protocol event;
- waiting for supervisor;
- paused or stopping;
- attempt count;
- latest output timestamp;
- usage metadata already emitted by Pi;
- worktree/apply state.

A model-authored `progress_summary` is optional and must be labeled as such. Workers may emit status messages, but absence of a status message must not imply a hang.

## Transcript retention and inspection

Child processes continue to run with `--no-session`; the database does not make them ordinary Pi sessions.

Recommended default policy:

- persist assistant final text and bounded turn summaries;
- persist metadata required for usage, failure, and model diagnostics;
- persist tool names and redacted summaries, not unrestricted raw tool payloads;
- never persist hidden reasoning;
- cap bytes and entries per run using retention/compaction rather than terminating the agent;
- allow the user to clear retained run data;
- remove session-scoped transcript data during normal cleanup unless durable history is explicitly enabled later.

Inspection should page by sequence/byte range and clearly indicate redaction, truncation, and missing history.

## Tool surface

Names are provisional.

### `subagent_agents`

Lists discovered agent definitions and metadata. Filters may include scope, capability, role, and name.

### `subagent_status`

Lists workflows and concrete runs with state, current activity, progress, process information, pending messages, and timestamps.

### `subagent_messages`

Lists messages for a job/run with source, destination, kind, state, and reply relationship. This is primarily diagnostic; normal question handling remains automatic.

### `subagent_transcript`

Returns paged, redacted transcript entries for one run. It must distinguish the final response from the complete retained timeline.

### `subagent_pause` and `subagent_resume`

Request cooperative pause/resume and report whether the worker acknowledged it. Persistent workers only in the first version.

Existing `subagent_send`, `subagent_answer`, `subagent_stop`, and `subagent_result` should be reimplemented over the registry where practical without breaking their documented purpose.

## Integration boundaries

Create a narrow repository layer rather than issuing SQL throughout `src/index.ts`:

```text
AgentRegistry
- registerDiscoveredAgents(...)
- createWorkflow(...)
- createRun(...)
- updateRunState(...)
- appendRunEvent(...)
- appendTranscriptEntry(...)
- getAgent(...), listAgents(...)
- getRun(...), listRuns(...)

MessageQueue
- enqueue(...)
- claimFor(destination, ...)
- acknowledge(...)
- reply(...)
- cancel(...)
- list(...)
```

Keep SQL migrations and row-to-domain mapping in a dedicated module. Workflow orchestration should depend on interfaces so tests can use an in-memory implementation where cross-process behavior is irrelevant. Cross-process integration tests must use SQLite.

## Migration sequence

### Phase 0: decisions and compatibility probe

- Verify `node:sqlite` on the minimum Node version.
- Decide ephemeral versus optional durable database location.
- Finalize transcript redaction and retention policy.
- Define database corruption and recovery behavior.

### Phase 1: registry shadow writes

- Add migrations and repository interfaces.
- Record sessions, discovered agents, workflows, runs, and events while existing maps remain authoritative.
- Add consistency assertions and registry unit tests.

### Phase 2: metadata tools

- Add agent-list and run-status tools backed by SQLite.
- Keep existing `/subagents` projection and compare its output against registry state in tests.

### Phase 3: message queue migration

- Move worker questions/answers to `messages`.
- Preserve hidden batched follow-ups and first-answer-wins semantics.
- Remove filesystem question/answer files and duplicated pending/announced maps only after cross-process tests pass.

### Phase 4: transcript capture

- Write bounded, redacted transcript entries from existing Pi protocol events.
- Add paged transcript inspection.
- Verify that hidden reasoning, secrets, and unrestricted tool payloads cannot enter the database.

### Phase 5: persistent-worker control

- Record follow-up and steer messages.
- Add acknowledged cooperative pause/resume for RPC workers.
- Add optional stale-progress reminders.

### Phase 6: consolidation

- Decide which in-memory maps can become read-through caches and which remain useful runtime structures.
- Rebuild the dashboard projection from registry events where this simplifies code.
- Add migration/recovery documentation and remove compatibility code.

## Failure and recovery behavior

- Database write failure must not silently claim a message was delivered.
- If registry metadata recording fails but a worker can safely continue, surface degraded observability without corrupting workflow state.
- If routing a blocking question fails, keep it queued and retry; cancellation must still unblock the worker.
- On startup, mark runs whose leased processes no longer exist as interrupted.
- Reconcile delivered completion/message IDs against the main Pi transcript before redelivery.
- Use transactions for all state changes spanning multiple rows.
- Handle `SQLITE_BUSY` with a short bounded retry inside the adapter; do not impose a runtime deadline on the agent itself.
- Corruption should quarantine the database and preserve enough process-lease information to stop orphan workers safely.

## Security and privacy review

Before enabling transcript storage:

- threat-model a repository-controlled project agent running as the same OS user;
- ensure the database contains no credentials or unrelated parent transcript;
- apply the same trust gate used for project agents;
- redact environment values, system prompts, hidden reasoning, and sensitive tool results;
- keep user-facing overlays from revealing private worker questions unless intentionally requested;
- test file and directory permissions on supported platforms;
- document that same-user child processes cannot be strongly isolated by SQLite credentials alone.

## Testing strategy

### Unit tests

- schema migrations and version upgrades;
- agent-definition upsert and scope/name collisions;
- legal and illegal run-state transitions;
- atomic claim/acknowledge/address transitions;
- first-answer-wins under concurrent replies;
- deduplication and expired claims;
- transcript redaction, truncation, and pagination;
- cleanup and interrupted-run recovery.

### Cross-process integration tests

- simultaneous worker inserts under WAL mode;
- supervisor restart between claim and acknowledgement;
- worker cancellation while awaiting an answer;
- persistent worker pause acknowledgement and resume;
- process death while a message is queued;
- database busy/locked behavior;
- orphan-process reconciliation.

Every spawned test process must be registered for cleanup in `afterEach`/`finally`; a passing test suite must leave no `fake-pi` processes behind.

### End-to-end smoke tests

- list agent metadata;
- inspect live run progress;
- ask/answer without exposing the question directly to the user;
- inspect a redacted transcript;
- pause and resume a persistent worker;
- stop a worker and confirm final database/process state;
- restart after an interrupted session and verify reconciliation.

## Acceptance criteria

The migration is complete when:

1. Every workflow worker has a queryable run record linked to a discovered agent definition.
2. Every inter-agent message has explicit source, destination, lifecycle state, and optional reply linkage.
3. Questions cannot be delivered or answered twice under concurrent polling.
4. Agent and run metadata tools are backed by the registry.
5. Transcript inspection is paged, bounded, and demonstrably redacted.
6. Persistent workers can acknowledge cooperative pause/resume requests.
7. Main-session completion delivery remains deduplicated and crash-safe.
8. Cancellation and shutdown leave no child processes behind.
9. The full automated suite passes and leaves no fake worker processes running.
