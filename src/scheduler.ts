/**
 * Pure DAG scheduler for parallel subagent tasks.
 *
 * This module does no I/O and knows nothing about processes, transcripts, or
 * pi's task runner — it only answers two questions: "what may start now" and
 * "what can never run". Keeping it pure means the dispatch loop (which does
 * know about processes) can be tested against a fake clock-free scheduler,
 * and the scheduler itself can be tested without spawning anything.
 *
 * Two-phase design: `validateDag` rejects a malformed graph (bad id, unknown
 * dependency, self-need, cycle) before any child process is spawned, so a
 * typo in a `needs` list fails fast with a message pointing at the offending
 * task instead of half-dispatching a workflow that can never complete.
 * `DagScheduler` then walks a graph already known to be valid, so it can stay
 * defensive (ignore bad indexes) rather than throw — the caller drives it
 * from concurrent async completions, and a corrupted scheduler is worse than
 * a scheduler that quietly ignores a redundant call.
 *
 * Failure propagation: a task that needed a failed dependency can never
 * become ready (needs require every listed id to have *succeeded*), so it is
 * proactively marked "skipped" and reported once, transitively, rather than
 * left to linger as forever-pending. This mirrors how a real workflow should
 * report "N tasks skipped because X failed" instead of just hanging.
 */

/** The only fields the scheduler needs from a parallel task item. */
export interface DagTask {
	/** Optional stable name that sibling tasks can depend on. */
	id?: string;
	/** Ids of tasks that must finish SUCCESSFULLY before this one may start. */
	needs?: string[];
}

export type DagValidation = { ok: true } | { ok: false; reason: string };

/** Ids are used as identifiers in prompts and dispatch logs; keep them short and shell/filename safe. */
const ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

/** Validate ids and needs up front, so a malformed graph is refused before any child process is spawned. */
export function validateDag(tasks: readonly DagTask[]): DagValidation {
	const idToIndex = new Map<string, number>();

	for (let i = 0; i < tasks.length; i++) {
		const id = tasks[i].id;
		if (id === undefined) continue;
		if (!ID_PATTERN.test(id)) {
			return {
				ok: false,
				reason: `Task ${i} has an invalid id "${id}": ids must match /^[A-Za-z0-9_-]{1,32}$/.`,
			};
		}
		const existing = idToIndex.get(id);
		if (existing !== undefined) {
			return { ok: false, reason: `Duplicate task id "${id}" (tasks ${existing} and ${i}).` };
		}
		idToIndex.set(id, i);
	}

	for (let i = 0; i < tasks.length; i++) {
		const needs = tasks[i].needs;
		if (!needs) continue;
		for (const need of needs) {
			if (tasks[i].id !== undefined && need === tasks[i].id) {
				return { ok: false, reason: `Task ${i} ("${need}") cannot depend on its own id.` };
			}
			if (!idToIndex.has(need)) {
				return { ok: false, reason: `Task ${i} needs unknown id "${need}".` };
			}
		}
	}

	// Cycle detection only needs to walk id'd tasks: a cycle requires every node in it to be
	// depended upon, and an id-less task can never be a `needs` target.
	const visiting = new Set<number>();
	const visited = new Set<number>();
	const path: number[] = [];

	function detectCycle(i: number): DagValidation | undefined {
		if (visited.has(i)) return undefined;
		if (visiting.has(i)) {
			const start = path.indexOf(i);
			const cycle = [...path.slice(start), i].map((idx) => tasks[idx].id ?? `#${idx}`);
			return { ok: false, reason: `Cycle detected among tasks: ${cycle.join(" -> ")}.` };
		}
		visiting.add(i);
		path.push(i);
		for (const need of tasks[i].needs ?? []) {
			// Non-null: the unknown-id check above already guarantees idToIndex has `need`.
			const found = detectCycle(idToIndex.get(need) as number);
			if (found) return found;
		}
		path.pop();
		visiting.delete(i);
		visited.add(i);
		return undefined;
	}

	for (let i = 0; i < tasks.length; i++) {
		const found = detectCycle(i);
		if (found) return found;
	}

	return { ok: true };
}

/** Terminal states settle exactly once; `markStarted`/`markSettled` are no-ops past this point. */
type TaskStatus = "pending" | "started" | "succeeded" | "failed" | "skipped";

function isTerminal(status: TaskStatus): boolean {
	return status === "succeeded" || status === "failed" || status === "skipped";
}

export class DagScheduler {
	private readonly tasks: readonly DagTask[];
	/** id -> index, built once; a `needs` entry with no matching id is simply never satisfied. */
	private readonly idToIndex: Map<string, number>;
	private readonly status: TaskStatus[];
	/** index -> indexes of tasks that list this index's id in their `needs` (reverse edges, for cascading skips). */
	private readonly dependents: number[][];

	constructor(tasks: readonly DagTask[]) {
		this.tasks = tasks;
		this.idToIndex = new Map();
		for (let i = 0; i < tasks.length; i++) {
			const id = tasks[i].id;
			if (id !== undefined) this.idToIndex.set(id, i);
		}

		this.status = tasks.map(() => "pending");
		this.dependents = tasks.map(() => []);
		for (let i = 0; i < tasks.length; i++) {
			for (const need of tasks[i].needs ?? []) {
				const depIndex = this.idToIndex.get(need);
				if (depIndex !== undefined) this.dependents[depIndex].push(i);
			}
		}
	}

	/** An unresolved or unknown need counts as unmet forever — a defensive fallback for a graph that skipped validateDag. */
	private unmetNeeds(index: number): number {
		let unmet = 0;
		for (const need of this.tasks[index].needs ?? []) {
			const depIndex = this.idToIndex.get(need);
			if (depIndex === undefined || this.status[depIndex] !== "succeeded") unmet++;
		}
		return unmet;
	}

	/** Indexes whose dependencies have all succeeded and that have not been dispatched yet. */
	ready(): number[] {
		const result: number[] = [];
		for (let i = 0; i < this.tasks.length; i++) {
			if (this.status[i] === "pending" && this.unmetNeeds(i) === 0) result.push(i);
		}
		return result;
	}

	/** Mark a task as dispatched, so ready() stops offering it. */
	markStarted(index: number): void {
		if (index < 0 || index >= this.status.length) return;
		if (this.status[index] !== "pending") return;
		this.status[index] = "started";
	}

	/**
	 * Record a finished task. Returns the indexes that can now never run because
	 * this one failed (transitively); each is marked settled before returning, so
	 * a caller can turn them into "dependency" failures exactly once.
	 */
	markSettled(index: number, succeeded: boolean): number[] {
		if (index < 0 || index >= this.status.length) return [];
		if (isTerminal(this.status[index])) return [];
		this.status[index] = succeeded ? "succeeded" : "failed";
		if (succeeded) return [];
		return this.cascadeSkip(index);
	}

	/** Breadth-first walk of reverse edges: anything downstream of a failure can never satisfy its needs. */
	private cascadeSkip(index: number): number[] {
		const skipped: number[] = [];
		const queue = [...this.dependents[index]];
		const seen = new Set<number>();
		while (queue.length > 0) {
			const i = queue.shift() as number;
			if (seen.has(i)) continue;
			seen.add(i);
			if (isTerminal(this.status[i])) continue;
			this.status[i] = "skipped";
			skipped.push(i);
			queue.push(...this.dependents[i]);
		}
		skipped.sort((a, b) => a - b);
		return skipped;
	}

	/** True when nothing remains that could still be dispatched or is still running. */
	done(): boolean {
		return this.status.every((s) => isTerminal(s));
	}
}
