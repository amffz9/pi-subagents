/**
 * The persistent-worker tool surface: keepAlive, subagent_send, subagent_stop.
 *
 * `test/transports-rpc.test.ts` covers the transport itself. This file covers
 * the extension wiring on top of it — that a keepAlive job's child is reachable
 * afterwards, that a follow-up lands on the same process, and that stopping is
 * both possible and required to release it.
 *
 * Driven through the real spawn path with a fake `pi --mode rpc`; skipped on
 * Windows, where the shebang fake cannot be spawned with shell:false.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import subagentExtension from "../src/index.ts";

const FAKE_PI_RPC_PATH = fileURLToPath(new URL("./helpers/fake-pi-rpc.mjs", import.meta.url));
const IS_WINDOWS = process.platform === "win32";

interface Loaded {
	tools: Map<string, any>;
	handlers: Map<string, any>;
	notices: string[];
}

function loadExtension(): Loaded {
	const tools = new Map<string, any>();
	const handlers = new Map<string, any>();
	subagentExtension({
		registerTool(definition: any) {
			tools.set(definition.name, definition);
		},
		registerCommand() {},
		registerMessageRenderer() {},
		on(event: string, handler: any) {
			handlers.set(event, handler);
		},
		appendEntry() {},
		sendMessage() {},
	} as any);
	return { tools, handlers, notices: [] };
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

interface Sandbox {
	logPath: string;
}

async function withSandbox(
	run: (loaded: Loaded, ctx: any, sandbox: Sandbox) => Promise<void>,
	env: Record<string, string> = {},
): Promise<void> {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-persistent-"));
	const agentsDir = path.join(root, "agents");
	fs.mkdirSync(agentsDir, { recursive: true });
	fs.writeFileSync(path.join(agentsDir, "helper.md"), "---\nname: helper\ndescription: helps\n---\nPrompt");
	fs.writeFileSync(path.join(root, "pi-subagents.json"), JSON.stringify({ piCommand: FAKE_PI_RPC_PATH }));
	const logPath = path.join(root, "rpc.log");

	const previous = new Map<string, string | undefined>();
	const setEnv = (key: string, value: string | undefined) => {
		if (!previous.has(key)) previous.set(key, process.env[key]);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	};
	setEnv("PI_CODING_AGENT_DIR", root);
	setEnv("FAKE_PI_RPC_LOG", logPath);
	for (const [key, value] of Object.entries(env)) setEnv(key, value);

	const loaded = loadExtension();
	try {
		await run(loaded, context(loaded), { logPath });
	} finally {
		// Always release children, even when an assertion failed mid-test.
		await loaded.handlers.get("session_shutdown")?.({});
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		fs.rmSync(root, { recursive: true, force: true });
	}
}

function readLog(logPath: string): any[] {
	if (!fs.existsSync(logPath)) return [];
	return fs
		.readFileSync(logPath, "utf8")
		.split("\n")
		.filter((line) => line.trim())
		.map((line) => JSON.parse(line));
}

function startJob(loaded: Loaded, ctx: any, params: Record<string, unknown>): Promise<any> {
	return loaded.tools
		.get("subagent")
		.execute("call-1", { agent: "helper", background: false, ...params }, new AbortController().signal, undefined, ctx);
}

function send(loaded: Loaded, ctx: any, jobId: string, text: string, delivery?: "followUp" | "steer"): Promise<any> {
	return loaded.tools
		.get("subagent_send")
		.execute("call-send", { jobId, text, ...(delivery ? { delivery } : {}) }, new AbortController().signal, undefined, ctx);
}

/** Poll until `check` passes or the bound elapses, so no test can hang the runner. */
async function waitUntil(check: () => boolean, timeoutMs = 8000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (check()) return true;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	return false;
}

test("a keepAlive job's worker stays reachable and keeps the same process", { skip: IS_WINDOWS }, async () => {
	await withSandbox(async (loaded, ctx, sandbox) => {
		const started = await startJob(loaded, ctx, { task: "first question", keepAlive: true });
		assert.equal(started.details.workflowStatus, "completed");

		const reply = await send(loaded, ctx, started.details.jobId, "second question");
		assert.equal(reply.details.delivered, true);
		assert.match(reply.content[0].text, /second question/, "the follow-up should reach the worker");

		const log = readLog(sandbox.logPath);
		const prompts = log.filter((entry) => entry.kind === "received" && entry.command?.type === "prompt");
		assert.equal(prompts.length, 2, `both prompts should have reached the child, saw ${prompts.length}`);
		const pids = new Set(log.map((entry) => entry.pid));
		assert.equal(pids.size, 1, `the follow-up must reuse the same child process, saw pids ${[...pids].join(",")}`);
	});
});

test("a job started without keepAlive cannot be continued, and says so", { skip: IS_WINDOWS }, async () => {
	await withSandbox(async (loaded, ctx) => {
		const started = await startJob(loaded, ctx, { task: "one shot" });

		const reply = await send(loaded, ctx, started.details.jobId, "are you still there?");
		assert.equal(reply.details.delivered, false);
		assert.match(reply.content[0].text, /No persistent subagent job/);
		assert.match(reply.content[0].text, /keepAlive/, "the message should say how to get a continuable job");
	});
});

test("subagent_send names the live persistent jobs when given an unknown id", { skip: IS_WINDOWS }, async () => {
	await withSandbox(async (loaded, ctx) => {
		const started = await startJob(loaded, ctx, { task: "first", keepAlive: true });

		const reply = await send(loaded, ctx, "sa-does-not-exist", "hello");
		assert.equal(reply.details.delivered, false);
		assert.match(reply.content[0].text, new RegExp(started.details.jobId), "an unknown id should point at the real ones");
	});
});

test("subagent_stop releases a persistent job, after which it can no longer be continued", { skip: IS_WINDOWS }, async () => {
	await withSandbox(async (loaded, ctx) => {
		const started = await startJob(loaded, ctx, { task: "first", keepAlive: true });
		const jobId = started.details.jobId;

		const stopped = await loaded.tools
			.get("subagent_stop")
			.execute("call-stop", { jobId }, new AbortController().signal, undefined, ctx);
		assert.equal(stopped.details.stopped, true);

		const reply = await send(loaded, ctx, jobId, "still there?");
		assert.equal(reply.details.delivered, false, "a stopped job must not be continuable");
	});
});

test("subagent_stop cooperatively requests an active turn and only removes routing after cleanup", { skip: IS_WINDOWS, timeout: 15_000 }, async () => {
	await withSandbox(
		async (loaded, ctx, sandbox) => {
			const started = await loaded.tools.get("subagent").execute(
				"call-active",
				{ agent: "helper", task: "long task", background: true, keepAlive: true, completion: "notify" },
				new AbortController().signal,
				undefined,
				ctx,
			);
			const jobId = started.details.jobId;
			assert.ok(await waitUntil(() => readLog(sandbox.logPath).some((entry) => entry.kind === "received" && entry.command?.type === "prompt")));
			const stopped = await loaded.tools.get("subagent_stop").execute("call-stop", { jobId }, new AbortController().signal, undefined, ctx);
			assert.equal(stopped.details.requested, true);
			assert.equal(stopped.details.stopped, false);
			assert.match(stopped.content[0].text, /Requested cooperative stop/);
			assert.ok(await waitUntil(() => readLog(sandbox.logPath).some((entry) => entry.kind === "received" && entry.command?.type === "steer" && /stop work/.test(entry.command?.message ?? ""))));
			await new Promise((resolve) => setTimeout(resolve, 750));
			assert.equal((await send(loaded, ctx, jobId, "still there?")).details.delivered, false);
		},
		{ FAKE_PI_RPC_DELAY_MS: "500" },
	);
});

test("stopping a job that was never persistent is reported rather than pretending to succeed", { skip: IS_WINDOWS }, async () => {
	await withSandbox(async (loaded, ctx) => {
		const stopped = await loaded.tools
			.get("subagent_stop")
			.execute("call-stop", { jobId: "sa-nothing" }, new AbortController().signal, undefined, ctx);

		assert.equal(stopped.details.stopped, false);
		assert.match(stopped.content[0].text, /No persistent subagent job/);
	});
});

test("keepAlive is ignored for multi-worker jobs, which have no single worker to address", { skip: IS_WINDOWS }, async () => {
	await withSandbox(async (loaded, ctx) => {
		const started = await loaded.tools.get("subagent").execute(
			"call-1",
			{
				tasks: [
					{ agent: "helper", task: "a" },
					{ agent: "helper", task: "b" },
				],
				background: false,
				keepAlive: true,
			},
			new AbortController().signal,
			undefined,
			ctx,
		);

		const reply = await send(loaded, ctx, started.details.jobId, "which of you?");
		assert.equal(reply.details.delivered, false);
	});
});

test("session shutdown stops persistent workers so they cannot outlive the session", { skip: IS_WINDOWS }, async () => {
	await withSandbox(async (loaded, ctx) => {
		const started = await startJob(loaded, ctx, { task: "first", keepAlive: true });

		await loaded.handlers.get("session_shutdown")({});

		const reply = await send(loaded, ctx, started.details.jobId, "still there?");
		assert.equal(reply.details.delivered, false, "shutdown must release every persistent worker");
	});
});

test("a steer reaches a worker mid-turn; an idle worker is told to send a follow-up instead", { skip: IS_WINDOWS }, async () => {
	await withSandbox(
		async (loaded, ctx, sandbox) => {
			const started = await loaded.tools
				.get("subagent")
				.execute(
					"call-1",
					{ agent: "helper", task: "long task", background: true, keepAlive: true, completion: "notify" },
					new AbortController().signal,
					undefined,
					ctx,
				);
			const jobId = started.details.jobId;

			// Steering only means anything once the child is actually running the turn.
			const running = await waitUntil(() =>
				readLog(sandbox.logPath).some((entry) => entry.kind === "received" && entry.command?.type === "prompt"),
			);
			assert.ok(running, "the child should have received the prompt");

			const steered = await send(loaded, ctx, jobId, "actually, check the parser first", "steer");
			assert.equal(steered.details.delivered, true);
			assert.equal(steered.details.delivery, "steer");

			const reached = await waitUntil(() =>
				readLog(sandbox.logPath).some(
					(entry) => entry.kind === "received" && entry.command?.type === "steer" && entry.command?.message === "actually, check the parser first",
				),
			);
			assert.ok(reached, "the steer command must reach the child itself, not just the parent's stdin buffer");

			const finished = await loaded.tools.get("subagent_wait").execute("call-wait", { jobIds: [jobId] }, undefined);
			assert.match(
				JSON.stringify(finished),
				/steered: actually, check the parser first/,
				"the worker's reply should show the steer landed inside the same turn",
			);

			// Nothing is in flight now, so a steer would be swallowed by the child.
			const idle = await send(loaded, ctx, jobId, "too late", "steer");
			assert.equal(idle.details.delivered, false);
			assert.match(idle.content[0].text, /followUp/, "an unsteerable worker should be pointed at the delivery that works");
		},
		// Long enough that the parent can observe the prompt and steer inside the turn.
		{ FAKE_PI_RPC_DELAY_MS: "1500" },
	);
});
