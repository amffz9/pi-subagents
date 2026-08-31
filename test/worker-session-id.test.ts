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

test("explicit empty tools and default tools are different children and must not share an id", () => {
	const noTools = { ...config, tools: [] };
	const defaultTools = { ...config, tools: undefined };
	assert.notEqual(createWorkerSessionId(noTools), createWorkerSessionId(defaultTools));
});

test("different non-empty tool lists produce different ids", () => {
	const readOnly = { ...config, tools: ["read"] };
	const readAndGrep = { ...config, tools: ["read", "grep"] };
	assert.notEqual(createWorkerSessionId(readOnly), createWorkerSessionId(readAndGrep));
});

test("the same tool list is deterministic", () => {
	const withTools = { ...config, tools: ["read", "grep", "edit"] };
	assert.equal(createWorkerSessionId(withTools), createWorkerSessionId({ ...withTools, tools: ["read", "grep", "edit"] }));
});

test("tool order is significant to the worker session id", () => {
	const forward = { ...config, tools: ["read", "grep"] };
	const reversed = { ...config, tools: ["grep", "read"] };
	assert.notEqual(createWorkerSessionId(forward), createWorkerSessionId(reversed));
});

test("the ask channel changes cache identity because it adds a tool to the child", () => {
	const base = {
		cwd: "/repo",
		parentSessionId: "parent",
		agentName: "scout",
		systemPrompt: "prompt",
		tools: ["read", "grep"],
	};
	assert.notEqual(createWorkerSessionId(base), createWorkerSessionId({ ...base, askChannel: true }));
	// Absent and explicitly-false must agree: the default is no channel.
	assert.equal(createWorkerSessionId(base), createWorkerSessionId({ ...base, askChannel: false }));
	assert.equal(createWorkerSessionId({ ...base, askChannel: true }), createWorkerSessionId({ ...base, askChannel: true }));
});
