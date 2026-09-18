import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import subagentExtension from "../src/index.ts";
import { STATE_ENTRY_TYPE, type SubagentsState } from "../src/state.ts";
import { createWorktree } from "../src/workspace/worktree.ts";

const COMPLETION_MESSAGE_TYPE = "subagent-completion";

interface SentMessage {
	message: any;
	options: any;
}

interface Loaded {
	tools: Map<string, any>;
	sent: SentMessage[];
	notices: string[];
	entries: any[];
	handlers: Map<string, any>;
}

function loadExtension(): Loaded {
	const tools = new Map<string, any>();
	const sent: SentMessage[] = [];
	const notices: string[] = [];
	const entries: any[] = [];
	const handlers = new Map<string, any>();
	subagentExtension({
		registerTool(definition: any) {
			tools.set(definition.name, definition);
		},
		registerMessageRenderer() {},
		registerCommand() {},
		on(event: string, handler: any) {
			handlers.set(event, handler);
		},
		appendEntry(customType: string, data: unknown) {
			entries.push({ type: "custom", customType, data: structuredClone(data) });
		},
		sendMessage(message: any, options: any) {
			sent.push({ message, options });
		},
	} as any);
	return { tools, sent, notices, entries, handlers };
}

function context(loaded: Loaded, overrides: Record<string, unknown> = {}): any {
	return {
		cwd: process.cwd(),
		mode: "tui",
		hasUI: true,
		isProjectTrusted: () => true,
		isIdle: () => true,
		modelRegistry: { find: () => undefined },
		sessionManager: { getSessionId: () => "parent-session", getEntries: () => [] },
		ui: {
			setStatus() {},
			notify(text: string) {
				loaded.notices.push(text);
			},
			confirm: async () => true,
		},
		...overrides,
	};
}

async function withTempAgentDir(run: () => Promise<void>): Promise<void> {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-durability-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = root;
	try {
		await run();
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		fs.rmSync(root, { recursive: true, force: true });
	}
}

/** Start a job that fails fast on an unknown agent, so no child is spawned. */
async function startJob(loaded: Loaded, ctx: any, params: Record<string, unknown> = {}): Promise<any> {
	return loaded.tools.get("subagent").execute(
		"call-start",
		{ agent: "missing-agent", task: "delegated work", ...params },
		new AbortController().signal,
		undefined,
		ctx,
	);
}

function waitFor(loaded: Loaded, jobIds: string[]): Promise<any> {
	return loaded.tools.get("subagent_wait").execute("call-wait", { jobIds }, undefined);
}

async function waitForFinished(loaded: Loaded, jobIds: string[], timeoutMs = 5000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const states = await Promise.all(
			jobIds.map((jobId) => loaded.tools.get("subagent_result").execute("poll", { jobId }, undefined)),
		);
		if (states.every((result) => / is (completed|failed|cancelled)\./.test(result.content[0].text))) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error(`Timed out waiting for jobs: ${jobIds.join(", ")}`);
}

function latestSnapshot(loaded: Loaded): SubagentsState | undefined {
	for (let index = loaded.entries.length - 1; index >= 0; index--) {
		if (loaded.entries[index].customType === STATE_ENTRY_TYPE) return loaded.entries[index].data as SubagentsState;
	}
	return undefined;
}

test("a resume barrier delivers one synthesis turn for several jobs", async () => {
	await withTempAgentDir(async () => {
		const loaded = loadExtension();
		// The agent is mid-turn while it issues the delegations, so the first job
		// finishes before the second is even registered — the ordering that used to
		// open the barrier early and strand the second result.
		let idle = false;
		const ctx = context(loaded, { isIdle: () => idle });
		const first = await startJob(loaded, ctx, { completion: "resume" });
		const second = await startJob(loaded, ctx, { completion: "resume" });
		await waitForFinished(loaded, [first.details.jobId, second.details.jobId]);
		assert.equal(loaded.sent.length, 0, "nothing may be delivered while the turn is still running");

		idle = true;
		loaded.handlers.get("agent_settled")?.({});

		// Two finished jobs, one delivery — the duplicate-answer regression.
		assert.equal(loaded.sent.length, 1);
		assert.equal(loaded.sent[0].options.deliverAs, "followUp");
		assert.equal(loaded.sent[0].options.triggerTurn, true);
		const content = loaded.sent[0].message.content as string;
		assert.match(content, new RegExp(first.details.jobId));
		assert.match(content, new RegExp(second.details.jobId));
	});
});

test("the resume acknowledgement claims the answer and asks the agent to stop", async () => {
	await withTempAgentDir(async () => {
		const loaded = loadExtension();
		const result = await startJob(loaded, context(loaded), { completion: "resume" });

		assert.equal(result.terminate, true);
		assert.match(result.content[0].text, /owns the final answer/i);
		assert.match(result.content[0].text, /do not answer it now/i);
	});
});

test("a resume result is downgraded, not triggered, once the user has moved on", async () => {
	await withTempAgentDir(async () => {
		const loaded = loadExtension();
		const ctx = context(loaded);
		const started = await startJob(loaded, ctx, { completion: "resume" });
		// The user asks for something else before the delegation finishes.
		loaded.handlers.get("input")?.({ source: "interactive", text: "something else" });
		await waitForFinished(loaded, [started.details.jobId]);

		assert.equal(loaded.sent.length, 1);
		assert.equal(loaded.sent[0].options.deliverAs, "nextTurn");
		assert.notEqual(loaded.sent[0].options.triggerTurn, true);
	});
});

test("a resume result waits for a safe moment while the agent is busy", async () => {
	await withTempAgentDir(async () => {
		const loaded = loadExtension();
		let idle = false;
		const ctx = context(loaded, { isIdle: () => idle });
		const started = await startJob(loaded, ctx, { completion: "resume" });
		await waitForFinished(loaded, [started.details.jobId]);
		assert.equal(loaded.sent.length, 0);

		idle = true;
		loaded.handlers.get("agent_settled")?.({});
		assert.equal(loaded.sent.length, 1);
		assert.equal(loaded.sent[0].options.triggerTurn, true);

		// Settling again must not deliver the same result twice.
		loaded.handlers.get("agent_settled")?.({});
		assert.equal(loaded.sent.length, 1);
	});
});

test("background jobs are persisted and their processes released when they finish", async () => {
	await withTempAgentDir(async () => {
		const loaded = loadExtension();
		const ctx = context(loaded);
		const started = await startJob(loaded, ctx, { completion: "notify" });
		await waitFor(loaded, [started.details.jobId]);
		await loaded.handlers.get("session_shutdown")?.({});

		const snapshot = latestSnapshot(loaded);
		assert.ok(snapshot, "expected a durable snapshot to be written");
		const record = snapshot!.workflows.find((workflow) => workflow.id === started.details.jobId);
		assert.ok(record, "expected the workflow to be recorded");
		assert.equal(record!.status, "failed");
		assert.deepEqual(snapshot!.leases, []);
	});
});

test("workflows running when the previous session died are restored as interrupted", async () => {
	await withTempAgentDir(async () => {
		const loaded = loadExtension();
		const priorState: SubagentsState = {
			version: 1,
			seq: 4,
			workflows: [
				{
					id: "sa-prior",
					mode: "single",
					policy: "notify",
					description: "work from a dead session",
					status: "running",
					createdAt: 1,
					workers: [{ index: 0, agent: "scout", description: "scout", status: "running", attempts: [] }],
				},
			],
			outbox: [],
			leases: [],
		};
		const entries = [{ type: "custom", customType: STATE_ENTRY_TYPE, data: priorState }];
		await loaded.handlers.get("session_start")({ reason: "startup" }, context(loaded, {
			sessionManager: { getSessionId: () => "s", getEntries: () => entries },
		}));

		const snapshot = latestSnapshot(loaded);
		assert.ok(snapshot);
		const restored = snapshot!.workflows.find((workflow) => workflow.id === "sa-prior");
		assert.equal(restored?.status, "interrupted");
		assert.equal(restored?.workers[0].status, "interrupted");
		assert.ok(loaded.notices.some((notice) => /did not survive/.test(notice)));
	});
});

test("a packet already in the transcript is never delivered twice", async () => {
	await withTempAgentDir(async () => {
		const loaded = loadExtension();
		const priorState: SubagentsState = {
			version: 1,
			seq: 2,
			workflows: [],
			// Recorded as mid-send when the previous process died.
			outbox: [
				{
					id: "pkt-turn-0",
					workflowIds: ["sa-1"],
					policy: "resume",
					state: "delivering",
					createdAt: 1,
					content: "already delivered",
				},
			],
			leases: [],
		};
		const entries = [
			{ type: "custom", customType: STATE_ENTRY_TYPE, data: priorState },
			{
				type: "message",
				message: { role: "custom", customType: COMPLETION_MESSAGE_TYPE, details: { packetId: "pkt-turn-0" } },
			},
		];
		await loaded.handlers.get("session_start")({ reason: "resume" }, context(loaded, {
			sessionManager: { getSessionId: () => "s", getEntries: () => entries },
		}));

		assert.deepEqual(loaded.sent, []);
		const packet = latestSnapshot(loaded)?.outbox.find((entry) => entry.id === "pkt-turn-0");
		assert.equal(packet?.state, "consumed");
	});
});

test("a send that never reached the transcript is retried without triggering a turn", async () => {
	await withTempAgentDir(async () => {
		const loaded = loadExtension();
		const priorState: SubagentsState = {
			version: 1,
			seq: 2,
			workflows: [],
			outbox: [
				{
					id: "pkt-turn-9",
					workflowIds: ["sa-9"],
					policy: "resume",
					state: "delivering",
					createdAt: 1,
					content: "lost in a crash",
				},
			],
			leases: [],
		};
		const entries = [{ type: "custom", customType: STATE_ENTRY_TYPE, data: priorState }];
		await loaded.handlers.get("session_start")({ reason: "startup" }, context(loaded, {
			sessionManager: { getSessionId: () => "s", getEntries: () => entries },
		}));

		assert.equal(loaded.sent.length, 1);
		// A packet restored from a dead process must never wake the agent: the
		// request it belonged to is over.
		assert.equal(loaded.sent[0].options.deliverAs, "nextTurn");
		assert.notEqual(loaded.sent[0].options.triggerTurn, true);
	});
});

test("a fork never reaps the leases its source session may still be using", async () => {
	await withTempAgentDir(async () => {
		const loaded = loadExtension();
		const priorState: SubagentsState = {
			version: 1,
			seq: 3,
			workflows: [],
			outbox: [],
			// A pid that exists (this very process) with a marker that cannot match.
			leases: [
				{
					pid: process.pid,
					workflowId: "sa-fork",
					workerIndex: 0,
					startedAt: 1,
					sessionMarker: "pi-sa-marker-that-does-not-match",
				},
			],
		};
		const entries = [{ type: "custom", customType: STATE_ENTRY_TYPE, data: priorState }];
		await loaded.handlers.get("session_start")({ reason: "fork" }, context(loaded, {
			sessionManager: { getSessionId: () => "s", getEntries: () => entries },
		}));

		assert.deepEqual(latestSnapshot(loaded)?.leases, []);
		assert.ok(!loaded.notices.some((notice) => /orphaned/.test(notice)));
	});
});

function gitAvailable(): boolean {
	return spawnSync("git", ["--version"], { shell: false }).status === 0;
}

/** A repository with one commit, plus the sha to base worktrees on. */
function initRepo(dir: string): string {
	const env = {
		...process.env,
		GIT_AUTHOR_NAME: "Test",
		GIT_AUTHOR_EMAIL: "test@example.com",
		GIT_COMMITTER_NAME: "Test",
		GIT_COMMITTER_EMAIL: "test@example.com",
	};
	const git = (args: string[]): string => {
		const result = spawnSync("git", args, { cwd: dir, shell: false, encoding: "utf8", env, timeout: 15_000 });
		if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
		return result.stdout;
	};
	fs.mkdirSync(dir, { recursive: true });
	git(["init", "-b", "main"]);
	git(["config", "user.email", "test@example.com"]);
	git(["config", "user.name", "Test"]);
	fs.writeFileSync(path.join(dir, "a.txt"), "one\n");
	git(["add", "-A"]);
	git(["commit", "-m", "init"]);
	return git(["rev-parse", "HEAD"]).trim();
}

function stateWith(...workflowIds: string[]): SubagentsState {
	return {
		version: 1,
		seq: 1,
		workflows: workflowIds.map((id) => ({
			id,
			mode: "single",
			policy: "notify",
			description: "worktree work",
			status: "running",
			createdAt: 1,
			workers: [{ index: 0, agent: "fixer", description: "fixer", status: "running", attempts: [] }],
		})),
		outbox: [],
		leases: [],
	};
}

test("session start cleans up the previous session's empty worktrees but keeps unapplied work", async (t) => {
	if (!gitAvailable()) return t.skip("git is not available");
	await withTempAgentDir(async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-reap-"));
		try {
			const repo = path.join(root, "repo");
			const baseSha = initRepo(repo);
			const empty = createWorktree({ repoRoot: repo, jobId: "sa-empty", workerIndex: 0, baseSha });
			const dirty = createWorktree({ repoRoot: repo, jobId: "sa-dirty", workerIndex: 0, baseSha });
			assert.equal(empty.created && dirty.created, true);
			if (!empty.created || !dirty.created) return;
			fs.writeFileSync(path.join(dirty.path, "worker-output.txt"), "never applied\n");

			const loaded = loadExtension();
			const entries = [{ type: "custom", customType: STATE_ENTRY_TYPE, data: stateWith("sa-empty", "sa-dirty") }];
			await loaded.handlers.get("session_start")({ reason: "startup" }, context(loaded, {
				cwd: repo,
				sessionManager: { getSessionId: () => "s", getEntries: () => entries },
			}));

			assert.equal(fs.existsSync(empty.path), false, "a worktree with nothing in it should be cleaned up");
			assert.equal(fs.existsSync(dirty.path), true, "a worktree holding unapplied work must survive");
			assert.ok(
				loaded.notices.some((notice) => notice.includes(dirty.path)),
				`the kept worktree's path should be reported; notices: ${JSON.stringify(loaded.notices)}`,
			);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});

test("a fork never reaps worktrees, which its source session may still be writing into", async (t) => {
	if (!gitAvailable()) return t.skip("git is not available");
	await withTempAgentDir(async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-reap-fork-"));
		try {
			const repo = path.join(root, "repo");
			const baseSha = initRepo(repo);
			const live = createWorktree({ repoRoot: repo, jobId: "sa-live", workerIndex: 0, baseSha });
			assert.equal(live.created, true);
			if (!live.created) return;

			const loaded = loadExtension();
			const entries = [{ type: "custom", customType: STATE_ENTRY_TYPE, data: stateWith("sa-live") }];
			await loaded.handlers.get("session_start")({ reason: "fork" }, context(loaded, {
				cwd: repo,
				sessionManager: { getSessionId: () => "s", getEntries: () => entries },
			}));

			assert.equal(fs.existsSync(live.path), true, "a fork must leave its source session's worktrees alone");
			live.remove();
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
