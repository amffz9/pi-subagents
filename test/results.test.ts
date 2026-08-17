import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantMessage, Message, Usage } from "@earendil-works/pi-ai";
import { aggregateUsage, collectUsage, emptyUsage, getFinalOutput, getResponseModel, tailOutputLines } from "../src/results.ts";

function usage(overrides: Partial<Usage> = {}): Usage {
	return {
		...emptyUsage(),
		...overrides,
		cost: { ...emptyUsage().cost, ...overrides.cost },
	};
}

function assistant(content: AssistantMessage["content"], messageUsage = emptyUsage()): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-completions",
		provider: "openai",
		model: "test-model",
		usage: messageUsage,
		stopReason: "stop",
		timestamp: 0,
	};
}

test("emptyUsage initializes every Usage metric", () => {
	assert.deepEqual(emptyUsage(), {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cacheWrite1h: 0,
		reasoning: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	});
});

test("aggregateUsage sums every metric and does not mutate its inputs", () => {
	const first = usage({
		input: 10,
		output: 20,
		cacheRead: 30,
		cacheWrite: 40,
		cacheWrite1h: 5,
		reasoning: 6,
		totalTokens: 100,
		cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10 },
	});
	const second = usage({
		input: 11,
		output: 21,
		cacheRead: 31,
		cacheWrite: 41,
		cacheWrite1h: 7,
		reasoning: 8,
		totalTokens: 101,
		cost: { input: 1.1, output: 2.1, cacheRead: 3.1, cacheWrite: 4.1, total: 10.4 },
	});

	assert.deepEqual(aggregateUsage([first, second]), {
		input: 21,
		output: 41,
		cacheRead: 61,
		cacheWrite: 81,
		cacheWrite1h: 12,
		reasoning: 14,
		totalTokens: 201,
		cost: { input: 2.1, output: 4.1, cacheRead: 6.1, cacheWrite: 8.1, total: 20.4 },
	});
	assert.equal(first.cost.total, 10);
});

test("aggregateUsage handles an empty iterable and absent optional breakdowns", () => {
	const withoutBreakdowns = usage();
	delete withoutBreakdowns.cacheWrite1h;
	delete withoutBreakdowns.reasoning;

	assert.deepEqual(aggregateUsage([]), emptyUsage());
	assert.deepEqual(aggregateUsage(new Set([withoutBreakdowns])), emptyUsage());
});

test("collectUsage includes usage from nested tool results but counts only assistant turns", () => {
	const messages: Message[] = [
		{ role: "user", content: "question", timestamp: 0 },
		assistant([{ type: "text", text: "first" }], usage({ input: 5, output: 2, totalTokens: 7 })),
		{
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "tool",
			content: [{ type: "text", text: "tool output" }],
			usage: usage({
				input: 99,
				output: 8,
				cacheRead: 7,
				cacheWrite: 6,
				cacheWrite1h: 5,
				reasoning: 4,
				totalTokens: 120,
				cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10 },
			}),
			isError: false,
			timestamp: 0,
		},
		assistant([{ type: "text", text: "second" }], usage({ input: 3, output: 4, totalTokens: 7 })),
	];

	assert.deepEqual(collectUsage(messages), {
		turns: 2,
		usage: usage({
			input: 107,
			output: 14,
			cacheRead: 7,
			cacheWrite: 6,
			cacheWrite1h: 5,
			reasoning: 4,
			totalTokens: 134,
			cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10 },
		}),
	});
});

test("getResponseModel prefers the actual response model", () => {
	assert.equal(getResponseModel(assistant([], emptyUsage())), "test-model");
	assert.equal(getResponseModel({ ...assistant([], emptyUsage()), responseModel: "actual-model" }), "actual-model");
});

test("expanded previews preserve the end of subagent output", () => {
	assert.equal(tailOutputLines("oldest\nolder\nnewer\nlatest", 2), "newer\nlatest");
	assert.equal(tailOutputLines("only", 20), "only");
});

test("getFinalOutput concatenates all text blocks from only the latest assistant message", () => {
	const messages: Message[] = [
		assistant([{ type: "text", text: "older" }]),
		{ role: "user", content: "continue", timestamp: 0 },
		assistant([
			{ type: "thinking", thinking: "internal" },
			{ type: "text", text: "first " },
			{ type: "toolCall", id: "call-1", name: "tool", arguments: {} },
			{ type: "text", text: "second" },
		]),
		{ role: "toolResult", toolCallId: "call-1", toolName: "tool", content: [], isError: false, timestamp: 0 },
	];

	assert.equal(getFinalOutput(messages), "first second");
	assert.equal(getFinalOutput([{ role: "user", content: "only user", timestamp: 0 }]), "");
	assert.equal(getFinalOutput([assistant([{ type: "toolCall", id: "call-2", name: "tool", arguments: {} }])]), "");
});
