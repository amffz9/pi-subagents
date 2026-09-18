import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { DashboardProjection } from "../src/dashboard/projection.ts";
import {
	OVERLAY_INITIAL_STATE,
	type OverlayCallbacks,
	classifyOverlayKey,
	formatElapsed,
	frameOverlayLines,
	reduceOverlayKey,
	renderOverlayLines,
	renderTextFallback,
	renderWorkflowDetailLines,
	renderWorkflowListLines,
	SubagentsOverlayComponent,
} from "../src/dashboard/overlay.ts";

function noopCallbacks(): OverlayCallbacks & { calls: { cancel: string[]; steer: string[] } } {
	const calls = { cancel: [] as string[], steer: [] as string[] };
	return {
		calls,
		onCancel: (id) => calls.cancel.push(id),
		onSteer: (id) => calls.steer.push(id),
	};
}

// -------------------------------------------------------------------------------------------
// List view
// -------------------------------------------------------------------------------------------

test("the list view renders every workflow's id, status, and elapsed time", () => {
	let now = 0;
	const projection = new DashboardProjection(() => now);
	projection.workflowStarted({ workflowId: "wf-alpha", policy: "read-only" });
	now = 5_000;
	projection.workflowStarted({ workflowId: "wf-beta", policy: "write" });
	now = 65_000;
	projection.workflowFinished({ workflowId: "wf-beta", outcome: "completed" });

	const lines = renderWorkflowListLines(projection.snapshot(), 0).join("\n");

	assert.match(lines, /wf-alpha/);
	assert.match(lines, /running/);
	assert.match(lines, /1m05s/, "wf-alpha has been running for 1m05s at the time of the snapshot");
	assert.match(lines, /wf-beta/);
	assert.match(lines, /completed/);
	assert.match(lines, /1m00s/, "wf-beta ran for exactly 60s before finishing");
});

test("the list view says so when there are no workflows to show", () => {
	const projection = new DashboardProjection(() => 0);
	const lines = renderWorkflowListLines(projection.snapshot(), 0);
	assert.equal(lines.length, 1);
	assert.match(lines[0], /no active or recent/i);
});

test("formatElapsed renders the coarsest unit that fits", () => {
	assert.equal(formatElapsed(0), "0s");
	assert.equal(formatElapsed(45_000), "45s");
	assert.equal(formatElapsed(3 * 60_000 + 12_000), "3m12s");
	assert.equal(formatElapsed(2 * 3_600_000 + 5 * 60_000), "2h05m");
});

// -------------------------------------------------------------------------------------------
// Selection movement (j/k and arrow keys), clamped at both ends
// -------------------------------------------------------------------------------------------

function threeWorkflowSnapshot() {
	const projection = new DashboardProjection(() => 0);
	projection.workflowStarted({ workflowId: "wf-0", policy: "p" });
	projection.workflowStarted({ workflowId: "wf-1", policy: "p" });
	projection.workflowStarted({ workflowId: "wf-2", policy: "p" });
	return projection.snapshot();
}

test("j and the down arrow both move the selection down, clamped at the last workflow", () => {
	const snapshot = threeWorkflowSnapshot();
	const callbacks = noopCallbacks();
	let state = OVERLAY_INITIAL_STATE;

	state = reduceOverlayKey(state, "j", snapshot.workflows, callbacks).state;
	assert.equal(state.selectedIndex, 1);
	state = reduceOverlayKey(state, "\x1b[B", snapshot.workflows, callbacks).state; // down arrow
	assert.equal(state.selectedIndex, 2);
	state = reduceOverlayKey(state, "j", snapshot.workflows, callbacks).state;
	assert.equal(state.selectedIndex, 2, "selection does not move past the last workflow");
});

test("k and the up arrow both move the selection up, clamped at the first workflow", () => {
	const snapshot = threeWorkflowSnapshot();
	const callbacks = noopCallbacks();
	let state = { ...OVERLAY_INITIAL_STATE, selectedIndex: 2 };

	state = reduceOverlayKey(state, "k", snapshot.workflows, callbacks).state;
	assert.equal(state.selectedIndex, 1);
	state = reduceOverlayKey(state, "\x1b[A", snapshot.workflows, callbacks).state; // up arrow
	assert.equal(state.selectedIndex, 0);
	state = reduceOverlayKey(state, "k", snapshot.workflows, callbacks).state;
	assert.equal(state.selectedIndex, 0, "selection does not move before the first workflow");
});

test("classifyOverlayKey treats j/down-arrow as the same action, and k/up-arrow as the same action", () => {
	assert.equal(classifyOverlayKey("j"), "move-down");
	assert.equal(classifyOverlayKey("\x1b[B"), "move-down");
	assert.equal(classifyOverlayKey("k"), "move-up");
	assert.equal(classifyOverlayKey("\x1b[A"), "move-up");
});

// -------------------------------------------------------------------------------------------
// enter opens detail, esc returns to the list and then closes the overlay
// -------------------------------------------------------------------------------------------

test("enter opens the detail view for the selected workflow, and esc first returns to the list before closing", () => {
	const snapshot = threeWorkflowSnapshot();
	const callbacks = noopCallbacks();
	let state = { ...OVERLAY_INITIAL_STATE, selectedIndex: 1 };

	const opened = reduceOverlayKey(state, "\r", snapshot.workflows, callbacks);
	assert.equal(opened.state.view, "detail");
	assert.equal(opened.close, false);
	state = opened.state;

	const backToList = reduceOverlayKey(state, "\x1b", snapshot.workflows, callbacks);
	assert.equal(backToList.state.view, "list");
	assert.equal(backToList.close, false, "esc from detail returns to the list rather than closing");
	state = backToList.state;

	const closed = reduceOverlayKey(state, "\x1b", snapshot.workflows, callbacks);
	assert.equal(closed.state.view, "list");
	assert.equal(closed.close, true, "esc from the list requests the overlay be closed");
});

test("enter does nothing when no workflow is selected because the list is empty", () => {
	const projection = new DashboardProjection(() => 0);
	const callbacks = noopCallbacks();
	const result = reduceOverlayKey(OVERLAY_INITIAL_STATE, "\r", projection.snapshot().workflows, callbacks);
	assert.equal(result.state.view, "list");
});

// -------------------------------------------------------------------------------------------
// c / s callbacks, only when a workflow is actually selected
// -------------------------------------------------------------------------------------------

test("c and s invoke onCancel and onSteer with the selected workflow's id", () => {
	const snapshot = threeWorkflowSnapshot();
	const callbacks = noopCallbacks();
	const state = { ...OVERLAY_INITIAL_STATE, selectedIndex: 1 };

	reduceOverlayKey(state, "c", snapshot.workflows, callbacks);
	reduceOverlayKey(state, "s", snapshot.workflows, callbacks);

	assert.deepEqual(callbacks.calls.cancel, ["wf-1"]);
	assert.deepEqual(callbacks.calls.steer, ["wf-1"]);
});

test("c and s do not fire their callbacks when there is no workflow to select", () => {
	const projection = new DashboardProjection(() => 0);
	const callbacks = noopCallbacks();
	const workflows = projection.snapshot().workflows;

	reduceOverlayKey(OVERLAY_INITIAL_STATE, "c", workflows, callbacks);
	reduceOverlayKey(OVERLAY_INITIAL_STATE, "s", workflows, callbacks);

	assert.deepEqual(callbacks.calls.cancel, []);
	assert.deepEqual(callbacks.calls.steer, []);
});

test("c and s act on the currently selected workflow even after the selection has moved", () => {
	const snapshot = threeWorkflowSnapshot();
	const callbacks = noopCallbacks();
	let state = OVERLAY_INITIAL_STATE;
	state = reduceOverlayKey(state, "j", snapshot.workflows, callbacks).state;
	state = reduceOverlayKey(state, "j", snapshot.workflows, callbacks).state; // now on wf-2

	reduceOverlayKey(state, "c", snapshot.workflows, callbacks);

	assert.deepEqual(callbacks.calls.cancel, ["wf-2"]);
});

// -------------------------------------------------------------------------------------------
// Text fallback (RPC mode, no interactive UI)
// -------------------------------------------------------------------------------------------

test("the text fallback lists the same workflows as the list view", () => {
	const projection = new DashboardProjection(() => 0);
	projection.workflowStarted({ workflowId: "wf-a", policy: "p1" });
	projection.workflowStarted({ workflowId: "wf-b", policy: "p2" });
	projection.workflowFinished({ workflowId: "wf-b", outcome: "failed" });

	const snapshot = projection.snapshot();
	const listText = renderWorkflowListLines(snapshot, 0).join("\n");
	const fallbackText = renderTextFallback(snapshot);

	for (const wf of snapshot.workflows) {
		assert.match(listText, new RegExp(wf.workflowId), "sanity: the id must actually be in the list view");
		assert.match(fallbackText, new RegExp(wf.workflowId));
		assert.match(fallbackText, new RegExp(wf.status));
	}
});

test("the text fallback says so when there are no workflows", () => {
	const projection = new DashboardProjection(() => 0);
	assert.match(renderTextFallback(projection.snapshot()), /no active or recent/i);
});

// -------------------------------------------------------------------------------------------
// Bounded output: a long list or a chatty worker can never blow past the configured height.
// -------------------------------------------------------------------------------------------

test("a workflow list far longer than the viewport is clipped to the configured row cap", () => {
	const projection = new DashboardProjection(() => 0);
	// Every workflow here is left running, so none of them are evictable — this exercises the
	// "over capacity" path in the projection as well as genuinely long-list rendering.
	for (let i = 0; i < 80; i++) {
		projection.workflowStarted({ workflowId: `wf-${i}`, policy: "p" });
	}

	const lines = renderOverlayLines(OVERLAY_INITIAL_STATE, projection.snapshot(), { maxRows: 12, width: 80 });

	assert.ok(lines.length <= 12, `expected at most 12 rows, got ${lines.length}`);
});

test("a worker with a full page of attempts, questions, and output stays within the row cap in detail view", () => {
	const projection = new DashboardProjection(() => 0);
	projection.workflowStarted({ workflowId: "wf", policy: "p" });
	for (let i = 0; i < 30; i++) {
		projection.workerOutput({ workflowId: "wf", workerId: "chatty", text: `line ${i} of a lot of output` });
	}
	for (let i = 0; i < 10; i++) {
		projection.workerQuestionAsked({ workflowId: "wf", workerId: "chatty", questionId: `q${i}`, text: `question ${i}?` });
	}
	for (let i = 0; i < 15; i++) {
		projection.workerStateChanged({ workflowId: "wf", workerId: "chatty", status: "failed", attempt: i + 1 });
	}

	const state = { view: "detail" as const, selectedIndex: 0 };
	const lines = renderOverlayLines(state, projection.snapshot(), { maxRows: 15, width: 80 });

	assert.ok(lines.length <= 15, `expected at most 15 rows, got ${lines.length}`);
});

test("worker question text is private to the main agent and not rendered in the user overlay", () => {
	const projection = new DashboardProjection(() => 0);
	projection.workflowStarted({ workflowId: "wf", policy: "resume" });
	projection.workerQuestionAsked({
		workflowId: "wf",
		workerId: "worker",
		questionId: "secret-id",
		text: "Which production credential should I use?",
	});
	const rendered = renderWorkflowDetailLines(projection.snapshot().details.wf, "wf").join("\n");
	assert.match(rendered, /queued privately for the main agent/);
	assert.doesNotMatch(rendered, /production credential|secret-id/);
});

test("every rendered line is truncated to the requested width", () => {
	const projection = new DashboardProjection(() => 0);
	projection.workflowStarted({ workflowId: "wf-with-a-very-long-identifier-that-would-otherwise-overflow", policy: "p" });

	const lines = renderOverlayLines(OVERLAY_INITIAL_STATE, projection.snapshot(), { maxRows: 20, width: 24 });

	// truncateToWidth can append ANSI reset/ellipsis sequences that widen the raw string length
	// without widening what actually renders, so the bound is checked in visible columns.
	for (const line of lines) assert.ok(visibleWidth(line) <= 24, `line exceeded width 24: ${JSON.stringify(line)}`);
});

test("the interactive overlay frame has a title, four borders, and width-safe content", () => {
	const lines = frameOverlayLines(["first", "a line that is much too long"], 20, "Subagent Jobs");

	assert.equal(lines.length, 4);
	assert.match(lines[0]!, /^╭.*Subagent Jobs.*╮$/);
	assert.match(lines[1]!, /^│.*│$/);
	assert.match(lines[2]!, /^│.*│$/);
	assert.match(lines[3]!, /^╰─+╯$/);
	for (const line of lines) assert.equal(visibleWidth(line), 20);
});

test("the frame stays exactly on width for coloured and double-width content, and degrades below two columns", () => {
	const escape = String.fromCharCode(27);
	const content = ["plain", `${escape}[31mred${escape}[0m`, "日本語のテキストです"];

	// A frame that is one column off tears the overlay open on the right edge, and
	// neither ANSI sequences nor wide glyphs may be measured as their string length.
	for (const width of [2, 3, 5, 17, 40, 120]) {
		const lines = frameOverlayLines(content, width, "Subagent Jobs");
		assert.equal(lines.length, content.length + 2, `width ${width} should frame every line`);
		for (const line of lines) assert.equal(visibleWidth(line), width, `width ${width}: ${JSON.stringify(line)}`);
	}

	// Below two columns there is no room for both borders, so the content is
	// clipped unframed rather than rendered wider than the space available.
	for (const width of [0, 1]) {
		const lines = frameOverlayLines(content, width, "Subagent Jobs");
		assert.equal(lines.length, content.length, "a frame that cannot fit must not add border rows");
		for (const line of lines) assert.ok(visibleWidth(line) <= width, `width ${width}: ${JSON.stringify(line)}`);
	}
});

// -------------------------------------------------------------------------------------------
// No redaction leak: the projection already strips thinking/system-prompt/task-body content on
// ingest, but this guards against the overlay itself ever introducing a path around that.
// -------------------------------------------------------------------------------------------

test("the rendered list view, detail view, and text fallback never contain thinking content, a system prompt, or a full task body", () => {
	const projection = new DashboardProjection(() => 0);
	const taskMarker = "TASK_BODY_MARKER_ONLY_PRESENT_IF_LEAKED";
	const systemPromptMarker = "SYSTEM_PROMPT_MARKER_MUST_NEVER_LEAK";
	const thinkingMarker = "THINKING_CONTENT_MARKER_MUST_NEVER_LEAK";
	const longTask = "x".repeat(200) + taskMarker;

	projection.workflowStarted({ workflowId: "wf", policy: "p", task: longTask, systemPrompt: systemPromptMarker });
	projection.workerOutput({ workflowId: "wf", workerId: "w", text: thinkingMarker, kind: "thinking" });
	projection.workerOutput({ workflowId: "wf", workerId: "w", text: "ordinary output" });

	const snapshot = projection.snapshot();
	const listText = renderWorkflowListLines(snapshot, 0).join("\n");
	const detailText = renderWorkflowDetailLines(snapshot.details["wf"], "wf").join("\n");
	const fallbackText = renderTextFallback(snapshot);
	const overlayText = renderOverlayLines({ view: "detail", selectedIndex: 0 }, snapshot, { maxRows: 200, width: 200 }).join("\n");

	for (const rendered of [listText, detailText, fallbackText, overlayText]) {
		assert.ok(!rendered.includes(taskMarker), "must not leak the full task body");
		assert.ok(!rendered.includes(systemPromptMarker), "must not leak the system prompt");
		assert.ok(!rendered.includes(thinkingMarker), "must not leak thinking content");
	}
	// Sanity: this isn't a false negative from an empty/ignored task or worker.
	assert.match(detailText, /ordinary output/);
});

// -------------------------------------------------------------------------------------------
// The Component shell: coalesced sync(), reducer wiring, and closing via done().
// -------------------------------------------------------------------------------------------

test("SubagentsOverlayComponent only pulls a new snapshot when the projection reports it dirty", () => {
	const projection = new DashboardProjection(() => 0);
	const callbacks = noopCallbacks();
	let closed = false;
	const component = new SubagentsOverlayComponent(projection, callbacks, () => {
		closed = true;
	});

	assert.equal(component.sync(), false, "nothing changed since construction, which already took a snapshot");

	projection.workflowStarted({ workflowId: "wf-later", policy: "p" });
	assert.equal(component.sync(), true, "a new workflow was ingested");
	assert.equal(component.sync(), false, "the dirty flag was consumed by the previous sync()");
	assert.match(component.render(80).join("\n"), /wf-later/);
	assert.equal(closed, false);
});

test("SubagentsOverlayComponent routes key input through the reducer and calls done() when esc closes it from the list view", () => {
	const projection = new DashboardProjection(() => 0);
	projection.workflowStarted({ workflowId: "wf", policy: "p" });
	const callbacks = noopCallbacks();
	let closed = false;
	const component = new SubagentsOverlayComponent(projection, callbacks, () => {
		closed = true;
	});
	component.sync();

	component.handleInput("\r"); // open detail
	assert.equal(component.view, "detail");

	component.handleInput("c"); // cancel the selected (only) workflow
	assert.deepEqual(callbacks.calls.cancel, ["wf"]);

	component.handleInput("\x1b"); // back to list
	assert.equal(component.view, "list");
	assert.equal(closed, false);

	component.handleInput("\x1b"); // close
	assert.equal(closed, true);
});
