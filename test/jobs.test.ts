import assert from "node:assert/strict";
import test from "node:test";
import { SubagentJobManager } from "../src/jobs.ts";

const worker = { agent: "scout", description: "Inspect code", status: "queued" as const };

test("lifecycle failures can replace a generic cancellation reason", async () => {
	const manager = new SubagentJobManager<string>();
	const job = manager.start({
		mode: "single",
		description: "cancel",
		workers: [{ agent: "worker", description: "worker", status: "queued" }],
		run: async (signal, jobId) => {
			await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
			manager.setError(jobId, "process-tree termination could not be confirmed");
			throw new Error("cancelled");
		},
	});
	while (manager.get(job.id)?.status !== "running") await new Promise((resolve) => setTimeout(resolve, 0));
	await manager.cancel(job.id);
	assert.equal(manager.get(job.id)?.error, "process-tree termination could not be confirmed");
});

test("completed worker results are retrievable before sibling workers finish", async () => {
	let releaseJob!: () => void;
	const manager = new SubagentJobManager<string, { response: string }>();
	const job = manager.start({
		mode: "parallel",
		description: "parallel",
		workers: [
			{ agent: "fast", description: "fast", status: "queued" },
			{ agent: "slow", description: "slow", status: "queued" },
		],
		run: async (_signal, jobId) => {
			manager.updateWorker(jobId, 0, "completed", { response: "fast answer" });
			await new Promise<void>((resolve) => (releaseJob = resolve));
			return "done";
		},
	});
	while (!manager.get(job.id)?.workers[0].result) await new Promise((resolve) => setTimeout(resolve, 0));
	assert.deepEqual(manager.get(job.id)?.workers[0].result, { response: "fast answer" });
	assert.equal(manager.get(job.id)?.status, "running");
	releaseJob();
	await manager.wait(job.id);
});

test("start returns immediately and completion is retained", async () => {
	let finish!: (value: string) => void;
	const deferred = new Promise<string>((resolve) => {
		finish = resolve;
	});
	const completed: string[] = [];
	const manager = new SubagentJobManager<string>({
		onFinish: (job) => {
			completed.push(job.id);
		},
	});

	const started = Date.now();
	const job = manager.start({
		mode: "single",
		description: "scout — Inspect code",
		workers: [worker],
		run: async () => deferred,
	});

	assert.ok(Date.now() - started < 50);
	assert.match(job.id, /^sa-/);
	assert.ok(["queued", "running"].includes(manager.get(job.id)!.status));
	finish("done");
	const result = await manager.wait(job.id);
	assert.equal(result?.status, "completed");
	assert.equal(result?.result, "done");
	assert.deepEqual(completed, [job.id]);
});

test("result failure reasons are retained and delivered to completion hooks", async () => {
	let finishedError: string | undefined;
	const manager = new SubagentJobManager<{ error?: string }>({
		onFinish: (job) => {
			finishedError = job.error;
		},
	});
	const job = manager.start({
		mode: "single",
		description: "review",
		workers: [worker],
		run: async () => ({ error: "review found blocking issues" }),
		failureReason: (result) => result.error,
	});

	const result = await manager.wait(job.id);
	assert.equal(result?.status, "failed");
	assert.equal(result?.error, "review found blocking issues");
	assert.equal(finishedError, "review found blocking issues");
});

test("failure predicate remains supported", async () => {
	const manager = new SubagentJobManager<number>();
	const job = manager.start({
		mode: "single",
		description: "review",
		workers: [worker],
		run: async () => 1,
		isFailure: (result) => result !== 0,
	});
	const result = await manager.wait(job.id);
	assert.equal(result?.status, "failed");
	assert.equal(result?.error, "Subagent job failed");
});

test("cancel waits for abort cleanup and suppresses shutdown notifications", async () => {
	let cleaned = false;
	let notifications = 0;
	const manager = new SubagentJobManager<string>({
		onFinish: () => {
			notifications++;
		},
	});
	const job = manager.start({
		mode: "single",
		description: "long task",
		workers: [worker],
		failureReason: () => "workflow failed",
		run: async (signal) => {
			await new Promise<void>((resolve) => {
				signal.addEventListener(
					"abort",
					() => setTimeout(() => {
						cleaned = true;
						resolve();
					}, 20),
					{ once: true },
				);
			});
			return "failed workflow";
		},
	});

	await new Promise((resolve) => setTimeout(resolve, 0));
	await manager.cancelAll(false);
	assert.equal(cleaned, true);
	const result = manager.get(job.id);
	assert.equal(result?.status, "cancelled");
	assert.equal(result?.error, "Subagent job was cancelled during session shutdown.");
	assert.equal(notifications, 0);
});

test("waitFor resolves instantly for already-finished jobs", async () => {
	const manager = new SubagentJobManager<string>();
	const job = manager.start({
		mode: "single",
		description: "finished",
		workers: [worker],
		run: async () => "done",
	});
	await manager.wait(job.id);

	const started = Date.now();
	const result = await manager.waitFor([job.id], { timeoutMs: 5000 });
	assert.ok(Date.now() - started < 50);
	assert.equal(result.timedOut, false);
	assert.equal(result.aborted, false);
	assert.deepEqual(result.missing, []);
	assert.equal(result.jobs.length, 1);
	assert.equal(result.jobs[0].status, "completed");
});

test("waitFor mode:all waits for the slowest job", async () => {
	let releaseSlow!: () => void;
	const manager = new SubagentJobManager<string>();
	const fast = manager.start({
		mode: "single",
		description: "fast",
		workers: [worker],
		run: async () => "fast done",
	});
	const slow = manager.start({
		mode: "single",
		description: "slow",
		workers: [worker],
		run: async () => new Promise<string>((resolve) => (releaseSlow = () => resolve("slow done"))),
	});

	let resolved = false;
	const pending = manager.waitFor([fast.id, slow.id], { mode: "all", timeoutMs: 5000 }).then((result) => {
		resolved = true;
		return result;
	});
	await manager.wait(fast.id);
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(resolved, false);

	releaseSlow();
	const result = await pending;
	assert.equal(resolved, true);
	assert.equal(result.timedOut, false);
	assert.equal(result.jobs.length, 2);
	assert.ok(result.jobs.every((j) => j.status === "completed"));
});

test("waitFor mode:any returns after the first job finishes", async () => {
	const manager = new SubagentJobManager<string>();
	const fast = manager.start({
		mode: "single",
		description: "fast",
		workers: [worker],
		run: async () => "fast done",
	});
	const slow = manager.start({
		mode: "single",
		description: "slow",
		workers: [worker],
		run: async () => new Promise<string>(() => {}),
	});

	const result = await manager.waitFor([fast.id, slow.id], { mode: "any", timeoutMs: 5000 });
	assert.equal(result.timedOut, false);
	assert.equal(result.jobs.length, 2);
	const fastSnapshot = result.jobs.find((j) => j.id === fast.id);
	const slowSnapshot = result.jobs.find((j) => j.id === slow.id);
	assert.equal(fastSnapshot?.status, "completed");
	assert.equal(slowSnapshot?.status, "running");
});

test("waitFor times out while leaving the still-running job untouched", async () => {
	let releaseSlow!: () => void;
	const manager = new SubagentJobManager<string>();
	const job = manager.start({
		mode: "single",
		description: "slow",
		workers: [worker],
		run: async () => new Promise<string>((resolve) => (releaseSlow = () => resolve("eventually done"))),
	});

	const result = await manager.waitFor([job.id], { timeoutMs: 20 });
	assert.equal(result.timedOut, true);
	assert.equal(result.aborted, false);
	assert.equal(result.jobs.length, 1);
	assert.equal(result.jobs[0].status, "running");

	releaseSlow();
	const finished = await manager.wait(job.id);
	assert.equal(finished?.status, "completed");
	assert.equal(finished?.result, "eventually done");
});

test("waitFor abort via AbortSignal resolves without cancelling the job", async () => {
	let releaseSlow!: () => void;
	const manager = new SubagentJobManager<string>();
	const job = manager.start({
		mode: "single",
		description: "slow",
		workers: [worker],
		run: async () => new Promise<string>((resolve) => (releaseSlow = () => resolve("still finished"))),
	});

	const controller = new AbortController();
	const pending = manager.waitFor([job.id], { timeoutMs: 5000, signal: controller.signal });
	await new Promise((resolve) => setTimeout(resolve, 10));
	controller.abort();
	const result = await pending;
	assert.equal(result.aborted, true);
	assert.equal(result.timedOut, false);
	assert.equal(result.jobs[0].status, "running");

	releaseSlow();
	const finished = await manager.wait(job.id);
	assert.equal(finished?.status, "completed");
});

test("waitFor reports unknown ids as missing", async () => {
	const manager = new SubagentJobManager<string>();
	const job = manager.start({
		mode: "single",
		description: "known",
		workers: [worker],
		run: async () => "done",
	});
	await manager.wait(job.id);

	const result = await manager.waitFor([job.id, "sa-unknown"], { timeoutMs: 5000 });
	assert.deepEqual(result.missing, ["sa-unknown"]);
	assert.equal(result.jobs.length, 1);
	assert.equal(result.jobs[0].id, job.id);
});

test("waitFor resolves immediately for an empty id list", async () => {
	const manager = new SubagentJobManager<string>();
	const started = Date.now();
	const result = await manager.waitFor([], { timeoutMs: 5000 });
	assert.ok(Date.now() - started < 50);
	assert.deepEqual(result.jobs, []);
	assert.deepEqual(result.missing, []);
	assert.equal(result.timedOut, false);
	assert.equal(result.aborted, false);
});

test("waitFor does not reject when a job's run function rejects", async () => {
	const manager = new SubagentJobManager<string>();
	const job = manager.start({
		mode: "single",
		description: "explodes",
		workers: [worker],
		run: async () => {
			throw new Error("boom");
		},
	});

	const result = await manager.waitFor([job.id], { timeoutMs: 5000 });
	assert.equal(result.timedOut, false);
	assert.equal(result.jobs[0].status, "failed");
});

test("throwing change hooks do not disrupt job completion", async () => {
	const manager = new SubagentJobManager<string>({
		onChange: () => {
			throw new Error("render failed");
		},
	});
	const job = manager.start({
		mode: "single",
		description: "safe lifecycle",
		workers: [worker],
		run: async () => "ok",
	});
	const result = await manager.wait(job.id);
	assert.equal(result?.status, "completed");
	assert.equal(result?.result, "ok");
});

test("waitFor never returns before the completion hook for a finished job has run", async () => {
	const finished: string[] = [];
	const manager = new SubagentJobManager<string>({
		onFinish: async (job) => {
			await new Promise((resolve) => setTimeout(resolve, 5));
			finished.push(job.id);
		},
	});
	const job = manager.start({
		mode: "single",
		description: "fast",
		workers: [worker],
		run: async () => "done",
	});

	// The status is assigned before onFinish runs, so a caller polling status
	// alone can observe a "finished" job whose result has not been delivered.
	while (manager.get(job.id)?.status !== "completed") await new Promise((resolve) => setTimeout(resolve, 0));
	assert.deepEqual(finished, [], "precondition: the hook is still in flight");

	const result = await manager.waitFor([job.id], { timeoutMs: 5000 });
	assert.equal(result.timedOut, false);
	assert.deepEqual(finished, [job.id], "waitFor must not return ahead of the completion hook");
});

test("waitFor mode:any also waits for the finished job's completion hook", async () => {
	const finished: string[] = [];
	const manager = new SubagentJobManager<string>({
		onFinish: async (job) => {
			await new Promise((resolve) => setTimeout(resolve, 5));
			finished.push(job.id);
		},
	});
	const fast = manager.start({ mode: "single", description: "fast", workers: [worker], run: async () => "fast" });
	const slow = manager.start({
		mode: "single",
		description: "slow",
		workers: [worker],
		run: () => new Promise<string>((resolve) => setTimeout(() => resolve("slow"), 200)),
	});

	const result = await manager.waitFor([fast.id, slow.id], { mode: "any", timeoutMs: 5000 });
	assert.equal(result.timedOut, false);
	assert.deepEqual(finished, [fast.id]);
	assert.equal(manager.get(slow.id)?.status, "running", "the slower job is left running");
});
