import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import test from "node:test";
import { scheduleProcessAbortFallback, terminateProcessTree, windowsTaskkillArgs } from "../src/process-tree.ts";

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

async function waitUntil(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	return predicate();
}

test("Windows taskkill arguments force the complete process tree", () => {
	assert.deepEqual(windowsTaskkillArgs(42, "SIGTERM"), ["/pid", "42", "/t", "/f"]);
	assert.deepEqual(windowsTaskkillArgs(42, "SIGKILL"), ["/pid", "42", "/t", "/f"]);
});

test("Windows falls back to direct termination when taskkill exits nonzero", () => {
	const taskkill = new EventEmitter() as EventEmitter & { unref: () => void };
	let taskkillUnrefed = 0;
	taskkill.unref = () => taskkillUnrefed++;
	const signals: NodeJS.Signals[] = [];
	const taskkillResults: boolean[] = [];
	const proc = {
		pid: 42,
		kill: (signal: NodeJS.Signals) => {
			signals.push(signal);
			return true;
		},
	} as unknown as ChildProcess;

	terminateProcessTree(proc, "SIGTERM", {
		platform: "win32",
		onTaskkillResult: (succeeded) => taskkillResults.push(succeeded),
		spawnTaskkill: (command, args, options) => {
			assert.equal(command, "taskkill.exe");
			assert.deepEqual(args, ["/pid", "42", "/t", "/f"]);
			assert.deepEqual(options, { shell: false, stdio: "ignore", windowsHide: true });
			return taskkill as unknown as Pick<ChildProcess, "once" | "unref">;
		},
	});

	assert.deepEqual(signals, []);
	assert.equal(taskkillUnrefed, 1);
	taskkill.emit("exit", 1, null);
	assert.deepEqual(taskkillResults, [false]);
	assert.deepEqual(signals, ["SIGTERM"]);
});

test("abort fallback bounds cancellation when process termination never completes", async () => {
	let destroyed = 0;
	let unrefed = 0;
	let timedOut = 0;
	const signals: NodeJS.Signals[] = [];
	const stream = { destroy: () => destroyed++ };
	const proc = {
		kill: (signal: NodeJS.Signals) => {
			signals.push(signal);
			return true;
		},
		stdout: stream,
		stderr: stream,
		stdio: [null, null, null, stream],
		unref: () => unrefed++,
	} as unknown as ChildProcess;
	scheduleProcessAbortFallback(proc, () => timedOut++, 1);
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.deepEqual(signals, ["SIGKILL"]);
	assert.equal(destroyed, 3);
	assert.equal(unrefed, 1);
	assert.equal(timedOut, 1);
});

test("terminateProcessTree stops a child and its descendant", { timeout: 15_000 }, async () => {
	const grandchildScript = "setInterval(() => {}, 1000)";
	const parentScript = `
		const { spawn } = require("node:child_process");
		const child = spawn(process.execPath, ["-e", ${JSON.stringify(grandchildScript)}], { stdio: "ignore" });
		process.stdout.write(String(child.pid) + "\\n");
		setInterval(() => {}, 1000);
	`;
	const parent = spawn(process.execPath, ["-e", parentScript], {
		detached: process.platform !== "win32",
		stdio: ["ignore", "pipe", "ignore"],
	});
	let grandchildPid = 0;
	try {
		const line = await new Promise<string>((resolve, reject) => {
			let output = "";
			const timer = setTimeout(() => reject(new Error("Timed out waiting for descendant pid")), 3000);
			parent.stdout!.on("data", (data) => {
				output += data.toString();
				const newline = output.indexOf("\n");
				if (newline >= 0) {
					clearTimeout(timer);
					resolve(output.slice(0, newline));
				}
			});
			parent.once("error", reject);
		});
		grandchildPid = Number(line);
		assert.ok(parent.pid && grandchildPid > 0);
		assert.equal(isAlive(grandchildPid), true);

		terminateProcessTree(parent, "SIGTERM");
		if (!(await waitUntil(() => !isAlive(parent.pid!) && !isAlive(grandchildPid), 1500))) {
			terminateProcessTree(parent, "SIGKILL");
		}

		assert.equal(await waitUntil(() => !isAlive(parent.pid!), 5000), true, "parent should exit");
		assert.equal(await waitUntil(() => !isAlive(grandchildPid), 5000), true, "descendant should exit");
	} finally {
		if (parent.pid && isAlive(parent.pid)) terminateProcessTree(parent, "SIGKILL");
		if (grandchildPid && isAlive(grandchildPid)) {
			try {
				process.kill(grandchildPid, "SIGKILL");
			} catch {}
		}
	}
});
