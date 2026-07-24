import type { SubagentJobMode } from "./jobs.ts";
import { truncateModelOutput } from "./output.ts";

export interface WorkflowResponse {
	agent: string;
	step?: number;
	response: string;
	failureReason?: string;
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
		content = responses
			.map((result) => {
				const heading = `### ${result.agent}${result.failureReason ? ` — failed: ${result.failureReason}` : ""}`;
				return `${heading}\n\n${result.response}`;
			})
			.join("\n\n---\n\n");
	}
	return truncateModelOutput(content, byteLimit, "was clipped");
}
