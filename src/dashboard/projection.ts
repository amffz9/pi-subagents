/**
 * Read-model behind the `/subagents` dashboard overlay.
 *
 * A background workflow can run for hours, and a worker can be arbitrarily chatty: thousands of
 * output chunks, dozens of retries, a wall of "thinking" tokens nobody should be staring at raw
 * in the first place. None of that is allowed to touch this process's steady-state memory —
 * every collection this projection owns has a hard cap and evicts oldest-first, so a session
 * that runs for a week costs the same RAM as one that ran for a minute. That is the first job
 * of this module, and it is why every ingest method below is written around a bound, not around
 * "just append."
 *
 * The second job is redaction. This projection is the thing that gets rendered on screen, so
 * anything it retains is a thing a user can see. Assistant reasoning/thinking content, system
 * prompts, and the full body of a task prompt are not fit for that: they are either noise, an
 * internal implementation detail, or simply too large to sit next to a worker's status line.
 * They do not get past ingest. Task text in particular is reduced to a one-line description
 * through `describeTask()` below — the single place that transformation happens. Audit there,
 * not scattered across every ingest method that happens to see a task string go by.
 *
 * Everything handed back by `snapshot()` is a fresh copy, built from this module's internal
 * state and frozen on the way out. A caller holding a snapshot cannot reach back into this
 * object's internals by mutating what they were given, and a later `snapshot()` call is never
 * influenced by anything the caller did to a snapshot it received earlier.
 */

// ---------------------------------------------------------------------------------------------
// Bounds. These are the whole point of the module; every one of them is load-bearing.
// ---------------------------------------------------------------------------------------------

/** Workflows retained at once. Oldest *finished* workflow is dropped first; a running one is never evicted. */
export const MAX_WORKFLOWS = 50;
/** Ring size for the per-workflow raw event log. */
export const MAX_EVENTS_PER_WORKFLOW = 200;
/** Output preview lines retained per worker. */
export const MAX_OUTPUT_PREVIEW_LINES = 20;
/** Byte width (UTF-8, not code units) a single retained line — output, question text, or event summary — is capped to. */
export const MAX_LINE_BYTES = 200;
/** Code points a task description is capped to before an ellipsis is appended. */
export const MAX_TASK_DESCRIPTION_CODEPOINTS = 80;
/** Attempt-history entries retained per worker; a worker that fails-and-retries forever cannot grow this unboundedly. */
const MAX_ATTEMPTS_PER_WORKER = 20;
/** Pending questions retained per worker; oldest-asked is evicted first. */
const MAX_PENDING_QUESTIONS_PER_WORKER = 20;
/** Workers retained per workflow, same eviction policy as MAX_WORKFLOWS: oldest finished first, never a live one. */
const MAX_WORKERS_PER_WORKFLOW = 200;

// ---------------------------------------------------------------------------------------------
// Public event/data shapes. Kept structural on purpose: the extension's richer event objects
// (with fields this module doesn't care about) assign to these without any adaptation layer.
// ---------------------------------------------------------------------------------------------

export type WorkerStatus = "queued" | "running" | "completed" | "failed" | "cancelled";
export type WorkflowStatus = "running" | "completed" | "failed" | "cancelled";
export type WorkflowOutcome = "completed" | "failed" | "cancelled";

/** Mirrors the shape of a real usage/cost object closely enough that one assigns here structurally. */
export interface UsageLike {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cacheWrite1h?: number;
	reasoning?: number;
	totalTokens: number;
	cost: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
}

export interface WorkflowStartedEvent {
	workflowId: string;
	policy: string;
	/** Full task text. Never retained verbatim — reduced to a short description via describeTask(). */
	task?: string;
	/** Never retained, under any circumstance, in any form. */
	systemPrompt?: string;
}

export interface WorkflowFinishedEvent {
	workflowId: string;
	outcome: WorkflowOutcome;
}

export interface WorkerStateEvent {
	workflowId: string;
	workerId: string;
	status: WorkerStatus;
	/** Explicit attempt number for retried workers. Inferred from history when omitted. */
	attempt?: number;
	/** Short human-readable reason, typically set alongside a failed/cancelled status. */
	detail?: string;
}

export interface WorkerOutputEvent {
	workflowId: string;
	workerId: string;
	text: string;
	/**
	 * "thinking" output is assistant reasoning content and is discarded in full on ingest — not
	 * previewed, not logged, not summarized. Omitted or "output" is ordinary worker output.
	 */
	kind?: "output" | "thinking";
}

export interface WorkerQuestionEvent {
	workflowId: string;
	workerId: string;
	questionId: string;
	text: string;
}

export interface WorkerQuestionResolvedEvent {
	workflowId: string;
	workerId: string;
	questionId: string;
}

export interface UsageUpdateEvent {
	workflowId: string;
	/** Omitted for a workflow-level usage update not attributable to one worker. */
	workerId?: string;
	usage: UsageLike;
}

/** Result of admitting a new workflow: whether the cap forced an eviction, or couldn't be honored at all. */
export interface WorkflowAdmission {
	/** True when an existing finished workflow was dropped to make room for this one. */
	evicted: boolean;
	evictedWorkflowId?: string;
	/**
	 * True when every tracked workflow was still running, so the MAX_WORKFLOWS cap could not be
	 * honored without evicting a live workflow — which this module never does. The new workflow
	 * was kept anyway; nothing was dropped.
	 */
	overCapacity: boolean;
}

export interface WorkerAttempt {
	readonly attempt: number;
	readonly status: WorkerStatus;
	readonly startedAtMs: number;
	readonly endedAtMs?: number;
	readonly detail?: string;
}

export interface PendingQuestion {
	readonly questionId: string;
	readonly text: string;
	readonly askedAtMs: number;
}

export interface WorkerDetail {
	readonly workerId: string;
	readonly status: WorkerStatus;
	readonly attempts: readonly WorkerAttempt[];
	/** Most recent output lines, oldest first, each already byte-capped. At most MAX_OUTPUT_PREVIEW_LINES entries. */
	readonly lastOutputPreview: readonly string[];
	readonly pendingQuestions: readonly PendingQuestion[];
	readonly usage: UsageLike;
}

/** One entry in a workflow's bounded raw event log — a compact, already-redacted record of an ingested event. */
export interface DashboardEventRecord {
	readonly seq: number;
	readonly atMs: number;
	readonly kind:
		| "workflow-started"
		| "workflow-finished"
		| "worker-state"
		| "worker-output"
		| "worker-question"
		| "worker-question-resolved"
		| "usage-update";
	readonly workerId?: string;
	readonly summary: string;
}

export interface WorkflowDetail {
	readonly workflowId: string;
	readonly taskDescription: string;
	readonly workers: readonly WorkerDetail[];
	readonly recentEvents: readonly DashboardEventRecord[];
}

export interface WorkflowSummary {
	readonly workflowId: string;
	readonly policy: string;
	readonly status: WorkflowStatus;
	readonly elapsedMs: number;
	readonly workerCounts: Readonly<Record<WorkerStatus, number>>;
	readonly usage: UsageLike;
}

export interface DashboardSnapshot {
	readonly workflows: readonly WorkflowSummary[];
	readonly details: Readonly<Record<string, WorkflowDetail>>;
}

// ---------------------------------------------------------------------------------------------
// Internal (mutable) state. Never exposed directly — snapshot() always copies out.
// ---------------------------------------------------------------------------------------------

interface AttemptState {
	attempt: number;
	status: WorkerStatus;
	startedAtMs: number;
	endedAtMs?: number;
	detail?: string;
}

interface QuestionState {
	questionId: string;
	text: string;
	askedAtMs: number;
}

interface WorkerState {
	workerId: string;
	status: WorkerStatus;
	attempts: AttemptState[];
	currentAttempt: number;
	outputLines: string[];
	pendingQuestions: Map<string, QuestionState>;
	usage: UsageLike;
}

interface WorkflowState {
	workflowId: string;
	policy: string;
	taskDescription: string;
	status: WorkflowStatus;
	startedAtMs: number;
	finishedAtMs?: number;
	/** Usage reported at the workflow level (no workerId) — kept separate so it isn't double-counted with worker usage. */
	workflowOnlyUsage: UsageLike;
	workers: Map<string, WorkerState>;
	events: DashboardEventRecord[];
	eventSeq: number;
}

// ---------------------------------------------------------------------------------------------
// Small pure helpers.
// ---------------------------------------------------------------------------------------------

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * The single choke point where a full task body is reduced to what this projection is allowed
 * to retain: a short, whitespace-collapsed, one-line description. Nothing else in this module
 * ever stores task text — everything that ends up as `taskDescription` passes through here.
 */
function describeTask(raw: string | undefined): string {
	if (!raw) return "";
	const collapsed = raw.replace(/\s+/g, " ").trim();
	const codepoints = Array.from(collapsed);
	if (codepoints.length <= MAX_TASK_DESCRIPTION_CODEPOINTS) return collapsed;
	return codepoints.slice(0, MAX_TASK_DESCRIPTION_CODEPOINTS).join("") + "…";
}

/**
 * Truncates `text` to at most `maxBytes` UTF-8 bytes, backing up over any trailing continuation
 * bytes so a multi-byte code point is never split — the result is always valid UTF-8, never a
 * string containing a mangled/replacement character introduced by a mid-sequence cut.
 */
function truncateUtf8Bytes(text: string, maxBytes: number): string {
	const bytes = textEncoder.encode(text);
	if (bytes.length <= maxBytes) return text;
	let end = maxBytes;
	while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
	return textDecoder.decode(bytes.subarray(0, end));
}

function collapseAndCap(text: string): string {
	return truncateUtf8Bytes(text.replace(/\s+/g, " ").trim(), MAX_LINE_BYTES);
}

function emptyUsage(): UsageLike {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function cloneUsage(usage: UsageLike): UsageLike {
	return {
		input: usage.input,
		output: usage.output,
		cacheRead: usage.cacheRead,
		cacheWrite: usage.cacheWrite,
		cacheWrite1h: usage.cacheWrite1h,
		reasoning: usage.reasoning,
		totalTokens: usage.totalTokens,
		cost: {
			input: usage.cost.input,
			output: usage.cost.output,
			cacheRead: usage.cost.cacheRead,
			cacheWrite: usage.cost.cacheWrite,
			total: usage.cost.total,
		},
	};
}

function addUsage(a: UsageLike, b: UsageLike): UsageLike {
	return {
		input: a.input + b.input,
		output: a.output + b.output,
		cacheRead: a.cacheRead + b.cacheRead,
		cacheWrite: a.cacheWrite + b.cacheWrite,
		cacheWrite1h: (a.cacheWrite1h ?? 0) + (b.cacheWrite1h ?? 0),
		reasoning: (a.reasoning ?? 0) + (b.reasoning ?? 0),
		totalTokens: a.totalTokens + b.totalTokens,
		cost: {
			input: a.cost.input + b.cost.input,
			output: a.cost.output + b.cost.output,
			cacheRead: a.cost.cacheRead + b.cost.cacheRead,
			cacheWrite: a.cost.cacheWrite + b.cost.cacheWrite,
			total: a.cost.total + b.cost.total,
		},
	};
}

function sumWorkflowUsage(wf: WorkflowState): UsageLike {
	let total = cloneUsage(wf.workflowOnlyUsage);
	for (const worker of wf.workers.values()) total = addUsage(total, worker.usage);
	return total;
}

/** Pushes onto a bounded array, evicting the oldest (front) entry once `max` is exceeded. */
function pushCapped<T>(arr: T[], item: T, max: number): void {
	arr.push(item);
	if (arr.length > max) arr.shift();
}

/** Deletes oldest-inserted entries from `map` in place until its size is at most `max`. */
function capMap<K, V>(map: Map<K, V>, max: number): void {
	while (map.size > max) {
		const oldestKey = map.keys().next().value;
		if (oldestKey === undefined) break;
		map.delete(oldestKey);
	}
}

/**
 * Makes room for one new entry in `map` when it is already at `max`: evicts the oldest
 * (first-inserted) entry for which `isProtected` is false. Never evicts a protected (i.e. still
 * live) entry. If every entry is protected, nothing is evicted and the caller is told so via
 * `overCapacity` — the map is expected to grow past `max` by exactly one in that case.
 */
function makeRoomForOne<K, V>(
	map: Map<K, V>,
	max: number,
	isProtected: (value: V) => boolean,
): { evictedKey?: K; overCapacity: boolean } {
	if (map.size < max) return { overCapacity: false };
	for (const [key, value] of map) {
		if (!isProtected(value)) {
			map.delete(key);
			return { evictedKey: key, overCapacity: false };
		}
	}
	return { overCapacity: true };
}

function isTerminalWorkerStatus(status: WorkerStatus): boolean {
	return status === "completed" || status === "failed" || status === "cancelled";
}

/** Recursively freezes a plain data structure (objects/arrays only — no cycles, no class instances) in place. */
function deepFreeze<T>(value: T): T {
	if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const key of Object.keys(value as object)) {
			deepFreeze((value as Record<string, unknown>)[key]);
		}
	}
	return value;
}

// ---------------------------------------------------------------------------------------------
// The projection itself.
// ---------------------------------------------------------------------------------------------

export class DashboardProjection {
	private readonly workflows = new Map<string, WorkflowState>();
	private dirty = false;
	private readonly now: () => number;

	constructor(now: () => number = Date.now) {
		this.now = now;
	}

	/** Records a workflow starting. See WorkflowAdmission for how the MAX_WORKFLOWS cap is enforced. */
	workflowStarted(event: WorkflowStartedEvent): WorkflowAdmission {
		const at = this.now();
		const existing = this.workflows.get(event.workflowId);
		if (existing) {
			// A restart of a workflow id we already track: refresh it in place rather than treating
			// it as a new admission, so it does not compete with itself for a capacity slot.
			existing.policy = event.policy;
			existing.taskDescription = describeTask(event.task);
			existing.status = "running";
			existing.finishedAtMs = undefined;
			this.pushEvent(existing, "workflow-started", `restarted: ${event.policy}`, undefined, at);
			this.dirty = true;
			return { evicted: false, overCapacity: false };
		}

		const room = makeRoomForOne(this.workflows, MAX_WORKFLOWS, (w) => w.status === "running");
		const state: WorkflowState = {
			workflowId: event.workflowId,
			policy: event.policy,
			taskDescription: describeTask(event.task),
			status: "running",
			startedAtMs: at,
			finishedAtMs: undefined,
			workflowOnlyUsage: emptyUsage(),
			workers: new Map(),
			events: [],
			eventSeq: 0,
		};
		this.workflows.set(event.workflowId, state);
		this.pushEvent(state, "workflow-started", `started: ${event.policy}`, undefined, at);
		this.dirty = true;
		return {
			evicted: room.evictedKey !== undefined,
			evictedWorkflowId: room.evictedKey,
			overCapacity: room.overCapacity,
		};
	}

	workflowFinished(event: WorkflowFinishedEvent): void {
		const wf = this.workflows.get(event.workflowId);
		if (!wf) return;
		const at = this.now();
		wf.status = event.outcome;
		wf.finishedAtMs = at;
		this.pushEvent(wf, "workflow-finished", event.outcome, undefined, at);
		this.dirty = true;
	}

	workerStateChanged(event: WorkerStateEvent): void {
		const wf = this.workflows.get(event.workflowId);
		if (!wf) return;
		const at = this.now();
		const worker = this.getOrCreateWorker(wf, event.workerId);

		let attemptNumber = event.attempt;
		if (attemptNumber === undefined) {
			const last = worker.attempts[worker.attempts.length - 1];
			attemptNumber = !last || isTerminalWorkerStatus(last.status) ? (last?.attempt ?? 0) + 1 : last.attempt;
		}

		const existingAttempt = worker.attempts.find((a) => a.attempt === attemptNumber);
		if (existingAttempt) {
			existingAttempt.status = event.status;
			existingAttempt.detail = event.detail;
			if (isTerminalWorkerStatus(event.status)) existingAttempt.endedAtMs = at;
		} else {
			pushCapped(
				worker.attempts,
				{
					attempt: attemptNumber,
					status: event.status,
					startedAtMs: at,
					endedAtMs: isTerminalWorkerStatus(event.status) ? at : undefined,
					detail: event.detail,
				},
				MAX_ATTEMPTS_PER_WORKER,
			);
		}

		worker.status = event.status;
		worker.currentAttempt = attemptNumber;
		this.pushEvent(wf, "worker-state", `${event.workerId} -> ${event.status}`, event.workerId, at);
		this.dirty = true;
	}

	/** Records a chunk of worker output. `kind: "thinking"` is discarded in full — see WorkerOutputEvent. */
	workerOutput(event: WorkerOutputEvent): void {
		if (event.kind === "thinking") return;
		const wf = this.workflows.get(event.workflowId);
		if (!wf) return;
		const at = this.now();
		const worker = this.getOrCreateWorker(wf, event.workerId);

		for (const rawLine of event.text.split(/\r?\n/)) {
			pushCapped(worker.outputLines, truncateUtf8Bytes(rawLine, MAX_LINE_BYTES), MAX_OUTPUT_PREVIEW_LINES);
		}

		this.pushEvent(wf, "worker-output", collapseAndCap(event.text), event.workerId, at);
		this.dirty = true;
	}

	workerQuestionAsked(event: WorkerQuestionEvent): void {
		const wf = this.workflows.get(event.workflowId);
		if (!wf) return;
		const at = this.now();
		const worker = this.getOrCreateWorker(wf, event.workerId);
		const text = collapseAndCap(event.text);

		// Re-inserting (rather than updating in place) moves a re-asked question to the
		// most-recently-asked position, so capMap's oldest-first eviction is by recency of ask.
		worker.pendingQuestions.delete(event.questionId);
		worker.pendingQuestions.set(event.questionId, { questionId: event.questionId, text, askedAtMs: at });
		capMap(worker.pendingQuestions, MAX_PENDING_QUESTIONS_PER_WORKER);

		this.pushEvent(wf, "worker-question", text, event.workerId, at);
		this.dirty = true;
	}

	workerQuestionResolved(event: WorkerQuestionResolvedEvent): void {
		const wf = this.workflows.get(event.workflowId);
		if (!wf) return;
		const worker = wf.workers.get(event.workerId);
		if (!worker) return;
		worker.pendingQuestions.delete(event.questionId);
		const at = this.now();
		this.pushEvent(wf, "worker-question-resolved", event.questionId, event.workerId, at);
		this.dirty = true;
	}

	usageUpdated(event: UsageUpdateEvent): void {
		const wf = this.workflows.get(event.workflowId);
		if (!wf) return;
		const at = this.now();
		const usage = cloneUsage(event.usage);
		if (event.workerId) {
			const worker = this.getOrCreateWorker(wf, event.workerId);
			worker.usage = usage;
		} else {
			wf.workflowOnlyUsage = usage;
		}
		this.pushEvent(wf, "usage-update", `${usage.totalTokens} tokens`, event.workerId, at);
		this.dirty = true;
	}

	/** Returns whether anything changed since the last call, clearing the flag as it does. */
	consumeDirty(): boolean {
		const was = this.dirty;
		this.dirty = false;
		return was;
	}

	/**
	 * A plain, bounded, frozen view of everything ingested so far. Every array/object here is a
	 * fresh copy built from internal state, so mutating a returned snapshot — or holding onto one
	 * across further ingest calls — can never affect this projection or any snapshot taken later.
	 */
	snapshot(): DashboardSnapshot {
		const at = this.now();
		const workflows: WorkflowSummary[] = [];
		const details: Record<string, WorkflowDetail> = {};

		for (const [id, wf] of this.workflows) {
			const workerCounts: Record<WorkerStatus, number> = {
				queued: 0,
				running: 0,
				completed: 0,
				failed: 0,
				cancelled: 0,
			};
			for (const worker of wf.workers.values()) workerCounts[worker.status] += 1;

			workflows.push({
				workflowId: id,
				policy: wf.policy,
				status: wf.status,
				elapsedMs: (wf.finishedAtMs ?? at) - wf.startedAtMs,
				workerCounts,
				usage: sumWorkflowUsage(wf),
			});

			details[id] = {
				workflowId: id,
				taskDescription: wf.taskDescription,
				workers: [...wf.workers.values()].map((w) => ({
					workerId: w.workerId,
					status: w.status,
					attempts: w.attempts.map((a) => ({ ...a })),
					lastOutputPreview: [...w.outputLines],
					pendingQuestions: [...w.pendingQuestions.values()].map((q) => ({ ...q })),
					usage: cloneUsage(w.usage),
				})),
				recentEvents: wf.events.map((e) => ({ ...e })),
			};
		}

		return deepFreeze({ workflows, details });
	}

	private getOrCreateWorker(wf: WorkflowState, workerId: string): WorkerState {
		const existing = wf.workers.get(workerId);
		if (existing) return existing;

		makeRoomForOne(wf.workers, MAX_WORKERS_PER_WORKFLOW, (w) => w.status === "queued" || w.status === "running");
		const worker: WorkerState = {
			workerId,
			status: "queued",
			attempts: [],
			currentAttempt: 0,
			outputLines: [],
			pendingQuestions: new Map(),
			usage: emptyUsage(),
		};
		wf.workers.set(workerId, worker);
		return worker;
	}

	private pushEvent(
		wf: WorkflowState,
		kind: DashboardEventRecord["kind"],
		summary: string,
		workerId: string | undefined,
		atMs: number,
	): void {
		wf.eventSeq += 1;
		pushCapped(wf.events, { seq: wf.eventSeq, atMs, kind, workerId, summary }, MAX_EVENTS_PER_WORKFLOW);
	}
}
