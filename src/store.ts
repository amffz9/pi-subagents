/**
 * Durable snapshot store for background subagent job state.
 *
 * Pi session entries are append-only with no size limit, so durability is a
 * bounded snapshot rewritten under one custom entry type (STATE_ENTRY_TYPE),
 * not an event log. `appendEntry` persists a custom entry that does not enter
 * the model's context.
 */

import { emptyState, parseState, pruneState, STATE_ENTRY_TYPE, type SubagentsState } from "./state.ts";

export interface DurableStoreHost {
	appendEntry(customType: string, data: unknown): void;
}

export interface DurableStoreOptions {
	/** Coalescing window for snapshot writes. Default 250. */
	debounceMs?: number;
	/** Injectable for tests. */
	now?: () => number;
	setTimer?: (fn: () => void, ms: number) => { cancel(): void };
}

function defaultSetTimer(fn: () => void, ms: number): { cancel(): void } {
	const handle = setTimeout(fn, ms);
	// A pending snapshot write must never keep the process alive.
	handle.unref?.();
	return { cancel: () => clearTimeout(handle) };
}

/**
 * Holds the in-memory state and coalesces persistence into one snapshot write
 * per burst of updates. A failing host must never corrupt state or block
 * later writes, so every write is wrapped and swallowed on failure.
 */
export class DurableStore {
	#host: DurableStoreHost;
	#debounceMs: number;
	#setTimer: (fn: () => void, ms: number) => { cancel(): void };
	#state: SubagentsState;
	#timer: { cancel(): void } | undefined;

	// `options.now` is accepted for API symmetry with `setTimer` (both are the
	// injectable clock/timer pair tests use for determinism) but nothing in
	// this store currently stamps wall-clock time itself; timestamps come from
	// the caller's `mutate` functions.
	constructor(host: DurableStoreHost, options: DurableStoreOptions = {}) {
		this.#host = host;
		this.#debounceMs = options.debounceMs ?? 250;
		this.#setTimer = options.setTimer ?? defaultSetTimer;
		this.#state = emptyState();
	}

	get state(): SubagentsState {
		return this.#state;
	}

	get pending(): boolean {
		return this.#timer !== undefined;
	}

	/** Replace state wholesale, e.g. after restore/reconcile. Does not write. */
	load(state: SubagentsState): void {
		this.#state = state;
	}

	/** Mutate state, then schedule a coalesced snapshot write. */
	update(mutate: (state: SubagentsState) => void): void {
		mutate(this.#state);
		this.#schedule();
	}

	/** Write any pending snapshot immediately (session shutdown). */
	flush(): void {
		if (!this.#timer) return;
		this.#timer.cancel();
		this.#timer = undefined;
		this.#write();
	}

	#schedule(): void {
		if (this.#timer) return;
		this.#timer = this.#setTimer(() => {
			this.#timer = undefined;
			this.#write();
		}, this.#debounceMs);
	}

	#write(): void {
		this.#state.seq += 1;
		this.#state = pruneState(this.#state);
		try {
			this.#host.appendEntry(STATE_ENTRY_TYPE, this.#state);
		} catch {
			// A persistence failure must never break the session; the in-memory
			// state is already updated and later writes still get a chance.
		}
	}
}

/** Newest valid snapshot from session entries, or an empty state. */
export function restoreState(entries: Iterable<unknown>): SubagentsState {
	let best: SubagentsState | undefined;
	try {
		for (const entry of entries) {
			if (!entry || typeof entry !== "object") continue;
			const record = entry as Record<string, unknown>;
			if (record.type !== "custom" || record.customType !== STATE_ENTRY_TYPE) continue;
			const parsed = parseState(record.data);
			if (!parsed) continue;
			if (!best || parsed.seq > best.seq) best = parsed;
		}
	} catch {
		// A malformed or non-iterable input must never throw; fall through to empty.
	}
	return best ?? emptyState();
}
