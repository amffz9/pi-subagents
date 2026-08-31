import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import {
	ASK_TOOL_NAME,
	MAX_ANSWER_BYTES,
	MAX_QUESTIONS_PER_WORKER,
	MAX_QUESTION_BYTES,
	SupervisorChannel,
	capBytes,
	readAnswer,
	writeQuestion,
} from "../src/supervisor-channel.ts";
import { askChannelUsable, createWorkerArgs } from "../src/worker-invocation.ts";

function withChannel(run: (channel: SupervisorChannel) => void): void {
	const channel = SupervisorChannel.create("pi-subagents-channel-test-");
	try {
		run(channel);
	} finally {
		channel.close();
	}
}

test("a question written by a worker is collected exactly once", () => {
	withChannel((channel) => {
		assert.equal(writeQuestion(channel.dir, "q1", "Which config file is authoritative?"), true);

		const first = channel.collect();
		assert.equal(first.length, 1);
		assert.equal(first[0].id, "q1");
		assert.equal(first[0].text, "Which config file is authoritative?");

		// Polling again must not re-deliver a question already handed over.
		assert.deepEqual(channel.collect(), []);
	});
});

test("an answer written by the supervisor is readable by the worker", () => {
	withChannel((channel) => {
		writeQuestion(channel.dir, "q1", "Which one?");
		channel.collect();

		assert.equal(readAnswer(channel.dir, "q1"), undefined, "no answer until the supervisor writes one");
		assert.equal(channel.answer("q1", "The second one."), true);
		assert.equal(readAnswer(channel.dir, "q1"), "The second one.");
	});
});

test("the channel directory is private to its owner", () => {
	withChannel((channel) => {
		// Task content passes through here, so a permissive umask must not widen it.
		assert.equal(fs.statSync(channel.dir).mode & 0o777, 0o700);
	});
});

test("a half-written or malformed question is skipped rather than crashing the supervisor", () => {
	withChannel((channel) => {
		fs.writeFileSync(path.join(channel.dir, "q-broken.json"), "{ this is not json");
		fs.writeFileSync(path.join(channel.dir, "q-notext.json"), JSON.stringify({ askedAt: 1 }));
		writeQuestion(channel.dir, "good", "a real question");

		const collected = channel.collect();
		assert.deepEqual(
			collected.map((question) => question.id),
			["good"],
		);
	});
});

test("a file name that is not a question is ignored", () => {
	withChannel((channel) => {
		fs.writeFileSync(path.join(channel.dir, "notes.txt"), "hello");
		fs.writeFileSync(path.join(channel.dir, "a-q1.json"), JSON.stringify({ text: "an answer, not a question" }));

		assert.deepEqual(channel.collect(), []);
	});
});

test("a question id that could escape the channel directory is refused", () => {
	withChannel((channel) => {
		assert.equal(writeQuestion(channel.dir, "../escape", "nope"), false);
		assert.equal(channel.answer("../escape", "nope"), false);
		assert.equal(readAnswer(channel.dir, "../escape"), undefined);
	});
});

test("a looping worker cannot fill the channel directory without bound", () => {
	withChannel((channel) => {
		for (let index = 0; index < MAX_QUESTIONS_PER_WORKER + 10; index++) {
			writeQuestion(channel.dir, `q${index}`, `question ${index}`);
		}

		assert.equal(channel.collect().length, MAX_QUESTIONS_PER_WORKER);
	});
});

test("question and answer bodies are capped without splitting a multi-byte character", () => {
	withChannel((channel) => {
		// A run of 4-byte emoji: any naive byte cut would land mid-character.
		const huge = "🙂".repeat(MAX_QUESTION_BYTES);
		writeQuestion(channel.dir, "q1", huge);
		const [question] = channel.collect();

		assert.ok(Buffer.byteLength(question.text, "utf8") <= MAX_QUESTION_BYTES);
		assert.ok(!question.text.includes("�"), "a truncated question must stay valid UTF-8");

		channel.answer("q1", huge);
		const answer = readAnswer(channel.dir, "q1")!;
		assert.ok(Buffer.byteLength(answer, "utf8") <= MAX_ANSWER_BYTES);
		assert.ok(!answer.includes("�"), "a truncated answer must stay valid UTF-8");
	});
});

test("capBytes returns text unchanged when it already fits", () => {
	assert.equal(capBytes("short", 1024), "short");
	assert.equal(capBytes("", 0), "");
});

test("a closed channel stops accepting work and leaves nothing on disk", () => {
	const channel = SupervisorChannel.create("pi-subagents-channel-test-");
	const dir = channel.dir;
	writeQuestion(dir, "q1", "a question");
	channel.close();

	assert.equal(fs.existsSync(dir), false, "the channel directory must not outlive the worker");
	assert.deepEqual(channel.collect(), []);
	assert.equal(channel.answer("q1", "too late"), false);
});

test("a restricted worker must have ask_supervisor allowlisted or Pi would filter it away", () => {
	const args = createWorkerArgs({
		sessionId: "s",
		reporterPath: "/reporter.ts",
		tools: ["read", "grep"],
		askChannel: true,
	});
	const tools = args[args.indexOf("--tools") + 1].split(",");
	assert.ok(tools.includes(ASK_TOOL_NAME), `expected ${ASK_TOOL_NAME} in the allowlist, got ${tools.join(",")}`);
	assert.equal(new Set(tools).size, tools.length, "the allowlist must not repeat a tool");
});

test("a worker without the ask channel is not granted ask_supervisor", () => {
	const args = createWorkerArgs({ sessionId: "s", reporterPath: "/reporter.ts", tools: ["read"] });
	assert.equal(args[args.indexOf("--tools") + 1], "read");
});

test("a worker that already names ask_supervisor is not given it twice", () => {
	const args = createWorkerArgs({
		sessionId: "s",
		reporterPath: "/reporter.ts",
		tools: ["read", ASK_TOOL_NAME],
		askChannel: true,
	});
	assert.equal(args[args.indexOf("--tools") + 1], `read,${ASK_TOOL_NAME}`);
});

test("an agent that wants no tools cannot have an ask channel, and we say so rather than offering a dead one", () => {
	assert.equal(askChannelUsable([]), false);
	assert.equal(askChannelUsable(undefined), true);
	assert.equal(askChannelUsable(["read"]), true);

	// --no-tools disables every tool including the reporter's, so nothing is added.
	const args = createWorkerArgs({ sessionId: "s", reporterPath: "/reporter.ts", tools: [], askChannel: true });
	assert.ok(args.includes("--no-tools"));
	assert.ok(!args.includes("--tools"));
});
