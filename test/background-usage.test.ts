import assert from "node:assert/strict";
import test from "node:test";
import { BackgroundUsageLedger } from "../src/background-usage.ts";
import { emptyUsage } from "../src/results.ts";

function usage(input: number, output: number, cacheRead = 0, cost = 0) {
	const value = emptyUsage();
	value.input = input;
	value.output = output;
	value.cacheRead = cacheRead;
	value.totalTokens = input + output + cacheRead;
	value.cost.input = cost;
	value.cost.total = cost;
	return value;
}

test("background usage records each worker once and replaces cumulative updates", () => {
	const ledger = new BackgroundUsageLedger();
	assert.equal(ledger.record("job-1:1", usage(10, 2, 4, 0.01)), true);
	assert.equal(ledger.record("job-1:1", usage(10, 2, 4, 0.01)), false);
	assert.equal(ledger.record("job-1:1", usage(12, 3, 4, 0.02)), true);
	assert.equal(ledger.record("job-1:2", usage(5, 1)), true);

	const snapshot = ledger.snapshot();
	assert.equal(snapshot.workerCount, 2);
	assert.equal(snapshot.usage.input, 17);
	assert.equal(snapshot.usage.output, 4);
	assert.equal(snapshot.usage.cacheRead, 4);
	assert.equal(snapshot.usage.cost.total, 0.02);
});

test("background usage restores a persisted aggregate and adds new workers", () => {
	const first = new BackgroundUsageLedger();
	first.record("job-1:1", usage(8, 2, 10, 0.03));

	const restored = new BackgroundUsageLedger();
	restored.restore(first.snapshot());
	restored.record("job-2:1", usage(4, 1, 5, 0.01));

	const snapshot = restored.snapshot();
	assert.equal(snapshot.workerCount, 2);
	assert.equal(snapshot.usage.input, 12);
	assert.equal(snapshot.usage.output, 3);
	assert.equal(snapshot.usage.cacheRead, 15);
	assert.equal(snapshot.usage.cost.total, 0.04);
});

test("background usage rejects malformed persisted state", () => {
	const ledger = new BackgroundUsageLedger();
	assert.equal(ledger.restore({ version: 1, workerCount: 3, usage: undefined } as any), false);
	assert.equal(ledger.restore({ version: 1, workerCount: 1, usage: usage(-1, 2) } as any), false);
	assert.equal(ledger.restore({ version: 1, workerCount: 1, usage: usage(Number.NaN, 2) } as any), false);
	const stringMetric = usage(1, 2) as any;
	stringMetric.input = "1";
	assert.equal(ledger.restore({ version: 1, workerCount: 1, usage: stringMetric }), false);
	assert.deepEqual(ledger.snapshot(), { version: 1, workerCount: 0, usage: emptyUsage() });
});
