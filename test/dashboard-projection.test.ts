import assert from "node:assert/strict";
import test from "node:test";
import {
	DashboardProjection,
	MAX_EVENTS_PER_WORKFLOW,
	MAX_LINE_BYTES,
	MAX_OUTPUT_PREVIEW_LINES,
	MAX_TASK_DESCRIPTION_CODEPOINTS,
	MAX_WORKFLOWS,
} from "../src/dashboard/projection.ts";

test("the 50-workflow cap evicts the oldest finished workflow before ever touching a running one", () => {
	const projection = new DashboardProjection(() => 0);

	for (let i = 0; i < MAX_WORKFLOWS; i++) {
		projection.workflowStarted({ workflowId: `wf-${i}`, policy: "p" });
	}
	// Finish two, at different insertion positions, so the test proves "oldest finished" wins
	// rather than just "first workflow ever inserted" or "most recently finished".
	projection.workflowFinished({ workflowId: "wf-10", outcome: "completed" });
	projection.workflowFinished({ workflowId: "wf-3", outcome: "completed" });

	const admission = projection.workflowStarted({ workflowId: "wf-new", policy: "p" });

	assert.equal(admission.evicted, true);
	assert.equal(admission.evictedWorkflowId, "wf-3");
	assert.equal(admission.overCapacity, false);

	const ids = projection.snapshot().workflows.map((w) => w.workflowId);
	assert.equal(ids.length, MAX_WORKFLOWS);
	assert.ok(!ids.includes("wf-3"), "the oldest finished workflow must be gone");
	assert.ok(ids.includes("wf-10"), "a more recently finished workflow must survive when an older finished one exists");
	assert.ok(ids.includes("wf-new"));
});

test("when every retained workflow is still running, the cap is not honored and nothing is dropped", () => {
	const projection = new DashboardProjection(() => 0);
	for (let i = 0; i < MAX_WORKFLOWS; i++) {
		projection.workflowStarted({ workflowId: `wf-${i}`, policy: "p" });
	}

	const admission = projection.workflowStarted({ workflowId: "wf-extra", policy: "p" });

	assert.equal(admission.evicted, false);
	assert.equal(admission.evictedWorkflowId, undefined);
	assert.equal(admission.overCapacity, true);

	const ids = projection.snapshot().workflows.map((w) => w.workflowId);
	assert.equal(ids.length, MAX_WORKFLOWS + 1, "the new running workflow is kept even though it exceeds the cap");
	assert.ok(ids.includes("wf-extra"));
});

test("the per-workflow event ring keeps only the most recent 200 events, evicting the oldest first", () => {
	const projection = new DashboardProjection(() => 0);
	projection.workflowStarted({ workflowId: "wf", policy: "p" }); // event #1

	const extraEvents = MAX_EVENTS_PER_WORKFLOW + 50 - 1;
	for (let i = 0; i < extraEvents; i++) {
		projection.workerStateChanged({ workflowId: "wf", workerId: "w", status: "running" });
	}

	const totalPushed = 1 + extraEvents;
	const events = projection.snapshot().details["wf"].recentEvents;

	assert.equal(events.length, MAX_EVENTS_PER_WORKFLOW);
	assert.equal(events[0].seq, totalPushed - MAX_EVENTS_PER_WORKFLOW + 1, "oldest surviving event's seq");
	assert.equal(events[events.length - 1].seq, totalPushed, "newest event's seq");
});

test("the output preview keeps only the most recent 20 lines per worker, evicting the oldest first", () => {
	const projection = new DashboardProjection(() => 0);
	projection.workflowStarted({ workflowId: "wf", policy: "p" });

	const totalLines = MAX_OUTPUT_PREVIEW_LINES + 10;
	for (let i = 0; i < totalLines; i++) {
		projection.workerOutput({ workflowId: "wf", workerId: "w", text: `line-${i}` });
	}

	const preview = projection.snapshot().details["wf"].workers[0].lastOutputPreview;
	assert.equal(preview.length, MAX_OUTPUT_PREVIEW_LINES);
	assert.equal(preview[0], "line-10", "the first 10 lines must have been evicted");
	assert.equal(preview[preview.length - 1], `line-${totalLines - 1}`);
});

test("an output line is capped to MAX_LINE_BYTES UTF-8 bytes without splitting a multi-byte character", () => {
	const projection = new DashboardProjection(() => 0);
	projection.workflowStarted({ workflowId: "wf", policy: "p" });

	// 199 ASCII bytes, then a 4-byte emoji starting at byte offset 199 — its continuation bytes
	// straddle the 200-byte cut point, so a naive byte-slice would produce an invalid sequence.
	const prefix = "a".repeat(MAX_LINE_BYTES - 1);
	const emoji = "\u{1F600}";
	projection.workerOutput({ workflowId: "wf", workerId: "w", text: `${prefix}${emoji}tail` });

	const [line] = projection.snapshot().details["wf"].workers[0].lastOutputPreview;

	assert.equal(line, prefix, "the whole multi-byte character is dropped rather than split");
	assert.ok(!line.includes("�"), "must not contain a replacement character from a mangled sequence");
	assert.ok(new TextEncoder().encode(line).length <= MAX_LINE_BYTES);
});

test("assistant thinking content, system prompts, and full task bodies never appear anywhere in the serialized snapshot", () => {
	const projection = new DashboardProjection(() => 0);

	const taskMarker = "TASK_BODY_MARKER_ONLY_PRESENT_IF_LEAKED";
	const systemPromptMarker = "SYSTEM_PROMPT_MARKER_MUST_NEVER_LEAK";
	const thinkingMarker = "THINKING_CONTENT_MARKER_MUST_NEVER_LEAK";
	const longTask = "x".repeat(MAX_TASK_DESCRIPTION_CODEPOINTS + 20) + taskMarker;

	projection.workflowStarted({
		workflowId: "wf",
		policy: "p",
		task: longTask,
		systemPrompt: systemPromptMarker,
	});
	projection.workerOutput({ workflowId: "wf", workerId: "w", text: thinkingMarker, kind: "thinking" });

	const serialized = JSON.stringify(projection.snapshot());

	assert.ok(!serialized.includes(taskMarker), "the full task body must not leak, even truncated into it");
	assert.ok(!serialized.includes(systemPromptMarker), "the system prompt must never be retained");
	assert.ok(!serialized.includes(thinkingMarker), "thinking output must never be retained");
	// Sanity check this isn't a false negative from an empty/ignored task: the short description
	// derived from it (up to the codepoint cap) is expected to be present.
	assert.ok(serialized.includes("x".repeat(MAX_TASK_DESCRIPTION_CODEPOINTS)));
});

test("a snapshot is a frozen point-in-time copy: mutating it throws, and it is unaffected by ingests that happen after it was taken", () => {
	const projection = new DashboardProjection(() => 0);
	projection.workflowStarted({ workflowId: "wf", policy: "p" });
	projection.workerOutput({ workflowId: "wf", workerId: "w", text: "first" });

	const snap1 = projection.snapshot();
	const before = JSON.stringify(snap1);

	assert.throws(() => {
		(snap1.workflows as unknown as unknown[]).push({});
	});
	assert.throws(() => {
		(snap1.workflows[0] as unknown as { policy: string }).policy = "mutated";
	});
	assert.throws(() => {
		(snap1.details["wf"].workers[0].lastOutputPreview as unknown as string[]).push("injected");
	});

	// Ingesting more events after the snapshot was taken must not retroactively change it.
	projection.workerOutput({ workflowId: "wf", workerId: "w", text: "second" });
	projection.workflowStarted({ workflowId: "wf2", policy: "q" });

	assert.equal(JSON.stringify(snap1), before, "the held snapshot must be unchanged by later ingest calls");

	const snap2 = projection.snapshot();
	assert.notEqual(JSON.stringify(snap2), before, "a fresh snapshot does reflect the later ingests");
});

test("consumeDirty reports whether anything changed since the last call, and clears itself on read", () => {
	const projection = new DashboardProjection(() => 0);
	assert.equal(projection.consumeDirty(), false, "a fresh projection with no ingests is not dirty");

	projection.workflowStarted({ workflowId: "wf", policy: "p" });
	assert.equal(projection.consumeDirty(), true);
	assert.equal(projection.consumeDirty(), false, "the flag is cleared by the read that reported it");

	projection.workerOutput({ workflowId: "wf", workerId: "w", text: "hi" });
	assert.equal(projection.consumeDirty(), true);
	assert.equal(projection.consumeDirty(), false);
});

test("elapsedMs is computed from the injected clock, not the wall clock", () => {
	let currentTime = 1000;
	const projection = new DashboardProjection(() => currentTime);

	projection.workflowStarted({ workflowId: "wf", policy: "p" });
	currentTime = 5000;

	const running = projection.snapshot().workflows[0];
	assert.equal(running.elapsedMs, 4000);

	currentTime = 6000;
	projection.workflowFinished({ workflowId: "wf", outcome: "completed" });

	currentTime = 999_999; // the wall clock racing ahead must not move a finished workflow's elapsed time
	const finished = projection.snapshot().workflows[0];
	assert.equal(finished.elapsedMs, 5000);
});
