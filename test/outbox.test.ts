import assert from "node:assert/strict";
import test from "node:test";
import { CompletionOutbox, type OutboxStore } from "../src/outbox.ts";
import { emptyState, type SubagentsState } from "../src/state.ts";

/** Tiny fake store satisfying OutboxStore; simpler than a real DurableStore for these tests. */
function fakeStore(initial: SubagentsState = emptyState()): OutboxStore {
	const store = {
		state: initial,
		update(mutate: (state: SubagentsState) => void) {
			mutate(store.state);
		},
	};
	return store;
}

test("create is idempotent per id: creating twice returns the existing packet and does not duplicate it", () => {
	const store = fakeStore();
	const outbox = new CompletionOutbox(store);

	const first = outbox.create({ id: "pkt-1", workflowIds: ["w-1"], policy: "resume", content: "hello" });
	const second = outbox.create({ id: "pkt-1", workflowIds: ["w-2"], policy: "nextTurn", content: "different" });

	assert.equal(second, first);
	assert.equal(store.state.outbox.length, 1);
	assert.deepEqual(store.state.outbox[0].workflowIds, ["w-1"]);
	assert.equal(store.state.outbox[0].policy, "resume");
});

test("get, list, and ready reflect outbox state", () => {
	const store = fakeStore();
	const outbox = new CompletionOutbox(store);

	outbox.create({ id: "a", workflowIds: [], policy: "notify", content: "a" });
	outbox.create({ id: "b", workflowIds: [], policy: "notify", content: "b" });
	outbox.transition("b", "ready");

	assert.equal(outbox.get("a")?.id, "a");
	assert.equal(outbox.get("missing"), undefined);
	assert.equal(outbox.list().length, 2);
	assert.deepEqual(
		outbox.ready().map((packet) => packet.id),
		["b"],
	);
});

test("the happy path walks pending -> ready -> delivering -> delivered -> consumed", () => {
	const store = fakeStore();
	const outbox = new CompletionOutbox(store);
	outbox.create({ id: "p", workflowIds: [], policy: "notify", content: "c" });
	assert.equal(outbox.get("p")?.state, "pending");

	assert.equal(outbox.transition("p", "ready"), true);
	assert.equal(outbox.get("p")?.state, "ready");

	assert.equal(outbox.transition("p", "delivering"), true);
	assert.equal(outbox.get("p")?.state, "delivering");

	assert.equal(outbox.transition("p", "delivered"), true);
	assert.equal(outbox.get("p")?.state, "delivered");

	assert.equal(outbox.transition("p", "consumed"), true);
	assert.equal(outbox.get("p")?.state, "consumed");
});

test("delivering -> ready is allowed as the crash-recovery path", () => {
	const store = fakeStore();
	const outbox = new CompletionOutbox(store);
	outbox.create({ id: "p", workflowIds: [], policy: "notify", content: "c" });
	outbox.transition("p", "ready");
	outbox.transition("p", "delivering");

	assert.equal(outbox.transition("p", "ready"), true);
	assert.equal(outbox.get("p")?.state, "ready");
});

test("illegal transitions are refused and leave state unchanged", () => {
	const store = fakeStore();
	const outbox = new CompletionOutbox(store);

	// pending -> delivered is not a legal jump.
	outbox.create({ id: "p1", workflowIds: [], policy: "notify", content: "c" });
	assert.equal(outbox.transition("p1", "delivered"), false);
	assert.equal(outbox.get("p1")?.state, "pending");

	// consumed -> ready is not a legal jump; consumed is terminal.
	outbox.create({ id: "p2", workflowIds: [], policy: "notify", content: "c" });
	outbox.transition("p2", "ready");
	outbox.transition("p2", "delivering");
	outbox.transition("p2", "delivered");
	outbox.transition("p2", "consumed");
	assert.equal(outbox.transition("p2", "ready"), false);
	assert.equal(outbox.get("p2")?.state, "consumed");

	// delivered -> delivering is not a legal jump (only "consumed" follows "delivered").
	outbox.create({ id: "p3", workflowIds: [], policy: "notify", content: "c" });
	outbox.transition("p3", "ready");
	outbox.transition("p3", "delivering");
	outbox.transition("p3", "delivered");
	assert.equal(outbox.transition("p3", "delivering"), false);
	assert.equal(outbox.get("p3")?.state, "delivered");
});

test("transition applies its patch only when the transition succeeds", () => {
	const store = fakeStore();
	const outbox = new CompletionOutbox(store);
	outbox.create({ id: "p", workflowIds: [], policy: "notify", content: "c" });

	// Rejected transition: patch must not leak through.
	const rejected = outbox.transition("p", "delivered", { deliveredAt: 999 });
	assert.equal(rejected, false);
	assert.equal(outbox.get("p")?.deliveredAt, undefined);

	// Accepted transitions: patch fields land.
	outbox.transition("p", "ready", { readyAt: 111 });
	assert.equal(outbox.get("p")?.readyAt, 111);

	outbox.transition("p", "delivering", { downgradedTo: "nextTurn" });
	assert.equal(outbox.get("p")?.downgradedTo, "nextTurn");

	outbox.transition("p", "delivered", { deliveredAt: 222 });
	assert.equal(outbox.get("p")?.deliveredAt, 222);
	assert.equal(outbox.get("p")?.state, "delivered");
});

test("transitioning an unknown id returns false", () => {
	const store = fakeStore();
	const outbox = new CompletionOutbox(store);
	assert.equal(outbox.transition("nope", "ready"), false);
});

test("reconcile: a packet found in the transcript is marked consumed, whether ready or already delivered", () => {
	const store = fakeStore();
	const outbox = new CompletionOutbox(store);

	outbox.create({ id: "ready-pkt", workflowIds: [], policy: "notify", content: "c" });
	outbox.transition("ready-pkt", "ready");

	outbox.create({ id: "delivered-pkt", workflowIds: [], policy: "notify", content: "c" });
	outbox.transition("delivered-pkt", "ready");
	outbox.transition("delivered-pkt", "delivering");
	outbox.transition("delivered-pkt", "delivered");

	const result = outbox.reconcile(new Set(["ready-pkt", "delivered-pkt"]));
	assert.deepEqual(result.consumed.sort(), ["delivered-pkt", "ready-pkt"]);
	assert.equal(outbox.get("ready-pkt")?.state, "consumed");
	assert.equal(outbox.get("delivered-pkt")?.state, "consumed");
});

test("reconcile: a delivering packet absent from the transcript is a crash mid-send, retried back to ready", () => {
	const store = fakeStore();
	const outbox = new CompletionOutbox(store);
	outbox.create({ id: "stuck", workflowIds: [], policy: "notify", content: "c" });
	outbox.transition("stuck", "ready");
	outbox.transition("stuck", "delivering");

	const result = outbox.reconcile(new Set());
	assert.deepEqual(result.retried, ["stuck"]);
	assert.deepEqual(result.consumed, []);
	assert.equal(outbox.get("stuck")?.state, "ready");
});

test("reconcile: an already-consumed packet is left untouched even when its id is in the transcript", () => {
	const store = fakeStore();
	const outbox = new CompletionOutbox(store);
	outbox.create({ id: "done", workflowIds: [], policy: "notify", content: "c" });
	outbox.transition("done", "ready");
	outbox.transition("done", "delivering");
	outbox.transition("done", "delivered");
	outbox.transition("done", "consumed");

	const result = outbox.reconcile(new Set(["done"]));
	assert.deepEqual(result.consumed, []);
	assert.equal(outbox.get("done")?.state, "consumed");
});

test("reconcile: pending and ready packets absent from the transcript are left alone", () => {
	const store = fakeStore();
	const outbox = new CompletionOutbox(store);
	outbox.create({ id: "pending-pkt", workflowIds: [], policy: "notify", content: "c" });
	outbox.create({ id: "ready-pkt", workflowIds: [], policy: "notify", content: "c" });
	outbox.transition("ready-pkt", "ready");

	const result = outbox.reconcile(new Set());
	assert.deepEqual(result.consumed, []);
	assert.deepEqual(result.retried, []);
	assert.equal(outbox.get("pending-pkt")?.state, "pending");
	assert.equal(outbox.get("ready-pkt")?.state, "ready");
});

test("amend rewrites a packet that has not gone out yet", () => {
	const store = fakeStore();
	const outbox = new CompletionOutbox(store);
	outbox.create({ id: "open", workflowIds: ["a"], policy: "resume", content: "first" });
	outbox.transition("open", "ready");

	assert.equal(outbox.amend("open", "first and second", ["a", "b"]), true);
	assert.equal(outbox.get("open")?.content, "first and second");
	assert.deepEqual(outbox.get("open")?.workflowIds, ["a", "b"]);
	assert.equal(outbox.get("open")?.state, "ready", "amend is not a state transition");
});

test("amend is refused once a packet is in flight or unknown", () => {
	const store = fakeStore();
	const outbox = new CompletionOutbox(store);
	outbox.create({ id: "sent", workflowIds: ["a"], policy: "resume", content: "original" });
	outbox.transition("sent", "ready");
	outbox.transition("sent", "delivering");

	assert.equal(outbox.amend("sent", "rewritten", ["a", "b"]), false);
	assert.equal(outbox.amend("no-such-packet", "rewritten", []), false);
	assert.equal(outbox.get("sent")?.content, "original");
});

test("amend copies the workflow ids rather than aliasing the caller's array", () => {
	const store = fakeStore();
	const outbox = new CompletionOutbox(store);
	outbox.create({ id: "open", workflowIds: ["a"], policy: "resume", content: "c" });
	outbox.transition("open", "ready");

	const ids = ["a", "b"];
	outbox.amend("open", "c", ids);
	ids.push("c");
	assert.deepEqual(outbox.get("open")?.workflowIds, ["a", "b"]);
});
