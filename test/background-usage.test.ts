import assert from "node:assert/strict";
import test from "node:test";
import { BackgroundUsageLedger } from "../src/background-usage.ts";
import { aggregateUsage, emptyUsage } from "../src/results.ts";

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

test("background usage round-trips a v2 snapshot's per-worker keys", () => {
	const ledger = new BackgroundUsageLedger();
	ledger.record("job-1:1", usage(8, 2, 10, 0.03));
	ledger.record("job-1:2", usage(5, 1));
	const snapshot = ledger.snapshot();

	assert.equal(snapshot.version, 2);
	assert.deepEqual(Object.keys(snapshot.workers).sort(), ["job-1:1", "job-1:2"]);

	const restored = new BackgroundUsageLedger();
	assert.equal(restored.restore(snapshot), true);
	assert.deepEqual(restored.snapshot(), snapshot);
});

test("regression: re-recording an already-known worker after a v2 restore does not double count", () => {
	const ledger = new BackgroundUsageLedger();
	ledger.record("job-1:1", usage(8, 2, 10, 0.03));
	const snapshot = ledger.snapshot();

	const restored = new BackgroundUsageLedger();
	restored.restore(snapshot);

	// A replayed completion for a worker the restored ledger already knows about via its
	// idempotency key must be a no-op, not an addition on top of the restored aggregate.
	assert.equal(restored.record("job-1:1", usage(8, 2, 10, 0.03)), false);

	const after = restored.snapshot();
	assert.equal(after.workerCount, 1);
	assert.equal(after.usage.input, 8);
	assert.equal(after.usage.output, 2);
	assert.equal(after.usage.cacheRead, 10);
	assert.equal(after.usage.cost.total, 0.03);
});

test("re-recording a known worker after restore with different usage replaces rather than adds", () => {
	const ledger = new BackgroundUsageLedger();
	ledger.record("job-1:1", usage(8, 2, 10, 0.03));

	const restored = new BackgroundUsageLedger();
	restored.restore(ledger.snapshot());

	assert.equal(restored.record("job-1:1", usage(12, 3, 10, 0.05)), true);

	const snapshot = restored.snapshot();
	assert.equal(snapshot.workerCount, 1);
	assert.equal(snapshot.usage.input, 12);
	assert.equal(snapshot.usage.output, 3);
	assert.equal(snapshot.usage.cost.total, 0.05);
});

test("background usage restores a v1 snapshot's aggregate but cannot dedupe (no keys)", () => {
	const ledger = new BackgroundUsageLedger();
	const v1 = { version: 1 as const, usage: usage(8, 2, 10, 0.03), workerCount: 1 };
	assert.equal(ledger.restore(v1), true);

	// v1 snapshots predate per-worker keys, so a v1 restore has nothing to dedupe against: a
	// worker recorded again is indistinguishable from a genuinely new one and gets added.
	assert.equal(ledger.record("job-1:1", usage(8, 2, 10, 0.03)), true);

	const snapshot = ledger.snapshot();
	assert.equal(snapshot.workerCount, 2);
	assert.equal(snapshot.usage.input, 16);
	assert.equal(snapshot.usage.cacheRead, 20);
});

test("background usage drops malformed worker entries individually while keeping valid ones", () => {
	const goodUsage = usage(8, 2, 10, 0.03);
	const malformedInput = usage(1, 2) as any;
	malformedInput.input = "1";
	const snapshot = {
		version: 2 as const,
		usage: aggregateUsage([goodUsage]),
		workerCount: 3,
		workers: {
			good: goodUsage,
			"bad-metric": malformedInput,
			"bad-shape": null,
		},
	} as any;

	const ledger = new BackgroundUsageLedger();
	assert.equal(ledger.restore(snapshot), true);

	// The surviving key still dedupes...
	assert.equal(ledger.record("good", goodUsage), false);
	// ...while a never-seen key is still recorded normally.
	assert.equal(ledger.record("new-worker", usage(1, 1)), true);

	const result = ledger.snapshot();
	assert.deepEqual(Object.keys(result.workers).sort(), ["good", "new-worker"]);
	assert.equal(result.usage.input, 9);
	// The two malformed entries collapse into the unkeyed remainder, so the total distinct
	// worker count (3 from the original snapshot, plus the newly recorded one) is preserved.
	assert.equal(result.workerCount, 4);
});

test("background usage falls back to empty state for malformed snapshots", () => {
	const ledger = new BackgroundUsageLedger();
	assert.equal(ledger.restore(undefined), false);
	assert.equal(ledger.restore(null as any), false);
	assert.equal(ledger.restore({} as any), false);
	assert.equal(ledger.restore({ version: 3, usage: usage(1, 2), workerCount: 1 } as any), false);

	assert.equal(ledger.restore({ version: 1, workerCount: 3, usage: undefined } as any), false);
	assert.equal(ledger.restore({ version: 1, workerCount: 1, usage: usage(-1, 2) } as any), false);
	assert.equal(ledger.restore({ version: 1, workerCount: 1, usage: usage(Number.NaN, 2) } as any), false);
	const stringMetric = usage(1, 2) as any;
	stringMetric.input = "1";
	assert.equal(ledger.restore({ version: 1, workerCount: 1, usage: stringMetric }), false);

	assert.equal(
		ledger.restore({ version: 2, workerCount: -1, usage: usage(1, 2), workers: {} } as any),
		false,
	);
	assert.equal(
		ledger.restore({ version: 2, workerCount: 1, usage: undefined, workers: {} } as any),
		false,
	);
	assert.equal(
		ledger.restore({ version: 2, workerCount: Number.NaN, usage: usage(1, 2), workers: {} } as any),
		false,
	);

	assert.deepEqual(ledger.snapshot(), { version: 2, workerCount: 0, usage: emptyUsage(), workers: {} });
});

test("background usage caps the retained worker key count", () => {
	const ledger = new BackgroundUsageLedger();
	const cap = 500;
	const total = cap + 5;
	for (let i = 0; i < total; i++) {
		ledger.record(`job-${i}`, usage(1, 0));
	}

	const snapshot = ledger.snapshot();
	assert.equal(Object.keys(snapshot.workers).length, cap);
	// Every recorded worker still counts toward the total, and its usage is still reflected in
	// the aggregate, even once its idempotency key has been evicted.
	assert.equal(snapshot.workerCount, total);
	assert.equal(snapshot.usage.input, total);

	// Oldest-recorded keys are evicted first; the most recent ones are retained.
	assert.equal("job-0" in snapshot.workers, false);
	assert.equal(`job-${total - 1}` in snapshot.workers, true);
});
