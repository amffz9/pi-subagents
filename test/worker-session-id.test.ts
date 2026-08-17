import assert from "node:assert/strict";
import test from "node:test";
import { createWorkerSessionId } from "../src/worker-session-id.ts";

const config = {
	cwd: "/work/project",
	parentSessionId: "parent-123",
	agentName: "scout",
	systemPrompt: "Inspect the repository.",
	model: "anthropic/claude-haiku",
	tools: ["read", "grep"],
};

test("worker session IDs are deterministic, safe, and bounded", () => {
	const id = createWorkerSessionId(config);
	assert.equal(id, createWorkerSessionId({ ...config }));
	assert.match(id, /^[A-Za-z0-9][A-Za-z0-9._-]*[A-Za-z0-9]$/);
	assert.ok(id.length <= 64);
});

test("explicit child models determine cache identity independently of the parent model", () => {
	const id = createWorkerSessionId(config);
	assert.notEqual(id, createWorkerSessionId({ ...config, model: "openai/gpt-5" }));
	// Parent model is intentionally not an input: --model fixes what the child uses.
	const parentModelChanged = { ...config, defaultProvider: "openai", defaultModel: "gpt-5" } as any;
	assert.equal(id, createWorkerSessionId(parentModelChanged));
});

test("a child without --model has one deterministic, collision-free child-default identity", () => {
	const childDefault = { ...config, model: undefined };
	assert.equal(createWorkerSessionId(childDefault), createWorkerSessionId({ ...childDefault }));
	assert.notEqual(createWorkerSessionId(childDefault), createWorkerSessionId({ ...childDefault, model: "child-default" }));
});
