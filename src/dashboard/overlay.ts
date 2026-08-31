/**
 * The `/subagents` dashboard overlay: a floating TUI component (via `ctx.ui.custom(..., { overlay:
 * true })`) that lists tracked workflows and, on selection, drills into one workflow's workers.
 *
 * Everything that decides *what to show* lives in plain functions that turn a `DashboardSnapshot`
 * (see ./projection.ts) into lines, plus a pure reducer that turns a keypress into a state
 * transition and, where appropriate, a callback invocation. `SubagentsOverlayComponent` is a thin
 * shell wiring those together to the `Component` contract — it holds no rendering logic of its
 * own. That split is what makes this file testable without a terminal: every test below drives
 * the pure functions directly, never `Component.render`/`handleInput` through a real TUI.
 *
 * The overlay never performs the actions a user requests (cancel a workflow, answer a pending
 * question, steer a worker) — it only reports the request, via the `onCancel`/`onAnswer`/
 * `onSteer` callbacks supplied by the caller, against the currently selected workflow. What
 * happens next (a confirmation prompt, an actual RPC to cancel a job, ...) is the caller's
 * business, not this file's.
 */

import type { Component, KeybindingsManager, TUI } from "@earendil-works/pi-tui";
import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { HeightLimitedComponent } from "../rendering.ts";
import type { DashboardProjection, DashboardSnapshot, UsageLike, WorkerStatus, WorkflowDetail, WorkflowSummary } from "./projection.ts";

// -------------------------------------------------------------------------------------------
// Pure formatting helpers.
// -------------------------------------------------------------------------------------------

/** Formats a duration as the coarsest unit that fits: "45s", "3m12s", "2h05m". */
export function formatElapsed(ms: number): string {
	const totalSeconds = Math.max(0, Math.floor(ms / 1000));
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const seconds = totalSeconds % 60;
	if (hours > 0) return `${hours}h${String(minutes).padStart(2, "0")}m`;
	if (minutes > 0) return `${minutes}m${String(seconds).padStart(2, "0")}s`;
	return `${seconds}s`;
}

const WORKER_STATUS_ORDER: readonly WorkerStatus[] = ["running", "queued", "completed", "failed", "cancelled"];

/** Renders non-zero worker status counts in a fixed, human-meaningful order. */
export function formatWorkerCounts(counts: Readonly<Record<WorkerStatus, number>>): string {
	const parts = WORKER_STATUS_ORDER.filter((status) => counts[status] > 0).map((status) => `${counts[status]} ${status}`);
	return parts.length ? parts.join(", ") : "no workers";
}

function formatTokenCount(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
	return String(n);
}

/** Renders a usage object as a compact "tokens · cost" summary. */
export function formatUsage(usage: UsageLike): string {
	return `${formatTokenCount(usage.totalTokens)} tok · $${usage.cost.total.toFixed(3)}`;
}

// -------------------------------------------------------------------------------------------
// Pure snapshot -> lines rendering. No width handling here: callers (renderOverlayLines /
// renderTextFallback) are responsible for width-safety and height bounding.
// -------------------------------------------------------------------------------------------

const LIST_HEADER = "  ID                                    POLICY        STATUS      ELAPSED   WORKERS                     USAGE";

function formatWorkflowRow(wf: WorkflowSummary, marker: string): string {
	return `${marker} ${wf.workflowId}  ${wf.policy}  ${wf.status}  ${formatElapsed(wf.elapsedMs)}  ${formatWorkerCounts(wf.workerCounts)}  ${formatUsage(wf.usage)}`;
}

/**
 * The workflow-list view: one header row plus one row per tracked workflow, each carrying its
 * id, policy, status, elapsed time, worker-status breakdown, and usage. `selectedIndex` marks
 * the currently highlighted row with a leading `>`.
 */
export function renderWorkflowListLines(snapshot: DashboardSnapshot, selectedIndex: number): string[] {
	if (snapshot.workflows.length === 0) return ["No active or recent subagent workflows."];
	const lines: string[] = [LIST_HEADER];
	snapshot.workflows.forEach((wf, index) => {
		lines.push(formatWorkflowRow(wf, index === selectedIndex ? ">" : " "));
	});
	return lines;
}

/**
 * The workflow-detail view: task description, then per-worker status, attempt history, usage,
 * pending questions, and a tail of recent output. `detail` is undefined when the workflow the
 * caller asked for has since aged out of the projection's bounded retention.
 */
export function renderWorkflowDetailLines(detail: WorkflowDetail | undefined, workflowId: string): string[] {
	if (!detail) return [`Workflow ${workflowId} is no longer tracked (it may have aged out of the retained history).`];

	const lines: string[] = [`Workflow ${detail.workflowId}`, `Task: ${detail.taskDescription || "(no description)"}`, ""];

	if (detail.workers.length === 0) {
		lines.push("No workers yet.");
		return lines;
	}

	for (const worker of detail.workers) {
		// "waiting for supervisor" is derived, not a lifecycle status: the child is
		// still running and still owns its deadline, so nothing downstream — the
		// scheduler, budgets, retries, durability — should see a different state.
		const waiting = worker.pendingQuestions.length ? " — waiting for supervisor" : "";
		lines.push(`Worker ${worker.workerId} — ${worker.status}${waiting}`);
		if (worker.attempts.length) {
			const attempts = worker.attempts.map((a) => `#${a.attempt} ${a.status}${a.detail ? ` (${a.detail})` : ""}`).join(", ");
			lines.push(`  Attempts: ${attempts}`);
		}
		lines.push(`  Usage: ${formatUsage(worker.usage)}`);
		if (worker.pendingQuestions.length) {
			lines.push("  Pending questions:");
			// The id is what both /subagent-answer and subagent_answer take, so it
			// belongs on screen next to the question itself.
			for (const q of worker.pendingQuestions) lines.push(`    - [${q.questionId}] ${q.text}`);
		}
		if (worker.lastOutputPreview.length) {
			lines.push("  Last output:");
			for (const line of worker.lastOutputPreview) lines.push(`    ${line}`);
		}
	}
	return lines;
}

/**
 * Pure, plain-text rendering for RPC/non-interactive mode, where `ctx.ui.custom` returns
 * `undefined` and there is no overlay to show. Conveys the same per-workflow information as the
 * list view, one workflow per line, so a caller can print it directly.
 */
export function renderTextFallback(snapshot: DashboardSnapshot): string {
	if (snapshot.workflows.length === 0) return "No active or recent subagent workflows.";
	return snapshot.workflows.map((wf) => formatWorkflowRow(wf, " ").trim()).join("\n");
}

// -------------------------------------------------------------------------------------------
// Pure key handling: a keypress is first classified into a semantic action (independent of
// which raw bytes a terminal happened to send), then the reducer applies that action to state.
// -------------------------------------------------------------------------------------------

export type OverlayView = "list" | "detail";

export interface OverlayState {
	readonly view: OverlayView;
	readonly selectedIndex: number;
}

export const OVERLAY_INITIAL_STATE: OverlayState = { view: "list", selectedIndex: 0 };

export interface OverlayCallbacks {
	readonly onCancel: (workflowId: string) => void;
	readonly onAnswer: (workflowId: string) => void;
	readonly onSteer: (workflowId: string) => void;
}

export type OverlayKeyAction = "move-up" | "move-down" | "open" | "back" | "cancel" | "answer" | "steer" | "none";

/** Maps a raw keypress to a semantic action. `j`/`k` and the arrow keys are equivalent. */
export function classifyOverlayKey(data: string): OverlayKeyAction {
	if (matchesKey(data, "down") || matchesKey(data, "j")) return "move-down";
	if (matchesKey(data, "up") || matchesKey(data, "k")) return "move-up";
	if (matchesKey(data, "enter") || matchesKey(data, "return")) return "open";
	if (matchesKey(data, "escape")) return "back";
	if (matchesKey(data, "c")) return "cancel";
	if (matchesKey(data, "a")) return "answer";
	if (matchesKey(data, "s")) return "steer";
	return "none";
}

/** Clamps a selection index into the bounds of the current workflow list (0 when the list is empty). */
function clampSelection(state: OverlayState, workflows: readonly WorkflowSummary[]): OverlayState {
	if (workflows.length === 0) return state.selectedIndex === 0 ? state : { ...state, selectedIndex: 0 };
	const clamped = Math.min(Math.max(state.selectedIndex, 0), workflows.length - 1);
	return clamped === state.selectedIndex ? state : { ...state, selectedIndex: clamped };
}

export interface OverlayReduceResult {
	readonly state: OverlayState;
	/** True when this key requests the overlay be closed (esc from the list view). The reducer
	 * never closes anything itself — it only reports the request for the caller/component to act on. */
	readonly close: boolean;
}

/**
 * The pure key-handling reducer. Given the current state, a raw keypress, the workflows visible
 * in the list, and the caller's callbacks, produces the next state and invokes at most one
 * callback — only when a workflow is actually selected. No side effects beyond that single
 * callback invocation; nothing here touches a projection or performs the requested action.
 */
export function reduceOverlayKey(
	state: OverlayState,
	data: string,
	workflows: readonly WorkflowSummary[],
	callbacks: OverlayCallbacks,
): OverlayReduceResult {
	const clamped = clampSelection(state, workflows);
	const action = classifyOverlayKey(data);
	const selected = workflows[clamped.selectedIndex];

	switch (action) {
		case "move-down":
			if (workflows.length === 0) return { state: clamped, close: false };
			return { state: { ...clamped, selectedIndex: Math.min(clamped.selectedIndex + 1, workflows.length - 1) }, close: false };
		case "move-up":
			if (workflows.length === 0) return { state: clamped, close: false };
			return { state: { ...clamped, selectedIndex: Math.max(clamped.selectedIndex - 1, 0) }, close: false };
		case "open":
			if (clamped.view === "list" && selected) return { state: { ...clamped, view: "detail" }, close: false };
			return { state: clamped, close: false };
		case "back":
			if (clamped.view === "detail") return { state: { ...clamped, view: "list" }, close: false };
			return { state: clamped, close: true };
		case "cancel":
			if (selected) callbacks.onCancel(selected.workflowId);
			return { state: clamped, close: false };
		case "answer":
			if (selected) callbacks.onAnswer(selected.workflowId);
			return { state: clamped, close: false };
		case "steer":
			if (selected) callbacks.onSteer(selected.workflowId);
			return { state: clamped, close: false };
		default:
			return { state: clamped, close: false };
	}
}

// -------------------------------------------------------------------------------------------
// Bounded rendering: wraps the pure list/detail lines in HeightLimitedComponent (see
// ../rendering.ts) so neither a long workflow list nor a chatty worker's output preview can
// ever push the overlay past its viewport. This is itself a pure function of (state, snapshot,
// maxRows, width) — no Component instance required — which is what the tests exercise directly.
// -------------------------------------------------------------------------------------------

function footerLine(view: OverlayView): string {
	return view === "list"
		? "j/k move · enter open · c cancel · a answer · s steer · esc close"
		: "esc back · c cancel · a answer · s steer";
}

/** Wraps a fixed array of lines as a Component, truncating each line to the render width. */
function linesComponent(lines: readonly string[]): Component {
	return {
		render: (width: number) => lines.map((line) => truncateToWidth(line, width)),
		invalidate: () => {},
	};
}

export interface RenderOverlayOptions {
	readonly maxRows: number;
	readonly width: number;
}

/**
 * Renders the overlay's current view (list or detail) as a list of terminal-width-safe lines,
 * never exceeding `options.maxRows` — the single choke point both `SubagentsOverlayComponent`
 * and this file's own tests use to verify the height bound holds for arbitrarily long input.
 */
export function renderOverlayLines(state: OverlayState, snapshot: DashboardSnapshot, options: RenderOverlayOptions): string[] {
	const clamped = clampSelection(state, snapshot.workflows);
	const selected = snapshot.workflows[clamped.selectedIndex];
	const lines =
		clamped.view === "list"
			? renderWorkflowListLines(snapshot, clamped.selectedIndex)
			: renderWorkflowDetailLines(selected ? snapshot.details[selected.workflowId] : undefined, selected?.workflowId ?? "(none selected)");

	const bounded = new HeightLimitedComponent(linesComponent([...lines, footerLine(clamped.view)]), {
		maxRows: options.maxRows,
		headerRows: clamped.view === "list" ? 1 : 0,
	});
	return bounded.render(options.width);
}

// -------------------------------------------------------------------------------------------
// The Component shell. Holds a snapshot and a state, refreshed only when the projection
// reports it is dirty — no timer of its own; the caller decides when to call `sync()` (e.g. from
// its own event handlers or a redraw hook) and whether a `true` result warrants a repaint.
// -------------------------------------------------------------------------------------------

export interface SubagentsOverlayOptions {
	/** Maximum rendered rows, including the frame and header/footer. Defaults to 40. */
	readonly maxRows?: number;
	/** Theme hooks supplied by the interactive factory; identity functions keep tests/headless use simple. */
	readonly borderColor?: (text: string) => string;
	readonly titleColor?: (text: string) => string;
}

const DEFAULT_MAX_ROWS = 40;

/** Adds a proper dialog frame while keeping every rendered line exactly within the given width. */
export function frameOverlayLines(
	lines: readonly string[],
	width: number,
	title: string,
	borderColor: (text: string) => string = (text) => text,
	titleColor: (text: string) => string = (text) => text,
): string[] {
	if (width < 2) return lines.map((line) => truncateToWidth(line, Math.max(0, width), ""));
	const innerWidth = width - 2;
	const label = truncateToWidth(` ${title} `, innerWidth, "");
	const labelWidth = visibleWidth(label);
	const leftWidth = Math.floor((innerWidth - labelWidth) / 2);
	const rightWidth = Math.max(0, innerWidth - labelWidth - leftWidth);
	const framed = [
		borderColor(`╭${"─".repeat(leftWidth)}`) + titleColor(label) + borderColor(`${"─".repeat(rightWidth)}╮`),
	];
	for (const line of lines) {
		const clipped = truncateToWidth(line, innerWidth, "");
		framed.push(borderColor("│") + clipped + " ".repeat(Math.max(0, innerWidth - visibleWidth(clipped))) + borderColor("│"));
	}
	framed.push(borderColor(`╰${"─".repeat(innerWidth)}╯`));
	return framed;
}

export class SubagentsOverlayComponent implements Component {
	private readonly projection: DashboardProjection;
	private readonly callbacks: OverlayCallbacks;
	private readonly done: () => void;
	private readonly maxRows: number;
	private readonly borderColor: (text: string) => string;
	private readonly titleColor: (text: string) => string;
	private state: OverlayState = OVERLAY_INITIAL_STATE;
	private snapshot: DashboardSnapshot;

	constructor(projection: DashboardProjection, callbacks: OverlayCallbacks, done: () => void, options: SubagentsOverlayOptions = {}) {
		this.projection = projection;
		this.callbacks = callbacks;
		this.done = done;
		this.maxRows = options.maxRows ?? DEFAULT_MAX_ROWS;
		this.borderColor = options.borderColor ?? ((text) => text);
		this.titleColor = options.titleColor ?? ((text) => text);
		this.snapshot = projection.snapshot();
	}

	/**
	 * Pulls in projection changes, but only when there are any (coalesced rendering). Returns
	 * whether the snapshot actually changed, so the caller knows whether a repaint is warranted.
	 * Call this from whatever drives the caller's redraw loop — this class starts no timer itself.
	 */
	sync(): boolean {
		if (!this.projection.consumeDirty()) return false;
		this.snapshot = this.projection.snapshot();
		this.state = clampSelection(this.state, this.snapshot.workflows);
		return true;
	}

	/** Current view, exposed read-only for callers that want to know without re-rendering. */
	get view(): OverlayView {
		return this.state.view;
	}

	invalidate(): void {}

	handleInput(data: string): void {
		const result = reduceOverlayKey(this.state, data, this.snapshot.workflows, this.callbacks);
		this.state = result.state;
		if (result.close) this.done();
	}

	render(width: number): string[] {
		const innerWidth = Math.max(0, width - 2);
		const innerRows = Math.max(1, this.maxRows - 2);
		const lines = renderOverlayLines(this.state, this.snapshot, { maxRows: innerRows, width: innerWidth });
		const title = this.state.view === "list" ? "Subagent Jobs" : "Subagent Details";
		return frameOverlayLines(lines, width, title, this.borderColor, this.titleColor);
	}
}

/** Signature expected by `ctx.ui.custom()` — see node_modules/@earendil-works/pi-coding-agent/docs/extensions.md. */
export type SubagentsOverlayFactory = (
	tui: TUI,
	theme: Theme,
	keybindings: KeybindingsManager,
	done: (result: void) => void,
) => Component;

export interface CreateSubagentsOverlayOptions extends SubagentsOverlayOptions {
	/**
	 * Called with the constructed component right before it is handed to the TUI. `ctx.ui.custom`
	 * only ever returns the value passed to `done()`, not the live component, so a caller that
	 * wants to drive `component.sync()` from its own event handlers (for live updates while the
	 * overlay is open) needs this hook to capture a reference to it.
	 */
	readonly onCreated?: (component: SubagentsOverlayComponent) => void;
}

/**
 * Builds the factory to pass to `ctx.ui.custom(factory, { overlay: true })`. The returned
 * component performs no actions itself; `onCancel`/`onAnswer`/`onSteer` report the user's
 * request against the selected workflow, and it is the caller's job to act on them.
 */
export function createSubagentsOverlay(
	projection: DashboardProjection,
	callbacks: OverlayCallbacks,
	options?: CreateSubagentsOverlayOptions,
): SubagentsOverlayFactory {
	return (_tui, theme, _keybindings, done) => {
		const component = new SubagentsOverlayComponent(projection, callbacks, () => done(), {
			...options,
			borderColor: (text) => theme.fg("border", text),
			titleColor: (text) => theme.fg("accent", theme.bold(text)),
		});
		options?.onCreated?.(component);
		return component;
	};
}
