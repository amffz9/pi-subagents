/**
 * Shared workflow types and small pure formatters used by the tool entry
 * point, the workflow orchestrator, and worker transports.
 */

import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { Message, StopReason, Usage } from "@earendil-works/pi-ai";
import type { AgentEffort, AgentScope } from "./agents.ts";
import type { BudgetSpec } from "./budgets.ts";
import type { FailureDetails } from "./failures.ts";
import type { SubagentJobMode } from "./jobs.ts";
import { aggregateUsage as aggregatePiUsage, getFinalOutput } from "./results.ts";
import type { SubagentSettings } from "./settings.ts";
import type { WorkerTransport } from "./transports/types.ts";
import { formatWorkflowResponse } from "./workflow-content.ts";

export const MAX_PARALLEL_TASKS = 8;
export const COMPLETION_OUTPUT_CAP = 50 * 1024;
export const DESCRIPTION_LIMIT = 80;

export interface SingleResult {
	agent: string;
	agentSource: "user" | "project" | "unknown";
	task: string;
	description: string;
	exitCode: number;
	exitSignal?: NodeJS.Signals;
	messages: Message[];
	stderr: string;
	usage: Usage;
	turns: number;
	/** Actual provider/model reported by the response, including provider routing. */
	provider?: string;
	model?: string;
	/** Runtime-selected model used to resolve model-specific effort mappings. */
	selectedProvider?: string;
	selectedModel?: string;
	requestedModel?: string;
	requestedEffort?: AgentEffort;
	effort?: AgentEffort;
	modelEffort?: string;
	stopReason?: StopReason;
	errorMessage?: string;
	failure?: FailureDetails;
	step?: number;
	/**
	 * Attempts beyond the first that this worker needed. Absent means it settled
	 * on its first try, which is the overwhelmingly common case.
	 */
	retryCount?: number;
	/**
	 * Set only for a worker run with writeMode "worktree": a short,
	 * human-and-model-readable line describing what happened to its isolated
	 * changes (applied / preserved at a path / removed, plus any ownership
	 * violations). Never a diff — just the outcome.
	 */
	worktreeOutcome?: string;
}

export interface SubagentDetails {
	jobId?: string;
	mode: SubagentJobMode;
	agentScope: AgentScope;
	projectAgentsDir: string | null;
	workflowStatus: "running" | "completed" | "failed" | "cancelled";
	failureReason?: string;
	results: SingleResult[];
}

export type SubagentToolResult = AgentToolResult<SubagentDetails>;

export type OnUpdateCallback = (partial: SubagentToolResult) => void;

/**
 * Per-worker execution context. The spawn/exit hooks record a process lease so
 * a parent that dies without a clean shutdown can still reap its orphans on the
 * next session start.
 */
export interface WorkerRuntime {
	settings: SubagentSettings;
	onSpawn?: (pid: number, sessionMarker: string) => void;
	onExit?: () => void;
	/**
	 * Report this worker's cumulative usage as it streams. Returns a breach
	 * message when the workflow's budget is spent, which the transport treats
	 * exactly like a deadline: stamp the failure, then terminate.
	 */
	onUsage?: (usage: Usage, turns: number) => string | undefined;
	/**
	 * Directory of this worker's ask/answer channel, when it was given one. The
	 * transport exports it to the child and allowlists the ask tool; the channel
	 * itself is owned and polled by the extension, not by the transport.
	 */
	askChannelDir?: string;
}

/**
 * A worktree worker's isolated changes, ready for the caller to decide
 * whether to accept them into the shared tree.
 */
export interface WorktreeApplyRequest {
	jobId: string;
	workerIndex: number;
	agentName: string;
	changedFiles: string[];
	insertions: number;
	deletions: number;
	/** Changed files that fell outside the worker's declared ownership globs (empty if none declared, or none violated). */
	ownershipViolations: string[];
}

export interface WorkflowRuntime {
	settings: SubagentSettings;
	onWorkerSpawn?: (workerIndex: number, pid: number, sessionMarker: string) => void;
	onWorkerExit?: (workerIndex: number) => void;
	/** Spend ceiling for this workflow. Absent means the user configured none. */
	budget?: BudgetSpec;
	/** Ask the user to accept a worker's isolated changes. Absent means no UI: never auto-apply. */
	confirmWorktreeApply?: (request: WorktreeApplyRequest) => Promise<boolean>;
	/** Open an ask/answer channel for a worker, returning its directory. Absent means no channel. */
	askChannelFor?: (workerIndex: number) => string | undefined;
	/**
	 * Transport used to run each worker. Absent means the default one-shot
	 * transport: one child process per worker, exiting when it is done. A
	 * persistent transport keeps its children alive between prompts instead.
	 */
	workerTransport?: WorkerTransport;
}

export function oneLineDescription(description: string | undefined, task: string): string {
	const source = description?.trim() || task;
	const oneLine = source.replace(/\s+/g, " ").trim() || "Delegated task";
	return oneLine.length > DESCRIPTION_LIMIT ? `${oneLine.slice(0, DESCRIPTION_LIMIT - 1).trimEnd()}…` : oneLine;
}

export function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1000000).toFixed(1)}M`;
}

export function formatUsageStats(usage: Usage, turns = 0, model?: string, effort?: string): string {
	const parts: string[] = [];
	if (turns) parts.push(`${turns} turn${turns > 1 ? "s" : ""}`);
	parts.push(`↑${formatTokens(usage.input)}`, `↓${formatTokens(usage.output)}`);
	if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
	if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
	parts.push(`tok:${formatTokens(usage.totalTokens)}`);
	if (usage.cost.total) parts.push(`$${usage.cost.total.toFixed(4)}`);
	if (model) parts.push(effort ? `${model}:${effort}` : model);
	else if (effort) parts.push(`effort:${effort}`);
	return parts.join(" ");
}

export function aggregateResultUsage(results: SingleResult[]): Usage {
	return aggregatePiUsage(results.map((result) => result.usage));
}

export function isFailedResult(result: SingleResult): boolean {
	return result.failure !== undefined;
}

export function getResultOutput(result: SingleResult): string {
	const base = getFinalOutput(result.messages) || (result.failure ? result.failure.message : "(no output)");
	return result.worktreeOutcome ? `${base}\n\n[${result.worktreeOutcome}]` : base;
}

export function getWorkflowFailureReason(result: SubagentToolResult): string | undefined {
	// A workflow that declared itself completed is completed, even if individual
	// workers failed: a quorum job that met its target must not be recorded as a
	// failed job because one of its siblings died.
	if (result.details?.workflowStatus === "completed") return undefined;
	return result.details?.failureReason ?? result.details?.results.find(isFailedResult)?.failure?.message;
}

export function formatWorkflowContent(details: SubagentDetails, byteLimit = COMPLETION_OUTPUT_CAP): string {
	return formatWorkflowResponse(
		details.mode,
		details.results.map((result, index) => ({
			agent: result.agent,
			step: result.step,
			response: getResultOutput(result),
			failureReason: result.failure?.message,
			retrievalHint:
				details.mode === "parallel" && details.jobId
					? `Full response: call subagent_result with jobId ${details.jobId} and worker ${index + 1}`
					: undefined,
		})),
		byteLimit,
		details.failureReason,
	);
}
