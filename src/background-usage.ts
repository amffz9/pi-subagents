import type { Usage } from "@earendil-works/pi-ai";
import { aggregateUsage, emptyUsage } from "./results.ts";

export const BACKGROUND_USAGE_ENTRY_TYPE = "subagent-background-usage";

/** Maximum number of per-worker idempotency keys retained across a restore + re-record cycle. */
const MAX_TRACKED_WORKERS = 500;

export interface BackgroundUsageSnapshotV1 {
	version: 1;
	usage: Usage;
	workerCount: number;
}

export interface BackgroundUsageSnapshotV2 {
	version: 2;
	/** Aggregate usage, kept for cheap display and for v1 readers that only understand the aggregate. */
	usage: Usage;
	/** Distinct workers represented, keyed and unkeyed combined. */
	workerCount: number;
	/** Idempotency keys -> that worker's cumulative usage. Bounded to MAX_TRACKED_WORKERS entries. */
	workers: Record<string, Usage>;
}

export type BackgroundUsageSnapshot = BackgroundUsageSnapshotV1 | BackgroundUsageSnapshotV2;

function copyUsage(usage: Usage): Usage {
	return aggregateUsage([usage]);
}

function isMetric(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isOptionalMetric(value: unknown): value is number | undefined {
	return value === undefined || isMetric(value);
}

function isUsage(value: unknown): value is Usage {
	if (!value || typeof value !== "object") return false;
	const usage = value as Partial<Usage>;
	const cost = usage.cost as Partial<Usage["cost"]> | undefined;
	return (
		isMetric(usage.input) &&
		isMetric(usage.output) &&
		isMetric(usage.cacheRead) &&
		isMetric(usage.cacheWrite) &&
		isOptionalMetric(usage.cacheWrite1h) &&
		isOptionalMetric(usage.reasoning) &&
		isMetric(usage.totalTokens) &&
		!!cost &&
		isMetric(cost.input) &&
		isMetric(cost.output) &&
		isMetric(cost.cacheRead) &&
		isMetric(cost.cacheWrite) &&
		isMetric(cost.total)
	);
}

/** Validates and copies a workers record, dropping malformed entries individually. */
function sanitizeWorkers(value: unknown): Map<string, Usage> {
	const workers = new Map<string, Usage>();
	if (!value || typeof value !== "object") return workers;
	for (const [key, candidate] of Object.entries(value as Record<string, unknown>)) {
		if (typeof key !== "string" || !isUsage(candidate)) continue;
		workers.set(key, copyUsage(candidate));
	}
	return workers;
}

/** Deletes oldest (earliest-inserted) entries from `map` in place until its size is at most `max`. */
function trimOldest(map: Map<string, Usage>, max: number): void {
	while (map.size > max) {
		const oldestKey = map.keys().next().value;
		if (oldestKey === undefined) break;
		map.delete(oldestKey);
	}
}

/** Element-wise `total - subtract`, clamped at zero per field so malformed/inconsistent input can never produce a negative metric. */
function subtractUsage(total: Usage, subtract: Usage): Usage {
	const clamp = (a: number, b: number) => Math.max(0, a - b);
	return {
		input: clamp(total.input, subtract.input),
		output: clamp(total.output, subtract.output),
		cacheRead: clamp(total.cacheRead, subtract.cacheRead),
		cacheWrite: clamp(total.cacheWrite, subtract.cacheWrite),
		cacheWrite1h: clamp(total.cacheWrite1h ?? 0, subtract.cacheWrite1h ?? 0),
		reasoning: clamp(total.reasoning ?? 0, subtract.reasoning ?? 0),
		totalTokens: clamp(total.totalTokens, subtract.totalTokens),
		cost: {
			input: clamp(total.cost.input, subtract.cost.input),
			output: clamp(total.cost.output, subtract.cost.output),
			cacheRead: clamp(total.cost.cacheRead, subtract.cost.cacheRead),
			cacheWrite: clamp(total.cost.cacheWrite, subtract.cost.cacheWrite),
			total: clamp(total.cost.total, subtract.cost.total),
		},
	};
}

/**
 * Session-scoped usage that Pi cannot attach to the already-completed tool call.
 * Worker keys make repeated completion callbacks idempotent.
 *
 * Persisted per-worker keys (see BackgroundUsageSnapshotV2) let that idempotency survive a
 * session reload: without them, `restore()` could only bring back the aggregate, so a replayed
 * completion for a worker already counted in the aggregate would be added on top and over-bill
 * the displayed totals. v1 snapshots predate this and carry no key data, so restoring one cannot
 * dedupe anything — a worker recorded again after a v1 restore is simply added.
 */
export class BackgroundUsageLedger {
	/** Aggregate usage restored from a v1 snapshot (or the unkeyed remainder of a v1 restore); has no per-worker keys. */
	private restoredUsage: Usage = emptyUsage();
	/** Worker count restored from a v1 snapshot; workers this represents have no keys, so cannot be deduped. */
	private restoredWorkerCount = 0;
	/** Idempotency keys -> that worker's cumulative usage. Capped at MAX_TRACKED_WORKERS, evicting oldest-recorded first. */
	private readonly workers = new Map<string, Usage>();

	restore(snapshot: BackgroundUsageSnapshot | undefined): boolean {
		this.workers.clear();
		this.restoredUsage = emptyUsage();
		this.restoredWorkerCount = 0;

		if (!snapshot || typeof snapshot !== "object") return false;

		if (snapshot.version === 2) {
			if (
				!Number.isSafeInteger(snapshot.workerCount) ||
				snapshot.workerCount < 0 ||
				!isUsage(snapshot.usage)
			) {
				return false;
			}
			const workers = sanitizeWorkers(snapshot.workers);
			// Cap retained keys; anything trimmed loses its idempotency key but its usage is still
			// reflected below, folded into the unkeyed remainder.
			trimOldest(workers, MAX_TRACKED_WORKERS);
			for (const [key, usage] of workers) this.workers.set(key, usage);
			// restoredUsage holds only the portion NOT covered by a kept key — the aggregate usage
			// minus what the (post-trim) keyed workers already account for — so snapshot() doesn't
			// double-count the workers this restore just repopulated into the keyed map.
			const keptUsage = aggregateUsage(workers.values());
			this.restoredUsage = subtractUsage(copyUsage(snapshot.usage), keptUsage);
			// Anything beyond the kept keyed set — dropped as malformed, or trimmed above, or
			// already unkeyed when this snapshot was produced — is unkeyed remainder: still
			// reflected in the aggregate, but cannot be deduped.
			this.restoredWorkerCount = Math.max(0, snapshot.workerCount - workers.size);
			return true;
		}

		if (
			snapshot.version === 1 &&
			Number.isSafeInteger(snapshot.workerCount) &&
			snapshot.workerCount >= 0 &&
			isUsage(snapshot.usage)
		) {
			this.restoredUsage = copyUsage(snapshot.usage);
			this.restoredWorkerCount = snapshot.workerCount;
			return true;
		}

		return false;
	}

	/** Record or replace one worker's cumulative usage. Returns true when the ledger changed. */
	record(workerKey: string, usage: Usage): boolean {
		const next = copyUsage(usage);
		const previous = this.workers.get(workerKey);
		if (previous && JSON.stringify(previous) === JSON.stringify(next)) return false;
		// Re-inserting moves an existing key to the most-recently-recorded position so the cap
		// below evicts by recording recency, not by original insertion order.
		this.workers.delete(workerKey);
		this.workers.set(workerKey, next);
		this.evictOverflow();
		return true;
	}

	/**
	 * Enforces the MAX_TRACKED_WORKERS cap on the live `workers` map, evicting the
	 * least-recently-recorded entries. An evicted worker's usage is folded into `restoredUsage`
	 * (and its slot into `restoredWorkerCount`) so the aggregate stays accurate even though its
	 * idempotency key is gone — a later `record()` of that same key will simply add on top again.
	 */
	private evictOverflow(): void {
		while (this.workers.size > MAX_TRACKED_WORKERS) {
			const oldestKey = this.workers.keys().next().value;
			if (oldestKey === undefined) break;
			const evicted = this.workers.get(oldestKey);
			this.workers.delete(oldestKey);
			if (evicted) {
				this.restoredUsage = aggregateUsage([this.restoredUsage, evicted]);
				this.restoredWorkerCount += 1;
			}
		}
	}

	snapshot(): BackgroundUsageSnapshotV2 {
		const workers: Record<string, Usage> = {};
		for (const [key, usage] of this.workers) workers[key] = usage;
		return {
			version: 2,
			usage: aggregateUsage([this.restoredUsage, ...this.workers.values()]),
			workerCount: this.restoredWorkerCount + this.workers.size,
			workers,
		};
	}
}
