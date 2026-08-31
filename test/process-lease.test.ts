import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { createLeaseEnvironment, reapLeases, type LeaseEnvironment, type ReapOutcome } from "../src/process-lease.ts";
import type { ProcessLease } from "../src/state.ts";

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

function makeLease(overrides: Partial<ProcessLease> = {}): ProcessLease {
	return {
		pid: 1234,
		workflowId: "wf-1",
		workerIndex: 0,
		startedAt: Date.now(),
		sessionMarker: "pi-sa-abc123",
		...overrides,
	};
}

interface FakeEnvironmentOptions {
	exists?: (pid: number) => boolean;
	commandLine?: (pid: number) => string | undefined;
}

function fakeEnvironment(options: FakeEnvironmentOptions = {}): LeaseEnvironment & { terminated: number[] } {
	const terminated: number[] = [];
	return {
		terminated,
		exists: options.exists ?? (() => true),
		commandLine: options.commandLine ?? (() => undefined),
		terminate(pid) {
			terminated.push(pid);
		},
	};
}

test("a live process whose command line contains the marker is reaped", () => {
	const lease = makeLease();
	const env = fakeEnvironment({
		exists: () => true,
		commandLine: (pid) => (pid === lease.pid ? `node worker.js --session-id ${lease.sessionMarker}` : undefined),
	});
	const outcome = reapLeases([lease], env);
	assert.deepEqual(outcome.reaped, [lease]);
	assert.deepEqual(outcome.mismatched, []);
	assert.deepEqual(outcome.gone, []);
	assert.deepEqual(env.terminated, [lease.pid]);
});

// PID-reuse safety: the OS can hand a dead lease's pid to an unrelated
// process. If the live command line does not contain the lease's marker, the
// lease must be left alone rather than killed.
test("a live process whose command line does NOT contain the marker is left alone (PID-reuse safety)", () => {
	const lease = makeLease({ sessionMarker: "pi-sa-original" });
	const env = fakeEnvironment({
		exists: () => true,
		commandLine: () => "some-unrelated-process --flag value",
	});
	const outcome = reapLeases([lease], env);
	assert.deepEqual(outcome.reaped, []);
	assert.deepEqual(outcome.mismatched, [lease]);
	assert.deepEqual(outcome.gone, []);
	assert.deepEqual(env.terminated, []);
});

test("an unreadable command line is never killed", () => {
	const lease = makeLease();
	const env = fakeEnvironment({
		exists: () => true,
		commandLine: () => undefined,
	});
	const outcome = reapLeases([lease], env);
	assert.deepEqual(outcome.reaped, []);
	assert.deepEqual(outcome.mismatched, [lease]);
	assert.deepEqual(outcome.gone, []);
	assert.deepEqual(env.terminated, []);
});

test("a dead process lands in gone without a kill", () => {
	const lease = makeLease();
	const env = fakeEnvironment({
		exists: () => false,
		commandLine: () => `node worker.js ${lease.sessionMarker}`,
	});
	const outcome = reapLeases([lease], env);
	assert.deepEqual(outcome.reaped, []);
	assert.deepEqual(outcome.mismatched, []);
	assert.deepEqual(outcome.gone, [lease]);
	assert.deepEqual(env.terminated, []);
});

test("pid <= 1 is never touched", () => {
	const leases = [makeLease({ pid: 1 }), makeLease({ pid: 0 }), makeLease({ pid: -5 })];
	const env = fakeEnvironment({
		exists: () => true,
		commandLine: (pid) => `node worker.js ${leases.find((lease) => lease.pid === pid)?.sessionMarker}`,
	});
	const outcome = reapLeases(leases, env);
	assert.deepEqual(outcome.reaped, []);
	assert.deepEqual(outcome.mismatched, []);
	assert.deepEqual(outcome.gone, leases);
	assert.deepEqual(env.terminated, []);
});

test("a throwing environment is swallowed and other leases are still processed", () => {
	const throwing = makeLease({ pid: 111, sessionMarker: "pi-sa-throw" });
	const healthy = makeLease({ pid: 222, sessionMarker: "pi-sa-healthy" });
	const env = fakeEnvironment({
		exists: (pid) => {
			if (pid === throwing.pid) throw new Error("boom");
			return true;
		},
		commandLine: (pid) => (pid === healthy.pid ? `node worker.js ${healthy.sessionMarker}` : undefined),
	});
	const outcome = reapLeases([throwing, healthy], env);
	assert.deepEqual(outcome.reaped, [healthy]);
	assert.deepEqual(outcome.mismatched, []);
	assert.deepEqual(outcome.gone, [throwing]);
	assert.deepEqual(env.terminated, [healthy.pid]);
});

test("the outcome arrays partition the input exactly", () => {
	const reapMe = makeLease({ pid: 10, sessionMarker: "pi-sa-a" });
	const mismatchMe = makeLease({ pid: 20, sessionMarker: "pi-sa-b" });
	const goneMe = makeLease({ pid: 30, sessionMarker: "pi-sa-c" });
	const tooLow = makeLease({ pid: 1, sessionMarker: "pi-sa-d" });
	const leases = [reapMe, mismatchMe, goneMe, tooLow];
	const env = fakeEnvironment({
		exists: (pid) => pid === reapMe.pid || pid === mismatchMe.pid,
		commandLine: (pid) => {
			if (pid === reapMe.pid) return `node worker.js ${reapMe.sessionMarker}`;
			if (pid === mismatchMe.pid) return "node worker.js unrelated";
			return undefined;
		},
	});
	const outcome: ReapOutcome = reapLeases(leases, env);
	const all = [...outcome.reaped, ...outcome.mismatched, ...outcome.gone];
	assert.equal(all.length, leases.length);
	for (const lease of leases) assert.ok(all.includes(lease));
	assert.deepEqual(outcome.reaped, [reapMe]);
	assert.deepEqual(outcome.mismatched, [mismatchMe]);
	assert.deepEqual(outcome.gone, [goneMe, tooLow]);
});

test(
	"reapLeases terminates a real orphaned worker process via the real environment",
	{ skip: process.platform === "win32", timeout: 15_000 },
	async () => {
		const marker = `pi-sa-integration-${process.pid}-${Date.now()}`;
		const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", marker], {
			detached: true,
			stdio: "ignore",
		});
		try {
			await new Promise<void>((resolve, reject) => {
				child.once("spawn", () => resolve());
				child.once("error", reject);
			});
			assert.ok(child.pid);
			assert.equal(isAlive(child.pid!), true);

			const lease: ProcessLease = {
				pid: child.pid!,
				workflowId: "wf-integration",
				workerIndex: 0,
				startedAt: Date.now(),
				sessionMarker: marker,
			};

			const outcome = reapLeases([lease], createLeaseEnvironment());
			assert.deepEqual(outcome.reaped, [lease]);
			assert.deepEqual(outcome.mismatched, []);
			assert.deepEqual(outcome.gone, []);

			const exited = await waitUntil(() => !isAlive(child.pid!), 5000);
			assert.equal(exited, true, "reaped process should exit");
		} finally {
			if (child.pid && isAlive(child.pid)) {
				try {
					process.kill(-child.pid, "SIGKILL");
				} catch {
					try {
						process.kill(child.pid, "SIGKILL");
					} catch {}
				}
			}
		}
	},
);
