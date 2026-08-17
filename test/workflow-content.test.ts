import assert from "node:assert/strict";
import test from "node:test";
import { formatWorkflowResponse, replacePreviousPlaceholder } from "../src/workflow-content.ts";

const cap = 50 * 1024;

test("single workflows return only the final agent response", () => {
	assert.equal(formatWorkflowResponse("single", [{ agent: "worker", response: "final answer" }], cap), "final answer");
});

test("chains expose only the final step response", () => {
	const content = formatWorkflowResponse(
		"chain",
		[
			{ agent: "scout", step: 1, response: "internal discovery" },
			{ agent: "reviewer", step: 2, response: "final reviewed answer" },
		],
		cap,
	);
	assert.equal(content, "final reviewed answer");
	assert.doesNotMatch(content, /internal discovery/);
});

test("parallel workflows include one final response per worker and no internal trace", () => {
	const content = formatWorkflowResponse(
		"parallel",
		[
			{ agent: "one", response: "first final" },
			{ agent: "two", response: "second final" },
		],
		cap,
	);
	assert.match(content, /### one\n\nfirst final/);
	assert.match(content, /### two\n\nsecond final/);
});

test("parallel workflows reserve output space for every worker", () => {
	const byteLimit = 160;
	const content = formatWorkflowResponse(
		"parallel",
		[
			{ agent: "first", response: "x".repeat(10_000) },
			{ agent: "second", response: "later worker final response" },
		],
		byteLimit,
	);
	assert.ok(Buffer.byteLength(content, "utf8") <= byteLimit);
	assert.match(content, /### second\n\nlater worker final response/);
});

test("parallel workflows preserve the global line cap", () => {
	const response = Array.from({ length: 3000 }, (_, index) => `line-${index}`).join("\n");
	const content = formatWorkflowResponse(
		"parallel",
		Array.from({ length: 8 }, (_, index) => ({ agent: `worker-${index}`, response })),
		cap,
	);
	assert.ok(content.split("\n").length <= 2000);
	for (let index = 0; index < 8; index++) assert.match(content, new RegExp(`### worker-${index}`));
});

test("parallel excerpts retain retrieval handles for large responses", () => {
	const content = formatWorkflowResponse(
		"parallel",
		[
			{ agent: "first", response: "x".repeat(100_000), retrievalHint: "retrieve job-1 worker 1" },
			{ agent: "second", response: "y".repeat(100_000), retrievalHint: "retrieve job-1 worker 2" },
		],
		1024,
	);
	assert.match(content, /retrieve job-1 worker 1/);
	assert.match(content, /retrieve job-1 worker 2/);
});

test("long parallel headings cannot erase response excerpts or retrieval handles", () => {
	const content = formatWorkflowResponse(
		"parallel",
		[
			{
				agent: "worker-" + "n".repeat(10_000),
				response: "important excerpt",
				retrievalHint: "retrieve job-1 worker 1",
			},
		],
		512,
	);
	assert.match(content, /important excerpt/);
	assert.match(content, /retrieve job-1 worker 1/);
});

test("previous placeholders are replaced literally", () => {
	const previousOutput = "$& / $' / $`";
	assert.equal(
		replacePreviousPlaceholder("Before {previous}; again {previous}; after", previousOutput),
		"Before $& / $' / $`; again $& / $' / $`; after",
	);
});

test("failed workflows include the concrete reason", () => {
	const content = formatWorkflowResponse(
		"chain",
		[{ agent: "reviewer", step: 2, response: "partial answer", failureReason: "provider rate limited" }],
		cap,
	);
	assert.match(content, /failed at step 2/);
	assert.match(content, /provider rate limited/);
});
