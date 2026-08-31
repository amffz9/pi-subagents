import type { SubagentJobMode } from "./jobs.ts";
import { MAX_OUTPUT_LINES, truncateModelOutput } from "./output.ts";

export interface WorkflowResponse {
	agent: string;
	step?: number;
	response: string;
	failureReason?: string;
	retrievalHint?: string;
}

/** Replace `{previous}` literally, preserving replacement-text dollar sequences. */
export function replacePreviousPlaceholder(task: string, previousOutput: string): string {
	return task.split("{previous}").join(previousOutput);
}

/**
 * Replace `{outputs.<id>}` with a named dependency's output, literally (same
 * dollar-sequence safety as above). A placeholder naming an id that produced
 * nothing is left untouched rather than blanked: a task that literally wants
 * to talk about "{outputs.foo}" keeps its text, and a genuine typo stays
 * visible in the prompt instead of silently vanishing.
 */
export function replaceOutputPlaceholders(task: string, outputs: ReadonlyMap<string, string>): string {
	let replaced = task;
	for (const [id, output] of outputs) {
		replaced = replaced.split(`{outputs.${id}}`).join(output);
	}
	return replaced;
}

function truncateUtf8Prefix(value: string, byteLimit: number): string {
	const bytes = Buffer.from(value, "utf8");
	if (bytes.length <= byteLimit) return value;
	const decoder = new TextDecoder("utf-8", { fatal: true });
	for (let end = byteLimit; end >= Math.max(0, byteLimit - 3); end--) {
		try {
			return decoder.decode(bytes.subarray(0, end));
		} catch {
			// Move to the previous complete UTF-8 code point.
		}
	}
	return "";
}

function formatParallelResponses(responses: WorkflowResponse[], byteLimit: number): string {
	const separator = "\n\n---\n\n";
	const separatorBytes = Buffer.byteLength(separator, "utf8");
	const totalSeparatorBytes = separatorBytes * Math.max(0, responses.length - 1);
	const reservedSeparatorBytes = Math.min(Math.max(0, byteLimit), totalSeparatorBytes);
	const responseBytes = Math.max(0, byteLimit - reservedSeparatorBytes);
	const baseBudget = Math.floor(responseBytes / responses.length);
	let extraBytes = responseBytes % responses.length;
	let remainingSeparatorBytes = reservedSeparatorBytes;
	const hintedResponses = responses.filter((response) => response.retrievalHint).length;
	const structuralLines = responses.length * 2 + Math.max(0, responses.length - 1) * 4 + hintedResponses * 2;
	const responseLineBudget = Math.max(3, Math.floor((MAX_OUTPUT_LINES - structuralLines) / responses.length));

	return responses
		.map((result, index) => {
			const budget = baseBudget + (extraBytes-- > 0 ? 1 : 0);
			const agentLabel = result.agent.replace(/\s+/g, " ").trim();
			const failureLabel = result.failureReason?.replace(/\s+/g, " ").trim();
			const heading = `### ${agentLabel}${failureLabel ? ` — failed: ${failureLabel}` : ""}`;
			const prefix = `${heading}\n\n`;
			const suffix = result.retrievalHint ? `\n\n[${result.retrievalHint}]` : "";
			// Reserve the retrieval handle first, then cap headings so unusually
			// long names or failure reasons cannot consume the entire worker share.
			const visibleSuffix = truncateUtf8Prefix(suffix, budget);
			const afterSuffix = Math.max(0, budget - Buffer.byteLength(visibleSuffix, "utf8"));
			const prefixBudget = Math.min(afterSuffix, 1024, Math.max(0, Math.floor(afterSuffix / 3)));
			const visiblePrefix = truncateUtf8Prefix(prefix, prefixBudget);
			const responseBudget = Math.max(
				0,
				budget - Buffer.byteLength(visiblePrefix, "utf8") - Buffer.byteLength(visibleSuffix, "utf8"),
			);
			const response = truncateModelOutput(
				result.response,
				responseBudget,
				"is available through subagent_result",
				responseLineBudget,
			);
			const section = `${visiblePrefix}${response}${visibleSuffix}`;

			if (index === 0) return section;
			const visibleSeparator = truncateUtf8Prefix(separator, remainingSeparatorBytes);
			remainingSeparatorBytes -= Buffer.byteLength(visibleSeparator, "utf8");
			return `${visibleSeparator}${section}`;
		})
		.join("");
}

/** Build model-visible workflow content from final agent responses only. */
export function formatWorkflowResponse(
	mode: SubagentJobMode,
	responses: WorkflowResponse[],
	byteLimit: number,
	fallbackFailureReason?: string,
): string {
	let content: string;
	if (responses.length === 0) {
		content = fallbackFailureReason ?? "No subagent results.";
	} else if (mode === "single") {
		const result = responses[0];
		content = result.failureReason
			? `Subagent ${result.agent} failed: ${result.failureReason}\n\n${result.response}`
			: result.response;
	} else if (mode === "chain") {
		const result = responses[responses.length - 1];
		content = result.failureReason
			? `Subagent chain failed at step ${result.step} (${result.agent}): ${result.failureReason}\n\n${result.response}`
			: result.response;
	} else {
		return formatParallelResponses(responses, byteLimit);
	}
	return truncateModelOutput(content, byteLimit, "was clipped");
}
