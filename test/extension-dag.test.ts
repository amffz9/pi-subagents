/**
 * Phase 5 workflow features, driven end to end through the real spawn path:
 * task dependencies with named outputs, quorum, retries, and role routing.
 *
 * The unit-level rules live in test/scheduler.test.ts, test/retry.test.ts and
 * test/roles.test.ts. What this file guarantees is the wiring: that a
 * dependency's real output reaches its dependent's prompt, that a refused
 * graph spawns nothing at all, that a met quorum stops the rest, that only
 * retryable failures are retried, and that a role's model reaches the child's
 * argv.
 *
 * The fake child is a POSIX shebang executable spawned with shell:false, so
 * this whole file is skipped on Windows.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import subagentExtension from "../src/index.ts";

const FAKE_PI_PATH = fileURLToPath(new URL("./helpers/fake-pi.mjs", import.meta.url));
const IS_WINDOWS = process.platform === "win32";

interface Loaded {
	tools: Map<string, any>;
	notices: string[];
}

interface SpawnRecord {
	argv: string[];
	stdin: string;
	cwd: string;
}

interface Sandbox {
	root: string;
	logPath: string;
	/** Every child spawned so far, in spawn order. */
	spawns: () => SpawnRecord[];
}

function loadExtension(): Loaded {
	const tools = new Map<string, any>();
	const notices: string[] = [];
	subagentExtension({
		registerTool(definition: any) {
			tools.set(definition.name, definition);
		},
		registerCommand() {},
		registerMessageRenderer() {},
		on() {},
		appendEntry() {},
		sendMessage() {},
	} as any);
	return { tools, notices };
}

function context(loaded: Loaded): any {
	return {
		cwd: process.cwd(),
		mode: "tui",
		hasUI: true,
		isProjectTrusted: () => true,
		isIdle: () => true,
		modelRegistry: { find: () => undefined },
		sessionManager: { getSessionId: () => "parent", getEntries: () => [] },
		ui: {
			setStatus() {},
			setWidget() {},
			notify(text: string) {
				loaded.notices.push(text);
			},
			confirm: async () => true,
		},
	};
}

interface SandboxOptions {
	/** Extra environment for the spawned children. */
	env?: Record<string, string>;
	/** Written verbatim into pi-subagents.json alongside piCommand. */
	settings?: Record<string, unknown>;
	/** Agent frontmatter lines (e.g. a model) for the "helper" agent. */
	agentFrontmatter?: string;
}

async function withSandbox(
	options: SandboxOptions,
	run: (loaded: Loaded, ctx: any, sandbox: Sandbox) => Promise<void>,
): Promise<void> {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-dag-"));
	const agentsDir = path.join(root, "agents");
	fs.mkdirSync(agentsDir, { recursive: true });
	fs.writeFileSync(
		path.join(agentsDir, "helper.md"),
		`---\nname: helper\ndescription: helps\n${options.agentFrontmatter ?? ""}---\nPrompt`,
	);
	fs.writeFileSync(
		path.join(root, "pi-subagents.json"),
		JSON.stringify({ piCommand: FAKE_PI_PATH, ...options.settings }),
	);
	const logPath = path.join(root, "spawns.log");

	const previous = new Map<string, string | undefined>();
	const setEnv = (key: string, value: string | undefined) => {
		if (!previous.has(key)) previous.set(key, process.env[key]);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	};
	setEnv("PI_CODING_AGENT_DIR", root);
	setEnv("FAKE_PI_LOG", logPath);
	// Never inherit another suite's behaviour switches.
	for (const key of ["FAKE_PI_HANG", "FAKE_PI_HANG_IF_TASK_CONTAINS", "FAKE_PI_ASK", "FAKE_PI_MESSAGES", "FAKE_PI_ECHO_TASK", "FAKE_PI_FAIL_IF_TASK_CONTAINS", "FAKE_PI_ATTEMPTS_FILE", "FAKE_PI_FAIL_ATTEMPTS"]) {
		setEnv(key, undefined);
	}
	for (const [key, value] of Object.entries(options.env ?? {})) setEnv(key, value);

	const loaded = loadExtension();
	const spawns = (): SpawnRecord[] => {
		if (!fs.existsSync(logPath)) return [];
		return fs
			.readFileSync(logPath, "utf8")
			.split("\n")
			.filter((line) => line.trim())
			.map((line) => JSON.parse(line) as SpawnRecord);
	};
	try {
		await run(loaded, context(loaded), { root, logPath, spawns });
	} finally {
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		fs.rmSync(root, { recursive: true, force: true });
	}
}

function runJob(loaded: Loaded, ctx: any, params: Record<string, unknown>): Promise<any> {
	return loaded.tools
		.get("subagent")
		.execute("call-1", { background: false, ...params }, new AbortController().signal, undefined, ctx);
}

function resultFor(details: any, index: number): any {
	return details.results[index];
}

test("a dependent task receives its dependency's real output, and runs after it", { skip: IS_WINDOWS }, async () => {
	await withSandbox({ env: { FAKE_PI_ECHO_TASK: "1" } }, async (loaded, ctx, sandbox) => {
		const result = await runJob(loaded, ctx, {
			tasks: [
				{ agent: "helper", task: "summarize the parser", id: "summary" },
				{ agent: "helper", task: "review this summary: {outputs.summary}", needs: ["summary"] },
			],
		});

		assert.equal(result.details.workflowStatus, "completed");
		const spawns = sandbox.spawns();
		assert.equal(spawns.length, 2, "both tasks should have run");
		// The producer must have gone first: the consumer's prompt cannot exist
		// until the producer's answer does.
		assert.match(spawns[0].stdin, /summarize the parser/);
		assert.match(
			spawns[1].stdin,
			/review this summary: echo: Task: summarize the parser/,
			`the placeholder should carry the dependency's actual output, got: ${spawns[1].stdin}`,
		);
		assert.doesNotMatch(spawns[1].stdin, /\{outputs\./, "no placeholder may survive into the child's prompt");
	});
});

test("a task whose dependency failed never runs, and says which task it was waiting on", { skip: IS_WINDOWS }, async () => {
	await withSandbox({ env: { FAKE_PI_FAIL_IF_TASK_CONTAINS: "doomed" } }, async (loaded, ctx, sandbox) => {
		const result = await runJob(loaded, ctx, {
			tasks: [
				{ agent: "helper", task: "a doomed piece of work", id: "producer" },
				{ agent: "helper", task: "depends on {outputs.producer}", needs: ["producer"] },
				{ agent: "helper", task: "unrelated independent work" },
			],
		});

		assert.equal(result.details.workflowStatus, "failed");
		assert.equal(resultFor(result.details, 0).failure.kind, "exit");
		const skipped = resultFor(result.details, 1);
		assert.equal(skipped.failure.kind, "dependency");
		assert.match(skipped.failure.message, /producer/, "the skipped task should name what it was waiting on");
		assert.equal(resultFor(result.details, 2).failure, undefined, "an unrelated branch must still run");

		const stdins = sandbox.spawns().map((record) => record.stdin);
		assert.equal(stdins.length, 2, `only the producer and the independent task should spawn, saw ${stdins.length}`);
		assert.ok(!stdins.some((stdin) => stdin.includes("depends on")), "the dependent task must never be spawned");
	});
});

test("an unresolvable dependency refuses the whole job before spawning anything", { skip: IS_WINDOWS }, async () => {
	await withSandbox({}, async (loaded, ctx, sandbox) => {
		const result = await runJob(loaded, ctx, {
			tasks: [
				{ agent: "helper", task: "first", id: "a" },
				{ agent: "helper", task: "second", needs: ["nonexistent"] },
			],
		});

		assert.equal(result.details.workflowStatus, "failed");
		assert.equal(resultFor(result.details, 0).failure.kind, "config");
		assert.match(result.details.failureReason, /nonexistent/);
		assert.deepEqual(sandbox.spawns(), [], "a graph that cannot run must cost nothing");
	});
});

test("a dependency cycle is refused before spawning anything", { skip: IS_WINDOWS }, async () => {
	await withSandbox({}, async (loaded, ctx, sandbox) => {
		const result = await runJob(loaded, ctx, {
			tasks: [
				{ agent: "helper", task: "first", id: "a", needs: ["b"] },
				{ agent: "helper", task: "second", id: "b", needs: ["a"] },
			],
		});

		assert.equal(result.details.workflowStatus, "failed");
		assert.match(result.details.failureReason, /cycle|circular/i);
		assert.deepEqual(sandbox.spawns(), []);
	});
});

test("a met quorum completes the job and stops the tasks that had not run", { skip: IS_WINDOWS }, async () => {
	await withSandbox({ env: { FAKE_PI_FAIL_IF_TASK_CONTAINS: "attempt-c" } }, async (loaded, ctx) => {
		const result = await runJob(loaded, ctx, {
			tasks: [
				{ agent: "helper", task: "attempt-a" },
				{ agent: "helper", task: "attempt-b" },
				{ agent: "helper", task: "attempt-c" },
			],
			quorum: 2,
		});

		// Two good answers were all the job asked for, so a third worker failing
		// must not make the job a failure.
		assert.equal(result.details.workflowStatus, "completed");
		assert.equal(result.details.failureReason, undefined);
		const succeeded = result.details.results.filter((entry: any) => entry.failure === undefined).length;
		assert.ok(succeeded >= 2, `expected at least the quorum to succeed, saw ${succeeded}`);
	});
});

test("reaching the quorum stops the siblings that are still running", { skip: IS_WINDOWS }, async () => {
	await withSandbox(
		// The stragglers would run until the deadline; the quorum is what has to
		// end them, and the deadline is only here so a regression fails instead of
		// hanging the test runner.
		{ env: { FAKE_PI_HANG_IF_TASK_CONTAINS: "straggler" }, settings: { workerDeadlineMs: 8000 } },
		async (loaded, ctx) => {
			const startedAt = Date.now();
			const result = await runJob(loaded, ctx, {
				tasks: [
					{ agent: "helper", task: "quick-a" },
					{ agent: "helper", task: "quick-b" },
					{ agent: "helper", task: "straggler-c" },
					{ agent: "helper", task: "straggler-d" },
				],
				quorum: 2,
			});
			const elapsed = Date.now() - startedAt;

			assert.equal(result.details.workflowStatus, "completed");
			assert.ok(elapsed < 5000, `the job should end when the quorum is met, not at the deadline (took ${elapsed}ms)`);
			for (const index of [2, 3]) {
				const stopped = resultFor(result.details, index);
				assert.equal(stopped.failure?.kind, "cancelled", `worker ${index + 1} should have been stopped, got ${JSON.stringify(stopped.failure)}`);
				assert.match(stopped.failure.message, /quorum of 2/);
			}
		},
	);
});

test("a quorum larger than the task list is refused before spawning anything", { skip: IS_WINDOWS }, async () => {
	await withSandbox({}, async (loaded, ctx, sandbox) => {
		const result = await runJob(loaded, ctx, {
			tasks: [{ agent: "helper", task: "only one" }],
			quorum: 3,
		});

		assert.equal(result.details.workflowStatus, "failed");
		assert.match(result.details.failureReason, /quorum/);
		assert.deepEqual(sandbox.spawns(), []);
	});
});

test("a transient failure is retried up to the allowance and the eventual success is reported", { skip: IS_WINDOWS }, async () => {
	await withSandbox({}, async (loaded, ctx, sandbox) => {
		const attemptsFile = path.join(sandbox.root, "attempts");
		process.env.FAKE_PI_ATTEMPTS_FILE = attemptsFile;
		process.env.FAKE_PI_FAIL_ATTEMPTS = "2";

		const result = await runJob(loaded, ctx, { agent: "helper", task: "flaky work", retries: 2 });

		assert.equal(result.details.workflowStatus, "completed");
		assert.equal(resultFor(result.details, 0).retryCount, 2, "the result should record how many retries it took");
		assert.equal(sandbox.spawns().length, 3, "two failures plus the successful attempt");
	});
});

test("retries stop at the allowance and the last failure is what gets reported", { skip: IS_WINDOWS }, async () => {
	await withSandbox({}, async (loaded, ctx, sandbox) => {
		const attemptsFile = path.join(sandbox.root, "attempts");
		process.env.FAKE_PI_ATTEMPTS_FILE = attemptsFile;
		process.env.FAKE_PI_FAIL_ATTEMPTS = "99";

		const result = await runJob(loaded, ctx, { agent: "helper", task: "always fails", retries: 1 });

		assert.equal(result.details.workflowStatus, "failed");
		assert.equal(resultFor(result.details, 0).failure.kind, "exit");
		assert.equal(sandbox.spawns().length, 2, "the first attempt plus one retry, and no more");
	});
});

test("a worker that ran out of time is not retried, however many retries were allowed", { skip: IS_WINDOWS }, async () => {
	await withSandbox(
		{ env: { FAKE_PI_HANG: "1" }, settings: { workerDeadlineMs: 400 } },
		async (loaded, ctx, sandbox) => {
			const result = await runJob(loaded, ctx, { agent: "helper", task: "hangs forever", retries: 3 });

			assert.equal(result.details.workflowStatus, "failed");
			assert.equal(resultFor(result.details, 0).failure.kind, "timeout");
			// Retrying a wall-clock timeout only buys the same timeout again, at
			// double the cost — the policy must refuse it.
			assert.equal(sandbox.spawns().length, 1, "a timeout must not be retried");
		},
	);
});

test("a role the user mapped overrides the agent's own model, and an unmapped role changes nothing", { skip: IS_WINDOWS }, async () => {
	await withSandbox(
		{
			agentFrontmatter: "model: agent/own-model\n",
			settings: { roles: { reviewer: { model: "user/routed-model" } } },
		},
		async (loaded, ctx, sandbox) => {
			await runJob(loaded, ctx, { agent: "helper", task: "routed", role: "reviewer" });
			await runJob(loaded, ctx, { agent: "helper", task: "unmapped", role: "not-configured" });
			await runJob(loaded, ctx, { agent: "helper", task: "plain" });

			const models = sandbox.spawns().map((record) => {
				const at = record.argv.indexOf("--model");
				return at >= 0 ? record.argv[at + 1] : undefined;
			});
			assert.deepEqual(
				models,
				["user/routed-model", "agent/own-model", "agent/own-model"],
				"only a role the user configured may change the model",
			);
		},
	);
});
