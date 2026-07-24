import assert from "node:assert/strict";
import test from "node:test";
import { SubagentJobManager } from "./jobs.ts";

const worker = { agent: "scout", description: "Inspect code", status: "queued" as const };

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
