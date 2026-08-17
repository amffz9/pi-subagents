import type { Usage } from "@earendil-works/pi-ai";
import { aggregateUsage, emptyUsage } from "./results.ts";

export const BACKGROUND_USAGE_ENTRY_TYPE = "subagent-background-usage";

export interface BackgroundUsageSnapshot {
	version: 1;
	usage: Usage;
	workerCount: number;
}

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

/**
 * Session-scoped usage that Pi cannot attach to the already-completed tool call.
 * Worker keys make repeated completion callbacks idempotent.
 */
export class BackgroundUsageLedger {
	private restoredUsage: Usage = emptyUsage();
	private restoredWorkerCount = 0;
	private readonly workers = new Map<string, Usage>();

	restore(snapshot: BackgroundUsageSnapshot | undefined): boolean {
		this.workers.clear();
		if (
			!snapshot ||
			snapshot.version !== 1 ||
			!Number.isSafeInteger(snapshot.workerCount) ||
			snapshot.workerCount < 0 ||
			!isUsage(snapshot.usage)
		) {
			this.restoredUsage = emptyUsage();
			this.restoredWorkerCount = 0;
			return false;
		}
		this.restoredUsage = copyUsage(snapshot.usage);
		this.restoredWorkerCount = snapshot.workerCount;
		return true;
	}

	/** Record or replace one worker's cumulative usage. Returns true when the ledger changed. */
	record(workerKey: string, usage: Usage): boolean {
		const next = copyUsage(usage);
		const previous = this.workers.get(workerKey);
		if (previous && JSON.stringify(previous) === JSON.stringify(next)) return false;
		this.workers.set(workerKey, next);
		return true;
	}

	snapshot(): BackgroundUsageSnapshot {
		return {
			version: 1,
			usage: aggregateUsage([this.restoredUsage, ...this.workers.values()]),
			workerCount: this.restoredWorkerCount + this.workers.size,
		};
	}
}
