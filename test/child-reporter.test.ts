import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

const cliPath = fileURLToPath(new URL("../node_modules/@earendil-works/pi-coding-agent/dist/cli.js", import.meta.url));
const reporterPath = fileURLToPath(new URL("../src/child-reporter.ts", import.meta.url));

test("child reporter emits the effective runtime effort over the metadata pipe", { timeout: 15_000 }, async () => {
	const child = spawn(
		process.execPath,
		[
			cliPath,
			"--mode",
			"json",
			"-p",
			"--no-session",
			"--no-extensions",
			"--extension",
			reporterPath,
			"--no-skills",
			"--no-prompt-templates",
			"--no-context-files",
		],
		{ stdio: ["ignore", "ignore", "pipe", "pipe"] },
	);
	let metadata = "";
	let stderr = "";
	child.stdio[3]!.on("data", (data) => (metadata += data.toString()));
	child.stderr!.on("data", (data) => (stderr += data.toString()));
	const code = await new Promise<number | null>((resolve, reject) => {
		child.once("error", reject);
		child.once("close", resolve);
	});
	assert.equal(code, 0, stderr);
	const event = JSON.parse(metadata.trim()) as { type: string; effort: string; model?: string; provider?: string };
	assert.equal(event.type, "subagent-runtime");
	assert.ok(["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(event.effort));
});
