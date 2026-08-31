#!/usr/bin/env node
/**
 * Stand-in for `pi --mode rpc`, used by test/transports-rpc.test.ts to drive
 * src/transports/rpc.ts through the real spawn/stdio/kill path instead of
 * mocking the child process out. Speaks just enough of the JSONL protocol
 * documented in node_modules/@earendil-works/pi-coding-agent/docs/rpc.md to
 * exercise the transport: it reads `prompt`/`abort` commands on stdin and
 * writes `response`/`message_end`/`agent_settled` events on stdout.
 *
 * Point pi-subagents.json's `piCommand` at this file's absolute path. It is
 * spawned directly (no shell), so it must stay executable with a shebang.
 *
 * Behavior, gated by env vars (all optional):
 *  - FAKE_PI_RPC_LOG: path to append one JSON record per line for every
 *    lifecycle event this script produces or receives: `{kind, pid, ts,
 *    ...}` where `kind` is one of "spawn", "received", or "emitted". The pid
 *    on every record lets a test confirm two prompts landed on the same
 *    process (worker reuse) or different ones. Also writes a runtime-
 *    metadata line to fd 3 at startup, mirroring the child-reporter
 *    protocol the real child-reporter extension emits on session_start.
 *  - FAKE_PI_RPC_DELAY_MS (default 60): artificial delay before a normal
 *    prompt's reply, so overlapping calls have a window in which a broken
 *    (non-serializing) transport would visibly interleave.
 *  - FAKE_PI_RPC_MALFORMED_LINE=1: before the reply, write one line of
 *    invalid JSON to stdout, then continue normally.
 *  - FAKE_PI_RPC_PROTOCOL_ERROR=1: reply to the prompt command with
 *    `success:false` instead of accepting it; no further events follow for
 *    that prompt.
 *  - FAKE_PI_RPC_HANG=1: accept the prompt (response + agent_start) and then
 *    go silent forever -- no message_end/agent_settled. Only an external
 *    signal (e.g. from an aborted transport call) ends the process; no
 *    handler is installed, so default signal disposition (terminate)
 *    applies.
 *  - A `steer` command is accepted while a prompt is in flight; every steered
 *    message is appended to the eventual reply text as "| steered: <text>",
 *    so a test can prove the message reached the child mid-turn rather than
 *    only that the parent wrote it.
 *  - FAKE_PI_RPC_DIE_MID_PROMPT=1: accept the prompt, then exit(7) shortly
 *    after, before ever completing it.
 */

import * as fs from "node:fs";

const logPath = process.env.FAKE_PI_RPC_LOG;
const delayMs = Number(process.env.FAKE_PI_RPC_DELAY_MS ?? "60");

function log(record) {
	if (!logPath) return;
	try {
		fs.appendFileSync(logPath, `${JSON.stringify({ pid: process.pid, ts: Date.now(), ...record })}\n`);
	} catch {
		// Best effort: a missing log path must not crash the fake child.
	}
}

function writeLine(obj) {
	process.stdout.write(`${JSON.stringify(obj)}\n`);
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

function makeAssistantMessage(text) {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "test",
		provider: "fake",
		model: "fake-model",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

/** Steering messages received while the current prompt is still running. */
let steers = [];

function handleSteer(command) {
	log({ kind: "received", command });
	steers.push(command.message);
	writeLine({ id: command.id, type: "response", command: "steer", success: true });
	log({ kind: "emitted", event: "response:steer:success" });
}

async function handlePrompt(command) {
	log({ kind: "received", command });

	if (process.env.FAKE_PI_RPC_PROTOCOL_ERROR === "1") {
		writeLine({ id: command.id, type: "response", command: "prompt", success: false, error: "simulated protocol error" });
		log({ kind: "emitted", event: "response:prompt:failure" });
		return;
	}

	steers = [];
	writeLine({ id: command.id, type: "response", command: "prompt", success: true });
	writeLine({ type: "agent_start" });
	log({ kind: "emitted", event: "response:prompt:success" });

	if (process.env.FAKE_PI_RPC_DIE_MID_PROMPT === "1") {
		setTimeout(() => {
			log({ kind: "dying-mid-prompt" });
			process.exit(7);
		}, Math.min(delayMs, 30));
		return;
	}

	if (process.env.FAKE_PI_RPC_HANG === "1") {
		log({ kind: "hanging" });
		return; // Never emit message_end/agent_settled; the process stays alive until killed.
	}

	await new Promise((resolve) => setTimeout(resolve, delayMs));

	if (process.env.FAKE_PI_RPC_MALFORMED_LINE === "1") {
		process.stdout.write("this is not valid json{{\n");
	}

	const steered = steers.length ? ` | steered: ${steers.join("; ")}` : "";
	writeLine({ type: "message_end", message: makeAssistantMessage(`fake rpc reply: ${command.message}${steered}`) });
	writeLine({ type: "agent_settled" });
	log({ kind: "emitted", event: "agent_settled" });
}

function handleAbort(command) {
	log({ kind: "received", command });
	writeLine({ id: command.id, type: "response", command: "abort", success: true });
	log({ kind: "emitted", event: "response:abort:success" });
}

function handleLine(line) {
	if (!line.trim()) return;
	let command;
	try {
		command = JSON.parse(line);
	} catch {
		return;
	}
	if (command.type === "prompt") {
		void handlePrompt(command);
	} else if (command.type === "abort") {
		handleAbort(command);
	} else if (command.type === "steer") {
		handleSteer(command);
	}
	// Other command types are not needed by these tests and are ignored.
}

log({ kind: "spawn", argv: process.argv.slice(2), cwd: process.cwd() });
writeRuntimeMetadata();

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	const lines = buffer.split("\n");
	buffer = lines.pop() ?? "";
	for (const line of lines) handleLine(line);
});
process.stdin.on("error", () => {
	// A parent that closes its write end mid-stream should not crash this script.
});

// Keep the process alive indefinitely; only an external signal (SIGTERM/SIGKILL
// from the transport's termination escalation) or an explicit exit() ends it.
