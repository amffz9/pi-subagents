#!/usr/bin/env node
/**
 * Stand-in for the real `pi` binary, used by test/extension-spawn.test.ts to
 * verify the actual spawn path (argv, stdin, fd 3 metadata, stdout protocol,
 * and signal handling) instead of stubbing the child process out.
 *
 * Point pi-subagents.json's `piCommand` at this file's absolute path. It is
 * spawned directly (no shell), so it must stay executable with a shebang.
 *
 * Behavior:
 *  - Reads stdin to completion (this is the task the parent writes there
 *    instead of argv).
 *  - Appends a JSON record `{ argv, stdin, cwd }` to the file named by the
 *    FAKE_PI_LOG env var, so the test can inspect exactly what the real
 *    spawn call produced.
 *  - Writes one runtime-metadata line to fd 3, mirroring the child-reporter
 *    protocol the parent listens for.
 *  - Writes message_end lines to stdout and exits 0 — unless FAKE_PI_HANG
 *    is set, in which case it stays alive (still killable by a signal) so
 *    the worker-deadline path can be exercised.
 *  - FAKE_PI_MESSAGES (default 1) and FAKE_PI_SPEND_USD (default 0) control
 *    how many assistant turns it emits and what each one costs, so budget
 *    enforcement can be driven from a real streaming child. A child that
 *    spends past its budget then hangs, so the parent has to terminate it —
 *    which is the behaviour under test.
 *  - FAKE_PI_WRITE_FILE, if set, writes FAKE_PI_WRITE_CONTENT (default
 *    "worker output\n") to that path, relative to the child's cwd — used by
 *    test/workflow-worktrees.test.ts to simulate a worker editing a file
 *    inside its worktree. Since every worker in that suite shares this one
 *    env var, it only supports one filename per spawned child.
 *  - FAKE_PI_ECHO_TASK=1 makes the reply text "echo: <first line of the
 *    task>" instead of a fixed string, so a test can prove which prompt a
 *    child actually received — including a {outputs.<id>} placeholder that a
 *    dependency's real output was interpolated into.
 *  - FAKE_PI_FAIL_IF_TASK_CONTAINS=<substring> exits 3 with a stderr message
 *    when the received task contains that substring: a transient-looking
 *    "exit" failure aimed at one specific worker of a parallel job.
 *  - FAKE_PI_HANG_IF_TASK_CONTAINS=<substring> hangs (like FAKE_PI_HANG) only
 *    for the children whose task contains that substring, so one parallel job
 *    can mix children that finish with children that have to be terminated.
 *  - FAKE_PI_ATTEMPTS_FILE + FAKE_PI_FAIL_ATTEMPTS=<n>: count this spawn in
 *    the named file and exit 3 while the count is at most n. Retry policy is
 *    the thing under test, so the failure has to be per-attempt, and the
 *    counter has to outlive a child process — hence a file.
 *  - FAKE_PI_WRITE_FROM_TASK=1 additionally scans the received task (on
 *    stdin) for one or more "FAKE_PI_WRITE:<path>:<content>" markers (content
 *    runs to the end of the line) and writes each — this is how parallel
 *    workflow-worktrees tests give sibling children, which all inherit the
 *    same process.env, distinct per-worker output without colliding.
 */

import * as fs from "node:fs";
import * as path from "node:path";

const FAKE_REPLY_TEXT = "fake reply from fake-pi";

function readStdin() {
	return new Promise((resolve) => {
		let data = "";
		process.stdin.setEncoding("utf8");
		process.stdin.on("data", (chunk) => {
			data += chunk;
		});
		process.stdin.on("end", () => resolve(data));
		process.stdin.on("error", () => resolve(data));
	});
}

function appendLog(record) {
	const logPath = process.env.FAKE_PI_LOG;
	if (!logPath) return;
	try {
		fs.appendFileSync(logPath, `${JSON.stringify(record)}\n`);
	} catch {
		// Best effort: a missing log path must not crash the fake child.
	}
}

function writeRuntimeMetadata() {
	try {
		fs.writeSync(
			3,
			`${JSON.stringify({ type: "subagent-runtime", provider: "fake", model: "fake-model", effort: "low" })}\n`,
		);
	} catch {
		// fd 3 may not be open (e.g. run manually outside the test harness).
	}
}

function writeOutputFile(relativePath, content) {
	try {
		fs.writeFileSync(relativePath, content);
	} catch {
		// Best effort: a write failure must not crash the fake child or hide the log.
	}
}

const stdin = await readStdin();

appendLog({ argv: process.argv.slice(2), stdin, cwd: process.cwd() });
writeRuntimeMetadata();

if (process.env.FAKE_PI_WRITE_FILE) {
	writeOutputFile(process.env.FAKE_PI_WRITE_FILE, process.env.FAKE_PI_WRITE_CONTENT ?? "worker output\n");
}
if (process.env.FAKE_PI_WRITE_FROM_TASK === "1") {
	const markerPattern = /FAKE_PI_WRITE:(\S+):(.*)$/gm;
	for (const match of stdin.matchAll(markerPattern)) {
		writeOutputFile(match[1], `${match[2]}\n`);
	}
}

/** Count this spawn and return the attempt number (1 for the first). */
function recordAttempt(file) {
	let previous = 0;
	try {
		previous = Number.parseInt(fs.readFileSync(file, "utf8").trim(), 10) || 0;
	} catch {
		// First attempt: the file does not exist yet.
	}
	const attempt = previous + 1;
	try {
		fs.writeFileSync(file, String(attempt));
	} catch {
		// Best effort; a test that cannot count attempts will fail on its own assertion.
	}
	return attempt;
}

function stayAlive() {
	// Stay alive without exiting so a wall-clock deadline or a budget breach can
	// terminate this process via signal. No handler is installed, so default
	// signal disposition (terminate) applies.
	setInterval(() => {}, 60_000);
}

function assistantMessage(spendUsd) {
	return {
		type: "message_end",
		message: {
			role: "assistant",
			content: [{ type: "text", text: FAKE_REPLY_TEXT }],
			api: "test",
			provider: "fake",
			model: "fake-model",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: spendUsd, output: 0, cacheRead: 0, cacheWrite: 0, total: spendUsd },
			},
			stopReason: "stop",
			timestamp: 0,
		},
	};
}

/**
 * Stand in for a child calling ask_supervisor: write a question into the
 * channel directory and poll for its answer, exactly as child-reporter.ts
 * does, then report the answer as the reply text.
 */
async function askSupervisor(channelDir, question) {
	const id = `fake-${process.pid.toString(36)}`;
	fs.writeFileSync(path.join(channelDir, `q-${id}.json`), JSON.stringify({ text: question, askedAt: Date.now() }));
	const deadline = Date.now() + 10_000;
	while (Date.now() < deadline) {
		try {
			const parsed = JSON.parse(fs.readFileSync(path.join(channelDir, `a-${id}.json`), "utf8"));
			if (typeof parsed.text === "string") return parsed.text;
		} catch {
			// Not answered yet.
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	return "(no answer)";
}

const failSubstring = process.env.FAKE_PI_FAIL_IF_TASK_CONTAINS;
if (failSubstring && stdin.includes(failSubstring)) {
	process.stderr.write(`fake-pi: refusing task containing ${failSubstring}\n`);
	process.exit(3);
}

const hangSubstring = process.env.FAKE_PI_HANG_IF_TASK_CONTAINS;
const hangForThisTask = Boolean(hangSubstring && stdin.includes(hangSubstring));

const attemptsFile = process.env.FAKE_PI_ATTEMPTS_FILE;
if (attemptsFile) {
	const attempt = recordAttempt(attemptsFile);
	const failUntil = Number.parseInt(process.env.FAKE_PI_FAIL_ATTEMPTS ?? "0", 10) || 0;
	if (attempt <= failUntil) {
		process.stderr.write(`fake-pi: attempt ${attempt} failing on purpose\n`);
		process.exit(3);
	}
}

const replyText =
	process.env.FAKE_PI_ECHO_TASK === "1" ? `echo: ${stdin.split("\n")[0].trim()}` : undefined;

if (process.env.FAKE_PI_ASK) {
	const channelDir = process.env.PI_SUBAGENT_CHANNEL;
	const answer = channelDir ? await askSupervisor(channelDir, process.env.FAKE_PI_ASK) : "(no channel)";
	const message = assistantMessage(0);
	message.message.content = [{ type: "text", text: `answer: ${answer}` }];
	process.stdout.write(`${JSON.stringify(message)}\n`);
	process.exit(0);
} else if (process.env.FAKE_PI_HANG === "1" || hangForThisTask) {
	stayAlive();
} else {
	const count = Number.parseInt(process.env.FAKE_PI_MESSAGES ?? "1", 10) || 1;
	const spendUsd = Number.parseFloat(process.env.FAKE_PI_SPEND_USD ?? "0") || 0;
	for (let index = 0; index < count; index++) {
		const message = assistantMessage(spendUsd);
		if (replyText !== undefined) message.message.content = [{ type: "text", text: replyText }];
		process.stdout.write(`${JSON.stringify(message)}\n`);
	}
	// A child that emitted more than one turn is simulating a long run: it waits
	// to be stopped rather than exiting, so the parent's enforcement is what ends it.
	if (count > 1) stayAlive();
	else process.exit(0);
}
