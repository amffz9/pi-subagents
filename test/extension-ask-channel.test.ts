/**
 * The worker ask/answer round trip, end to end through the real spawn path.
 *
 * `test/supervisor-channel.test.ts` covers the channel primitive. This file
 * covers the wiring: that a spawned child actually receives a channel, that a
 * question reaches the session, that both the human command and the model's
 * subagent_answer tool deliver the reply back into the running child, and that
 * a waiting agent is woken by the question rather than discovering it at its
 * timeout.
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
	commands: Map<string, any>;
	notices: string[];
}

function loadExtension(): Loaded {
	const tools = new Map<string, any>();
	const commands = new Map<string, any>();
	subagentExtension({
		registerTool(definition: any) {
			tools.set(definition.name, definition);
		},
		registerCommand(name: string, definition: any) {
			commands.set(name, definition);
		},
		registerMessageRenderer() {},
		on() {},
		appendEntry() {},
		sendMessage() {},
	} as any);
	return { tools, commands, notices: [] };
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

async function withSandbox(
	agentTools: string[] | undefined,
	env: Record<string, string>,
	run: (loaded: Loaded, ctx: any) => Promise<void>,
): Promise<void> {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-ask-"));
	const agentsDir = path.join(root, "agents");
	fs.mkdirSync(agentsDir, { recursive: true });
	const frontmatter = agentTools === undefined ? "" : `tools: [${agentTools.map((tool) => `"${tool}"`).join(", ")}]\n`;
	fs.writeFileSync(path.join(agentsDir, "asker.md"), `---\nname: asker\ndescription: asks\n${frontmatter}---\nPrompt`);
	fs.writeFileSync(path.join(root, "pi-subagents.json"), JSON.stringify({ piCommand: FAKE_PI_PATH }));

	const previous = new Map<string, string | undefined>();
	const setEnv = (key: string, value: string | undefined) => {
		if (!previous.has(key)) previous.set(key, process.env[key]);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	};
	setEnv("PI_CODING_AGENT_DIR", root);
	setEnv("FAKE_PI_LOG", undefined);
	setEnv("FAKE_PI_HANG", undefined);
	setEnv("FAKE_PI_ASK", undefined);
	for (const [key, value] of Object.entries(env)) setEnv(key, value);

	const loaded = loadExtension();
	try {
		await run(loaded, context(loaded));
	} finally {
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		fs.rmSync(root, { recursive: true, force: true });
	}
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

test("a worker's question reaches the session and its answer reaches the worker", { skip: IS_WINDOWS }, async () => {
	await withSandbox(undefined, { FAKE_PI_ASK: "Which config file is authoritative?" }, async (loaded, ctx) => {
		const call = loaded.tools
			.get("subagent")
			.execute(
				"call-1",
				{ agent: "asker", task: "figure it out", background: false },
				new AbortController().signal,
				undefined,
				ctx,
			);

		const asked = await waitUntil(() => loaded.notices.some((notice) => notice.includes("Which config file is authoritative?")));
		assert.ok(asked, `the question should have surfaced; notices: ${JSON.stringify(loaded.notices)}`);

		const notice = loaded.notices.find((entry) => entry.includes("Which config file is authoritative?"))!;
		const questionId = /\/subagent-answer (\S+)/.exec(notice)?.[1];
		assert.ok(questionId, `the notice should name the question id: ${notice}`);

		await loaded.commands.get("subagent-answer").handler(`${questionId} the second one`, ctx);

		const result = await call;
		assert.equal(result.details.workflowStatus, "completed");
		assert.match(
			result.content[0].text,
			/answer: the second one/,
			"the child's reply should carry the answer the session supplied",
		);
	});
});

test("answering an unknown question id is reported rather than silently dropped", { skip: IS_WINDOWS }, async () => {
	await withSandbox(undefined, {}, async (loaded, ctx) => {
		await loaded.commands.get("subagent-answer").handler("no-such-question hello", ctx);
		assert.match(loaded.notices.at(-1)!, /Nothing is waiting on an answer for question no-such-question/);
	});
});

test("/subagent-answer with no arguments says nothing is waiting", { skip: IS_WINDOWS }, async () => {
	await withSandbox(undefined, {}, async (loaded, ctx) => {
		await loaded.commands.get("subagent-answer").handler("", ctx);
		assert.match(loaded.notices.at(-1)!, /No subagent is waiting on an answer/);
	});
});

test("a worker restricted to tools it declared still gets the ask tool allowlisted", { skip: IS_WINDOWS }, async () => {
	await withSandbox(["read"], { FAKE_PI_ASK: "May I proceed?" }, async (loaded, ctx) => {
		const call = loaded.tools
			.get("subagent")
			.execute(
				"call-1",
				{ agent: "asker", task: "ask first", background: false },
				new AbortController().signal,
				undefined,
				ctx,
			);

		const asked = await waitUntil(() => loaded.notices.some((notice) => notice.includes("May I proceed?")));
		assert.ok(asked, "a tool-restricted worker must still be able to ask");
		const questionId = /\/subagent-answer (\S+)/.exec(loaded.notices.find((n) => n.includes("May I proceed?"))!)?.[1]!;
		await loaded.commands.get("subagent-answer").handler(`${questionId} yes`, ctx);

		const result = await call;
		assert.match(result.content[0].text, /answer: yes/);
	});
});

test("a worker that wants no tools gets no channel, and says so rather than hanging", { skip: IS_WINDOWS }, async () => {
	await withSandbox([], { FAKE_PI_ASK: "anyone there?" }, async (loaded, ctx) => {
		const result = await loaded.tools
			.get("subagent")
			.execute(
				"call-1",
				{ agent: "asker", task: "ask", background: false },
				new AbortController().signal,
				undefined,
				ctx,
			);

		// --no-tools means the ask tool could never run; the child is told there
		// is no channel instead of being handed a directory nobody will read.
		assert.match(result.content[0].text, /answer: \(no channel\)/);
		assert.deepEqual(loaded.notices, []);
	});
});

/** Start a background job and return its id, without waiting for it to finish. */
async function startBackground(loaded: Loaded, ctx: any, agent: string, task: string): Promise<string> {
	const started = await loaded.tools
		.get("subagent")
		.execute("call-bg", { agent, task, background: true }, new AbortController().signal, undefined, ctx);
	return started.details.jobId;
}

function waitTool(loaded: Loaded, ctx: any, jobIds: string[], timeoutMs = 8000): Promise<any> {
	return loaded.tools.get("subagent_wait").execute("call-wait", { jobIds, timeoutMs }, undefined, undefined, ctx);
}

test("a waiting agent is woken by the question and can answer it without any human", { skip: IS_WINDOWS }, async () => {
	await withSandbox(undefined, { FAKE_PI_ASK: "Should I use approach A or approach B?" }, async (loaded, ctx) => {
		const jobId = await startBackground(loaded, ctx, "asker", "decide the approach");

		// The whole point: the wait returns because the worker asked, long before
		// its 8s timeout, and carries the real question id into model context.
		const startedAt = Date.now();
		const waited = await waitTool(loaded, ctx, [jobId]);
		const elapsed = Date.now() - startedAt;

		assert.ok(elapsed < 6000, `the wait should end when the question arrives, not at its timeout (took ${elapsed}ms)`);
		const pending = waited.details.pendingQuestions;
		assert.equal(pending.length, 1, `expected one pending question, got ${JSON.stringify(pending)}`);
		assert.equal(pending[0].jobId, jobId);
		assert.equal(pending[0].worker, 1);
		assert.match(pending[0].text, /approach A or approach B/);
		assert.match(waited.content[0].text, /subagent_answer/, "the text should tell the agent how to answer");

		const answered = await loaded.tools
			.get("subagent_answer")
			.execute("call-answer", { jobId, questionId: pending[0].questionId, text: "use approach B" }, undefined, undefined, ctx);
		assert.equal(answered.details.answered, true);

		const finished = await waitTool(loaded, ctx, [jobId]);
		assert.match(finished.content[0].text, /answer: use approach B/, "the tool's answer must reach the child");
		assert.equal(finished.details.pendingQuestions.length, 0);
		// No human ever typed a command in this test.
		assert.deepEqual(loaded.notices.filter((notice) => notice.includes("Answered")), []);
	});
});

test("subagent_answer resolves a job's only question without being given its id", { skip: IS_WINDOWS }, async () => {
	await withSandbox(undefined, { FAKE_PI_ASK: "A or B?" }, async (loaded, ctx) => {
		const jobId = await startBackground(loaded, ctx, "asker", "decide");
		await waitTool(loaded, ctx, [jobId]);

		const answered = await loaded.tools
			.get("subagent_answer")
			.execute("call-answer", { jobId, text: "B" }, undefined, undefined, ctx);

		assert.equal(answered.details.answered, true, answered.content[0].text);
		const finished = await waitTool(loaded, ctx, [jobId]);
		assert.match(finished.content[0].text, /answer: B/);
	});
});

test("only the first answer wins; the loser is told rather than writing a second answer", { skip: IS_WINDOWS }, async () => {
	await withSandbox(undefined, { FAKE_PI_ASK: "A or B?" }, async (loaded, ctx) => {
		const jobId = await startBackground(loaded, ctx, "asker", "decide");
		const waited = await waitTool(loaded, ctx, [jobId]);
		const questionId = waited.details.pendingQuestions[0].questionId;

		const first = await loaded.tools
			.get("subagent_answer")
			.execute("call-1", { jobId, questionId, text: "B" }, undefined, undefined, ctx);
		// The human command racing the tool must not deliver a second answer.
		await loaded.commands.get("subagent-answer").handler(`${questionId} A`, ctx);

		assert.equal(first.details.answered, true);
		assert.match(loaded.notices.at(-1)!, /Nothing is waiting on an answer/);
		const finished = await waitTool(loaded, ctx, [jobId]);
		assert.match(finished.content[0].text, /answer: B/, "the first answer is the one the worker received");
	});
});

test("answering a question that belongs to another job is refused", { skip: IS_WINDOWS }, async () => {
	await withSandbox(undefined, { FAKE_PI_ASK: "A or B?" }, async (loaded, ctx) => {
		const jobId = await startBackground(loaded, ctx, "asker", "decide");
		const waited = await waitTool(loaded, ctx, [jobId]);
		const questionId = waited.details.pendingQuestions[0].questionId;

		const wrong = await loaded.tools
			.get("subagent_answer")
			.execute("call-wrong", { jobId: "sa-someone-else", questionId, text: "B" }, undefined, undefined, ctx);

		assert.equal(wrong.details.answered, false);
		assert.match(wrong.content[0].text, /Nothing is waiting/);
		// The real question is untouched and still answerable.
		const right = await loaded.tools
			.get("subagent_answer")
			.execute("call-right", { jobId, questionId, text: "B" }, undefined, undefined, ctx);
		assert.equal(right.details.answered, true);
	});
});
