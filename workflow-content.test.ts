import assert from "node:assert/strict";
import test from "node:test";
import { formatWorkflowResponse } from "./workflow-content.ts";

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

test("failed workflows include the concrete reason", () => {
	const content = formatWorkflowResponse(
		"chain",
		[{ agent: "reviewer", step: 2, response: "partial answer", failureReason: "provider rate limited" }],
		cap,
	);
	assert.match(content, /failed at step 2/);
	assert.match(content, /provider rate limited/);
});
