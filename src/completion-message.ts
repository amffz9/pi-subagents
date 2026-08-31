import type { Usage } from "@earendil-works/pi-ai";
import type { SubagentJobMode, SubagentJobStatus } from "./jobs.ts";
import { truncateModelOutput } from "./output.ts";
import { formatWorkflowResponse } from "./workflow-content.ts";

/**
 * How a finished background job reaches the main agent.
 *
 * "notify" is the default: the TUI reports the job, but nothing enters the
 * model's context and no turn is triggered, so N finishing jobs can no longer
 * produce N unsolicited answers. "nextTurn" attaches one bounded summary to
 * the user's next turn without waking the agent. "resume" is the only policy
 * that may wake it, and only once: every resume workflow started by the same
 * parent turn shares one barrier and delivers a single synthesis packet.
 */
export type CompletionPolicy = "notify" | "nextTurn" | "resume";

/** Policies a caller may request. */
export const COMPLETION_POLICIES = ["notify", "nextTurn", "resume"] as const;

/** Per-worker excerpt retained for a finished job. */
export const SUMMARY_BYTE_LIMIT = 2 * 1024;

export interface CompletionResultInput {
	agent: string;
	step?: number;
	response: string;
	failureReason?: string;
	usage: Usage;
	turns: number;
	model?: string;
	effort?: string;
}

export interface BoundedResultSummary {
	agent: string;
	step?: number;
	/** Bounded excerpt of the worker's final response, never a message trace. */
	text: string;
	/** Size of the untruncated response so a reader knows what was clipped. */
	byteTotal: number;
	truncated: boolean;
	failureReason?: string;
	usage: Usage;
	turns: number;
	model?: string;
	effort?: string;
}

/**
 * Bound every worker response before it can reach a session entry. Completion
 * message details persist verbatim into the session file, so full child
 * transcripts must never travel in them; those stay in memory behind
 * subagent_result.
 */
export function buildResultSummaries(
	results: readonly CompletionResultInput[],
	byteLimit = SUMMARY_BYTE_LIMIT,
): BoundedResultSummary[] {
	return results.map((result) => {
		const text = truncateModelOutput(result.response, byteLimit, "is available through subagent_result");
		return {
			agent: result.agent,
			step: result.step,
			text,
			byteTotal: Buffer.byteLength(result.response, "utf8"),
			truncated: text !== result.response,
			failureReason: result.failureReason,
			usage: result.usage,
			turns: result.turns,
			model: result.model,
			effort: result.effort,
		};
	});
}

export interface SynthesisEntry {
	jobId: string;
	status: SubagentJobStatus;
	mode: SubagentJobMode;
	summaries: readonly BoundedResultSummary[];
	error?: string;
}

/**
 * Build the single packet a resume barrier delivers. Every workflow started by
 * one parent turn is reported together precisely so the agent synthesizes once
 * instead of answering again per completion.
 */
export function buildSynthesisContent(entries: readonly SynthesisEntry[], byteLimit: number): string {
	if (entries.length === 0) return "No delegated subagent work finished.";
	const header =
		entries.length === 1
			? "The subagent work you delegated has finished. Answer the original request using its result below.\n\n"
			: `${entries.length} subagent workflows you delegated have finished. Answer the original request by synthesizing their results below; do not repeat their work.\n\n`;
	const separator = "\n\n---\n\n";
	const framing = Buffer.byteLength(header, "utf8") + Buffer.byteLength(separator, "utf8") * (entries.length - 1);
	const share = Math.max(0, Math.floor((byteLimit - framing) / entries.length));
	const sections = entries.map((entry) =>
		buildCompletionContent({
			jobId: entry.jobId,
			status: entry.status,
			mode: entry.mode,
			summaries: entry.summaries,
			error: entry.error,
			byteLimit: share,
		}),
	);
	return truncateModelOutput(
		`${header}${sections.join(separator)}`,
		byteLimit,
		"is available through subagent_result",
	);
}

export interface CompletionContentOptions {
	jobId: string;
	status: SubagentJobStatus;
	mode: SubagentJobMode;
	summaries: readonly BoundedResultSummary[];
	error?: string;
	byteLimit: number;
}

/**
 * Build the bounded text a nextTurn completion delivers to the main agent.
 * The result never exceeds byteLimit, including its own framing: the job
 * heading is budgeted like everything else rather than added on top.
 */
export function buildCompletionContent(options: CompletionContentOptions): string {
	const bound = (content: string) =>
		truncateModelOutput(content, options.byteLimit, "is available through subagent_result");
	if (options.summaries.length === 0) {
		return bound(`Subagent background job ${options.jobId} ${options.status}: ${options.error || "No result was returned."}`);
	}
	const prefix = `Subagent background job ${options.jobId} ${options.status}.\n\n`;
	const body = formatWorkflowResponse(
		options.mode,
		options.summaries.map((summary, index) => ({
			agent: summary.agent,
			step: summary.step,
			response: summary.text,
			failureReason: summary.failureReason,
			retrievalHint: `Full response: call subagent_result with jobId ${options.jobId} and worker ${index + 1}`,
		})),
		Math.max(0, options.byteLimit - Buffer.byteLength(prefix, "utf8")),
		options.error,
	);
	return bound(`${prefix}${body}`);
}
