import assert from "node:assert/strict";
import test from "node:test";
import type { Usage } from "@earendil-works/pi-ai";
import {
	buildCompletionContent,
	buildResultSummaries,
	type CompletionResultInput,
} from "../src/completion-message.ts";
import { emptyUsage } from "../src/results.ts";

function usage(overrides: Partial<Usage> = {}): Usage {
	return { ...emptyUsage(), ...overrides };
}

function result(overrides: Partial<CompletionResultInput> = {}): CompletionResultInput {
	return {
		agent: "worker",
		response: "final answer",
		usage: usage(),
		turns: 1,
		...overrides,
	};
}

test("buildResultSummaries leaves a short response untouched", () => {
	const [summary] = buildResultSummaries([result({ response: "short response" })]);
	assert.equal(summary.text, "short response");
	assert.equal(summary.truncated, false);
	assert.equal(summary.byteTotal, Buffer.byteLength("short response", "utf8"));
});

test("buildResultSummaries bounds text to the byte limit and reports the full size", () => {
	const response = "x".repeat(1000);
	const [summary] = buildResultSummaries([result({ response })], 50);
	assert.ok(Buffer.byteLength(summary.text, "utf8") <= 50);
	assert.equal(summary.truncated, true);
	assert.equal(summary.byteTotal, 1000);
	assert.notEqual(summary.text, response);
});

test("buildResultSummaries clips multi-byte responses without a replacement character", () => {
	const response = "🧭".repeat(5000);
	const [summary] = buildResultSummaries([result({ response })], 100);
	assert.ok(Buffer.byteLength(summary.text, "utf8") <= 100);
	assert.equal(summary.truncated, true);
	assert.doesNotMatch(summary.text, /�/);
});

test("summaries carry only the declared summary fields, never a message trace", () => {
	const [summary] = buildResultSummaries([result()]);
	const keys = Object.keys(summary);
	assert.ok(!keys.includes("messages"));
	assert.ok(!keys.includes("stderr"));
	assert.ok(!keys.includes("task"));
	assert.deepEqual(
		[...keys].sort(),
		["agent", "byteTotal", "effort", "failureReason", "model", "step", "text", "truncated", "turns", "usage"].sort(),
	);
});

test("buildResultSummaries preserves per-worker usage, turns, model, effort, step, and failureReason", () => {
	const workerUsage = usage({ input: 12, output: 34, totalTokens: 46 });
	const [summary] = buildResultSummaries([
		result({
			agent: "reviewer",
			step: 3,
			usage: workerUsage,
			turns: 5,
			model: "anthropic/claude-haiku",
			effort: "high",
			failureReason: "provider rate limited",
		}),
	]);
	assert.equal(summary.agent, "reviewer");
	assert.equal(summary.step, 3);
	assert.deepEqual(summary.usage, workerUsage);
	assert.equal(summary.turns, 5);
	assert.equal(summary.model, "anthropic/claude-haiku");
	assert.equal(summary.effort, "high");
	assert.equal(summary.failureReason, "provider rate limited");
});

test("buildCompletionContent returns the error text when there are no summaries", () => {
	const content = buildCompletionContent({
		jobId: "job-1",
		status: "failed",
		mode: "single",
		summaries: [],
		error: "worker crashed",
		byteLimit: 1024,
	});
	assert.equal(content, "Subagent background job job-1 failed: worker crashed");
});

test("buildCompletionContent falls back to a generic message when no summaries and no error", () => {
	const content = buildCompletionContent({
		jobId: "job-2",
		status: "failed",
		mode: "single",
		summaries: [],
		byteLimit: 1024,
	});
	assert.equal(content, "Subagent background job job-2 failed: No result was returned.");
});

test("buildCompletionContent includes the job id and status", () => {
	const [summary] = buildResultSummaries([result()]);
	const content = buildCompletionContent({
		jobId: "job-3",
		status: "completed",
		mode: "single",
		summaries: [summary],
		byteLimit: 1024,
	});
	assert.match(content, /Subagent background job job-3 completed\./);
});

test("buildCompletionContent includes a subagent_result retrieval hint per worker in parallel mode", () => {
	const summaries = buildResultSummaries([
		result({ agent: "one", response: "first" }),
		result({ agent: "two", response: "second" }),
		result({ agent: "three", response: "third" }),
	]);
	const content = buildCompletionContent({
		jobId: "job-4",
		status: "completed",
		mode: "parallel",
		summaries,
		byteLimit: 10 * 1024,
	});
	assert.match(content, /call subagent_result with jobId job-4 and worker 1/);
	assert.match(content, /call subagent_result with jobId job-4 and worker 2/);
	assert.match(content, /call subagent_result with jobId job-4 and worker 3/);
});

test("buildCompletionContent never exceeds the given byte limit with a tiny limit", () => {
	const summaries = buildResultSummaries([result({ response: "x".repeat(10_000) })]);
	const content = buildCompletionContent({
		jobId: "job-5",
		status: "completed",
		mode: "parallel",
		summaries,
		byteLimit: 40,
	});
	assert.ok(Buffer.byteLength(content, "utf8") <= 40);
});

test("buildCompletionContent never exceeds the given byte limit with many workers", () => {
	const summaries = buildResultSummaries(
		Array.from({ length: 25 }, (_, index) => result({ agent: `worker-${index}`, response: "y".repeat(5000) })),
	);
	const content = buildCompletionContent({
		jobId: "job-6",
		status: "completed",
		mode: "parallel",
		summaries,
		byteLimit: 512,
	});
	assert.ok(Buffer.byteLength(content, "utf8") <= 512);
});
