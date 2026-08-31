import assert from "node:assert/strict";
import test from "node:test";
import type { Usage } from "@earendil-works/pi-ai";
import { BudgetTracker, parseBudgetSpec } from "../src/budgets.ts";
import { emptyUsage } from "../src/results.ts";

function usage(totalTokens: number, costTotal: number): Usage {
	const value = emptyUsage();
	value.totalTokens = totalTokens;
	value.cost.total = costTotal;
	return value;
}

test("an empty spec never breaches, however much usage or time is folded in", () => {
	const tracker = new BudgetTracker({}, () => 0);
	assert.equal(tracker.record("w1", usage(1_000_000, 999), 1_000), undefined);
	assert.equal(tracker.check(), undefined);
	assert.equal(tracker.breached, false);
});

test("cost budget breaches at the threshold, not before", () => {
	const below = new BudgetTracker({ maxCostUsd: 2.5 });
	assert.equal(below.record("w1", usage(0, 2.49), 1), undefined);
	assert.equal(below.breached, false);

	const at = new BudgetTracker({ maxCostUsd: 2.5 });
	const result = at.record("w1", usage(0, 2.5), 1);
	assert.equal(result?.kind, "cost");
	assert.equal(result?.limit, 2.5);
	assert.equal(result?.observed, 2.5);
	assert.equal(at.breached, true);
});

test("token budget breaches at the threshold, not before", () => {
	const below = new BudgetTracker({ maxTokens: 100 });
	assert.equal(below.record("w1", usage(99, 0), 1), undefined);

	const at = new BudgetTracker({ maxTokens: 100 });
	const result = at.record("w1", usage(100, 0), 1);
	assert.equal(result?.kind, "tokens");
	assert.equal(result?.limit, 100);
	assert.equal(result?.observed, 100);
});

test("turn budget breaches at the threshold, not before", () => {
	const below = new BudgetTracker({ maxTurns: 5 });
	assert.equal(below.record("w1", usage(0, 0), 4), undefined);

	const at = new BudgetTracker({ maxTurns: 5 });
	const result = at.record("w1", usage(0, 0), 5);
	assert.equal(result?.kind, "turns");
	assert.equal(result?.limit, 5);
	assert.equal(result?.observed, 5);
});

test("wall budget breaches at the threshold, not before, driven by injected time", () => {
	let currentTime = 0;
	const tracker = new BudgetTracker({ maxWallMs: 1000 }, () => currentTime);

	currentTime = 999;
	assert.equal(tracker.check(), undefined);
	assert.equal(tracker.breached, false);

	currentTime = 1000;
	const result = tracker.check();
	assert.equal(result?.kind, "wall");
	assert.equal(result?.limit, 1000);
	assert.equal(result?.observed, 1000);
});

test("recording the same worker key with identical cumulative usage does not double-count", () => {
	const tracker = new BudgetTracker({});
	tracker.record("w1", usage(10, 1), 1);
	tracker.record("w1", usage(10, 1), 1);
	assert.deepEqual(tracker.totals(), { usage: usage(10, 1), turns: 1 });
});

test("recording the same worker key with larger cumulative usage replaces rather than adds", () => {
	const tracker = new BudgetTracker({});
	tracker.record("w1", usage(10, 1), 1);
	tracker.record("w1", usage(20, 2), 2);
	assert.deepEqual(tracker.totals(), { usage: usage(20, 2), turns: 2 });
});

test("a replaced worker record can push a previously-safe tracker into breach", () => {
	const tracker = new BudgetTracker({ maxTokens: 15 });
	assert.equal(tracker.record("w1", usage(10, 0), 1), undefined);
	const result = tracker.record("w1", usage(20, 0), 1);
	assert.equal(result?.kind, "tokens");
	assert.equal(result?.observed, 20);
});

test("two different worker keys add rather than replace", () => {
	const tracker = new BudgetTracker({});
	tracker.record("w1", usage(10, 1), 1);
	tracker.record("w2", usage(5, 2), 3);
	assert.deepEqual(tracker.totals(), { usage: usage(15, 3), turns: 4 });
});

test("breached latches: once tripped, later record/check calls keep returning the same breach", () => {
	const tracker = new BudgetTracker({ maxTokens: 10, maxTurns: 1000 });
	const first = tracker.record("w1", usage(10, 0), 1);
	assert.equal(first?.kind, "tokens");
	assert.equal(tracker.breached, true);

	// This would trip the turns limit if re-evaluated fresh; the latch must keep the original reason.
	const second = tracker.record("w2", usage(0, 0), 5000);
	assert.equal(second, first);
	assert.equal(tracker.check(), first);
});

test("totals() aggregates usage and turns across every recorded worker", () => {
	const tracker = new BudgetTracker({});
	tracker.record("a", usage(1, 0.1), 1);
	tracker.record("b", usage(2, 0.2), 2);
	tracker.record("c", usage(3, 0.3), 3);
	const totals = tracker.totals();
	assert.equal(totals.turns, 6);
	assert.equal(totals.usage.totalTokens, 6);
	assert.ok(Math.abs(totals.usage.cost.total - 0.6) < 1e-9);
});

test("cost breach message is formatted to 2 decimals and names both limit and observed value", () => {
	const tracker = new BudgetTracker({ maxCostUsd: 2.5 });
	const result = tracker.record("w1", usage(0, 2.6100000000000003), 1);
	assert.equal(result?.kind, "cost");
	assert.match(result!.message, /2\.50/);
	assert.match(result!.message, /2\.61/);
	assert.doesNotMatch(result!.message, /2\.6100000000000003/);
});

test("token/turn/wall breach messages name both the limit and the observed value", () => {
	const tokens = new BudgetTracker({ maxTokens: 100 }).record("w1", usage(150, 0), 1);
	assert.match(tokens!.message, /100/);
	assert.match(tokens!.message, /150/);

	const turns = new BudgetTracker({ maxTurns: 5 }).record("w1", usage(0, 0), 7);
	assert.match(turns!.message, /5/);
	assert.match(turns!.message, /7/);

	let currentTime = 0;
	const wallTracker = new BudgetTracker({ maxWallMs: 1000 }, () => currentTime);
	currentTime = 1500;
	const wall = wallTracker.check();
	assert.match(wall!.message, /1000/);
	assert.match(wall!.message, /1500/);
});

test("parseBudgetSpec accepts a fully valid spec", () => {
	assert.deepEqual(parseBudgetSpec({ maxCostUsd: 5, maxTokens: 1000, maxTurns: 20, maxWallMs: 60_000 }), {
		maxCostUsd: 5,
		maxTokens: 1000,
		maxTurns: 20,
		maxWallMs: 60_000,
	});
});

test("parseBudgetSpec never throws and drops invalid fields across a table of bad inputs", () => {
	const badTopLevel: unknown[] = [undefined, null, "budget", 42, true, [], ["maxCostUsd", 5]];
	for (const value of badTopLevel) {
		assert.doesNotThrow(() => parseBudgetSpec(value));
		assert.deepEqual(parseBudgetSpec(value), {});
	}

	const badFieldValues: unknown[] = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -5, 0, "5", null, undefined, {}, []];
	for (const bad of badFieldValues) {
		const spec = parseBudgetSpec({ maxCostUsd: bad, maxTokens: bad, maxTurns: bad, maxWallMs: bad });
		assert.doesNotThrow(() => parseBudgetSpec({ maxCostUsd: bad }));
		assert.deepEqual(spec, {});
	}
});

test("parseBudgetSpec clamps each field to its sane maximum", () => {
	const spec = parseBudgetSpec({
		maxCostUsd: 999_999,
		maxTokens: 999_999_999_999,
		maxTurns: 999_999,
		maxWallMs: 999 * 60 * 60 * 1000,
	});
	assert.equal(spec.maxCostUsd, 1000);
	assert.equal(spec.maxTokens, 1_000_000_000);
	assert.equal(spec.maxTurns, 10_000);
	assert.equal(spec.maxWallMs, 24 * 60 * 60 * 1000);
});

test("parseBudgetSpec ignores unknown keys and keeps only the recognized ones", () => {
	const spec = parseBudgetSpec({ maxCostUsd: 5, somethingElse: "value", nested: { a: 1 } });
	assert.deepEqual(spec, { maxCostUsd: 5 });
});
