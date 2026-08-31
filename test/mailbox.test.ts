import assert from "node:assert/strict";
import test from "node:test";
import { Mailbox, type WorkerAddress } from "../src/mailbox.ts";

function address(overrides: Partial<WorkerAddress> = {}): WorkerAddress {
	return { workflowId: "wf-1", workerIndex: 0, ...overrides };
}

test("a worker's queue rejects a write once it holds the maximum pending messages", () => {
	const mailbox = new Mailbox({ maxQueueDepth: 3 });
	const worker = mailbox.handleFor(address());
	assert.equal(worker.send("one").ok, true);
	assert.equal(worker.send("two").ok, true);
	assert.equal(worker.send("three").ok, true);
	const result = worker.send("four");
	assert.equal(result.ok, false);
	if (!result.ok) assert.equal(result.reason, "queue-full");
	// The rejected write did not silently land.
	assert.equal(mailbox.drainSupervisorInbox(address()).length, 3);
});

test("the supervisor's queue to a worker rejects a write once it holds the maximum pending messages", () => {
	const mailbox = new Mailbox({ maxQueueDepth: 2 });
	const worker = mailbox.handleFor(address());
	assert.equal(mailbox.sendToWorker(address(), "a").ok, true);
	assert.equal(mailbox.sendToWorker(address(), "b").ok, true);
	const result = mailbox.sendToWorker(address(), "c");
	assert.equal(result.ok, false);
	assert.equal(worker.drainInbox().length, 2);
});

test("message text over the byte cap is truncated with a visible marker rather than rejected", () => {
	const mailbox = new Mailbox({ maxMessageBytes: 16 });
	const worker = mailbox.handleFor(address());
	const result = worker.send("this text is definitely longer than sixteen bytes");
	assert.equal(result.ok, true);
	if (result.ok) {
		assert.equal(result.message.truncated, true);
		assert.ok(result.message.text.includes("truncated"));
		assert.ok(Buffer.byteLength(result.message.text, "utf8") <= 16 + Buffer.byteLength("\n…[truncated]", "utf8"));
	}
});

test("truncation does not split a multi-byte UTF-8 character in half", () => {
	// Each "€" is 3 bytes in UTF-8; cap lands mid-character without the safeguard.
	const mailbox = new Mailbox({ maxMessageBytes: 5 });
	const worker = mailbox.handleFor(address());
	const result = worker.send("€€€€€");
	assert.equal(result.ok, true);
	if (result.ok) {
		// Must still be valid UTF-8: no replacement characters from a split codepoint.
		assert.ok(!result.message.text.includes("�"));
	}
});

test("a full ask-then-answer round trip resolves the asker's promise with the supervisor's text", async () => {
	const mailbox = new Mailbox();
	const worker = mailbox.handleFor(address());
	const askPromise = worker.ask("should I proceed?");
	const pending = mailbox.listPendingQuestions();
	assert.equal(pending.length, 1);
	assert.equal(pending[0]!.text, "should I proceed?");
	const answered = mailbox.answer(pending[0]!.id, "yes, proceed");
	assert.equal(answered, true);
	const result = await askPromise;
	assert.deepEqual(result, { outcome: "answered", text: "yes, proceed", truncated: false });
	assert.equal(mailbox.listPendingQuestions().length, 0);
});

test("an ask that is never answered resolves with a timed-out outcome instead of hanging", async () => {
	const mailbox = new Mailbox();
	const worker = mailbox.handleFor(address());
	const result = await worker.ask("anyone there?", { timeoutMs: 10 });
	assert.equal(result.outcome, "timed-out");
	assert.equal(mailbox.listPendingQuestions().length, 0);
});

test("an ask cancelled via AbortSignal resolves with a cancelled outcome instead of rejecting", async () => {
	const mailbox = new Mailbox();
	const worker = mailbox.handleFor(address());
	const controller = new AbortController();
	const askPromise = worker.ask("still there?", { signal: controller.signal });
	controller.abort();
	const result = await askPromise;
	assert.deepEqual(result, { outcome: "cancelled" });
	assert.equal(mailbox.listPendingQuestions().length, 0);
});

test("an ask made with an already-aborted signal resolves as cancelled without ever becoming pending", async () => {
	const mailbox = new Mailbox();
	const worker = mailbox.handleFor(address());
	const controller = new AbortController();
	controller.abort();
	const result = await worker.ask("too late?", { signal: controller.signal });
	assert.deepEqual(result, { outcome: "cancelled" });
	assert.equal(mailbox.listPendingQuestions().length, 0);
});

test("answering an unknown question id returns false rather than throwing", () => {
	const mailbox = new Mailbox();
	assert.equal(mailbox.answer("no-such-id", "text"), false);
});

test("answering an already-answered question id returns false the second time", async () => {
	const mailbox = new Mailbox();
	const worker = mailbox.handleFor(address());
	const askPromise = worker.ask("ping");
	const [pending] = mailbox.listPendingQuestions();
	assert.equal(mailbox.answer(pending!.id, "pong"), true);
	assert.equal(mailbox.answer(pending!.id, "pong again"), false);
	await askPromise;
});

test("closeWorker settles that worker's pending ask with a closed outcome and clears its queues", async () => {
	const mailbox = new Mailbox();
	const worker = mailbox.handleFor(address());
	worker.send("leftover for supervisor");
	mailbox.sendToWorker(address(), "leftover for worker");
	const askPromise = worker.ask("waiting...");
	mailbox.closeWorker(address());
	const result = await askPromise;
	assert.deepEqual(result, { outcome: "closed" });
	assert.equal(mailbox.drainSupervisorInbox(address()).length, 0);
	assert.equal(worker.drainInbox().length, 0);
	assert.equal(mailbox.listPendingQuestions().length, 0);
});

test("closeWorker only settles asks belonging to that worker, leaving other workers' asks pending", async () => {
	const mailbox = new Mailbox();
	const workerA = mailbox.handleFor(address({ workerIndex: 0 }));
	const workerB = mailbox.handleFor(address({ workerIndex: 1 }));
	const askA = workerA.ask("a?");
	const askB = workerB.ask("b?");
	mailbox.closeWorker(address({ workerIndex: 0 }));
	assert.deepEqual(await askA, { outcome: "closed" });
	assert.equal(mailbox.listPendingQuestions().length, 1);
	mailbox.answer(mailbox.listPendingQuestions()[0]!.id, "b answer");
	assert.deepEqual(await askB, { outcome: "answered", text: "b answer", truncated: false });
});

test("close settles every outstanding ask across every worker with a closed outcome", async () => {
	const mailbox = new Mailbox();
	const workerA = mailbox.handleFor(address({ workerIndex: 0 }));
	const workerB = mailbox.handleFor(address({ workerIndex: 1 }));
	const askA = workerA.ask("a?");
	const askB = workerB.ask("b?");
	mailbox.close();
	assert.deepEqual(await askA, { outcome: "closed" });
	assert.deepEqual(await askB, { outcome: "closed" });
	assert.equal(mailbox.listPendingQuestions().length, 0);
});

test("an ask made after close resolves immediately as closed rather than hanging", async () => {
	const mailbox = new Mailbox();
	const worker = mailbox.handleFor(address());
	mailbox.close();
	const result = await worker.ask("anyone?");
	assert.deepEqual(result, { outcome: "closed" });
});

test("a worker's handle can only reach its own queues, never another worker's", () => {
	const mailbox = new Mailbox();
	const workerA = mailbox.handleFor(address({ workerIndex: 0 }));
	const workerB = mailbox.handleFor(address({ workerIndex: 1 }));
	workerA.send("from A");
	mailbox.sendToWorker(address({ workerIndex: 1 }), "for B only");
	// workerA's handle exposes no way to name workflowId/workerIndex, so it cannot
	// drain B's inbox or read messages addressed to B; only the supervisor can.
	assert.equal(workerB.drainInbox().length, 1);
	assert.equal(mailbox.drainSupervisorInbox(address({ workerIndex: 0 })).length, 1);
	assert.equal(mailbox.drainSupervisorInbox(address({ workerIndex: 1 })).length, 0);
	assert.equal(workerA.address.workerIndex, 0);
});

test("the supervisor can list all pending questions across workers and drain a worker's inbox on demand", () => {
	const mailbox = new Mailbox();
	const workerA = mailbox.handleFor(address({ workerIndex: 0 }));
	const workerB = mailbox.handleFor(address({ workerIndex: 1 }));
	workerA.ask("a1");
	workerB.ask("b1");
	const pending = mailbox.listPendingQuestions();
	assert.equal(pending.length, 2);
	assert.deepEqual(
		pending.map((question) => question.workerIndex).sort(),
		[0, 1],
	);

	mailbox.sendToWorker(address({ workerIndex: 0 }), "instruction");
	const drained = workerA.drainInbox();
	assert.equal(drained.length, 1);
	assert.equal(drained[0]!.text, "instruction");
	// Draining removes the messages; a second drain finds nothing left.
	assert.equal(workerA.drainInbox().length, 0);

	mailbox.close();
});

test("nothing created by a mailbox keeps the Node.js event loop alive after use", async () => {
	// If a timer created by ask() were not unref()ed, process exit would hang on
	// this timeout. We use a real setTimeout with the default (unref'd) behavior
	// as the outer clock and rely on `node --test` exiting promptly to prove it.
	const mailbox = new Mailbox();
	const worker = mailbox.handleFor(address());
	const askPromise = worker.ask("does this hang the process?", { timeoutMs: 5 });
	const result = await askPromise;
	assert.equal(result.outcome, "timed-out");
	// No explicit close() call needed here: the process must still be able to
	// exit even though this ask already completed, and even if it had not.
});

test("a worker cannot redirect its own handle at another worker's queue", () => {
	const mailbox = new Mailbox();
	const alice = mailbox.handleFor({ workflowId: "wf-1", workerIndex: 0 });
	mailbox.sendToWorker({ workflowId: "wf-1", workerIndex: 1 }, "for bob only");

	// `readonly` is a compile-time claim; a hostile or buggy worker runs JavaScript.
	assert.throws(() => {
		(alice.address as { workerIndex: number }).workerIndex = 1;
	}, TypeError);
	assert.equal(alice.address.workerIndex, 0);
	assert.deepEqual(alice.drainInbox(), []);
	assert.equal(mailbox.handleFor({ workflowId: "wf-1", workerIndex: 1 }).drainInbox().length, 1);
});
