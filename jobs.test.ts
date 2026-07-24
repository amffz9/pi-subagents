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

test("failure predicate marks a completed workflow as failed", async () => {
	const manager = new SubagentJobManager<number>();
	const job = manager.start({
		mode: "single",
		description: "review",
		workers: [worker],
		run: async () => 1,
		isFailure: (result) => result !== 0,
	});
	assert.equal((await manager.wait(job.id))?.status, "failed");
});

test("cancel waits for abort cleanup and suppresses shutdown notifications", async () => {
	let cleaned = false;
	let notifications = 0;
	const manager = new SubagentJobManager<void>({
		onFinish: () => {
			notifications++;
		},
	});
	const job = manager.start({
		mode: "single",
		description: "long task",
		workers: [worker],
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
		},
	});

	await new Promise((resolve) => setTimeout(resolve, 0));
	await manager.cancelAll(false);
	assert.equal(cleaned, true);
	assert.equal(manager.get(job.id)?.status, "cancelled");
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
