import type { AssistantMessage, Message, Usage } from "@earendil-works/pi-ai";

/** Creates a Usage value whose every reported metric is zero. */
export function emptyUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cacheWrite1h: 0,
		reasoning: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/** Adds every Usage metric, including optional provider-specific breakdowns. */
export function aggregateUsage(usages: Iterable<Usage>): Usage {
	const total = emptyUsage();
	for (const usage of usages) {
		total.input += usage.input;
		total.output += usage.output;
		total.cacheRead += usage.cacheRead;
		total.cacheWrite += usage.cacheWrite;
		total.cacheWrite1h! += usage.cacheWrite1h ?? 0;
		total.reasoning! += usage.reasoning ?? 0;
		total.totalTokens += usage.totalTokens;
		total.cost.input += usage.cost.input;
		total.cost.output += usage.cost.output;
		total.cost.cacheRead += usage.cost.cacheRead;
		total.cost.cacheWrite += usage.cost.cacheWrite;
		total.cost.total += usage.cost.total;
	}
	return total;
}

/** Collects assistant and tool-execution usage; only assistant messages count as turns. */
export function collectUsage(messages: Iterable<Message>): { usage: Usage; turns: number } {
	const usages: Usage[] = [];
	let turns = 0;
	for (const message of messages) {
		if (message.role === "assistant") {
			turns++;
			usages.push(message.usage);
		} else if (message.role === "toolResult" && message.usage) {
			usages.push(message.usage);
		}
	}
	return { usage: aggregateUsage(usages), turns };
}

/** Returns the model that actually produced an assistant response. */
export function getResponseModel(message: AssistantMessage): string {
	return message.responseModel ?? message.model;
}

/** Returns all text blocks from the most recent assistant message, or an empty string. */
export function getFinalOutput(messages: readonly Message[]): string {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message.role === "assistant") {
			return message.content
				.filter((part): part is Extract<(typeof message.content)[number], { type: "text" }> => part.type === "text")
				.map((part) => part.text)
				.join("");
		}
	}
	return "";
}

/** Keeps the final logical lines of output for compact expanded previews. */
export function tailOutputLines(output: string, maxLines: number): string {
	const lines = output.split("\n");
	return lines.slice(-Math.max(1, Math.floor(maxLines))).join("\n");
}

// Descriptive aliases for consumers that prefer operation-oriented names.
export const zeroUsage = emptyUsage;
export const combineUsage = aggregateUsage;
export const collectUsageAndTurns = collectUsage;
export const getFinalAssistantResponse = getFinalOutput;
