/**
 * Durable state schema for the subagent extension.
 *
 * Pi session entries are append-only, so durability is a bounded snapshot
 * rewritten under one custom entry type rather than an event log. Restore is
 * salvaging, not all-or-nothing: a malformed record is dropped and the rest of
 * the snapshot still loads, because losing one worker's summary must never
 * cost the user their whole job history.
 */

import type { Usage } from "@earendil-works/pi-ai";
import type { BackgroundUsageSnapshot } from "./background-usage.ts";
import type { BoundedResultSummary, CompletionPolicy } from "./completion-message.ts";
import type { SubagentJobMode, SubagentJobStatus, SubagentWorkerStatus } from "./jobs.ts";

export const STATE_ENTRY_TYPE = "subagents.state.v1";
export const STATE_VERSION = 1;

/** Retained finished workflows, matching the in-memory job manager's window. */
export const RETAINED_WORKFLOWS = 10;
/** Retained terminal packets, enough to dedupe replays after a reload. */
export const RETAINED_PACKETS = 10;

/**
 * "interrupted" exists only after a reload: a workflow that was running when
 * the process died is neither completed nor cancelled, and must never be shown
 * as still running.
 */
export type WorkflowStatus = SubagentJobStatus | "interrupted";
export type WorkerRecordStatus = SubagentWorkerStatus | "interrupted";

/**
 * Delivery is at-least-once with transcript-scan dedupe: a packet is marked
 * delivering before the send, so a crash mid-send is reconciled on restore by
 * looking for its id in the session transcript.
 */
export type PacketState = "pending" | "ready" | "delivering" | "delivered" | "consumed" | "abandoned";

export interface AttemptRecord {
	attempt: number;
	pid?: number;
	sessionId?: string;
	startedAt: number;
	endedAt?: number;
	exitCode?: number;
	failureKind?: string;
}

export interface WorkerRecord {
	index: number;
	agent: string;
	description: string;
	step?: number;
	status: WorkerRecordStatus;
	attempts: AttemptRecord[];
	/** Bounded excerpt; the full response is memory-only and does not survive a reload. */
	summary?: BoundedResultSummary;
}

export interface WorkflowRecord {
	id: string;
	mode: SubagentJobMode;
	policy: CompletionPolicy;
	/** Groups every resume workflow started by one parent turn under a single barrier. */
	parentTurnKey?: string;
	description: string;
	status: WorkflowStatus;
	createdAt: number;
	finishedAt?: number;
	workers: WorkerRecord[];
	error?: string;
}

export interface CompletionPacket {
	/** Stable per-barrier id; also the transcript dedupe key. */
	id: string;
	workflowIds: string[];
	policy: CompletionPolicy;
	state: PacketState;
	createdAt: number;
	readyAt?: number;
	deliveredAt?: number;
	content: string;
	downgradedTo?: "nextTurn";
}

export interface ProcessLease {
	pid: number;
	workflowId: string;
	workerIndex: number;
	startedAt: number;
	/** Verified against the live command line before anything is killed. */
	sessionMarker: string;
}

export interface SubagentsState {
	version: typeof STATE_VERSION;
	seq: number;
	workflows: WorkflowRecord[];
	outbox: CompletionPacket[];
	leases: ProcessLease[];
	usage?: BackgroundUsageSnapshot;
}

export function emptyState(): SubagentsState {
	return { version: STATE_VERSION, seq: 0, workflows: [], outbox: [], leases: [] };
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function num(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function intIn(value: unknown, min: number): number | undefined {
	const parsed = num(value);
	return parsed !== undefined && Number.isInteger(parsed) && parsed >= min ? parsed : undefined;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
	return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : undefined;
}

const WORKFLOW_STATUSES: readonly WorkflowStatus[] = [
	"queued",
	"running",
	"cancelling",
	"completed",
	"failed",
	"cancelled",
	"interrupted",
];
const WORKER_STATUSES: readonly WorkerRecordStatus[] = [
	"queued",
	"running",
	"completed",
	"failed",
	"cancelled",
	"interrupted",
];
const MODES: readonly SubagentJobMode[] = ["single", "parallel", "chain"];
const POLICIES: readonly CompletionPolicy[] = ["notify", "nextTurn", "resume"];
const PACKET_STATES: readonly PacketState[] = [
	"pending",
	"ready",
	"delivering",
	"delivered",
	"consumed",
	"abandoned",
];

/** Usage is display-only here; a malformed value degrades to absent, never to NaN. */
function parseUsage(value: unknown): Usage | undefined {
	if (!isObject(value)) return undefined;
	const cost = isObject(value.cost) ? value.cost : undefined;
	if (!cost) return undefined;
	const metric = (raw: unknown) => num(raw) ?? 0;
	return {
		input: metric(value.input),
		output: metric(value.output),
		cacheRead: metric(value.cacheRead),
		cacheWrite: metric(value.cacheWrite),
		cacheWrite1h: metric(value.cacheWrite1h),
		reasoning: metric(value.reasoning),
		totalTokens: metric(value.totalTokens),
		cost: {
			input: metric(cost.input),
			output: metric(cost.output),
			cacheRead: metric(cost.cacheRead),
			cacheWrite: metric(cost.cacheWrite),
			total: metric(cost.total),
		},
	};
}

function parseSummary(value: unknown): BoundedResultSummary | undefined {
	if (!isObject(value)) return undefined;
	const agent = str(value.agent);
	const text = typeof value.text === "string" ? value.text : undefined;
	const usage = parseUsage(value.usage);
	if (agent === undefined || text === undefined || !usage) return undefined;
	return {
		agent,
		step: intIn(value.step, 1),
		text,
		byteTotal: intIn(value.byteTotal, 0) ?? Buffer.byteLength(text, "utf8"),
		truncated: value.truncated === true,
		failureReason: str(value.failureReason),
		usage,
		turns: intIn(value.turns, 0) ?? 0,
		model: str(value.model),
		effort: str(value.effort),
	};
}

function parseAttempt(value: unknown): AttemptRecord | undefined {
	if (!isObject(value)) return undefined;
	const attempt = intIn(value.attempt, 1);
	const startedAt = intIn(value.startedAt, 0);
	if (attempt === undefined || startedAt === undefined) return undefined;
	return {
		attempt,
		pid: intIn(value.pid, 1),
		sessionId: str(value.sessionId),
		startedAt,
		endedAt: intIn(value.endedAt, 0),
		exitCode: num(value.exitCode),
		failureKind: str(value.failureKind),
	};
}

function parseWorker(value: unknown, fallbackIndex: number): WorkerRecord | undefined {
	if (!isObject(value)) return undefined;
	const agent = str(value.agent);
	const status = oneOf(value.status, WORKER_STATUSES);
	if (agent === undefined || status === undefined) return undefined;
	return {
		index: intIn(value.index, 0) ?? fallbackIndex,
		agent,
		description: str(value.description) ?? agent,
		step: intIn(value.step, 1),
		status,
		attempts: Array.isArray(value.attempts)
			? value.attempts.map(parseAttempt).filter((attempt): attempt is AttemptRecord => attempt !== undefined)
			: [],
		summary: parseSummary(value.summary),
	};
}

function parseWorkflow(value: unknown): WorkflowRecord | undefined {
	if (!isObject(value)) return undefined;
	const id = str(value.id);
	const mode = oneOf(value.mode, MODES);
	const status = oneOf(value.status, WORKFLOW_STATUSES);
	const createdAt = intIn(value.createdAt, 0);
	if (id === undefined || mode === undefined || status === undefined || createdAt === undefined) return undefined;
	return {
		id,
		mode,
		policy: oneOf(value.policy, POLICIES) ?? "notify",
		parentTurnKey: str(value.parentTurnKey),
		description: str(value.description) ?? id,
		status,
		createdAt,
		finishedAt: intIn(value.finishedAt, 0),
		workers: Array.isArray(value.workers)
			? value.workers
					.map((worker, index) => parseWorker(worker, index))
					.filter((worker): worker is WorkerRecord => worker !== undefined)
			: [],
		error: str(value.error),
	};
}

function parsePacket(value: unknown): CompletionPacket | undefined {
	if (!isObject(value)) return undefined;
	const id = str(value.id);
	const state = oneOf(value.state, PACKET_STATES);
	const createdAt = intIn(value.createdAt, 0);
	if (id === undefined || state === undefined || createdAt === undefined) return undefined;
	const workflowIds = Array.isArray(value.workflowIds)
		? value.workflowIds.filter((entry): entry is string => typeof entry === "string")
		: [];
	return {
		id,
		workflowIds,
		policy: oneOf(value.policy, POLICIES) ?? "notify",
		state,
		createdAt,
		readyAt: intIn(value.readyAt, 0),
		deliveredAt: intIn(value.deliveredAt, 0),
		content: typeof value.content === "string" ? value.content : "",
		downgradedTo: value.downgradedTo === "nextTurn" ? "nextTurn" : undefined,
	};
}

function parseLease(value: unknown): ProcessLease | undefined {
	if (!isObject(value)) return undefined;
	const pid = intIn(value.pid, 1);
	const workflowId = str(value.workflowId);
	const sessionMarker = str(value.sessionMarker);
	const startedAt = intIn(value.startedAt, 0);
	if (pid === undefined || workflowId === undefined || sessionMarker === undefined || startedAt === undefined) {
		return undefined;
	}
	return { pid, workflowId, workerIndex: intIn(value.workerIndex, 0) ?? 0, startedAt, sessionMarker };
}

/**
 * Parse one persisted snapshot. Returns undefined only when the value is not a
 * snapshot of this version at all; anything salvageable inside it is kept.
 */
export function parseState(value: unknown): SubagentsState | undefined {
	if (!isObject(value) || value.version !== STATE_VERSION) return undefined;
	const seq = intIn(value.seq, 0);
	if (seq === undefined) return undefined;
	return {
		version: STATE_VERSION,
		seq,
		workflows: Array.isArray(value.workflows)
			? value.workflows.map(parseWorkflow).filter((entry): entry is WorkflowRecord => entry !== undefined)
			: [],
		outbox: Array.isArray(value.outbox)
			? value.outbox.map(parsePacket).filter((entry): entry is CompletionPacket => entry !== undefined)
			: [],
		leases: Array.isArray(value.leases)
			? value.leases.map(parseLease).filter((entry): entry is ProcessLease => entry !== undefined)
			: [],
		// Cloned, not aliased: the ledger validates this itself on restore, but a
		// parsed snapshot must never share structure with the caller's entry data.
		usage: isObject(value.usage) ? (structuredClone(value.usage) as unknown as BackgroundUsageSnapshot) : undefined,
	};
}

/** Keep a snapshot bounded: active work in full, finished work windowed. */
export function pruneState(state: SubagentsState): SubagentsState {
	const active = state.workflows.filter((workflow) => !isTerminalWorkflow(workflow.status));
	const finished = state.workflows
		.filter((workflow) => isTerminalWorkflow(workflow.status))
		.sort((a, b) => (b.finishedAt ?? b.createdAt) - (a.finishedAt ?? a.createdAt))
		.slice(0, RETAINED_WORKFLOWS);
	const live = state.outbox.filter((packet) => !isTerminalPacket(packet.state));
	const settled = state.outbox
		.filter((packet) => isTerminalPacket(packet.state))
		.sort((a, b) => (b.deliveredAt ?? b.createdAt) - (a.deliveredAt ?? a.createdAt))
		.slice(0, RETAINED_PACKETS);
	return { ...state, workflows: [...active, ...finished], outbox: [...live, ...settled] };
}

export function isTerminalWorkflow(status: WorkflowStatus): boolean {
	return status === "completed" || status === "failed" || status === "cancelled" || status === "interrupted";
}

export function isTerminalPacket(state: PacketState): boolean {
	return state === "delivered" || state === "consumed" || state === "abandoned";
}
