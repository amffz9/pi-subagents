import assert from "node:assert/strict";
import * as fs from "node:fs";
import test from "node:test";
import { createTemporaryPromptFile, createWorkerArgs } from "../src/worker-invocation.ts";

test("child invocation uses Pi's ephemeral session mode with a stable ID", () => {
	const args = createWorkerArgs({
		sessionId: "pi-sa-stable-id",
		reporterPath: "/extension/child-reporter.ts",
		model: "anthropic/claude-haiku",
		effort: "low",
		tools: ["read", "grep"],
		promptFile: "/tmp/prompt.md",
		task: "Inspect the repository",
	});
	assert.deepEqual(args, [
		"--mode", "json", "-p", "--no-session", "--session-id", "pi-sa-stable-id",
		"--extension", "/extension/child-reporter.ts", "--model", "anthropic/claude-haiku",
		"--thinking", "low", "--tools", "read,grep", "--append-system-prompt", "/tmp/prompt.md",
		"Task: Inspect the repository",
	]);
	assert.ok(!args.includes("--session-dir"));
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
