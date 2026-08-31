import assert from "node:assert/strict";
import test from "node:test";
import { DurableStore, restoreState, type DurableStoreHost } from "../src/store.ts";
import {
	emptyState,
	parseState,
	RETAINED_WORKFLOWS,
	STATE_ENTRY_TYPE,
	STATE_VERSION,
	type AttemptRecord,
	type CompletionPacket,
	type ProcessLease,
	type SubagentsState,
	type WorkerRecord,
	type WorkflowRecord,
} from "../src/state.ts";
import { emptyUsage } from "../src/results.ts";

/** Records every appendEntry call; can be flipped to throw like a broken host. */
class FakeHost implements DurableStoreHost {
	calls: { customType: string; data: unknown }[] = [];
	throwing = false;

	appendEntry(customType: string, data: unknown): void {
		if (this.throwing) throw new Error("host is down");
		this.calls.push({ customType, data: structuredClone(data) });
	}
}

/**
 * A single-slot fake timer standing in for `setTimeout`. The store only ever
 * has one pending timer at a time (`update` coalesces into it), so one slot
 * is enough; `fire` drives it deterministically without a real sleep.
 */
function fakeTimer() {
	let scheduled: { fn: () => void } | undefined;
	return {
		setTimer(fn: () => void, _ms: number) {
			const entry = { fn };
			scheduled = entry;
			return {
				cancel() {
					if (scheduled === entry) scheduled = undefined;
				},
			};
		},
		fire() {
			const entry = scheduled;
			scheduled = undefined;
			entry?.fn();
		},
		get isScheduled() {
			return scheduled !== undefined;
		},
	};
}

function workflow(id: string, status: WorkflowRecord["status"], createdAt: number): WorkflowRecord {
	return {
		id,
		mode: "single",
		policy: "notify",
		description: id,
		status,
		createdAt,
		workers: [],
	};
}

test("many rapid updates coalesce into a single write", () => {
	const host = new FakeHost();
	const timer = fakeTimer();
	const store = new DurableStore(host, { setTimer: timer.setTimer });

	for (let i = 0; i < 5; i++) {
		store.update((state) => state.workflows.push(workflow(`w${i}`, "running", i)));
	}
	assert.equal(store.pending, true);
	timer.fire();

	assert.equal(host.calls.length, 1);
	assert.equal((host.calls[0].data as SubagentsState).workflows.length, 5);
});

test("seq increments once per write, not per update", () => {
	const host = new FakeHost();
	const timer = fakeTimer();
	const store = new DurableStore(host, { setTimer: timer.setTimer });

	store.update((state) => state.workflows.push(workflow("a", "running", 0)));
	store.update((state) => state.workflows.push(workflow("b", "running", 1)));
	timer.fire();
	assert.equal(host.calls.length, 1);
	assert.equal((host.calls[0].data as SubagentsState).seq, 1);

	store.update((state) => state.workflows.push(workflow("c", "running", 2)));
	timer.fire();
	assert.equal(host.calls.length, 2);
	assert.equal((host.calls[1].data as SubagentsState).seq, 2);
});

test("writes run pruneState so the snapshot stays bounded", () => {
	const host = new FakeHost();
	const timer = fakeTimer();
	const store = new DurableStore(host, { setTimer: timer.setTimer });

	const overflow = RETAINED_WORKFLOWS + 4;
	store.update((state) => {
		for (let i = 0; i < overflow; i++) state.workflows.push(workflow(`w${i}`, "completed", i));
	});
	timer.fire();

	const snapshot = host.calls[0].data as SubagentsState;
	assert.equal(snapshot.workflows.length, RETAINED_WORKFLOWS);
	// pruneState keeps the most recently finished workflows.
	assert.equal(snapshot.workflows[0].id, `w${overflow - 1}`);
});

test("a throwing host is swallowed and does not corrupt state or block later writes", () => {
	const host = new FakeHost();
	const timer = fakeTimer();
	const store = new DurableStore(host, { setTimer: timer.setTimer });

	host.throwing = true;
	store.update((state) => state.workflows.push(workflow("a", "running", 0)));
	assert.doesNotThrow(() => timer.fire());
	assert.equal(host.calls.length, 0);
	// The in-memory mutation and seq bump still happened despite the throw.
	assert.equal(store.state.workflows.length, 1);
	assert.equal(store.state.seq, 1);

	host.throwing = false;
	store.update((state) => state.workflows.push(workflow("b", "running", 1)));
	timer.fire();
	assert.equal(host.calls.length, 1);
	assert.equal((host.calls[0].data as SubagentsState).seq, 2);
	assert.equal((host.calls[0].data as SubagentsState).workflows.length, 2);
});

test("flush writes immediately when a write is pending and cancels the timer", () => {
	const host = new FakeHost();
	const timer = fakeTimer();
	const store = new DurableStore(host, { setTimer: timer.setTimer });

	store.update((state) => state.workflows.push(workflow("a", "running", 0)));
	assert.equal(store.pending, true);
	store.flush();

	assert.equal(store.pending, false);
	assert.equal(host.calls.length, 1);
	assert.equal(timer.isScheduled, false);

	// Firing whatever the timer would have done must not produce a second write.
	timer.fire();
	assert.equal(host.calls.length, 1);
});

test("flush with nothing pending writes nothing", () => {
	const host = new FakeHost();
	const timer = fakeTimer();
	const store = new DurableStore(host, { setTimer: timer.setTimer });

	store.flush();
	assert.equal(host.calls.length, 0);
	assert.equal(store.pending, false);
});

test("load replaces state wholesale without writing", () => {
	const host = new FakeHost();
	const timer = fakeTimer();
	const store = new DurableStore(host, { setTimer: timer.setTimer });

	const restored: SubagentsState = { ...emptyState(), seq: 7, workflows: [workflow("x", "interrupted", 0)] };
	store.load(restored);

	assert.equal(store.state.seq, 7);
	assert.equal(store.state.workflows.length, 1);
	assert.equal(store.pending, false);
	assert.equal(host.calls.length, 0);
});

function customEntry(data: unknown, customType = STATE_ENTRY_TYPE) {
	return { type: "custom", customType, data };
}

test("restoreState picks the snapshot with the highest seq, even out of order", () => {
	const low = { ...emptyState(), seq: 1 };
	const high = { ...emptyState(), seq: 5 };
	const mid = { ...emptyState(), seq: 3 };
	// `high` appears before `mid` and `low` in transcript order, simulating a
	// branch/fork where entries are not strictly seq-ascending.
	const entries = [customEntry(high), customEntry(low), customEntry(mid)];

	const result = restoreState(entries);
	assert.equal(result.seq, 5);
});

test("restoreState ignores non-custom entries, foreign customTypes, and malformed data", () => {
	const valid = { ...emptyState(), seq: 2 };
	const entries = [
		{ type: "message", role: "user", content: "hi" },
		customEntry({ some: "junk" }, "some-other-entry-type"),
		customEntry("not an object"),
		customEntry(null),
		customEntry({ version: STATE_VERSION }), // missing seq
		customEntry(valid),
	];

	const result = restoreState(entries);
	assert.equal(result.seq, 2);
});

test("restoreState returns emptyState() for empty or garbage input, and never throws", () => {
	assert.deepEqual(restoreState([]), emptyState());
	assert.deepEqual(restoreState([null, undefined, 42, "nope", {}, []] as unknown[]), emptyState());
	assert.doesNotThrow(() => restoreState(null as unknown as Iterable<unknown>));
	assert.deepEqual(restoreState(null as unknown as Iterable<unknown>), emptyState());
	assert.doesNotThrow(() => restoreState([{ type: "custom", customType: STATE_ENTRY_TYPE, data: { toJSON() {} } }]));
});

function fullyPopulatedState(): SubagentsState {
	const usage = emptyUsage();
	usage.input = 100;
	usage.output = 50;
	usage.cost.input = 0.01;
	usage.cost.total = 0.02;

	const attempt: AttemptRecord = {
		attempt: 1,
		pid: 4242,
		sessionId: "worker-session-1",
		startedAt: 1000,
		endedAt: 2000,
		exitCode: 0,
	};
	const worker: WorkerRecord = {
		index: 0,
		agent: "scout",
		description: "Inspect code",
		step: 1,
		status: "completed",
		attempts: [attempt],
		summary: {
			agent: "scout",
			step: 1,
			text: "found the bug",
			byteTotal: 13,
			truncated: false,
			usage,
			turns: 3,
			model: "claude",
			effort: "medium",
		},
	};
	const wf: WorkflowRecord = {
		id: "wf-1",
		mode: "single",
		policy: "resume",
		parentTurnKey: "turn-1",
		description: "run scout",
		status: "completed",
		createdAt: 500,
		finishedAt: 2500,
		workers: [worker],
	};
	const packet: CompletionPacket = {
		id: "packet-1",
		workflowIds: ["wf-1"],
		policy: "resume",
		state: "delivered",
		createdAt: 2500,
		readyAt: 2600,
		deliveredAt: 2700,
		content: "wf-1 finished",
	};
	const lease: ProcessLease = {
		pid: 4242,
		workflowId: "wf-1",
		workerIndex: 0,
		startedAt: 1000,
		sessionMarker: "marker-abc",
	};
	return {
		version: STATE_VERSION,
		seq: 9,
		workflows: [wf],
		outbox: [packet],
		leases: [lease],
	};
}

test("a restored state round-trips through parseState unchanged for a fully-populated snapshot", () => {
	const original = fullyPopulatedState();
	const entries = [customEntry(original)];

	const restored = restoreState(entries);
	assert.deepEqual(restored, parseState(original));
});

test("restoreState does not hand back an object aliasing the caller's entries", () => {
	const original = fullyPopulatedState();
	const entries = [customEntry(original)];

	const restored = restoreState(entries);
	restored.workflows[0].workers[0].summary!.text = "mutated";
	restored.leases[0].pid = -1;

	assert.equal(original.workflows[0].workers[0].summary!.text, "found the bug");
	assert.equal(original.leases[0].pid, 4242);
});
