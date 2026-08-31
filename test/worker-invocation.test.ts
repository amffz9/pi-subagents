import assert from "node:assert/strict";
import * as fs from "node:fs";
import test from "node:test";
import { createTaskInput, createTemporaryPromptFile, createWorkerArgs } from "../src/worker-invocation.ts";

test("child invocation uses Pi's ephemeral session mode with a stable ID", () => {
	const args = createWorkerArgs({
		sessionId: "pi-sa-stable-id",
		reporterPath: "/extension/child-reporter.ts",
		model: "anthropic/claude-haiku",
		effort: "low",
		tools: ["read", "grep"],
		promptFile: "/tmp/prompt.md",
	});
	assert.deepEqual(args, [
		"--mode", "json", "-p", "--no-session", "--session-id", "pi-sa-stable-id",
		"--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files",
		"--extension", "/extension/child-reporter.ts", "--model", "anthropic/claude-haiku",
		"--thinking", "low", "--tools", "read,grep", "--append-system-prompt", "/tmp/prompt.md",
	]);
	assert.ok(!args.includes("--session-dir"));
});

test("isolation flags are always present", () => {
	const args = createWorkerArgs({ sessionId: "pi-sa-x", reporterPath: "/extension/child-reporter.ts" });
	for (const flag of ["--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files"]) {
		assert.ok(args.includes(flag), `expected ${flag} in args`);
	}
	// --extension must still be present so the child-reporter loads despite --no-extensions.
	assert.ok(args.includes("--extension"));
});

test("an explicitly empty tools list becomes --no-tools", () => {
	const args = createWorkerArgs({ sessionId: "pi-sa-x", reporterPath: "/extension/child-reporter.ts", tools: [] });
	assert.ok(args.includes("--no-tools"));
	assert.ok(!args.includes("--tools"));
});

test("a non-empty tools list becomes --tools a,b", () => {
	const args = createWorkerArgs({ sessionId: "pi-sa-x", reporterPath: "/extension/child-reporter.ts", tools: ["a", "b"] });
	const idx = args.indexOf("--tools");
	assert.ok(idx !== -1);
	assert.equal(args[idx + 1], "a,b");
	assert.ok(!args.includes("--no-tools"));
});

test("absent tools omits both --tools and --no-tools", () => {
	const args = createWorkerArgs({ sessionId: "pi-sa-x", reporterPath: "/extension/child-reporter.ts" });
	assert.ok(!args.includes("--tools"));
	assert.ok(!args.includes("--no-tools"));
});

test("the task never appears as an argv entry", () => {
	const task = "Inspect the repository and summarize secret-looking-token-12345";
	const args = createWorkerArgs({
		sessionId: "pi-sa-stable-id",
		reporterPath: "/extension/child-reporter.ts",
		model: "anthropic/claude-haiku",
		effort: "low",
		tools: ["read", "grep"],
		promptFile: "/tmp/prompt.md",
	});
	for (const arg of args) {
		assert.ok(!arg.includes(task), `argv entry unexpectedly contains the task: ${arg}`);
		assert.ok(!arg.includes("secret-looking-token-12345"), `argv entry unexpectedly contains task content: ${arg}`);
	}
});

test("createTaskInput shapes the stdin payload like the old prompt", () => {
	assert.equal(createTaskInput("Inspect the repository"), "Task: Inspect the repository\n");
});

test("temporary prompt file is removed after the child lifecycle", async () => {
	const prompt = await createTemporaryPromptFile("reviewer", "Review carefully.");
	assert.ok(prompt);
	const dir = prompt!.path.slice(0, prompt!.path.lastIndexOf("/"));
	assert.equal(fs.readFileSync(prompt!.path, "utf8"), "Review carefully.");
	await prompt!.cleanup();
	assert.equal(fs.existsSync(dir), false);
	assert.equal(await createTemporaryPromptFile("reviewer", "   "), undefined);
});
