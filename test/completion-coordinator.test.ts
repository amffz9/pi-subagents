import assert from "node:assert/strict";
import test from "node:test";
import {
	CompletionCoordinator,
	type CoordinatorHost,
	type CoordinatorMessage,
	type DeliverAs,
	type FinishedWorkflow,
} from "../src/completion-coordinator.ts";
import { CompletionOutbox, type OutboxStore } from "../src/outbox.ts";
import { emptyState, type CompletionPacket, type SubagentsState } from "../src/state.ts";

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

interface SentCall {
	message: CoordinatorMessage;
	options: { deliverAs?: DeliverAs; triggerTurn?: boolean };
}

interface NotifyCall {
	text: string;
	level: "info" | "warning" | "error";
}

/** Records every host call; `idle` and `throwOnSend` are flipped mid-test to drive scenarios. */
class FakeHost implements CoordinatorHost {
	sent: SentCall[] = [];
	notifications: NotifyCall[] = [];
	idle = true;
	throwOnSend = false;

	sendMessage(message: CoordinatorMessage, options: { deliverAs?: DeliverAs; triggerTurn?: boolean }): void {
		if (this.throwOnSend) throw new Error("send failed");
		this.sent.push({ message, options });
	}

	notify(text: string, level: "info" | "warning" | "error"): void {
		this.notifications.push({ text, level });
	}

	isIdle(): boolean {
		return this.idle;
	}
}

function finishedWorkflow(overrides: Partial<FinishedWorkflow> = {}): FinishedWorkflow {
	return {
		jobId: "job-1",
		status: "completed",
		mode: "single",
		summaries: [],
		description: "did a thing",
		policy: "resume",
		parentTurnKey: "turn-0",
		startedAt: 0,
		...overrides,
	};
}

function makeCoordinator(host: FakeHost) {
	const store = fakeStore();
	const outbox = new CompletionOutbox(store);
	const coordinator = new CompletionCoordinator({
		outbox,
		host,
		messageType: "subagents.completion",
		byteLimit: 4096,
		now: () => 1000,
		buildDetails: (packet: CompletionPacket, workflows: readonly FinishedWorkflow[]) => ({
			packetId: packet.id,
			workflowIds: workflows.map((workflow) => workflow.jobId),
		}),
	});
	return { coordinator, outbox, store };
}

test("notify policy sends nothing but does notify", () => {
	const host = new FakeHost();
	const { coordinator } = makeCoordinator(host);

	coordinator.finish(finishedWorkflow({ policy: "notify", jobId: "job-1", status: "completed" }));

	assert.equal(host.sent.length, 0);
	assert.equal(host.notifications.length, 1);
	assert.match(host.notifications[0].text, /job-1/);
	assert.equal(host.notifications[0].level, "info");
});

test("nextTurn policy sends exactly once with deliverAs nextTurn and never triggerTurn", () => {
	const host = new FakeHost();
	const { coordinator } = makeCoordinator(host);

	coordinator.finish(finishedWorkflow({ policy: "nextTurn", jobId: "job-2" }));

	assert.equal(host.sent.length, 1);
	assert.equal(host.sent[0].options.deliverAs, "nextTurn");
	assert.notEqual(host.sent[0].options.triggerTurn, true);
});

test("the resume barrier holds until every workflow from the parent turn finishes, then sends exactly once", () => {
	const host = new FakeHost();
	const { coordinator } = makeCoordinator(host);
	const parentTurnKey = coordinator.currentTurnKey();

	for (const id of ["job-a", "job-b", "job-c"]) {
		coordinator.start({ id, policy: "resume", parentTurnKey });
	}

	coordinator.finish(finishedWorkflow({ jobId: "job-a", parentTurnKey, description: "job a" }));
	assert.equal(host.sent.length, 0, "nothing sent after the first of three finishes");

	coordinator.finish(finishedWorkflow({ jobId: "job-b", parentTurnKey, description: "job b" }));
	assert.equal(host.sent.length, 0, "nothing sent after the second of three finishes");

	coordinator.finish(finishedWorkflow({ jobId: "job-c", parentTurnKey, description: "job c" }));
	assert.equal(host.sent.length, 1, "exactly one message sent once the barrier closes");

	const [sent] = host.sent;
	assert.equal(sent.options.deliverAs, "followUp");
	assert.equal(sent.options.triggerTurn, true);
	assert.match(sent.message.content, /job-a/);
	assert.match(sent.message.content, /job-b/);
	assert.match(sent.message.content, /job-c/);
});

test("resume workflows on different parentTurnKeys do not block each other and produce separate packets", () => {
	const host = new FakeHost();
	const { coordinator, outbox } = makeCoordinator(host);

	coordinator.start({ id: "job-x1", policy: "resume", parentTurnKey: "turn-x" });
	coordinator.start({ id: "job-x2", policy: "resume", parentTurnKey: "turn-x" });
	coordinator.start({ id: "job-y1", policy: "resume", parentTurnKey: "turn-y" });

	// Closing turn-y's single-workflow barrier does not wait on turn-x's.
	coordinator.finish(finishedWorkflow({ jobId: "job-y1", parentTurnKey: "turn-y" }));
	const afterY = outbox.list();
	assert.equal(afterY.length, 1);
	assert.deepEqual(afterY[0].workflowIds, ["job-y1"]);

	// turn-x's barrier still requires both of its workflows, independent of turn-y.
	coordinator.finish(finishedWorkflow({ jobId: "job-x1", parentTurnKey: "turn-x" }));
	assert.equal(outbox.list().length, 1, "turn-x has not closed yet");

	coordinator.finish(finishedWorkflow({ jobId: "job-x2", parentTurnKey: "turn-x" }));
	const final = outbox.list();
	assert.equal(final.length, 2);
	const turnXPacket = final.find((packet) => packet.id === "pkt-turn-x");
	assert.deepEqual(turnXPacket?.workflowIds.slice().sort(), ["job-x1", "job-x2"]);
});

test("a stale resume packet is downgraded to nextTurn when the user has moved on before the barrier closes", () => {
	const host = new FakeHost();
	const { coordinator, outbox } = makeCoordinator(host);
	const parentTurnKey = coordinator.currentTurnKey();

	coordinator.start({ id: "job-1", policy: "resume", parentTurnKey });
	coordinator.start({ id: "job-2", policy: "resume", parentTurnKey });

	coordinator.finish(finishedWorkflow({ jobId: "job-1", parentTurnKey }));
	assert.equal(host.sent.length, 0);

	coordinator.noteUserInput(); // the user started a new request before the barrier closed

	coordinator.finish(finishedWorkflow({ jobId: "job-2", parentTurnKey }));

	assert.equal(host.sent.length, 1);
	assert.equal(host.sent[0].options.deliverAs, "nextTurn");
	assert.notEqual(host.sent[0].options.triggerTurn, true);

	const packet = outbox.get(`pkt-${parentTurnKey}`);
	assert.equal(packet?.downgradedTo, "nextTurn");
});

test("delivery is deferred while the agent is busy, then delivered exactly once via noteSettled", () => {
	const host = new FakeHost();
	host.idle = false;
	const { coordinator, outbox } = makeCoordinator(host);
	const parentTurnKey = coordinator.currentTurnKey();

	coordinator.start({ id: "job-1", policy: "resume", parentTurnKey });
	coordinator.finish(finishedWorkflow({ jobId: "job-1", parentTurnKey }));

	assert.equal(host.sent.length, 0, "not attempted while the agent is busy");
	assert.equal(outbox.get(`pkt-${parentTurnKey}`)?.state, "ready");

	coordinator.noteSettled();
	assert.equal(host.sent.length, 0, "still busy, still deferred");

	host.idle = true;
	coordinator.noteSettled();
	assert.equal(host.sent.length, 1);
	assert.equal(host.sent[0].options.deliverAs, "followUp");
	assert.equal(host.sent[0].options.triggerTurn, true);

	coordinator.noteSettled();
	assert.equal(host.sent.length, 1, "no duplicate send on a later noteSettled");
});

test("a throwing sendMessage returns the packet to ready and does not lose or duplicate it", () => {
	const host = new FakeHost();
	const { coordinator, outbox } = makeCoordinator(host);
	const parentTurnKey = coordinator.currentTurnKey();
	const packetId = `pkt-${parentTurnKey}`;

	coordinator.start({ id: "job-1", policy: "resume", parentTurnKey });

	host.throwOnSend = true;
	assert.doesNotThrow(() => coordinator.finish(finishedWorkflow({ jobId: "job-1", parentTurnKey })));
	assert.equal(host.sent.length, 0);
	assert.equal(outbox.get(packetId)?.state, "ready", "the packet is not lost after a failed send");

	host.throwOnSend = false;
	coordinator.noteSettled();
	assert.equal(host.sent.length, 1, "a later successful retry delivers it exactly once");
	assert.equal(host.sent[0].options.deliverAs, "followUp");

	coordinator.noteSettled();
	assert.equal(host.sent.length, 1, "no duplicate send once delivered");
});

test("abandon removes a workflow from its barrier so the remaining ones can still close it", () => {
	const host = new FakeHost();
	const { coordinator } = makeCoordinator(host);
	const parentTurnKey = coordinator.currentTurnKey();

	coordinator.start({ id: "job-1", policy: "resume", parentTurnKey });
	coordinator.start({ id: "job-2", policy: "resume", parentTurnKey });

	coordinator.abandon("job-2", parentTurnKey);
	coordinator.finish(finishedWorkflow({ jobId: "job-1", parentTurnKey }));

	assert.equal(host.sent.length, 1);
	assert.equal(host.sent[0].options.deliverAs, "followUp");
	assert.equal(host.sent[0].options.triggerTurn, true);
});

test("coordinator.reconcile marks a delivered packet found in the transcript consumed", () => {
	const host = new FakeHost();
	const { coordinator, outbox } = makeCoordinator(host);
	const parentTurnKey = coordinator.currentTurnKey();
	const packetId = `pkt-${parentTurnKey}`;

	coordinator.start({ id: "job-1", policy: "resume", parentTurnKey });
	coordinator.finish(finishedWorkflow({ jobId: "job-1", parentTurnKey }));
	assert.equal(outbox.get(packetId)?.state, "delivered");

	const result = coordinator.reconcile(new Set([packetId]));
	assert.deepEqual(result.consumed, [packetId]);
	assert.equal(outbox.get(packetId)?.state, "consumed");
});

test("coordinator.reconcile retries a delivering packet absent from the transcript, then flushes it as nextTurn without triggering a turn", () => {
	const host = new FakeHost();
	const { coordinator, outbox } = makeCoordinator(host);

	// Simulate state restored from a previous process: a packet stuck mid-send.
	outbox.create({ id: "pkt-crash", workflowIds: ["job-1"], policy: "resume", content: "stuck mid-send" });
	outbox.transition("pkt-crash", "ready");
	outbox.transition("pkt-crash", "delivering");

	const result = coordinator.reconcile(new Set()); // nothing found in the transcript

	assert.deepEqual(result.retried, ["pkt-crash"]);
	assert.deepEqual(result.flushed, ["pkt-crash"]);
	assert.equal(host.sent.length, 1);
	assert.equal(host.sent[0].options.deliverAs, "nextTurn");
	assert.notEqual(host.sent[0].options.triggerTurn, true);
	assert.equal(outbox.get("pkt-crash")?.state, "delivered");
	assert.equal(outbox.get("pkt-crash")?.downgradedTo, "nextTurn");
});

test("a sibling registered after an earlier barrier closed is folded into the packet still waiting to go out", () => {
	const host = new FakeHost();
	host.idle = false; // The agent is still mid-turn, issuing the delegations.
	const { coordinator, outbox } = makeCoordinator(host);
	const parentTurnKey = coordinator.currentTurnKey();

	// The first delegation finishes before the second is even registered.
	coordinator.start({ id: "job-early", policy: "resume", parentTurnKey });
	coordinator.finish(finishedWorkflow({ jobId: "job-early", parentTurnKey, description: "early" }));
	assert.equal(host.sent.length, 0, "a busy agent must not be woken mid-turn");

	coordinator.start({ id: "job-late", policy: "resume", parentTurnKey });
	coordinator.finish(finishedWorkflow({ jobId: "job-late", parentTurnKey, description: "late" }));
	assert.equal(host.sent.length, 0);

	host.idle = true;
	coordinator.noteSettled();

	assert.equal(host.sent.length, 1, "the turn still costs exactly one wake-up");
	assert.match(host.sent[0].message.content, /job-early/);
	assert.match(host.sent[0].message.content, /job-late/);
	assert.deepEqual(outbox.list().map((packet) => packet.state), ["delivered"]);
});

test("a sibling that finishes after the turn's packet was already sent gets its own packet instead of being dropped", () => {
	const host = new FakeHost();
	const { coordinator, outbox } = makeCoordinator(host);
	const parentTurnKey = coordinator.currentTurnKey();

	coordinator.start({ id: "job-early", policy: "resume", parentTurnKey });
	coordinator.finish(finishedWorkflow({ jobId: "job-early", parentTurnKey, description: "early" }));
	assert.equal(host.sent.length, 1);

	// Reusing the sent packet's id here used to make this result vanish silently.
	coordinator.start({ id: "job-late", policy: "resume", parentTurnKey });
	coordinator.finish(finishedWorkflow({ jobId: "job-late", parentTurnKey, description: "late" }));

	assert.equal(host.sent.length, 2);
	assert.match(host.sent[1].message.content, /job-late/);
	assert.equal(outbox.list().length, 2);
	assert.notEqual(outbox.list()[0].id, outbox.list()[1].id);
	assert.deepEqual(outbox.list().map((packet) => packet.state), ["delivered", "delivered"]);
});
