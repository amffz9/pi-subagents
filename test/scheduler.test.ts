import assert from "node:assert/strict";
import test from "node:test";
import { DagScheduler, type DagTask, validateDag } from "../src/scheduler.ts";

// --- validateDag -----------------------------------------------------------

test("a graph with no ids and no needs is valid (today's flat parallel workflow)", () => {
	const tasks: DagTask[] = [{}, {}, {}];
	assert.deepEqual(validateDag(tasks), { ok: true });
});

test("an id-less task is valid even though it can never be depended on", () => {
	const tasks: DagTask[] = [{ id: "a" }, {}, { id: "c", needs: ["a"] }];
	assert.deepEqual(validateDag(tasks), { ok: true });
});

test("an id must match the allowed character set and length", () => {
	const tooLong = "x".repeat(33);
	for (const bad of ["has space", "slash/es", "dot.ted", "", tooLong]) {
		const result = validateDag([{ id: bad }]);
		assert.equal(result.ok, false);
		if (!result.ok) {
			assert.match(result.reason, /invalid id/);
			assert.match(result.reason, /Task 0/);
		}
	}
});

test("a maximal-length id (32 chars) of allowed characters is accepted", () => {
	const id = "a".repeat(32);
	assert.deepEqual(validateDag([{ id }]), { ok: true });
});

test("duplicate ids are refused, naming both offending task indexes", () => {
	const result = validateDag([{ id: "dup" }, { id: "other" }, { id: "dup" }]);
	assert.equal(result.ok, false);
	if (!result.ok) {
		assert.match(result.reason, /Duplicate task id "dup"/);
		assert.match(result.reason, /tasks 0 and 2/);
	}
});

test("a needs entry naming an unknown id is refused, naming the missing id and the task index", () => {
	const result = validateDag([{ id: "a" }, { id: "b", needs: ["ghost"] }]);
	assert.equal(result.ok, false);
	if (!result.ok) {
		assert.match(result.reason, /Task 1/);
		assert.match(result.reason, /"ghost"/);
	}
});

test("a task depending on its own id is refused", () => {
	const result = validateDag([{ id: "a", needs: ["a"] }]);
	assert.equal(result.ok, false);
	if (!result.ok) {
		assert.match(result.reason, /cannot depend on its own id/);
		assert.match(result.reason, /Task 0/);
	}
});

test("a direct two-node cycle is refused, naming the ids involved", () => {
	const result = validateDag([
		{ id: "a", needs: ["b"] },
		{ id: "b", needs: ["a"] },
	]);
	assert.equal(result.ok, false);
	if (!result.ok) {
		assert.match(result.reason, /Cycle detected/);
		assert.match(result.reason, /a/);
		assert.match(result.reason, /b/);
	}
});

test("a longer transitive cycle (a -> b -> c -> a) is refused", () => {
	const result = validateDag([
		{ id: "a", needs: ["c"] },
		{ id: "b", needs: ["a"] },
		{ id: "c", needs: ["b"] },
	]);
	assert.equal(result.ok, false);
	if (!result.ok) assert.match(result.reason, /Cycle detected/);
});

test("a diamond graph (a -> b, a -> c, b+c -> d) is valid", () => {
	const tasks: DagTask[] = [
		{ id: "a" },
		{ id: "b", needs: ["a"] },
		{ id: "c", needs: ["a"] },
		{ id: "d", needs: ["b", "c"] },
	];
	assert.deepEqual(validateDag(tasks), { ok: true });
});

test("a shared dependency reused by many tasks (fan-out) without a cycle is valid", () => {
	const tasks: DagTask[] = [
		{ id: "root" },
		{ id: "x1", needs: ["root"] },
		{ id: "x2", needs: ["root"] },
		{ id: "x3", needs: ["root"] },
	];
	assert.deepEqual(validateDag(tasks), { ok: true });
});

// --- DagScheduler: flat / no-deps -------------------------------------------

test("with no dependencies, every index is ready immediately, in ascending order", () => {
	const scheduler = new DagScheduler([{}, {}, {}]);
	assert.deepEqual(scheduler.ready(), [0, 1, 2]);
	assert.equal(scheduler.done(), false);
});

test("markStarted removes a task from ready() without settling it", () => {
	const scheduler = new DagScheduler([{}, {}]);
	scheduler.markStarted(0);
	assert.deepEqual(scheduler.ready(), [1]);
	assert.equal(scheduler.done(), false);
});

test("a flat graph is done() only once every task has settled", () => {
	const scheduler = new DagScheduler([{}, {}]);
	scheduler.markStarted(0);
	scheduler.markStarted(1);
	assert.equal(scheduler.done(), false);
	scheduler.markSettled(0, true);
	assert.equal(scheduler.done(), false);
	scheduler.markSettled(1, false);
	assert.equal(scheduler.done(), true);
});

// --- DagScheduler: diamond ---------------------------------------------------

function diamond(): DagTask[] {
	return [
		{ id: "a" }, // 0
		{ id: "b", needs: ["a"] }, // 1
		{ id: "c", needs: ["a"] }, // 2
		{ id: "d", needs: ["b", "c"] }, // 3
	];
}

test("in a diamond, only the root is ready until it succeeds", () => {
	const scheduler = new DagScheduler(diamond());
	assert.deepEqual(scheduler.ready(), [0]);
});

test("in a diamond, b and c become ready once a succeeds, and d waits for both", () => {
	const scheduler = new DagScheduler(diamond());
	scheduler.markStarted(0);
	scheduler.markSettled(0, true);
	assert.deepEqual(scheduler.ready(), [1, 2]);

	scheduler.markStarted(1);
	scheduler.markSettled(1, true);
	assert.deepEqual(scheduler.ready(), [2], "d must wait for c too");

	scheduler.markStarted(2);
	scheduler.markSettled(2, true);
	assert.deepEqual(scheduler.ready(), [3]);

	scheduler.markStarted(3);
	scheduler.markSettled(3, true);
	assert.equal(scheduler.done(), true);
});

test("in a diamond, settling b and c out of order (c before b) still unblocks d correctly", () => {
	const scheduler = new DagScheduler(diamond());
	scheduler.markStarted(0);
	scheduler.markSettled(0, true);

	scheduler.markStarted(2);
	scheduler.markSettled(2, true);
	assert.deepEqual(scheduler.ready(), [1], "b still pending, d not ready yet");

	scheduler.markStarted(1);
	scheduler.markSettled(1, true);
	assert.deepEqual(scheduler.ready(), [3]);
});

// --- DagScheduler: failure propagation --------------------------------------

test("a failed root transitively skips every descendant exactly once, in ascending order", () => {
	const scheduler = new DagScheduler(diamond());
	scheduler.markStarted(0);
	const skipped = scheduler.markSettled(0, false);
	assert.deepEqual(skipped, [1, 2, 3]);
	assert.deepEqual(scheduler.ready(), []);
	assert.equal(scheduler.done(), true);
});

test("a mid-graph failure skips only its downstream descendants, not siblings", () => {
	// a -> b -> d ; a -> c (independent of b/d)
	const tasks: DagTask[] = [
		{ id: "a" },
		{ id: "b", needs: ["a"] },
		{ id: "c", needs: ["a"] },
		{ id: "d", needs: ["b"] },
	];
	const scheduler = new DagScheduler(tasks);
	scheduler.markStarted(0);
	scheduler.markSettled(0, true);
	assert.deepEqual(scheduler.ready(), [1, 2]);

	scheduler.markStarted(1);
	const skipped = scheduler.markSettled(1, false);
	assert.deepEqual(skipped, [3], "only d depended on b; c is untouched");
	assert.deepEqual(scheduler.ready(), [2]);
});

test("a skipped index is never returned again by a later markSettled call", () => {
	const scheduler = new DagScheduler(diamond());
	scheduler.markStarted(0);
	const firstCascade = scheduler.markSettled(0, false);
	assert.deepEqual(firstCascade, [1, 2, 3]);

	// Caller mistakenly (or as part of concurrent bookkeeping) tries to settle an
	// already-skipped descendant directly; it must not be re-reported.
	const secondCascade = scheduler.markSettled(1, false);
	assert.deepEqual(secondCascade, []);
});

test("a diamond where only one arm fails skips the join but leaves the surviving arm alone", () => {
	const scheduler = new DagScheduler(diamond());
	scheduler.markStarted(0);
	scheduler.markSettled(0, true);

	scheduler.markStarted(1);
	const skipped = scheduler.markSettled(1, false); // b fails
	assert.deepEqual(skipped, [3], "d needed b, so d is skipped; c is independent of b");
	assert.deepEqual(scheduler.ready(), [2]);

	scheduler.markStarted(2);
	scheduler.markSettled(2, true);
	assert.deepEqual(scheduler.ready(), [], "d already skipped, must not reappear as ready");
	assert.equal(scheduler.done(), true);
});

test("a failure cascades through multiple hops of a chain in one call", () => {
	const tasks: DagTask[] = [
		{ id: "a" },
		{ id: "b", needs: ["a"] },
		{ id: "c", needs: ["b"] },
		{ id: "d", needs: ["c"] },
	];
	const scheduler = new DagScheduler(tasks);
	scheduler.markStarted(0);
	const skipped = scheduler.markSettled(0, false);
	assert.deepEqual(skipped, [1, 2, 3]);
});

test("a diamond that reconverges is only skipped once even though two paths reach it", () => {
	// a fails; both b and c depend on a, and d depends on both b and c.
	// d must appear exactly once in the cascade despite two incoming failed paths.
	const scheduler = new DagScheduler(diamond());
	scheduler.markStarted(0);
	const skipped = scheduler.markSettled(0, false);
	const dCount = skipped.filter((i) => i === 3).length;
	assert.equal(dCount, 1);
});

// --- DagScheduler: defensive / adversarial paths ----------------------------

test("markStarted on an out-of-range index is ignored rather than throwing", () => {
	const scheduler = new DagScheduler([{}]);
	assert.doesNotThrow(() => scheduler.markStarted(-1));
	assert.doesNotThrow(() => scheduler.markStarted(99));
	assert.deepEqual(scheduler.ready(), [0]);
});

test("markSettled on an out-of-range index is ignored and returns no cascade", () => {
	const scheduler = new DagScheduler([{}]);
	assert.deepEqual(scheduler.markSettled(-1, false), []);
	assert.deepEqual(scheduler.markSettled(99, true), []);
	assert.deepEqual(scheduler.ready(), [0]);
});

test("calling markSettled twice on the same index keeps the first outcome and reports no further cascade", () => {
	const scheduler = new DagScheduler(diamond());
	scheduler.markStarted(0);
	const first = scheduler.markSettled(0, false);
	assert.deepEqual(first, [1, 2, 3]);

	// Second call flips succeeded=true, but the failure already latched; state must not flip.
	const second = scheduler.markSettled(0, true);
	assert.deepEqual(second, []);
	assert.deepEqual(scheduler.ready(), [], "b/c/d must remain skipped, not become ready");
});

test("markStarted after a task has already settled is a no-op", () => {
	const scheduler = new DagScheduler([{}]);
	scheduler.markSettled(0, true);
	scheduler.markStarted(0);
	assert.deepEqual(scheduler.ready(), []);
	assert.equal(scheduler.done(), true);
});

test("markSettled without a prior markStarted still settles the task (direct-settle is tolerated)", () => {
	const scheduler = new DagScheduler([{}]);
	const skipped = scheduler.markSettled(0, true);
	assert.deepEqual(skipped, []);
	assert.equal(scheduler.done(), true);
});

test("a needs list with a duplicate id still only requires one success and cascades a failure once", () => {
	const tasks: DagTask[] = [{ id: "a" }, { id: "b", needs: ["a", "a"] }];
	const scheduler = new DagScheduler(tasks);
	scheduler.markStarted(0);
	const skipped = scheduler.markSettled(0, false);
	assert.deepEqual(skipped, [1]);
});

test("an empty task list is immediately done with nothing ready", () => {
	const scheduler = new DagScheduler([]);
	assert.deepEqual(scheduler.ready(), []);
	assert.equal(scheduler.done(), true);
});
