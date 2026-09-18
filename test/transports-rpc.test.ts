/**
 * Coverage for the persistent-worker RPC transport (src/transports/rpc.ts),
 * exercised end-to-end against test/helpers/fake-pi-rpc.mjs -- a directly
 * executable fake `pi --mode rpc` -- through the same `piCommand` settings
 * hook test/extension-spawn.test.ts uses for the one-shot transport. This
 * runs the real spawn/stdio/kill path rather than mocking the child out.
 *
 * The fake script is a POSIX shebang executable spawned with shell:false, so
 * this whole file is skipped on Windows, matching test/extension-spawn.test.ts.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { AgentConfig } from "../src/agents.ts";
import { processGroupExists } from "../src/process-tree.ts";
import { getFinalOutput } from "../src/results.ts";
import { DEFAULT_SETTINGS, type SubagentSettings } from "../src/settings.ts";
import { RpcWorkerTransport } from "../src/transports/rpc.ts";
import type { WorkerCallParams } from "../src/transports/types.ts";
import type { OnUpdateCallback, SingleResult } from "../src/workflow-types.ts";

const FAKE_PI_RPC_PATH = fileURLToPath(new URL("./helpers/fake-pi-rpc.mjs", import.meta.url));
const IS_WINDOWS = process.platform === "win32";

interface LogRecord {
	kind: string;
	pid: number;
	ts: number;
	[key: string]: unknown;
}

function readLog(logPath: string): LogRecord[] {
	if (!fs.existsSync(logPath)) return [];
	return fs
		.readFileSync(logPath, "utf8")
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean)
		.map((line) => JSON.parse(line) as LogRecord);
}

/** Poll a condition instead of sleeping a fixed interval; every wait is bounded so no test can hang the runner. */
async function poll(condition: () => boolean, options: { timeoutMs?: number; intervalMs?: number } = {}): Promise<void> {
	const timeoutMs = options.timeoutMs ?? 5000;
	const intervalMs = options.intervalMs ?? 25;
	const start = Date.now();
	while (!condition()) {
		if (Date.now() - start > timeoutMs) throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
		await new Promise((resolve) => setTimeout(resolve, intervalMs));
	}
}

/** Scope one or more env vars for the duration of `run`, restoring whatever was there before. */
async function withEnv(overrides: Record<string, string | undefined>, run: () => Promise<void>): Promise<void> {
	const previous: Record<string, string | undefined> = {};
	for (const key of Object.keys(overrides)) previous[key] = process.env[key];
	for (const [key, value] of Object.entries(overrides)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		await run();
	} finally {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

interface Sandbox {
	root: string;
	logPath: string;
}

/** An isolated temp dir plus a FAKE_PI_RPC_LOG pointed at a fresh log file inside it, so tests never share state. */
async function withSandbox(run: (sandbox: Sandbox) => Promise<void>): Promise<void> {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-rpc-"));
	const logPath = path.join(root, "log.jsonl");
	const previousLog = process.env.FAKE_PI_RPC_LOG;
	process.env.FAKE_PI_RPC_LOG = logPath;
	try {
		await run({ root, logPath });
	} finally {
		if (previousLog === undefined) delete process.env.FAKE_PI_RPC_LOG;
		else process.env.FAKE_PI_RPC_LOG = previousLog;
		fs.rmSync(root, { recursive: true, force: true });
	}
}

function makeAgent(overrides: Partial<AgentConfig> = {}): AgentConfig {
	return {
		name: "echo-agent",
		description: "test agent",
		systemPrompt: "You are a test agent.",
		source: "user",
		filePath: "/tmp/echo-agent.md",
		...overrides,
	};
}

interface ParamsOverrides {
	agent?: AgentConfig;
	task?: string;
	cwd?: string;
	signal?: AbortSignal;
	settings?: Partial<SubagentSettings>;
	onUpdate?: OnUpdateCallback;
	onCancelledResult?: (result: SingleResult) => void;
	onLifecycleFailure?: (message: string) => void;
}

function makeParams(overrides: ParamsOverrides): WorkerCallParams {
	const settings: SubagentSettings = {
		...DEFAULT_SETTINGS,
		piCommand: FAKE_PI_RPC_PATH,
		...overrides.settings,
	};
	return {
		agent: overrides.agent ?? makeAgent(),
		task: overrides.task ?? "say hello",
		description: "test",
		cwd: overrides.cwd ?? process.cwd(),
		step: undefined,
		sessionId: undefined,
		signal: overrides.signal ?? new AbortController().signal,
		runtime: { settings },
		onStart: () => {},
		onCancelledResult: overrides.onCancelledResult ?? (() => {}),
		onLifecycleFailure: overrides.onLifecycleFailure ?? (() => {}),
		onUpdate: overrides.onUpdate,
		makeDetails: (results) => ({
			mode: "single",
			agentScope: "user",
			projectAgentsDir: null,
			workflowStatus: "completed",
			results,
		}),
	};
}

test("a prompt round-trips a completed result carrying the child's reply and runtime metadata", { skip: IS_WINDOWS }, async () => {
	await withSandbox(async ({ root }) => {
		const transport = new RpcWorkerTransport();
		try {
			const result = await transport.run(makeParams({ cwd: root, task: "say hello" }));
			assert.equal(result.failure, undefined);
			assert.equal(result.exitCode, 0);
			assert.match(getFinalOutput(result.messages), /fake rpc reply/);
			assert.ok(result.turns >= 1, "the fake message_end should count as at least one turn");
			assert.equal(result.selectedProvider, "fake");
			assert.equal(result.selectedModel, "fake-model");
			assert.ok(result.usage.totalTokens >= 2);
		} finally {
			await transport.stopAll();
		}
	});
});

test("a second prompt for the same worker identity reuses the same child process", { skip: IS_WINDOWS }, async () => {
	await withSandbox(async ({ root, logPath }) => {
		const transport = new RpcWorkerTransport();
		try {
			const agent = makeAgent();
			const first = await transport.run(makeParams({ cwd: root, agent, task: "first" }));
			const second = await transport.run(makeParams({ cwd: root, agent, task: "second" }));
			assert.equal(first.failure, undefined);
			assert.equal(second.failure, undefined);
			const records = readLog(logPath);
			const spawns = records.filter((r) => r.kind === "spawn");
			const received = records.filter((r) => r.kind === "received");
			assert.equal(spawns.length, 1, "expected exactly one spawn for two prompts against the same worker identity");
			assert.equal(received.length, 2);
			assert.equal(received[0].pid, received[1].pid, "expected both prompts to reach the same child process");
		} finally {
			await transport.stopAll();
		}
	});
});

test("the child is spawned with the isolation flags and never receives the task text on argv", { skip: IS_WINDOWS }, async () => {
	await withSandbox(async ({ root, logPath }) => {
		const transport = new RpcWorkerTransport();
		try {
			const distinctiveToken = "TASK-TOKEN-9f3c2a7d";
			const result = await transport.run(makeParams({ cwd: root, task: `do something with ${distinctiveToken}` }));
			assert.equal(result.failure, undefined);
			const records = readLog(logPath);
			const spawnRecord = records.find((r) => r.kind === "spawn") as (LogRecord & { argv: string[] }) | undefined;
			assert.ok(spawnRecord, "fake rpc child should have logged a spawn record");
			for (const flag of ["--mode", "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files"]) {
				assert.ok(spawnRecord.argv.includes(flag), `expected argv to include ${flag}, got ${JSON.stringify(spawnRecord.argv)}`);
			}
			assert.ok(spawnRecord.argv.includes("rpc"), "expected --mode rpc");
			assert.ok(spawnRecord.argv.includes("--extension"), "the child-reporter must still be passed under --no-extensions");
			for (const arg of spawnRecord.argv) {
				assert.ok(!arg.includes(distinctiveToken), `argv entry leaked the task: ${arg}`);
			}
			const receivedRecord = records.find((r) => r.kind === "received") as (LogRecord & { command: { message: string } }) | undefined;
			assert.ok(
				receivedRecord?.command.message.includes(distinctiveToken),
				"the task should reach the child through the prompt message, not argv",
			);
		} finally {
			await transport.stopAll();
		}
	});
});

test("two overlapping prompts for the same worker are serialized so the second is sent only after the first settles", { skip: IS_WINDOWS }, async () => {
	await withSandbox(async ({ root, logPath }) => {
		await withEnv({ FAKE_PI_RPC_DELAY_MS: "150" }, async () => {
			const transport = new RpcWorkerTransport();
			try {
				const agent = makeAgent();
				const first = transport.run(makeParams({ cwd: root, agent, task: "first" }));
				const second = transport.run(makeParams({ cwd: root, agent, task: "second" }));
				const [firstResult, secondResult] = await Promise.all([first, second]);
				assert.equal(firstResult.failure, undefined);
				assert.equal(secondResult.failure, undefined);
				const records = readLog(logPath);
				const firstSettledIndex = records.findIndex((r) => r.kind === "emitted" && r.event === "agent_settled");
				const secondReceivedIndex = records.findIndex(
					(r) => r.kind === "received" && (r as LogRecord & { command: { message: string } }).command.message.includes("second"),
				);
				assert.ok(firstSettledIndex >= 0 && secondReceivedIndex >= 0, "expected both a settled event and a received second prompt");
				assert.ok(
					secondReceivedIndex > firstSettledIndex,
					"the second prompt must not reach the child until the first prompt's round trip settled",
				);
			} finally {
				await transport.stopAll();
			}
		});
	});
});

test("a cooperative stop steers an active turn, preserves its final response, then terminates the worker", { skip: IS_WINDOWS, timeout: 15_000 }, async () => {
	await withSandbox(async ({ root, logPath }) => {
		await withEnv({ FAKE_PI_RPC_DELAY_MS: "500" }, async () => {
			const transport = new RpcWorkerTransport();
			const run = transport.run(makeParams({ cwd: root, task: "finish safely" }));
			await poll(() => readLog(logPath).some((r) => r.kind === "received" && (r as LogRecord & { command: { type: string } }).command.type === "prompt"));
			const stop = transport.cooperativeStopAll();
			assert.equal(stop.requested, true, "an active turn should receive a cooperative request");
			const result = await run;
			assert.match(getFinalOutput(result.messages), /fake rpc reply/, "the active turn should still return its final response");
			await stop.completion;
			assert.ok(readLog(logPath).some((r) => r.kind === "received" && (r as LogRecord & { command: { type: string; message?: string } }).command.type === "steer" && (r as LogRecord & { command: { message?: string } }).command.message?.includes("stop work")), "the stop request should use the steer protocol");
		});
	});
});

test("aborting the signal while a prompt is in flight terminates the child and yields a cancelled failure", { skip: IS_WINDOWS, timeout: 15_000 }, async () => {
	await withSandbox(async ({ root, logPath }) => {
		await withEnv({ FAKE_PI_RPC_HANG: "1" }, async () => {
			const transport = new RpcWorkerTransport();
			const controller = new AbortController();
			const cancelledResults: SingleResult[] = [];
			const runPromise = transport.run(
				makeParams({
					cwd: root,
					task: "hang forever",
					signal: controller.signal,
					onCancelledResult: (result) => cancelledResults.push(result),
				}),
			);
			await poll(() => readLog(logPath).some((r) => r.kind === "hanging"));
			const pid = readLog(logPath).find((r) => r.kind === "spawn")?.pid;
			assert.ok(pid, "expected a spawn record with a pid");
			controller.abort();
			await assert.rejects(runPromise);
			assert.equal(cancelledResults.length, 1);
			assert.equal(cancelledResults[0]?.failure?.kind, "cancelled");
			await poll(() => !processGroupExists(pid as number), { timeoutMs: 10_000 });
		});
	});
});

test("a child that dies mid-prompt yields a concrete failure instead of hanging", { skip: IS_WINDOWS, timeout: 10_000 }, async () => {
	await withSandbox(async ({ root }) => {
		await withEnv({ FAKE_PI_RPC_DIE_MID_PROMPT: "1" }, async () => {
			const transport = new RpcWorkerTransport();
			try {
				const result = await transport.run(makeParams({ cwd: root, task: "die mid prompt" }));
				assert.ok(result.failure, "expected a failure result rather than a thrown rejection");
				assert.equal(result.failure?.kind, "exit");
				assert.equal(result.failure?.exitCode, 7);
				assert.ok(result.failure?.message.length, "expected a non-empty diagnostic failure message");
			} finally {
				await transport.stopAll();
			}
		});
	});
});

test("a malformed JSONL line from the child is ignored rather than fatal", { skip: IS_WINDOWS }, async () => {
	await withSandbox(async ({ root }) => {
		await withEnv({ FAKE_PI_RPC_MALFORMED_LINE: "1" }, async () => {
			const transport = new RpcWorkerTransport();
			try {
				const result = await transport.run(makeParams({ cwd: root, task: "say hello despite noise" }));
				assert.equal(result.failure, undefined);
				assert.match(getFinalOutput(result.messages), /fake rpc reply/);
			} finally {
				await transport.stopAll();
			}
		});
	});
});

test("an idle worker remains alive until explicitly stopped", { skip: IS_WINDOWS, timeout: 10_000 }, async () => {
	await withSandbox(async ({ root, logPath }) => {
		const transport = new RpcWorkerTransport();
		try {
			const result = await transport.run(makeParams({ cwd: root, task: "say hello" }));
			assert.equal(result.failure, undefined);
			const pid = readLog(logPath).find((r) => r.kind === "spawn")?.pid;
			assert.ok(pid, "expected a spawn record with a pid");
			await new Promise((resolve) => setTimeout(resolve, 250));
			assert.equal(processGroupExists(pid as number), true);
		} finally { await transport.stopAll(); }
	});
});

test("explicitly stopping the transport kills every live worker's process tree", { skip: IS_WINDOWS }, async () => {
	await withSandbox(async ({ root, logPath }) => {
		const transport = new RpcWorkerTransport();
		const result = await transport.run(makeParams({ cwd: root, task: "say hello" }));
		assert.equal(result.failure, undefined);
		const pid = readLog(logPath).find((r) => r.kind === "spawn")?.pid;
		assert.ok(pid, "expected a spawn record with a pid");
		await transport.stopAll();
		assert.equal(processGroupExists(pid as number), false);
	});
});
