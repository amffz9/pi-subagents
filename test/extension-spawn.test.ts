/**
 * End-to-end coverage of the real spawn path.
 *
 * Every other test stubs the child process out via `piCommand`, so nothing
 * else exercises what actually reaches `spawn`. This file points
 * `piCommand` at test/helpers/fake-pi.mjs — a directly executable fake `pi`
 * binary — and verifies three Phase 0 fixes only observable end-to-end:
 *
 *   1. Children are launched with the four `--no-*` isolation flags.
 *   2. The task travels on the child's stdin, never argv.
 *   3. A per-worker wall-clock deadline terminates a hung child with a
 *      "timeout" failure kind.
 *
 * The fake script is a POSIX shebang executable spawned with shell:false, so
 * this whole file is skipped on Windows.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import subagentExtension from "../src/index.ts";

const FAKE_PI_PATH = fileURLToPath(new URL("./helpers/fake-pi.mjs", import.meta.url));
const IS_WINDOWS = process.platform === "win32";

interface LoadedExtension {
	tools: Map<string, any>;
}

function loadExtension(): LoadedExtension {
	const tools = new Map<string, any>();
	subagentExtension({
		registerTool(definition: any) {
			tools.set(definition.name, definition);
		},
		registerMessageRenderer() {},
		registerCommand() {},
		on() {},
		appendEntry() {},
		sendMessage() {},
	} as any);
	return { tools };
}

function context(overrides: Record<string, unknown> = {}): any {
	return {
		cwd: process.cwd(),
		mode: "tui",
		hasUI: false,
		isProjectTrusted: () => true,
		modelRegistry: { find: () => undefined },
		ui: { setWidget() {}, setStatus() {}, notify() {}, confirm: async () => true },
		...overrides,
	};
}

interface FakePiRecord {
	argv: string[];
	stdin: string;
	cwd: string;
}

function readFakePiLog(logPath: string): FakePiRecord[] {
	if (!fs.existsSync(logPath)) return [];
	const contents = fs.readFileSync(logPath, "utf8");
	return contents
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean)
		.map((line) => JSON.parse(line) as FakePiRecord);
}

interface Sandbox {
	root: string;
	logPath: string;
	writeSettings(settings: Record<string, unknown>): void;
}

/**
 * Set up an isolated PI_CODING_AGENT_DIR with a "echo-agent" user agent and
 * a pi-subagents.json pointing piCommand at the fake pi binary, and set
 * FAKE_PI_LOG so the spawned (env-inheriting) child logs there. Restores
 * both env vars and removes the temp dir in `finally`, matching the pattern
 * in test/extension-policy.test.ts and test/extension-completion.test.ts.
 */
async function withSandbox(settingsOverrides: Record<string, unknown>, run: (sandbox: Sandbox) => Promise<void>): Promise<void> {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-spawn-"));
	const logPath = path.join(root, "fake-pi.log");
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	const previousFakePiLog = process.env.FAKE_PI_LOG;
	const previousFakePiHang = process.env.FAKE_PI_HANG;

	const agentsDir = path.join(root, "agents");
	fs.mkdirSync(agentsDir, { recursive: true });
	fs.writeFileSync(path.join(agentsDir, "echo-agent.md"), "---\nname: echo-agent\ndescription: test agent\n---\nPrompt");

	const writeSettings = (overrides: Record<string, unknown>) => {
		fs.writeFileSync(path.join(root, "pi-subagents.json"), JSON.stringify({ piCommand: FAKE_PI_PATH, ...overrides }));
	};
	writeSettings(settingsOverrides);

	process.env.PI_CODING_AGENT_DIR = root;
	process.env.FAKE_PI_LOG = logPath;
	delete process.env.FAKE_PI_HANG;

	try {
		await run({ root, logPath, writeSettings });
	} finally {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		if (previousFakePiLog === undefined) delete process.env.FAKE_PI_LOG;
		else process.env.FAKE_PI_LOG = previousFakePiLog;
		if (previousFakePiHang === undefined) delete process.env.FAKE_PI_HANG;
		else process.env.FAKE_PI_HANG = previousFakePiHang;
		fs.rmSync(root, { recursive: true, force: true });
	}
}

test("isolation flags reach the real spawned child, alongside --extension", { skip: IS_WINDOWS }, async () => {
	await withSandbox({}, async (sandbox) => {
		const { tools } = loadExtension();
		const result = await tools.get("subagent").execute(
			"call-1",
			{ agent: "echo-agent", task: "check the flags", background: false },
			new AbortController().signal,
			undefined,
			context(),
		);

		assert.equal(result.details.workflowStatus, "completed");
		const [record] = readFakePiLog(sandbox.logPath);
		assert.ok(record, "fake pi should have logged an invocation");
		for (const flag of ["--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files"]) {
			assert.ok(record.argv.includes(flag), `expected argv to include ${flag}, got ${JSON.stringify(record.argv)}`);
		}
		assert.ok(record.argv.includes("--extension"), "the child-reporter must still be passed under --no-extensions");
	});
});

test("the task travels on stdin, never argv", { skip: IS_WINDOWS }, async () => {
	await withSandbox({}, async (sandbox) => {
		const { tools } = loadExtension();
		const distinctiveToken = "TASK-TOKEN-9f3c2a7d";
		const result = await tools.get("subagent").execute(
			"call-1",
			{ agent: "echo-agent", task: `do something with ${distinctiveToken}`, background: false },
			new AbortController().signal,
			undefined,
			context(),
		);

		assert.equal(result.details.workflowStatus, "completed");
		const [record] = readFakePiLog(sandbox.logPath);
		assert.ok(record, "fake pi should have logged an invocation");
		assert.ok(record.stdin.includes(distinctiveToken), "the distinctive token should reach stdin");
		for (const arg of record.argv) {
			assert.ok(!arg.includes(distinctiveToken), `argv entry leaked the task: ${arg}`);
		}
	});
});

test("a large task (200 KB) survives on stdin without touching argv", { skip: IS_WINDOWS }, async () => {
	await withSandbox({}, async (sandbox) => {
		const { tools } = loadExtension();
		const largeToken = "X".repeat(200 * 1024);
		const result = await tools.get("subagent").execute(
			"call-1",
			{ agent: "echo-agent", task: `large payload: ${largeToken}`, background: false },
			new AbortController().signal,
			undefined,
			context(),
		);

		assert.equal(result.details.workflowStatus, "completed");
		const [record] = readFakePiLog(sandbox.logPath);
		assert.ok(record, "fake pi should have logged an invocation");
		assert.ok(record.stdin.includes(largeToken), "the large task should arrive intact on stdin");
		for (const arg of record.argv) {
			assert.ok(!arg.includes(largeToken), "argv entry must never carry the large task (ARG_MAX regression)");
		}
	});
});

test("the child's response and runtime metadata are returned to the caller", { skip: IS_WINDOWS }, async () => {
	await withSandbox({}, async () => {
		const { tools } = loadExtension();
		const result = await tools.get("subagent").execute(
			"call-1",
			{ agent: "echo-agent", task: "say hello", background: false },
			new AbortController().signal,
			undefined,
			context(),
		);

		assert.equal(result.details.workflowStatus, "completed");
		assert.match(result.content[0].text, /fake reply from fake-pi/);
		const single = result.details.results[0];
		assert.ok(single.turns >= 1, "the fake message_end should count as at least one turn");
		assert.equal(single.selectedProvider, "fake");
		assert.equal(single.selectedModel, "fake-model");
		assert.ok(single.usage.totalTokens >= 2);
	});
});

test("a wall-clock deadline terminates a hung child with a timeout failure", { skip: IS_WINDOWS, timeout: 15_000 }, async () => {
	await withSandbox({ workerDeadlineMs: 500 }, async () => {
		process.env.FAKE_PI_HANG = "1";
		const { tools } = loadExtension();
		const started = Date.now();
		const result = await tools.get("subagent").execute(
			"call-1",
			{ agent: "echo-agent", task: "hang forever", background: false },
			new AbortController().signal,
			undefined,
			context(),
		);
		const elapsedMs = Date.now() - started;

		assert.ok(elapsedMs < 10_000, `expected the deadline to resolve well under the test timeout, took ${elapsedMs}ms`);
		assert.equal(result.details.workflowStatus, "failed");
		assert.equal(result.details.results[0].failure?.kind, "timeout");
	});
});
