import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import subagentExtension from "../src/index.ts";

interface SentMessage {
	message: any;
	options: any;
}

interface LoadedExtension {
	tools: Map<string, any>;
	sent: SentMessage[];
	notices: string[];
}

function loadExtension(): LoadedExtension {
	const tools = new Map<string, any>();
	const sent: SentMessage[] = [];
	const notices: string[] = [];
	subagentExtension({
		registerTool(definition: any) {
			tools.set(definition.name, definition);
		},
		registerMessageRenderer() {},
		registerCommand() {},
		on() {},
		appendEntry() {},
		sendMessage(message: any, options: any) {
			sent.push({ message, options });
		},
	} as any);
	return { tools, sent, notices };
}

function context(loaded: LoadedExtension, overrides: Record<string, unknown> = {}): any {
	return {
		cwd: process.cwd(),
		mode: "tui",
		hasUI: true,
		isProjectTrusted: () => true,
		modelRegistry: { find: () => undefined },
		sessionManager: { getSessionId: () => "parent-session" },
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

/** Run with an empty agent directory so discovery and settings never read the developer's own. */
async function withTempAgentDir(run: () => Promise<void>): Promise<void> {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-completion-"));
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

/** Start a background job that fails fast on an unknown agent, so no child is spawned. */
async function startBackgroundJob(
	loaded: LoadedExtension,
	ctx: any,
	params: Record<string, unknown> = {},
): Promise<{ jobId: string; text: string; terminate?: boolean }> {
	const result = await loaded.tools.get("subagent").execute(
		"call-start",
		{ agent: "missing-agent", task: "delegated work", ...params },
		new AbortController().signal,
		undefined,
		ctx,
	);
	return { jobId: result.details.jobId as string, text: result.content[0].text as string, terminate: result.terminate };
}

function waitForJobs(loaded: LoadedExtension, jobIds: string[]): Promise<any> {
	return loaded.tools.get("subagent_wait").execute("call-wait", { jobIds }, undefined);
}

test("an explicit notify background job triggers no model turn", async () => {
	await withTempAgentDir(async () => {
		const loaded = loadExtension();
		const { jobId } = await startBackgroundJob(loaded, context(loaded), { completion: "notify" });
		const waited = await waitForJobs(loaded, [jobId]);

				// The regression: a completion must not reach the model on its own.
		assert.deepEqual(loaded.sent, []);
		assert.ok(loaded.notices.some((notice) => notice.includes(jobId)));
	});
});

test("several background jobs finishing cannot each provoke a separate answer", async () => {
	await withTempAgentDir(async () => {
		const loaded = loadExtension();
		const ctx = context(loaded);
		const jobIds: string[] = [];
		for (let index = 0; index < 3; index++) {
			jobIds.push((await startBackgroundJob(loaded, ctx, { completion: "notify" })).jobId);
		}
		await waitForJobs(loaded, jobIds);

		assert.equal(jobIds.length, 3);
		assert.equal(loaded.sent.length, 0);
	});
});

test("the nextTurn policy queues exactly one summary without triggering a turn", async () => {
	await withTempAgentDir(async () => {
		const loaded = loadExtension();
		const { jobId } = await startBackgroundJob(loaded, context(loaded), { completion: "nextTurn" });
		await waitForJobs(loaded, [jobId]);

		assert.equal(loaded.sent.length, 1);
		const [delivery] = loaded.sent;
		assert.equal(delivery.options.deliverAs, "nextTurn");
		// nextTurn ignores triggerTurn; it must never be requested here.
		assert.notEqual(delivery.options.triggerTurn, true);
		assert.equal(delivery.message.details.jobId, jobId);
	});
});

test("completion details carry bounded summaries instead of child transcripts", async () => {
	await withTempAgentDir(async () => {
		const loaded = loadExtension();
		const { jobId } = await startBackgroundJob(loaded, context(loaded), { completion: "nextTurn" });
		await waitForJobs(loaded, [jobId]);

		const details = loaded.sent[0].message.details;
		assert.ok(Array.isArray(details.summaries));
		assert.equal(details.summaries.length, 1);
		// Message details persist verbatim into the session file, so a full child
		// transcript must never appear in them.
		assert.equal(details.result, undefined);
		const serialized = JSON.stringify(details);
		assert.doesNotMatch(serialized, /"messages"/);
		assert.doesNotMatch(serialized, /"stderr"/);
		for (const summary of details.summaries) {
			assert.ok(!("messages" in summary));
			assert.equal(typeof summary.text, "string");
		}
	});
});

test("the background acknowledgement assigns ownership instead of inviting the agent to continue", async () => {
	await withTempAgentDir(async () => {
		const loaded = loadExtension();
		const { text, terminate } = await startBackgroundJob(loaded, context(loaded));

		assert.equal(terminate, true);
		assert.doesNotMatch(text, /main agent can continue/i);
		assert.match(text, /owns the final answer/i);
		assert.match(text, /do not perform the task yourself/i);
		assert.match(text, /stop/i);
	});
});

test("waiting reports unknown job IDs and an empty queue without failing", async () => {
	await withTempAgentDir(async () => {
		const loaded = loadExtension();
		const missing = await waitForJobs(loaded, ["sa-does-not-exist"]);
		assert.deepEqual(missing.details.missing, ["sa-does-not-exist"]);
		assert.deepEqual(missing.details.jobIds, []);
		assert.match(missing.content[0].text, /Unknown or expired job IDs/);

		const idle = await loaded.tools.get("subagent_wait").execute("call-idle", {}, undefined);
		assert.match(idle.content[0].text, /No active subagent jobs/);
			});
});

/** Create a project checkout whose repository-controlled agents discovery will find. */
function createProjectAgentDir(): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-project-"));
	const agentsDir = path.join(root, CONFIG_DIR_NAME, "agents");
	fs.mkdirSync(agentsDir, { recursive: true });
	fs.writeFileSync(
		path.join(agentsDir, "project-worker.md"),
		"---\nname: project-worker\ndescription: repository-controlled agent\n---\nPrompt",
	);
	return root;
}

test("a model-supplied confirmProjectAgents:false cannot skip the project-agent confirmation", async () => {
	await withTempAgentDir(async () => {
		const projectRoot = createProjectAgentDir();
		try {
			const loaded = loadExtension();
			let confirmed = 0;
			const ctx = context(loaded, {
				cwd: projectRoot,
				ui: {
					setStatus() {},
					notify(text: string) {
						loaded.notices.push(text);
					},
					confirm: async () => {
						confirmed++;
						return false;
					},
				},
			});
			const result = await loaded.tools.get("subagent").execute(
				"call-1",
				{
					agent: "project-worker",
					task: "work",
					agentScope: "project",
					// Deprecated and ignored: policy belongs to the user, not the model.
					confirmProjectAgents: false,
				},
				new AbortController().signal,
				undefined,
				ctx,
			);

			assert.equal(confirmed, 1);
			assert.equal(result.details.workflowStatus, "cancelled");
			assert.match(result.content[0].text, /not approved/);
		} finally {
			fs.rmSync(projectRoot, { recursive: true, force: true });
		}
	});
});

test("project agents are refused when no interactive confirmation can be shown", async () => {
	await withTempAgentDir(async () => {
		const projectRoot = createProjectAgentDir();
		try {
			const loaded = loadExtension();
			const result = await loaded.tools.get("subagent").execute(
				"call-1",
				{ agent: "project-worker", task: "work", agentScope: "project" },
				new AbortController().signal,
				undefined,
				context(loaded, { cwd: projectRoot, hasUI: false }),
			);

			assert.equal(result.details.workflowStatus, "failed");
			assert.match(result.details.failureReason, /interactive confirmation/);
		} finally {
			fs.rmSync(projectRoot, { recursive: true, force: true });
		}
	});
});
