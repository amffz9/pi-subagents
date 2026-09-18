/**
 * Subagent Tool - delegate work to isolated Pi processes.
 *
 * Background execution is the default. Each invocation gets a session-scoped
 * job ID, remains visible in the TUI, and reports completion back to the main
 * agent. Set background: false for the synchronous fallback.
 */

import * as path from "node:path";
import * as os from "node:os";
import { rmSync } from "node:fs";
import { createHash } from "node:crypto";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import {
	CONFIG_DIR_NAME,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	getMarkdownTheme,
	keyHint,
} from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { canUseAgentScope } from "./access-policy.ts";
import { AgentRegistry, MessageQueue, type RunState } from "./agent-registry.ts";
import { type AgentConfig, type AgentScope, discoverAgents } from "./agents.ts";
import {
	BACKGROUND_USAGE_ENTRY_TYPE,
	BackgroundUsageLedger,
	type BackgroundUsageSnapshot,
} from "./background-usage.ts";
import {
	SubagentJobManager,
	type SubagentJob,
	type SubagentJobMode,
	type SubagentWorkerStatus,
} from "./jobs.ts";
import { selectDisplayEffort } from "./effort.ts";
import { resolveBackgroundPolicy } from "./execution-policy.ts";
import { DistributedPreviewComponent, HeightLimitedComponent } from "./rendering.ts";
import { formatResponsePageForRetrieval, getResponsePage, MAX_RESPONSE_PAGE_BYTES } from "./response-pages.ts";
import { getFinalOutput, tailOutputLines } from "./results.ts";
import { truncateModelOutput } from "./output.ts";
import { loadSettings } from "./settings.ts";
import { DurableStore, restoreState } from "./store.ts";
import { CompletionOutbox } from "./outbox.ts";
import { CompletionCoordinator, type FinishedWorkflow } from "./completion-coordinator.ts";
import { reapLeases } from "./process-lease.ts";
import { reapWorktreesFor, resolveRepoRoot } from "./workspace/worktree.ts";
import { DashboardProjection } from "./dashboard/projection.ts";
import { SupervisorChannel, type ChannelQuestion } from "./supervisor-channel.ts";
import { RpcWorkerTransport } from "./transports/rpc.ts";
import { createSubagentsOverlay, renderTextFallback, type SubagentsOverlayComponent } from "./dashboard/overlay.ts";
import { isTerminalWorkflow, type SubagentsState, type WorkerRecord } from "./state.ts";
import {
	buildResultSummaries,
	type BoundedResultSummary,
	type CompletionPolicy,
} from "./completion-message.ts";
import {
	SubagentParams,
	SubagentResponseParams,
	SubagentAnswerParams,
	SubagentSendParams,
	SubagentStopParams,
	SubagentWaitParams,
	type SubagentAnswerInput,
	type SubagentSendInput,
	type SubagentStopInput,
	type SubagentInput,
	type SubagentResponseInput,
	type SubagentWaitInput,
} from "./tool-params.ts";
import { buildWorkers, jobDescription, requestedMode, runWorkflow } from "./workflow-manager.ts";
import {
	aggregateResultUsage,
	COMPLETION_OUTPUT_CAP,
	formatTokens,
	formatUsageStats,
	formatWorkflowContent,
	getResultOutput,
	getWorkflowFailureReason,
	isFailedResult,
	MAX_PARALLEL_TASKS,
	oneLineDescription,
	type SingleResult,
	type SubagentDetails,
	type SubagentToolResult,
} from "./workflow-types.ts";

const COMPLETION_MESSAGE_TYPE = "subagent-completion";
const STATUS_ID = "subagents";
const EXPANDED_MAX_ROWS = 24;
const RETRIEVAL_FRAMING_RESERVE = 512;
const RETRIEVAL_RESPONSE_LINE_LIMIT = 1996;

interface SubagentResponseDetails {
	jobId: string;
	worker?: number;
	status?: SubagentWorkerStatus;
	byteStart?: number;
	byteEnd?: number;
	byteTotal?: number;
	hasMore?: boolean;
	isError?: boolean;
}

type SubagentResponseToolResult = AgentToolResult<SubagentResponseDetails>;

interface CompletionMessageDetails {
	/** Delivery dedupe key: reconciled against the transcript after a reload. */
	packetId: string;
	jobId: string;
	status: SubagentJob<SubagentToolResult, SingleResult>["status"];
	mode: SubagentJobMode;
	description: string;
	startedAt: number;
	finishedAt?: number;
	/**
	 * Bounded per-worker excerpts. Message details persist verbatim into the
	 * session file, so full child transcripts are deliberately absent here and
	 * stay in memory behind subagent_result.
	 */
	summaries: BoundedResultSummary[];
	error?: string;
}

/** The subset of a Pi session entry this extension reads back. */
interface SessionEntryLike {
	type?: string;
	customType?: string;
	data?: unknown;
	message?: unknown;
}

interface PendingQuestionDetail {
	questionId: string;
	jobId: string;
	/** One-based, matching how workers are addressed everywhere else in the tool surface. */
	worker: number;
	text: string;
}

interface SubagentWaitDetails {
	jobIds: string[];
	missing: string[];
	aborted: boolean;
	/** Workers blocked asking their supervisor; answer them with subagent_answer. */
	pendingQuestions?: PendingQuestionDetail[];
}

type SubagentWaitToolResult = AgentToolResult<SubagentWaitDetails>;

function resultState(result: SingleResult): "running" | "completed" | "failed" {
	if (result.exitCode === -1) return "running";
	return isFailedResult(result) ? "failed" : "completed";
}

function formatResultSummary(result: SingleResult, theme: any): string {
	const state = resultState(result);
	const icon =
		state === "running" ? theme.fg("warning", "⏳") : state === "failed" ? theme.fg("error", "✗") : theme.fg("success", "✓");
	const model = result.model ?? result.requestedModel ?? "default model";
	const effort = selectDisplayEffort({
		modelEffort: result.modelEffort,
		effectiveEffort: result.effort,
		configuredEffort: result.requestedEffort,
	});
	const label = result.step ? `Step ${result.step}: ${result.agent}` : result.agent;
	let summary = `${icon} ${theme.fg("accent", label)} ${theme.fg("dim", formatUsageStats(result.usage, result.turns, model, effort))}`;
	if (result.failure) summary += `\n${theme.fg("error", oneLineDescription(undefined, result.failure.message))}`;
	return summary;
}

/** Render one bounded completion summary; the full trace lives behind subagent_result. */
function formatSummaryLine(summary: BoundedResultSummary, theme: any): string {
	const icon = summary.failureReason ? theme.fg("error", "✗") : theme.fg("success", "✓");
	const label = summary.step ? `Step ${summary.step}: ${summary.agent}` : summary.agent;
	let line = `${icon} ${theme.fg("accent", label)} ${theme.fg("dim", formatUsageStats(summary.usage, summary.turns, summary.model, summary.effort))}`;
	if (summary.failureReason) line += `\n${theme.fg("error", oneLineDescription(undefined, summary.failureReason))}`;
	return line;
}

function renderCollapsedResult(details: SubagentDetails, theme: any): Text {
	if (details.results.length === 0) {
		return new Text(theme.fg(details.workflowStatus === "failed" ? "error" : "muted", details.failureReason ?? "No subagent results."), 0, 0);
	}
	const lines = details.results.map((result) => formatResultSummary(result, theme));
	if (details.results.length > 1) {
		const turns = details.results.reduce((sum, result) => sum + result.turns, 0);
		lines.push(theme.fg("dim", `Total: ${formatUsageStats(aggregateResultUsage(details.results), turns)}`));
	}
	lines.push(theme.fg("muted", keyHint("app.tools.expand", "to expand")));
	return new Text(lines.join("\n"), 0, 0);
}

function renderExpandedResult(details: SubagentDetails, theme: any): DistributedPreviewComponent {
	const succeeded = details.results.filter((result) => resultState(result) === "completed").length;
	const running = details.results.filter((result) => resultState(result) === "running").length;
	const icon = running
		? theme.fg("warning", "⏳")
		: succeeded === details.results.length
			? theme.fg("success", "✓")
			: theme.fg("error", "✗");
	const header = new Text(
		`${icon} ${theme.fg("toolTitle", theme.bold(`subagent ${details.mode}`))} ${theme.fg("accent", running ? `${running} running` : `${succeeded}/${details.results.length} succeeded`)}`,
		0,
		0,
	);
	const entries = details.results.map((result) => {
		const output = getFinalOutput(result.messages).trim();
		return {
			summary: new Text(formatResultSummary(result, theme), 0, 0),
			response: output ? new Markdown(output, 0, 0, getMarkdownTheme()) : undefined,
		};
	});
	return new DistributedPreviewComponent(header, entries, EXPANDED_MAX_ROWS);
}

export default function subagentExtension(pi: ExtensionAPI): void {
	let latestContext: ExtensionContext | undefined;
	let shuttingDown = false;
	// The registry is intentionally session-private and is supplementary to the
	// existing in-memory job manager (which remains authoritative for execution).
	let registry: AgentRegistry | undefined;
	let messageQueue: MessageQueue | undefined;
	let registryPath: string | undefined;
	const backgroundUsage = new BackgroundUsageLedger();

	const store = new DurableStore({
		appendEntry: (customType, data) => pi.appendEntry(customType, data),
	});
	const outbox = new CompletionOutbox(store);

	/** Completion policy and owning turn for each background job. */
	const workflowMeta = new Map<string, { policy: CompletionPolicy; parentTurnKey: string }>();
	// Bounded, redacted read model for /subagents. It is fed from the same
	// lifecycle callbacks the durable store uses, so the overlay can never show
	// something the extension did not actually record.
	const projection = new DashboardProjection();
	let overlay: SubagentsOverlayComponent | undefined;
	/**
	 * Feed the dashboard read model. Called for every job, background or not:
	 * the durable store only tracks background work, but /subagents has always
	 * listed synchronous jobs too.
	 */
	const noteWorkflowStarted = (job: SubagentJob<SubagentToolResult, SingleResult>, policy: string) => {
		// The description is already a bounded one-liner and the projection
		// reduces it again; the full task body is deliberately never passed in.
		projection.workflowStarted({ workflowId: job.id, policy, task: job.description });
		job.workers.forEach((worker, index) => {
			projection.workerStateChanged({
				workflowId: job.id,
				workerId: `${index + 1}:${worker.agent}`,
				status: worker.status,
			});
		});
		syncOverlay();
	};
	const noteWorkflowFinished = (job: SubagentJob<SubagentToolResult, SingleResult> | undefined) => {
		if (!job) return;
		registry?.finishWorkflow(job.id, job.status === "completed" ? "completed" : job.status === "cancelled" ? "cancelled" : "failed", job.error);
		closeChannels(job.id);
		// A keepAlive job's children outlive its workflow on purpose, so they are
		// only reaped by subagent_stop or session shutdown — not here.
		projection.workflowFinished({
			workflowId: job.id,
			outcome: job.status === "completed" ? "completed" : job.status === "cancelled" ? "cancelled" : "failed",
		});
		syncOverlay();
	};

	/**
	 * Ask/answer channels for live workers, keyed by job and worker index.
	 *
	 * The extension owns these rather than the transport: a question outlives the
	 * streaming callback that noticed it, and the main agent answers it in a later
	 * turn rather than from the child's output loop. Polled on a timer because filesystem
	 * watch semantics differ by platform and a missed question would leave a
	 * worker blocked until cancellation.
	 */
	const channels = new Map<string, { channel: SupervisorChannel; jobId: string; workerIndex: number }>();
	const pendingQuestions = new Map<string, { jobId: string; workerIndex: number; question: ChannelQuestion }>();
	let channelPoll: ReturnType<typeof setInterval> | undefined;
	// One hidden follow-up is enough to wake an idle supervisor for every
	// question observed in this poll turn. It is intentionally not a user
	// message: the agent, not the user, mediates worker questions.
	let questionFollowUpScheduled = false;
	/** Questions already handed to the main agent; pendingQuestions remains the answer source of truth. */
	const announcedQuestions = new Set<string>();

	const scheduleQuestionFollowUp = () => {
		const unannounced = [...pendingQuestions.entries()].filter(([id]) => !announcedQuestions.has(id));
		if (questionFollowUpScheduled || shuttingDown || unannounced.length === 0) return;
		questionFollowUpScheduled = true;
		queueMicrotask(() => {
			questionFollowUpScheduled = false;
			if (shuttingDown) return;
			const questions = [...pendingQuestions.entries()].filter(([id]) => !announcedQuestions.has(id));
			if (questions.length === 0) return;
			const content = questions
				.map(([id, entry]) => `- ${id} (job ${entry.jobId}, worker ${entry.workerIndex + 1}): ${entry.question.text}`)
				.join("\n");
			try {
				pi.sendMessage({
					customType: "subagent-supervisor-question",
					content: `A delegated worker needs your decision. Call subagent_answer once for each still-pending question below. Do not call subagent_wait, do not expose a direct worker-to-user channel, and do not continue the delegated task yourself. If a decision genuinely requires user input, ask the user yourself and relay their answer later. Otherwise answer now, then stop so the worker can continue.\n${content}`,
					display: false,
					details: { questionIds: questions.map(([id]) => id) },
				} as never, { deliverAs: "followUp", triggerTurn: true });
				for (const [id] of questions) announcedQuestions.add(id);
			} catch {
				// A later channel poll or agent_settled event retries unannounced questions.
			}
		});
	};

	const pollChannels = () => {
		let asked = false;
		for (const entry of channels.values()) {
			for (const question of entry.channel.collect()) {
				// Keep the legacy file channel for worker compatibility, while shadowing
				// every question in SQLite with the same stable id.
				messageQueue?.enqueue({ id: question.id, workflowId: entry.jobId, sourceKind: "agent_run", sourceId: `${entry.jobId}:${entry.workerIndex}:0`, destinationKind: "supervisor", destinationId: registry?.sessionId ?? "supervisor", kind: "question", replyTo: null, body: question.text });
				pendingQuestions.set(question.id, { jobId: entry.jobId, workerIndex: entry.workerIndex, question });
				projection.workerQuestionAsked({
					workflowId: entry.jobId,
					workerId: `${entry.workerIndex + 1}:worker`,
					questionId: question.id,
					text: question.text,
				});
				asked = true;
				latestContext?.ui.notify(
					`Subagent ${entry.jobId} worker ${entry.workerIndex + 1} needs a supervisor decision. Pi has queued it for the agent.`,
					"warning",
				);
				// Wake any wait covering this job, so a supervising agent learns about
				// the question now rather than when its wait times out. That wait's
				// result carries the question, so it is already announced and must not
				// also trigger the hidden follow-up below.
				if (notifyQuestionWaiters(entry.jobId)) announcedQuestions.add(question.id);
			}
		}
		// Retry unannounced questions after a transient send failure as well as
		// scheduling newly observed ones.
		if (asked || pendingQuestions.size > 0) scheduleQuestionFollowUp();
		syncOverlay();
		if (channels.size === 0 && channelPoll) {
			clearInterval(channelPoll);
			channelPoll = undefined;
		}
	};

	const openChannel = (jobId: string, workerIndex: number): string | undefined => {
		try {
			const channel = SupervisorChannel.create();
			channels.set(`${jobId}:${workerIndex}`, { channel, jobId, workerIndex });
			if (!channelPoll) {
				channelPoll = setInterval(pollChannels, 500);
				// Never hold the process open just to look for questions.
				channelPoll.unref?.();
			}
			return channel.dir;
		} catch {
			// A worker that cannot get a channel simply runs without one.
			return undefined;
		}
	};

	const closeChannels = (jobId: string) => {
		for (const [key, entry] of [...channels]) {
			if (entry.jobId !== jobId) continue;
			entry.channel.close();
			channels.delete(key);
		}
		for (const [id, entry] of [...pendingQuestions]) {
			if (entry.jobId !== jobId) continue;
			pendingQuestions.delete(id);
			announcedQuestions.delete(id);
		}
	};

	/**
	 * Waits that should end as soon as one of their jobs blocks on a question.
	 *
	 * Without this a supervising agent could only discover a question by timing
	 * out, and the worker would remain blocked in the meantime. The waiter
	 * only ends the *wait* — the worker keeps running, waiting for its answer.
	 */
	const questionWaiters = new Set<{ jobIds: Set<string>; wake: () => void }>();

	const waitForQuestion = (jobIds: readonly string[]): { promise: Promise<void>; cancel: () => void } => {
		const wanted = new Set(jobIds);
		let waiter: { jobIds: Set<string>; wake: () => void } | undefined;
		const promise = new Promise<void>((resolve) => {
			// A question that arrived before this wait started still counts: a model
			// that answers one and waits again must not block on the next one.
			for (const entry of pendingQuestions.values()) {
				if (wanted.has(entry.jobId)) {
					resolve();
					return;
				}
			}
			waiter = { jobIds: wanted, wake: resolve };
			questionWaiters.add(waiter);
		});
		return { promise, cancel: () => (waiter ? void questionWaiters.delete(waiter) : undefined) };
	};

	const notifyQuestionWaiters = (jobId: string): boolean => {
		let notified = false;
		for (const waiter of questionWaiters) {
			if (!waiter.jobIds.has(jobId)) continue;
			// Keep the waiter registered until the wait tool has returned. A channel
			// poll can collect several questions synchronously; each is included in
			// that wait result and therefore suppresses its own hidden follow-up.
			notified = true;
			waiter.wake();
		}
		return notified;
	};

	interface AnswerOutcome {
		answered: boolean;
		questionId?: string;
		message: string;
	}

	/**
	 * The one place an answer is resolved and delivered, shared by the
	 * model-facing tool and the human-facing command so the two cannot drift.
	 *
	 * Removing the question from the pending map before delivering makes the
	 * first answer win: a second caller racing the first finds nothing pending
	 * and is told so, rather than writing a second answer file nobody reads.
	 */
	const answerPendingQuestion = (input: { jobId?: string; questionId?: string; text: string }): AnswerOutcome => {
		const candidates = [...pendingQuestions.entries()].filter(
			([id, entry]) =>
				(input.jobId === undefined || entry.jobId === input.jobId) &&
				(input.questionId === undefined || id === input.questionId),
		);

		if (candidates.length === 0) {
			const scope = input.questionId
				? `question ${input.questionId}${input.jobId ? ` on job ${input.jobId}` : ""}`
				: input.jobId
					? `job ${input.jobId}`
					: "any job";
			const open = [...pendingQuestions.entries()]
				.map(([id, entry]) => `${id} (job ${entry.jobId}, worker ${entry.workerIndex + 1})`)
				.join(", ");
			return {
				answered: false,
				message: `Nothing is waiting on an answer for ${scope}; it may already have been answered, or the worker may have stopped.${open ? ` Still waiting: ${open}.` : ""}`,
			};
		}
		if (candidates.length > 1) {
			const listed = candidates
				.map(([id, entry]) => `  ${id} — worker ${entry.workerIndex + 1}: ${entry.question.text}`)
				.join("\n");
			return {
				answered: false,
				message: `Several workers are waiting; name one with questionId.\n${listed}`,
			};
		}

		const [questionId, pending] = candidates[0];
		// SQLite's conditional transition preserves first-answer-wins for tools
		// that inspect or eventually consume the queue across processes.
		// The filesystem channel is still the worker's compatibility transport and
		// is authoritative for delivery. Do not mark the registry question answered
		// until its atomic answer file has been written successfully.
		const entry = channels.get(`${pending.jobId}:${pending.workerIndex}`);
		if (!entry?.channel.answer(questionId, input.text)) {
			return {
				answered: false,
				questionId,
				message: `Could not deliver the answer to ${questionId}; the worker may have already stopped.`,
			};
		}
		const recorded = messageQueue?.reply(questionId, { workflowId: pending.jobId, sourceKind: "supervisor", sourceId: registry?.sessionId ?? "supervisor", destinationKind: "agent_run", destinationId: `${pending.jobId}:${pending.workerIndex}:0`, kind: "answer", body: input.text }) ?? true;
		if (!recorded) return { answered: false, questionId, message: `Answer was delivered to ${questionId}, but its registry record could not be updated.` };
		pendingQuestions.delete(questionId);
		announcedQuestions.delete(questionId);
		projection.workerQuestionResolved({
			workflowId: pending.jobId,
			workerId: `${pending.workerIndex + 1}:worker`,
			questionId,
		});
		syncOverlay();
		return {
			answered: true,
			questionId,
			message: `Answered ${questionId} (job ${pending.jobId}, worker ${pending.workerIndex + 1}). The worker has resumed. Do not wait for a resume job; its completion will be delivered automatically.`,
		};
	};

	/** Why a specific running worker has made no progress, when the reason is that it is blocked asking. */
	const workerQuestionNote = (jobId: string, worker: number): string => {
		const blocked = [...pendingQuestions.entries()].find(
			([, entry]) => entry.jobId === jobId && entry.workerIndex === worker - 1,
		);
		if (!blocked) return "";
		const [questionId, entry] = blocked;
		return ` It is waiting for supervisor mediation — question ${questionId}: ${entry.question.text}.`;
	};

	/** Pending questions for a set of jobs, rendered for a model that is waiting on them. */
	const describePendingQuestions = (jobIds: readonly string[]): string[] => {
		const wanted = new Set(jobIds);
		return [...pendingQuestions.entries()]
			.filter(([, entry]) => wanted.has(entry.jobId))
			.map(
				([id, entry]) =>
					`Job ${entry.jobId} worker ${entry.workerIndex + 1} is waiting for supervisor mediation.\nQuestion ${id}: ${entry.question.text}\nAnswer it with subagent_answer.`,
			);
	};

	/**
	 * Persistent-worker transports, one per keepAlive job.
	 *
	 * Scoped per job rather than shared, because "stop this job" has to mean
	 * "stop exactly these processes" — a transport shared across jobs could not
	 * offer that without letting one job's stop kill another's worker.
	 */
	const persistent = new Map<string, RpcWorkerTransport>();
	/** Replaying a job's original call is what lets subagent_send reach the same child. */
	const persistentCalls = new Map<string, { agent: string; cwd?: string; agentScope: AgentScope }>();

	const persistentTransport = (jobId: string): RpcWorkerTransport => {
		const existing = persistent.get(jobId);
		if (existing) return existing;
		const transport = new RpcWorkerTransport();
		persistent.set(jobId, transport);
		return transport;
	};

	const removePersistent = (jobId: string, transport: RpcWorkerTransport) => {
		// Do not make the job unroutable while a cooperative stop is still
		// awaiting its final turn and process cleanup.
		if (persistent.get(jobId) !== transport) return;
		persistent.delete(jobId);
		persistentCalls.delete(jobId);
	};

	const stopPersistent = async (jobId: string, hard = false): Promise<"missing" | "requested" | "stopped"> => {
		const transport = persistent.get(jobId);
		if (!transport) return "missing";
		if (hard) {
			await transport.stopAll();
			removePersistent(jobId, transport);
			return "stopped";
		}
		const stop = transport.cooperativeStopAll();
		// Active turns are intentionally still addressable until the child exits.
		// Cleanup also happens if the turn fails or its caller aborts.
		void stop.completion.then(() => {
			removePersistent(jobId, transport);
			if (!stop.requested) return;
			registry?.appendRunEvent(`${jobId}:0:0`, "stop_completed", "Persistent worker process terminated after cooperative stop.");
			messageQueue?.enqueue({ workflowId: jobId, sourceKind: "supervisor", sourceId: registry?.sessionId ?? "supervisor", destinationKind: "agent_run", destinationId: `${jobId}:0:0`, kind: "stop", replyTo: null, body: "Cooperative stop completed; persistent worker process terminated." });
		});
		if (stop.requested) return "requested";
		await stop.completion;
		removePersistent(jobId, transport);
		return "stopped";
	};

	/** Refresh an open overlay; a no-op when nothing is showing. */
	const syncOverlay = () => {
		try {
			overlay?.sync();
		} catch {
			// Dashboard rendering must never disturb job bookkeeping.
		}
	};

	const coordinator = new CompletionCoordinator({
		outbox,
		host: {
			sendMessage: (message, options) => pi.sendMessage(message as never, options),
			notify: (text, level) => latestContext?.ui.notify(text, level),
			isIdle: () => latestContext?.isIdle?.() ?? true,
		},
		messageType: COMPLETION_MESSAGE_TYPE,
		byteLimit: COMPLETION_OUTPUT_CAP,
		buildDetails: (packet, workflows) => {
			const first = workflows[0];
			return {
				packetId: packet.id,
				jobId: first?.jobId ?? packet.workflowIds[0] ?? packet.id,
				status: first?.status ?? "completed",
				mode: first?.mode ?? "single",
				description: first?.description ?? "background task",
				startedAt: first?.startedAt ?? packet.createdAt,
				finishedAt: first?.finishedAt,
				summaries: workflows.flatMap((workflow) => [...workflow.summaries]),
				error: first?.error,
			} satisfies CompletionMessageDetails;
		},
	});

	const recordWorkflowStarted = (
		job: SubagentJob<SubagentToolResult, SingleResult>,
		meta: { policy: CompletionPolicy; parentTurnKey: string },
	) => {
		store.update((state) => {
			state.workflows.push({
				id: job.id,
				mode: job.mode,
				policy: meta.policy,
				parentTurnKey: meta.parentTurnKey,
				description: job.description,
				status: "running",
				createdAt: job.startedAt,
				workers: job.workers.map(
					(worker, index): WorkerRecord => ({
						index,
						agent: worker.agent,
						description: worker.description,
						step: worker.step,
						status: worker.status,
						attempts: [],
					}),
				),
			});
		});
	};

	const recordWorkflowFinished = (
		job: SubagentJob<SubagentToolResult, SingleResult>,
		summaries: BoundedResultSummary[],
	) => {
		store.update((state) => {
			const record = state.workflows.find((workflow) => workflow.id === job.id);
			if (!record) return;
			record.status = job.status;
			record.finishedAt = job.finishedAt;
			record.error = job.error;
			job.workers.forEach((worker, index) => {
				const workerRecord = record.workers[index];
				if (!workerRecord) return;
				workerRecord.status = worker.status;
				workerRecord.summary = summaries[index] ?? workerRecord.summary;
			});
			// A finished workflow owns no processes.
			state.leases = state.leases.filter((lease) => lease.workflowId !== job.id);
		});
	};

	const summarizeJob = (job: SubagentJob<SubagentToolResult, SingleResult>): BoundedResultSummary[] =>
		buildResultSummaries(
			(job.result?.details?.results ?? []).map((result) => ({
				agent: result.agent,
				step: result.step,
				response: getResultOutput(result),
				failureReason: result.failure?.message,
				usage: result.usage,
				turns: result.turns,
				model: result.model ?? result.requestedModel,
				effort: result.modelEffort ?? result.effort,
			})),
		);

	const formatBackgroundUsage = () => {
		const snapshot = backgroundUsage.snapshot();
		return `${snapshot.workerCount} worker${snapshot.workerCount === 1 ? "" : "s"} · ${formatUsageStats(snapshot.usage)}`;
	};

	/**
	 * The main screen gets a count and nothing else. Task text, agent names, and
	 * job descriptions stay off it; /subagents shows them on demand.
	 */
	const updateUi = () => {
		const ctx = latestContext;
		if (!ctx?.hasUI) return;
		const activeJobs = jobs.active();
		const runningWorkers = activeJobs.reduce(
			(total, job) => total + job.workers.filter((worker) => worker.status === "running").length,
			0,
		);
		const backgroundSnapshot = backgroundUsage.snapshot();
		const parts: string[] = [];
		if (activeJobs.length) {
			parts.push(`${activeJobs.length} job${activeJobs.length === 1 ? "" : "s"}`, `${runningWorkers} running`);
		}
		if (backgroundSnapshot.workerCount) {
			parts.push(
				`bg ${formatTokens(backgroundSnapshot.usage.totalTokens)} tok${backgroundSnapshot.usage.cost.total ? ` $${backgroundSnapshot.usage.cost.total.toFixed(4)}` : ""}`,
			);
		}
		ctx.ui.setStatus(STATUS_ID, parts.length ? `subagents: ${parts.join(" · ")}` : undefined);
	};

	const jobs = new SubagentJobManager<SubagentToolResult, SingleResult>({
		onChange: updateUi,
		onFinish: (job) => {
			const meta = workflowMeta.get(job.id);
			workflowMeta.delete(job.id);
			const summaries = summarizeJob(job);
			recordWorkflowFinished(job, summaries);
			noteWorkflowFinished(job);
			if (shuttingDown) return;
			// The coordinator owns every decision about reaching the model: whether
			// anything is delivered, when it is safe, and whether a turn may be
			// triggered at all. Completions never send from here.
			coordinator.finish({
				jobId: job.id,
				status: job.status,
				mode: job.mode,
				description: job.description,
				policy: meta?.policy ?? "notify",
				parentTurnKey: meta?.parentTurnKey ?? coordinator.currentTurnKey(),
				summaries,
				error: job.error,
				startedAt: job.startedAt,
				finishedAt: job.finishedAt,
			} satisfies FinishedWorkflow);
		},
	});

	pi.registerMessageRenderer(COMPLETION_MESSAGE_TYPE, (message, { expanded }, theme) => {
		const details = message.details as CompletionMessageDetails | undefined;
		const status = details?.status ?? "completed";
		const icon = status === "completed" ? theme.fg("success", "✓") : status === "cancelled" ? theme.fg("warning", "■") : theme.fg("error", "✗");
		const summary = `${icon} ${theme.fg("toolTitle", theme.bold(`Subagent ${details?.jobId ?? "job"}`))} ${theme.fg("muted", `${status} — ${details?.description ?? "background task"}`)}`;
		if (details?.summaries?.length) {
			const container = new Container();
			container.addChild(new Text(summary, 0, 0));
			container.addChild(new Text(details.summaries.map((entry) => formatSummaryLine(entry, theme)).join("\n"), 0, 0));
			if (!expanded) return container;
			const body = details.summaries.map((entry) => entry.text).join("\n\n---\n\n");
			container.addChild(new Markdown(tailOutputLines(body, EXPANDED_MAX_ROWS), 0, 0, getMarkdownTheme()));
			return new HeightLimitedComponent(container, { maxRows: EXPANDED_MAX_ROWS, headerRows: 1 });
		}
		const content = typeof message.content === "string" ? message.content : details?.error || "No completion details.";
		if (!expanded) return new Text(`${summary}\n${theme.fg("error", content)}`, 0, 0);
		const container = new Container();
		container.addChild(new Text(summary, 0, 0));
		container.addChild(new Markdown(tailOutputLines(content, EXPANDED_MAX_ROWS - 2), 0, 0, getMarkdownTheme()));
		return new HeightLimitedComponent(container, { maxRows: EXPANDED_MAX_ROWS, headerRows: 1 });
	});

	pi.registerCommand("subagents", {
		description: "Inspect active and recently completed subagent jobs",
		handler: async (_args, ctx) => {
			latestContext = ctx;
			const snapshot = projection.snapshot();
			const usageLine = `Background usage: ${formatBackgroundUsage()}`;

			// ctx.ui.custom returns undefined where there is no interactive UI (RPC
			// mode), so the text listing stays the fallback rather than the overlay
			// silently doing nothing.
			const factory = createSubagentsOverlay(
				projection,
				{
					onCancel: (workflowId) => {
						void jobs.cancel(workflowId).then(syncOverlay);
					},
					onSteer: (workflowId) => {
						ctx.ui.notify(
							persistent.has(workflowId)
								? `Steer this worker with /subagent-steer ${workflowId} <text>.`
								: `${workflowId} has no persistent worker to steer. Only a job started with keepAlive: true can be steered mid-turn.`,
							"info",
						);
					},
				},
				{ onCreated: (component) => (overlay = component) },
			);
			try {
				const handle = ctx.ui.custom?.(factory as never, {
					overlay: true,
					overlayOptions: { width: "90%", minWidth: 60, maxHeight: "80%", margin: 1 },
				});
				if (handle !== undefined) {
					await handle;
					overlay = undefined;
					return;
				}
			} catch {
				// An overlay that cannot open must not swallow the command; fall through.
			}
			overlay = undefined;
			if (snapshot.workflows.length === 0) {
				ctx.ui.notify(`No active or recent subagent jobs.\n${usageLine}`, "info");
				return;
			}
			ctx.ui.notify(`${renderTextFallback(snapshot)}\n\n${usageLine}`, "info");
		},
	});


	pi.registerCommand("subagent-steer", {
		description: "Steer a running persistent subagent: /subagent-steer <job-id> <text>",
		getArgumentCompletions: (prefix) => {
			const matches = [...persistentCalls.entries()].filter(([id]) => id.startsWith(prefix));
			return matches.length
				? matches.map(([id, call]) => ({ value: id, label: id, description: `persistent worker running ${call.agent}` }))
				: null;
		},
		handler: async (args, ctx) => {
			latestContext = ctx;
			const trimmed = args.trim();
			const separator = trimmed.indexOf(" ");
			if (separator < 0) {
				const alive = [...persistentCalls.keys()].join(", ");
				ctx.ui.notify(
					alive ? `Usage: /subagent-steer <job-id> <text>\n\nPersistent jobs: ${alive}` : "No persistent subagent job is running.",
					"info",
				);
				return;
			}
			const jobId = trimmed.slice(0, separator);
			const text = trimmed.slice(separator + 1).trim();
			const transport = persistent.get(jobId);
			if (!transport) {
				ctx.ui.notify(`No persistent subagent job ${jobId}. Only a job started with keepAlive: true can be steered.`, "warning");
				return;
			}
			const accepted = transport.steer(text);
			ctx.ui.notify(
				accepted
					? `Steered ${jobId}; the worker receives this after its current tool calls.`
					: `${jobId} is not running a turn right now, so there is nothing to steer.`,
				accepted ? "info" : "warning",
			);
		},
	});

	pi.registerCommand("subagent-usage", {
		description: "Show extension-tracked background subagent usage",
		handler: async (_args, ctx) => {
			latestContext = ctx;
			ctx.ui.notify(`Background subagent usage: ${formatBackgroundUsage()}\nThis is separate from Pi's official session totals.`, "info");
		},
	});

	pi.registerCommand("subagent-cancel", {
		description: "Cancel a running subagent job: /subagent-cancel <job-id>",
		getArgumentCompletions: (prefix) => {
			const matches = jobs.active().filter((job) => job.id.startsWith(prefix));
			return matches.length ? matches.map((job) => ({ value: job.id, label: job.id, description: job.description })) : null;
		},
		handler: async (args, ctx) => {
			latestContext = ctx;
			const jobId = args.trim();
			if (!jobId) {
				ctx.ui.notify("Usage: /subagent-cancel <job-id>", "warning");
				return;
			}
			ctx.ui.notify(`Cancelling ${jobId}…`, "info");
			const cancelled = await jobs.cancel(jobId);
			if (!cancelled) ctx.ui.notify(`No active subagent job: ${jobId}`, "warning");
		},
	});

	/** Usage written by versions that predate the consolidated state snapshot. */
	const legacyUsageSnapshot = (entries: readonly SessionEntryLike[]): BackgroundUsageSnapshot | undefined => {
		for (let index = entries.length - 1; index >= 0; index--) {
			const entry = entries[index];
			if (entry?.type === "custom" && entry.customType === BACKGROUND_USAGE_ENTRY_TYPE) {
				return entry.data as BackgroundUsageSnapshot | undefined;
			}
		}
		return undefined;
	};

	/** Packet ids that actually reached the transcript, so delivery cannot fire twice. */
	const collectDeliveredPacketIds = (entries: readonly SessionEntryLike[]): Set<string> => {
		const ids = new Set<string>();
		for (const entry of entries) {
			const message = (entry?.message ?? entry) as { customType?: string; details?: { packetId?: unknown } };
			if (message?.customType !== COMPLETION_MESSAGE_TYPE) continue;
			const packetId = message.details?.packetId;
			if (typeof packetId === "string") ids.add(packetId);
		}
		return ids;
	};

	pi.on("session_start", async (event, ctx) => {
		latestContext = ctx;
		shuttingDown = false;
		// A failed registry is degraded observability, never a reason to prevent
		// delegation. node:sqlite remains isolated behind AgentRegistry.
		try {
			const sessionId = ctx.sessionManager?.getSessionId?.() ?? `anonymous-${Date.now()}`;
			// Session ids originate outside this extension. Never use one as a path
			// component: a digest is stable without permitting path traversal.
			const sessionDirectory = createHash("sha256").update(sessionId).digest("hex");
			registryPath = path.join(os.tmpdir(), "pi-subagents", sessionDirectory, "registry.sqlite");
			registry = new AgentRegistry(registryPath, sessionId, sessionId);
			// A prior owner cannot still be represented as running after a session
			// restart; process leases below remain the authority for reaping it.
			registry.reconcileInterruptedRuns();
			messageQueue = new MessageQueue(registry);
		} catch { registry = undefined; messageQueue = undefined; registryPath = undefined; }
		const entries = (ctx.sessionManager?.getEntries?.() ?? []) as SessionEntryLike[];
		const restored = restoreState(entries);

		const interrupted: string[] = [];
		for (const workflow of restored.workflows) {
			if (isTerminalWorkflow(workflow.status)) continue;
			// The process that owned this workflow is gone. It is neither running
			// nor cleanly finished, and must never be shown as still running.
			workflow.status = "interrupted";
			workflow.error ??= "Interrupted when the previous session ended.";
			for (const worker of workflow.workers) {
				if (worker.status === "queued" || worker.status === "running") worker.status = "interrupted";
			}
			interrupted.push(workflow.id);
		}

		// A fork inherits the source session's state, but not its processes: those
		// leases may still belong to a live session that is still using them.
		const reason = (event as { reason?: string } | undefined)?.reason;
		const orphans = reason === "fork" ? [] : restored.leases;
		restored.leases = [];
		store.load(restored);
		backgroundUsage.restore(restored.usage ?? legacyUsageSnapshot(entries));

		if (orphans.length) {
			const outcome = reapLeases(orphans);
			if (outcome.reaped.length && ctx.hasUI) {
				ctx.ui.notify(
					`Terminated ${outcome.reaped.length} orphaned subagent worker${outcome.reaped.length === 1 ? "" : "s"} left running by a previous session.`,
					"warning",
				);
			}
		}
		// Worktrees belonging to the previous session's workflows. Only ids this
		// session inherited are named, so a second Pi session working in the same
		// repository never has its worktrees deleted from under it; a fork names
		// none, because the session it forked from may still be using them.
		if (reason !== "fork" && restored.workflows.length) {
			const repoRoot = resolveRepoRoot(ctx.cwd);
			if (repoRoot) {
				const report = reapWorktreesFor(
					repoRoot,
					restored.workflows.map((workflow) => workflow.id),
				);
				if (report.kept.length && ctx.hasUI) {
					ctx.ui.notify(
						`${report.kept.length} subagent worktree${report.kept.length === 1 ? "" : "s"} from the previous session still hold unapplied changes and were kept: ${report.kept.join(", ")}`,
						"warning",
					);
				}
			}
		}
		if (interrupted.length && ctx.hasUI) {
			ctx.ui.notify(
				`${interrupted.length} subagent job${interrupted.length === 1 ? "" : "s"} did not survive the previous session; their results were not retained.`,
				"warning",
			);
		}
		coordinator.reconcile(collectDeliveredPacketIds(entries));
		store.flush();

		updateUi();
	});

	// A new user request makes any pending delegation from an earlier turn stale:
	// its result may no longer be delivered by waking the agent.
	pi.on("input", (event) => {
		const source = (event as { source?: string } | undefined)?.source;
		if (source === "interactive" || source === "rpc") coordinator.noteUserInput();
	});

	// The only moment a triggered turn is safe.
	pi.on("agent_settled", () => {
		coordinator.noteSettled();
		scheduleQuestionFollowUp();
	});

	pi.on("session_shutdown", async () => {
		shuttingDown = true;
		latestContext?.ui.setStatus(STATUS_ID, undefined);
		await jobs.cancelAll(false);
		// keepAlive children are deliberately not reaped when their workflow ends,
		// so shutdown is the backstop that stops them outliving the session.
		for (const jobId of [...persistent.keys()]) await stopPersistent(jobId, true);
		for (const entry of [...channels.values()]) entry.channel.close();
		channels.clear();
		pendingQuestions.clear();
		announcedQuestions.clear();
		if (channelPoll) {
			clearInterval(channelPoll);
			channelPoll = undefined;
		}
		store.flush();
		try { registry?.close(); if (registryPath) rmSync(path.dirname(registryPath), { recursive: true, force: true }); } catch {}
		registry = undefined;
		messageQueue = undefined;
		registryPath = undefined;
		latestContext = undefined;
	});

	pi.on("tool_result", (event) => {
		if (event.toolName === "subagent_send") {
			const details = event.details as { delivered?: boolean; failure?: unknown } | undefined;
			if (details && (details.delivered !== true || details.failure)) return { isError: true };
		}
		if (event.toolName === "subagent") {
			const details = event.details as SubagentDetails | undefined;
			if (details?.workflowStatus === "failed") return { isError: true };
		}
		if (event.toolName === "subagent_result") {
			const details = event.details as SubagentResponseDetails | undefined;
			if (details?.isError) return { isError: true };
		}
	});

	pi.registerTool({
		name: "subagent_agents",
		label: "Subagent Agents",
		description: "List discovered subagent definitions from the session registry.",
		parameters: Type.Object({}),
		async execute() {
			const agents = registry?.listAgents() ?? [];
			return { content: [{ type: "text", text: agents.length ? agents.map((a: any) => `${a.name} (${a.scope}) — ${a.description}`).join("\n") : "No agents have been discovered in this session." }], details: { agents } };
		},
	});

	pi.registerTool({
		name: "subagent_status",
		label: "Subagent Status",
		description: "Inspect registry-backed concrete subagent runs and their lifecycle state.",
		parameters: Type.Object({ jobId: Type.Optional(Type.String()) }),
		async execute(_id, params: { jobId?: string }) {
			const runs = registry?.listRuns(params.jobId) ?? [];
			return { content: [{ type: "text", text: runs.length ? runs.map((r) => `${r.workflowId} worker ${r.workerIndex + 1}: ${r.state}${r.currentActivity ? ` — ${r.currentActivity}` : ""}`).join("\n") : "No registry runs found." }], details: { runs } };
		},
	});

	pi.registerTool({
		name: "subagent_transcript",
		label: "Subagent Transcript",
		description: "Return a bounded, redacted page of a worker transcript retained by the registry.",
		parameters: Type.Object({ jobId: Type.String(), worker: Type.Integer({ minimum: 1 }), offset: Type.Optional(Type.Integer({ minimum: 0 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })) }),
		async execute(_id, params: { jobId: string; worker: number; offset?: number; limit?: number }) {
			const runId = `${params.jobId}:${params.worker - 1}:0`;
			const entries = registry?.transcript(runId, params.offset, params.limit) ?? [];
			return { content: [{ type: "text", text: entries.length ? entries.map((e: any) => `[${e.sequence}] ${e.role}: ${e.content}${e.truncated ? " [truncated]" : ""}`).join("\n\n") : "No retained transcript entries." }], details: { runId, entries } };
		},
	});

	pi.registerTool({
		name: "subagent_messages",
		label: "Subagent Messages",
		description: "Inspect explicit registry message lifecycle records for a workflow.",
		parameters: Type.Object({ jobId: Type.Optional(Type.String()) }),
		async execute(_id, params: { jobId?: string }) {
			const messages = messageQueue?.list(params.jobId) ?? [];
			return { content: [{ type: "text", text: messages.length ? messages.map((m) => `${m.id}: ${m.kind} ${m.sourceKind}→${m.destinationKind} (${m.state})`).join("\n") : "No registry messages found." }], details: { messages } };
		},
	});

	pi.registerTool({
		name: "subagent_result",
		label: "Subagent Result",
		description:
			"Retrieve an individual final response from a session-scoped subagent job. Completed workers can be read while sibling parallel workers are still running. Omit worker to list availability; use offset and limit to page large UTF-8 responses.",
		parameters: SubagentResponseParams,
		async execute(_toolCallId, params: SubagentResponseInput): Promise<SubagentResponseToolResult> {
			const job = jobs.get(params.jobId);
			if (!job) {
				return {
					content: [{ type: "text", text: `Unknown or expired subagent job: ${params.jobId}. Use /subagents to list retained jobs.` }],
					details: { jobId: params.jobId, isError: true },
				};
			}
			if (params.worker === undefined) {
				const lines = job.workers.map(
					(worker, index) =>
						`${index + 1}. ${worker.agent} — ${worker.status}${worker.result ? " (response ready)" : ""}`,
				);
				return {
					content: [{ type: "text", text: `Subagent job ${job.id} is ${job.status}.\n${lines.join("\n")}` }],
					details: { jobId: job.id },
				};
			}
			const workerIndex = params.worker - 1;
			const worker = job.workers[workerIndex];
			if (!worker) {
				return {
					content: [{ type: "text", text: `Worker ${params.worker} does not exist in job ${job.id}; expected 1-${job.workers.length}.` }],
					details: { jobId: job.id, worker: params.worker, isError: true },
				};
			}
			if (!worker.result) {
				const failed = worker.status === "failed" || worker.status === "cancelled";
				return {
					content: [
						{
							type: "text",
							text: failed
								? `Worker ${params.worker} (${worker.agent}) ${worker.status} without a retained response: ${job.error ?? "no result"}`
								: `Worker ${params.worker} (${worker.agent}) is ${worker.status}; its response is not ready yet.${workerQuestionNote(job.id, params.worker!)}`,
						},
					],
					details: { jobId: job.id, worker: params.worker, status: worker.status, isError: failed },
				};
			}
			const response = getResultOutput(worker.result);
			const responseByteLimit = Math.min(
				params.limit ?? 32 * 1024,
				MAX_RESPONSE_PAGE_BYTES - RETRIEVAL_FRAMING_RESERVE,
			);
			const page = getResponsePage(
				response,
				params.offset ?? 0,
				responseByteLimit,
				RETRIEVAL_RESPONSE_LINE_LIMIT,
			);
			const workerLabel = oneLineDescription(undefined, worker.agent);
			const content = `${workerLabel} response from job ${job.id}, worker ${params.worker}\n${formatResponsePageForRetrieval(page)}${
				page.hasMore ? `\n[Retrieve the next page with offset ${page.byteEnd}.]` : ""
			}`;
			return {
				content: [{ type: "text", text: content }],
				details: {
					jobId: job.id,
					worker: params.worker,
					status: worker.status,
					byteStart: page.byteStart,
					byteEnd: page.byteEnd,
					byteTotal: page.byteTotal,
					hasMore: page.hasMore,
				},
			};
		},
		renderCall(args, theme) {
			const worker = (args as SubagentResponseInput).worker;
			return new Text(
				theme.fg("toolTitle", `subagent_result ${(args as SubagentResponseInput).jobId}${worker ? ` worker ${worker}` : ""}`),
				0,
				0,
			);
		},
		renderResult(result, { expanded }, theme) {
			const text = result.content.find((part) => part.type === "text");
			const content = text?.type === "text" ? text.text : "(no response)";
			const details = result.details as SubagentResponseDetails | undefined;
			if (!expanded) {
				const range = details?.byteStart !== undefined ? ` bytes ${details.byteStart}-${details.byteEnd}/${details.byteTotal}` : "";
				return new Text(theme.fg(details?.isError ? "error" : "muted", `subagent response${range}`), 0, 0);
			}
			return new HeightLimitedComponent(new Markdown(content, 0, 0, getMarkdownTheme()), {
				maxRows: EXPANDED_MAX_ROWS,
			});
		},
	});

	pi.registerTool({
		name: "subagent_send",
		label: "Subagent Send",
		description:
			"Continue the conversation with a job started using keepAlive: true. The worker keeps its context from earlier prompts, so refer back to them rather than restating everything. Returns the worker's reply.",
		promptSnippet: "Send a follow-up message to a persistent subagent",
		promptGuidelines: [
			"Use subagent_send only for a job started with keepAlive: true; an ordinary background job has already exited and cannot be continued.",
		],
		parameters: SubagentSendParams,
		async execute(_toolCallId, params: SubagentSendInput, signal, _onUpdate, ctx): Promise<AgentToolResult<unknown>> {
			latestContext = ctx;
			const call = persistentCalls.get(params.jobId);
			const transport = persistent.get(params.jobId);
			if (!call || !transport) {
				const alive = [...persistentCalls.keys()];
				return {
					content: [
						{
							type: "text",
							text: alive.length
								? `No persistent subagent job ${params.jobId}. Persistent jobs: ${alive.join(", ")}.`
								: `No persistent subagent job ${params.jobId}. Start one with keepAlive: true.`,
						},
					],
					details: { jobId: params.jobId, delivered: false },
				};
			}
			if (params.delivery === "steer") {
				// A steer only means something while a turn is in flight; queued
				// against an idle worker it would vanish, so say so instead.
				const accepted = transport.steer(params.text);
				return {
					content: [
						{
							type: "text",
							text: accepted
								? `Steered job ${params.jobId}. The worker receives this after its current tool calls, before its next model call; its reply arrives with the turn already in progress.`
								: `Job ${params.jobId} is not running a turn right now, so there is nothing to steer. Send the message with delivery "followUp" instead.`,
						},
					],
					details: { jobId: params.jobId, delivered: accepted, delivery: "steer" },
				};
			}
			const discovery = discoverAgents(ctx.cwd, call.agentScope);
			const agent = discovery.agents.find((candidate) => candidate.name === call.agent);
			if (!agent) {
				return {
					content: [{ type: "text", text: `Agent "${call.agent}" is no longer available, so job ${params.jobId} cannot be continued.` }],
					details: { jobId: params.jobId, delivered: false },
				};
			}
			const settings = loadSettings();
			const description = oneLineDescription(undefined, params.text);
			const makeDetails = (results: SingleResult[]): SubagentDetails => ({
				jobId: params.jobId,
				mode: "single",
				agentScope: call.agentScope,
				projectAgentsDir: discovery.projectAgentsDir,
				workflowStatus: results.some(isFailedResult) ? "failed" : "completed",
				results,
			});
			let result: SingleResult;
			try {
				result = await transport.run({
					agent,
					task: params.text,
					description,
					cwd: call.cwd ?? ctx.cwd,
					step: undefined,
					sessionId: ctx.sessionManager?.getSessionId?.(),
					signal: signal ?? new AbortController().signal,
					runtime: { settings },
					onStart: () => {},
					onCancelledResult: () => {},
					onLifecycleFailure: () => {},
					onUpdate: undefined,
					makeDetails,
				});
			} catch (error) {
				return {
					content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
					details: { jobId: params.jobId, delivered: false },
				};
			}
			return {
				content: [{ type: "text", text: getResultOutput(result) }],
				details: { jobId: params.jobId, delivered: true, failure: result.failure },
				usage: result.usage,
			};
		},
	});

	pi.registerTool({
		name: "subagent_answer",
		label: "Subagent Answer",
		description:
			"Deliver the agent's decision to a delegated worker blocked on ask_supervisor. Internal supervisor follow-ups invoke this directly; do not make the user answer workers and do not call subagent_wait after answering.",
		promptSnippet: "Answer a subagent's blocking question",
		promptGuidelines: [
			"When an internal supervisor-question follow-up arrives, call subagent_answer for each still-pending question immediately. Never call subagent_wait for a resume delegation, and never ask the user to answer a worker directly.",
			"Answer from what the delegating request actually established. If the answer genuinely requires the user, ask the user rather than guessing on their behalf.",
		],
		parameters: SubagentAnswerParams,
		async execute(_toolCallId, params: SubagentAnswerInput, _signal, _onUpdate, ctx): Promise<AgentToolResult<unknown>> {
			latestContext = ctx;
			const outcome = answerPendingQuestion({ jobId: params.jobId, questionId: params.questionId, text: params.text });
			return {
				content: [{ type: "text", text: outcome.message }],
				details: { jobId: params.jobId, questionId: outcome.questionId, answered: outcome.answered },
			};
		},
		renderCall(args, theme) {
			const input = args as SubagentAnswerInput;
			return new Text(theme.fg("toolTitle", `subagent_answer ${input.questionId ?? input.jobId}`), 0, 0);
		},
	});

	pi.registerTool({
		name: "subagent_stop",
		label: "Subagent Stop",
		description:
			"Stop a persistent subagent job's worker processes. During an active turn this asks the worker to finish and return its final response at the next safe boundary, then terminates it; use hard: true only for immediate termination.",
		promptSnippet: "Stop a persistent subagent's worker processes",
		parameters: SubagentStopParams,
		async execute(_toolCallId, params: SubagentStopInput, _signal, _onUpdate, ctx): Promise<AgentToolResult<unknown>> {
			latestContext = ctx;
			const outcome = await stopPersistent(params.jobId, params.hard === true);
			if (outcome !== "missing") {
				const body = outcome === "requested" ? "Cooperative stop requested; waiting for the active turn to settle." : "Persistent worker process terminated.";
				registry?.appendRunEvent(`${params.jobId}:0:0`, outcome === "requested" ? "stop_requested" : "stop_completed", body, { hard: params.hard === true });
				messageQueue?.enqueue({ workflowId: params.jobId, sourceKind: "supervisor", sourceId: registry?.sessionId ?? "supervisor", destinationKind: "agent_run", destinationId: `${params.jobId}:0:0`, kind: "stop", replyTo: null, body });
			}
			return {
				content: [{
					type: "text",
					text: outcome === "requested"
						? `Requested cooperative stop for persistent subagent job ${params.jobId}. It will terminate after its current turn returns a final response.`
						: outcome === "stopped"
							? `Stopped persistent subagent job ${params.jobId}.`
							: `No persistent subagent job ${params.jobId} was running.`,
				}],
				details: { jobId: params.jobId, stopped: outcome === "stopped", requested: outcome === "requested", hard: params.hard === true },
			};
		},
	});

	pi.registerTool({
		name: "subagent_wait",
		label: "Subagent Wait",
		description:
			"Explicitly block for completion:notify background jobs until they finish. Resume jobs are delivered automatically and are never blocked here. The wait remains abortable and notify jobs keep running.",
		parameters: SubagentWaitParams,
		async execute(_toolCallId, params: SubagentWaitInput, signal): Promise<SubagentWaitToolResult> {
			const requested = params.jobIds?.length ? params.jobIds : jobs.active().map((job) => job.id);
			// Resume jobs own their completion delivery. Blocking this turn on one
			// defeats the detached workflow and can deadlock question mediation.
			const resumeIds = requested.filter((id) => workflowMeta.get(id)?.policy === "resume");
			const waitable = requested.filter((id) => !resumeIds.includes(id));
			if (waitable.length === 0 && resumeIds.length > 0) {
				return {
					content: [{ type: "text", text: `Not waiting on resume job${resumeIds.length === 1 ? "" : "s"} ${resumeIds.join(", ")}. Resume delivery is automatic; stop now and do not call subagent_wait again. Use subagent_result only after completion if you need a full worker response.` }],
					details: { jobIds: [], missing: [], aborted: false },
				};
			}
			if (requested.length === 0) {
				return {
					content: [{ type: "text", text: "No active subagent jobs to wait for." }],
					details: { jobIds: [], missing: [], aborted: false },
				};
			}
			// A notify worker blocked on a question ends an explicit wait immediately:
			// it cannot make progress until the separately triggered supervisor turn answers.
			const question = waitForQuestion(waitable);
			let outcome: Awaited<ReturnType<typeof jobs.waitFor>>;
			try {
				outcome = await jobs.waitFor(waitable, {
					mode: params.mode ?? "all",
					signal,
					wakeWhen: question.promise,
				});
			} finally {
				question.cancel();
			}
			const questions = describePendingQuestions(waitable);
			const perJobLimit = Math.max(1024, Math.floor(COMPLETION_OUTPUT_CAP / Math.max(1, outcome.jobs.length)));
			const sections = outcome.jobs.map((job) => {
				const header = `Job ${job.id} (${job.mode}) is ${job.status}.`;
				if (job.result?.details) return `${header}\n\n${formatWorkflowContent(job.result.details, perJobLimit)}`;
				const workers = job.workers
					.map((worker, index) => `  ${index + 1}. ${worker.agent} — ${worker.status}`)
					.join("\n");
				return `${header}${job.error ? ` Reason: ${job.error}` : ""}\n${workers}`;
			});
			const notes: string[] = [
				...(resumeIds.length ? [`Skipped active resume job${resumeIds.length === 1 ? "" : "s"} ${resumeIds.join(", ")}; completion is delivered automatically.`] : []),
				...questions,
			];
			if (outcome.woken && questions.length === 0) {
				// The asking worker stopped between the wake and this line.
				notes.push("A worker asked a question, but it is no longer waiting for an answer.");
			}
			if (outcome.aborted) notes.push("The wait was cancelled; the jobs below are still running.");
			if (outcome.missing.length) notes.push(`Unknown or expired job IDs: ${outcome.missing.join(", ")}.`);
			const text = [...notes, ...sections].join("\n\n") || "No subagent jobs matched.";
			return {
				content: [{ type: "text", text: truncateModelOutput(text, COMPLETION_OUTPUT_CAP, "is available through subagent_result") }],
				details: {
					jobIds: outcome.jobs.map((job) => job.id),
					missing: outcome.missing,
					aborted: outcome.aborted,
					pendingQuestions: [...pendingQuestions.entries()]
						.filter(([, entry]) => waitable.includes(entry.jobId))
						.map(([id, entry]) => ({
							questionId: id,
							jobId: entry.jobId,
							worker: entry.workerIndex + 1,
							text: entry.question.text,
						})),
				},
			};
		},
		renderCall(args, theme) {
			const ids = (args as SubagentWaitInput).jobIds;
			return new Text(theme.fg("toolTitle", `subagent_wait ${ids?.length ? ids.join(", ") : "all active"}`), 0, 0);
		},
		renderResult(result, { expanded }, theme) {
			const text = result.content.find((part) => part.type === "text");
			const content = text?.type === "text" ? text.text : "(no response)";
			const details = result.details as SubagentWaitDetails | undefined;
			if (!expanded) {
				const state = details?.aborted ? "cancelled" : "finished";
				return new Text(theme.fg("muted", `subagent_wait ${state} (${details?.jobIds.length ?? 0} jobs)`), 0, 0);
			}
			return new HeightLimitedComponent(new Markdown(content, 0, 0, getMarkdownTheme()), { maxRows: EXPANDED_MAX_ROWS });
		},
	});

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: [
			"Delegate tasks to specialized agents with isolated context.",
			"Runs in the background by default and returns a job ID immediately. Use background:false only for noninteractive compatibility when background mode is unavailable.",
			"Modes: single (agent + task), parallel (tasks array), chain (sequential with {previous} placeholder).",
			"A started background job owns the task it was given: do not also perform that task yourself, and do not answer from your own work while it runs.",
			"Background jobs resume the supervisor with their result by default. Set completion:notify only when you explicitly want detached work; then use subagent_wait or subagent_result to inspect it.",
			"Background write-capable workers can race with main-thread edits; prefer read-only scouts and reviewers.",
			`Default agent scope is user (${path.join(getAgentDir(), "agents")}); set agentScope to both or project for ${CONFIG_DIR_NAME}/agents.`,
		].join(" "),
		promptSnippet: "Delegate isolated tasks to background or synchronous subagents",
		promptGuidelines: [
			"subagent defaults to completion:resume. After a resume delegation, stop immediately; never call subagent_wait. Its completion packet will resume you. Use subagent_wait only for an explicit completion:notify job.",
			"Call a resume subagent as the only tool in its assistant tool-call batch, and put parallel workers in one subagent call; Pi can honor terminate:true only when every tool result in the batch terminates.",
			"Do not set background:false in an interactive session merely because you need a result; use background resume and stop instead.",
			"Prefer read-only scout and reviewer agents for unattended background subagent work; asynchronous write-capable subagents can race with main-thread edits.",
			"For explicit notify jobs, use subagent_result to retrieve a completed worker individually when its bounded excerpt is insufficient or siblings are still running.",
			"When one parallel task needs another's answer, give the producer an id and the consumer needs: [that id] plus {outputs.<id>} in its prompt, rather than serializing the whole job into a chain.",
			"Use quorum when several tasks are attempts at the same answer and the first N good ones are enough; leave it unset when every task is a distinct piece of work.",
		],
		parameters: SubagentParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			latestContext = ctx;
			const settings = loadSettings();
			const mode = requestedMode(params);
			const agentScope: AgentScope = params.agentScope ?? "user";
			const rejected = (reason: string, rejectedMode: SubagentJobMode = mode ?? "single"): SubagentToolResult => ({
				content: [{ type: "text", text: reason }],
				details: {
					mode: rejectedMode,
					agentScope,
					projectAgentsDir: null,
					workflowStatus: "failed",
					failureReason: reason,
					results: [],
				},
			});

			if (!canUseAgentScope(agentScope, ctx.isProjectTrusted())) {
				return rejected("Project-local subagents require a trusted project. Trust the project or use agentScope:user.");
			}

			const backgroundPolicy = resolveBackgroundPolicy(ctx.mode, params.background);
			if (!backgroundPolicy.allowed) return rejected(backgroundPolicy.reason!);

			const discovery = discoverAgents(ctx.cwd, agentScope);
			registry?.registerDiscoveredAgents(discovery.agents, discovery.diagnostics);
			if (!mode) {
				const available = discovery.agents.map((agent) => `${agent.name} (${agent.source})`).join(", ") || "none";
				const diagnostic = discovery.diagnostics[0]?.message;
				return rejected(
					`Invalid parameters. Provide exactly one mode. Available agents: ${available}${diagnostic ? ` Agent definition warning: ${diagnostic}` : ""}`,
				);
			}
			if (mode === "parallel" && params.tasks!.length > MAX_PARALLEL_TASKS) {
				return rejected(`Too many parallel tasks (${params.tasks!.length}). Maximum: ${MAX_PARALLEL_TASKS}.`, mode);
			}

			// Whether repository-controlled agents need a human decision is user
			// policy, not a model-supplied argument: params.confirmProjectAgents
			// is accepted for schema compatibility and deliberately ignored.
			if ((agentScope === "project" || agentScope === "both") && settings.confirmProjectAgents === "always") {
				const requestedNames = new Set<string>();
				if (params.agent) requestedNames.add(params.agent);
				for (const task of params.tasks ?? []) requestedNames.add(task.agent);
				for (const step of params.chain ?? []) requestedNames.add(step.agent);
				const projectAgents = [...requestedNames]
					.map((name) => discovery.agents.find((agent) => agent.name === name))
					.filter((agent): agent is AgentConfig => agent?.source === "project");
				if (projectAgents.length && !ctx.hasUI) {
					return rejected(
						`Project-local agents (${projectAgents.map((agent) => agent.name).join(", ")}) need an interactive confirmation, which this session cannot show. Use agentScope:user, or set confirmProjectAgents to "never" in pi-subagents.json to accept repository-controlled agents unattended.`,
						mode,
					);
				}
				if (projectAgents.length) {
					const approved = await ctx.ui.confirm(
						"Run project-local agents?",
						`Agents: ${projectAgents.map((agent) => agent.name).join(", ")}\nSource: ${discovery.projectAgentsDir ?? "(unknown)"}\n\nProject agents are repository-controlled. Continue only for trusted repositories.`,
					);
					if (!approved) {
						return {
							content: [{ type: "text", text: "Cancelled: project-local agents not approved." }],
							details: {
								mode,
								agentScope,
								projectAgentsDir: discovery.projectAgentsDir,
								workflowStatus: "cancelled",
								failureReason: "Project-local agents were not approved.",
								results: [],
							},
						};
					}
				}
			}

			const workers = buildWorkers(params, mode);
			const background = backgroundPolicy.background;
			const completionPolicy: CompletionPolicy = params.completion ?? "resume";
			// Only single mode can be continued: subagent_send addresses a job, and
			// a job with several workers has no unambiguous "the worker" to reach.
			const keepAlive = params.keepAlive === true && mode === "single";
			const resolveModelEffort = (result: SingleResult) => {
				const provider = result.selectedProvider ?? result.provider;
				const modelId = result.selectedModel ?? result.model;
				if (!provider || !modelId || !result.effort) return;
				const model = ctx.modelRegistry.find(provider, modelId);
				const mapped = model?.thinkingLevelMap?.[result.effort];
				result.modelEffort = typeof mapped === "string" ? mapped : result.effort;
			};
			const recordBackgroundUsage = (jobId: string, index: number, result: SingleResult | undefined) => {
				if (
					!background ||
					!result ||
					result.agentSource === "unknown" ||
					!backgroundUsage.record(`${jobId}:${index + 1}`, result.usage)
				) return;
				try {
					pi.appendEntry(BACKGROUND_USAGE_ENTRY_TYPE, backgroundUsage.snapshot());
				} catch {
					// Usage persistence must never change worker/job success.
				}
				try {
					updateUi();
				} catch {
					// Usage rendering must never change worker/job success.
				}
			};
			const job = jobs.start({
				mode,
				description: jobDescription(workers, mode),
				workers,
				notifyOnFinish: background,
				cancelWhen: background ? undefined : signal,
				failureReason: getWorkflowFailureReason,
				run: (jobSignal, jobId) =>
					runWorkflow(
						params,
						mode,
						jobId,
						ctx.cwd,
						discovery.agents,
						discovery.diagnostics,
						agentScope,
						discovery.projectAgentsDir,
						jobSignal,
						background ? undefined : onUpdate,
						(index, status, result) => {
							jobs.updateWorker(jobId, index, status, result);
							const runId = `${jobId}:${index}:0`;
							const runState: RunState = status === "queued" ? "queued" : status === "running" ? "running" : status === "completed" ? "completed" : status === "cancelled" ? "cancelled" : "failed";
							registry?.updateRunState(runId, runState, { activity: status, progress: result ? getResultOutput(result) : undefined, failure: result?.failure?.message });
							if (result) registry?.appendTranscriptEntry(runId, "assistant", getResultOutput(result));
							recordBackgroundUsage(jobId, index, result);
							const workerId = `${index + 1}:${workers[index]?.agent ?? "worker"}`;
							projection.workerStateChanged({
								workflowId: jobId,
								workerId,
								status,
								detail: result?.failure?.message,
							});
							if (result) {
								projection.usageUpdated({ workflowId: jobId, workerId, usage: result.usage });
								// Only the final response, which the projection caps to a short
								// preview — never the message trace and never thinking content.
								projection.workerOutput({ workflowId: jobId, workerId, text: getResultOutput(result) });
							}
							syncOverlay();
						},
						(message) => jobs.setError(jobId, message),
						resolveModelEffort,
						ctx.sessionManager?.getSessionId?.(),
						{
							settings,
							// A synchronous call cannot return control to the supervisor to
							// mediate an ask, so never give it a channel. Background jobs use
							// the hidden follow-up path above instead of user-facing prompts.
							askChannelFor: background ? (workerIndex) => openChannel(jobId, workerIndex) : undefined,
							workerTransport: keepAlive ? persistentTransport(jobId) : undefined,
							confirmWorktreeApply: ctx.hasUI
								? async (request) => {
									const scope = request.changedFiles.length === 1 ? "1 file" : `${request.changedFiles.length} files`;
									const violations = request.ownershipViolations.length
										? `\n\nOutside its declared paths:\n${request.ownershipViolations.map((file) => `  ${file}`).join("\n")}`
										: "";
									return await ctx.ui.confirm(
										`Apply ${request.agentName}'s changes?`,
										`${scope} changed (+${request.insertions}/-${request.deletions}) by worker ${request.workerIndex + 1} of job ${request.jobId}:\n${request.changedFiles
											.slice(0, 20)
											.map((file) => `  ${file}`)
											.join("\n")}${request.changedFiles.length > 20 ? `\n  …and ${request.changedFiles.length - 20} more` : ""}${violations}\n\nDeclining keeps the worktree so nothing is lost.`,
									);
								}
								: undefined,
							onWorkerSpawn: (workerIndex, pid, sessionMarker) => {
								registry?.updateRunState(`${jobId}:${workerIndex}:0`, "running", { pid, activity: sessionMarker });
								store.update((state) => {
									state.leases.push({ pid, workflowId: jobId, workerIndex, startedAt: Date.now(), sessionMarker });
								});
							},
							onWorkerExit: (workerIndex) =>
								store.update((state) => {
									state.leases = state.leases.filter(
										(lease) => !(lease.workflowId === jobId && lease.workerIndex === workerIndex),
									);
								}),
						},
					),
			});

			registry?.createWorkflow(job.id, mode, job.description, background ? completionPolicy : "synchronous");
			workers.forEach((worker, index) => registry?.createRun(job.id, index, discovery.agents.find((agent) => agent.name === worker.agent), keepAlive ? "rpc" : "oneshot"));
			noteWorkflowStarted(job, background ? completionPolicy : "synchronous");
			if (keepAlive) {
				// Recorded so subagent_send can rebuild the same worker identity and
				// therefore land on the very child this job started.
				persistentCalls.set(job.id, { agent: params.agent!, cwd: params.cwd, agentScope });
			}

			if (background) {
				// Registered before any completion callback can run: jobs.start only
				// schedules the run, so this still precedes it.
				const parentTurnKey = coordinator.currentTurnKey();
				workflowMeta.set(job.id, { policy: completionPolicy, parentTurnKey });
				coordinator.start({ id: job.id, policy: completionPolicy, parentTurnKey });
				recordWorkflowStarted(job, { policy: completionPolicy, parentTurnKey });
				if (completionPolicy === "resume") {
					return {
						content: [
							{
								type: "text",
								text: `Started background subagent job ${job.id} with completion policy resume. This delegation owns the final answer: do not perform the task yourself and do not answer it now. Acknowledge that the work is running and stop. Its result, together with every other resume job started in this turn, will be delivered back to you exactly once when all of them finish.`,
							},
						],
						// Ask the agent to stop rather than answer over work it just
						// delegated. Only effective when every result in the batch agrees,
						// so the wording above still has to carry the contract.
						terminate: true,
						details: {
							jobId: job.id,
							mode,
							agentScope,
							projectAgentsDir: discovery.projectAgentsDir,
							workflowStatus: "running",
							results: [],
						},
					};
				}
				const delivery =
					completionPolicy === "nextTurn"
						? "A bounded summary will be attached to your next user turn."
						: "Its results are not delivered automatically.";
				return {
					content: [
						{
							type: "text",
							text: `Started background subagent job ${job.id}. This job owns the delegated task: do not perform it yourself and do not answer from your own work while it runs. ${delivery} Call subagent_wait to block until it finishes, or subagent_result with jobId ${job.id} to read a finished worker. Use /subagents to inspect it or /subagent-cancel ${job.id} to cancel it. Warning: write-capable background workers can race with main-thread edits; prefer read-only scouts and reviewers.`,
						},
					],
					details: {
						jobId: job.id,
						mode,
						agentScope,
						projectAgentsDir: discovery.projectAgentsDir,
						workflowStatus: "running",
						results: [],
					},
				};
			}

			const finished = await jobs.wait(job.id);
			noteWorkflowFinished(finished);
			if (finished?.result) return finished.result;
			if (finished?.status === "cancelled") throw new Error(`Subagent job ${job.id} was cancelled.`);
			throw new Error(finished?.error || `Subagent job ${job.id} failed.`);
		},

		renderCall(args, theme) {
			const mode = requestedMode(args as SubagentInput);
			const icon = (args as SubagentInput).background === false ? "▶" : "⏳";
			if (!mode) return new Text(theme.fg("toolTitle", theme.bold("subagent")), 0, 0);
			const workers = buildWorkers(args as SubagentInput, mode);
			if (mode === "single") {
				return new Text(
					`${theme.fg("warning", icon)} ${theme.fg("accent", workers[0].agent)} ${theme.fg("muted", `— ${workers[0].description}`)}`,
					0,
					0,
				);
			}
			let text = `${theme.fg("warning", icon)} ${theme.fg("toolTitle", theme.bold(`subagent ${mode}`))} ${theme.fg("muted", `(${workers.length})`)}`;
			for (const worker of workers) text += `\n  ${theme.fg("accent", worker.agent)} ${theme.fg("muted", `— ${worker.description}`)}`;
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded }, theme) {
			const details = result.details as SubagentDetails | undefined;
			if (!details?.results.length) {
				const content = result.content.find((part) => part.type === "text");
				const text = content?.type === "text" ? content.text : "(no output)";
				return expanded
					? new HeightLimitedComponent(new Markdown(tailOutputLines(text, EXPANDED_MAX_ROWS), 0, 0, getMarkdownTheme()), {
							maxRows: EXPANDED_MAX_ROWS,
						})
					: new Text(text, 0, 0);
			}
			return expanded ? renderExpandedResult(details, theme) : renderCollapsedResult(details, theme);
		},
	});
}
