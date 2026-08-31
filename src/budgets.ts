/**
 * Spend enforcement for delegated subagent workflows.
 *
 * A worker's wall-clock deadline (see settings.ts `workerDeadlineMs`) only bounds how long it may
 * run; nothing else bounds what it spends inside that window. BudgetTracker is the policy layer
 * that watches aggregate cost/tokens/turns/time across all workers in a workflow and reports a
 * concrete breach the caller can abort on.
 */

import type { Usage } from "@earendil-works/pi-ai";
import { aggregateUsage, emptyUsage } from "./results.ts";

/** Bounds enforced by `parseBudgetSpec`: generous enough for real workflows, small enough to catch typos. */
const MAX_COST_USD = 1000;
const MAX_TOKENS = 1_000_000_000;
const MAX_TURNS = 10_000;
const MAX_WALL_MS = 24 * 60 * 60 * 1000;

export interface BudgetSpec {
	/** Hard ceiling on aggregate cost in USD. */
	maxCostUsd?: number;
	maxTokens?: number;
	maxTurns?: number;
	/** Wall-clock budget measured from tracker creation. */
	maxWallMs?: number;
}

export type BudgetKind = "cost" | "tokens" | "turns" | "wall";

export interface BudgetBreach {
	kind: BudgetKind;
	/** Concrete, user-facing reason naming the limit and the observed value. */
	message: string;
	limit: number;
	observed: number;
}

function formatUsd(value: number): string {
	return value.toFixed(2);
}

function describeBreach(kind: BudgetKind, limit: number, observed: number): string {
	switch (kind) {
		case "cost":
			return `Subagent workflow exceeded its ${formatUsd(limit)} USD cost budget (observed ${formatUsd(observed)} USD).`;
		case "tokens":
			return `Subagent workflow exceeded its ${limit} token budget (observed ${observed} tokens).`;
		case "turns":
			return `Subagent workflow exceeded its ${limit} turn budget (observed ${observed} turns).`;
		case "wall":
			return `Subagent workflow exceeded its ${limit}ms wall-clock budget (observed ${observed}ms).`;
	}
}

function breach(kind: BudgetKind, limit: number, observed: number): BudgetBreach {
	return { kind, message: describeBreach(kind, limit, observed), limit, observed };
}

interface WorkerEntry {
	usage: Usage;
	turns: number;
}

/**
 * Tracks aggregate spend across the keyed workers of one workflow and reports the first budget
 * breach. Once breached, stays breached: further calls keep returning the same breach so repeated
 * callers get a stable answer instead of re-deriving (and potentially disagreeing on) the reason.
 */
export class BudgetTracker {
	private readonly spec: BudgetSpec;
	private readonly now: () => number;
	private readonly startedAt: number;
	/** Idempotency keys -> that worker's latest cumulative usage/turns. A later record REPLACES, not adds. */
	private readonly workers = new Map<string, WorkerEntry>();
	private firstBreach: BudgetBreach | undefined;

	constructor(spec: BudgetSpec, now: () => number = Date.now) {
		this.spec = spec;
		this.now = now;
		this.startedAt = now();
	}

	get breached(): boolean {
		return this.firstBreach !== undefined;
	}

	/** Fold in one worker's cumulative usage/turns. Returns the first breach, if any. */
	record(workerKey: string, usage: Usage, turns: number): BudgetBreach | undefined {
		if (this.firstBreach) return this.firstBreach;
		this.workers.set(workerKey, { usage: aggregateUsage([usage]), turns });
		return this.latch(this.evaluateUsageLimits() ?? this.evaluateWallLimit());
	}

	/** Re-check time-based limits without new usage. */
	check(): BudgetBreach | undefined {
		if (this.firstBreach) return this.firstBreach;
		return this.latch(this.evaluateWallLimit());
	}

	/** Aggregate observed so far. */
	totals(): { usage: Usage; turns: number } {
		let turns = 0;
		const usages: Usage[] = [];
		for (const entry of this.workers.values()) {
			usages.push(entry.usage);
			turns += entry.turns;
		}
		return { usage: usages.length > 0 ? aggregateUsage(usages) : emptyUsage(), turns };
	}

	private evaluateUsageLimits(): BudgetBreach | undefined {
		const { usage, turns } = this.totals();
		if (this.spec.maxCostUsd !== undefined && usage.cost.total >= this.spec.maxCostUsd) {
			return breach("cost", this.spec.maxCostUsd, usage.cost.total);
		}
		if (this.spec.maxTokens !== undefined && usage.totalTokens >= this.spec.maxTokens) {
			return breach("tokens", this.spec.maxTokens, usage.totalTokens);
		}
		if (this.spec.maxTurns !== undefined && turns >= this.spec.maxTurns) {
			return breach("turns", this.spec.maxTurns, turns);
		}
		return undefined;
	}

	private evaluateWallLimit(): BudgetBreach | undefined {
		if (this.spec.maxWallMs === undefined) return undefined;
		const elapsed = this.now() - this.startedAt;
		if (elapsed >= this.spec.maxWallMs) return breach("wall", this.spec.maxWallMs, elapsed);
		return undefined;
	}

	private latch(found: BudgetBreach | undefined): BudgetBreach | undefined {
		if (found) this.firstBreach = found;
		return found;
	}
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Accepts only a finite number > 0, clamped to `max`. Anything else (NaN, <= 0, wrong type) is dropped. */
function readPositiveFinite(value: unknown, max: number): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
	return Math.min(value, max);
}

/** Validate and clamp a caller-supplied spec; invalid fields are dropped. Never throws. */
export function parseBudgetSpec(value: unknown): BudgetSpec {
	if (!isPlainObject(value)) return {};

	const spec: BudgetSpec = {};
	const maxCostUsd = readPositiveFinite(value.maxCostUsd, MAX_COST_USD);
	if (maxCostUsd !== undefined) spec.maxCostUsd = maxCostUsd;

	const maxTokens = readPositiveFinite(value.maxTokens, MAX_TOKENS);
	if (maxTokens !== undefined) spec.maxTokens = Math.round(maxTokens);

	const maxTurns = readPositiveFinite(value.maxTurns, MAX_TURNS);
	if (maxTurns !== undefined) spec.maxTurns = Math.round(maxTurns);

	const maxWallMs = readPositiveFinite(value.maxWallMs, MAX_WALL_MS);
	if (maxWallMs !== undefined) spec.maxWallMs = Math.round(maxWallMs);

	return spec;
}
