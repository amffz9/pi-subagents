/**
 * Pure retry policy for subagent workers: which failures are worth another attempt, how many
 * attempts a caller may ask for, and how long to wait between them. No I/O, no process knowledge —
 * callers own spawning the retry and interpreting the result.
 *
 * Retryability judgement calls, kind by kind:
 *   - "spawn", "exit", "model" ARE retried: a child that failed to start, died, or hit a transient
 *     provider error may well succeed on a second try. These are the failure modes most likely to
 *     be noise (a busy host, a flaky connection, a momentary provider hiccup).
 *   - "unknown-agent" and "config" are NOT retried: both are deterministic given the same inputs —
 *     the agent name still won't resolve, the config is still malformed — so a second attempt fails
 *     identically and only burns budget.
 *   - "cancelled" is NOT retried: the user (or an ancestor task) said stop; retrying would override
 *     that decision.
 *   - "budget" is NOT retried: retrying is precisely the thing the budget forbids. Retrying a
 *     budget breach to "fix" it is a contradiction.
 *   - "timeout" is NOT retried: a task that exhausted its wall-clock deadline will almost certainly
 *     do so again, at double the cost (the original attempt's time plus the retry's).
 *   - "dependency" is NOT retried: its input never existed because an upstream task it `needs`
 *     failed, so there is nothing new to try — the fix (if any) is upstream.
 */

import type { FailureKind } from "./failures.ts";

/** Hard ceiling on retries, whatever a caller asks for. */
export const MAX_RETRIES = 3;
export const BASE_BACKOFF_MS = 500;
export const MAX_BACKOFF_MS = 8_000;

/**
 * Whether a failure is worth another attempt. Written as a switch returning from every case (no
 * `default`) so that adding a new FailureKind to failures.ts causes a compile error here instead
 * of silently defaulting to retryable or not.
 */
export function isRetryableFailure(kind: FailureKind): boolean {
	switch (kind) {
		case "spawn":
		case "exit":
		case "model":
			return true;
		case "unknown-agent":
		case "config":
		case "cancelled":
		case "budget":
		case "timeout":
		case "dependency":
			return false;
	}
}

/** Clamp a caller-supplied retry count into 0..MAX_RETRIES; anything invalid means 0. */
export function clampRetries(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return 0;
	const truncated = Math.trunc(value);
	if (truncated <= 0) return 0;
	return Math.min(truncated, MAX_RETRIES);
}

/**
 * Full-jitter exponential backoff: the delay to wait BEFORE attempt number `attempt` (1-based, so
 * attempt 1 is the first retry). `random` is injectable so tests are deterministic; it must return
 * a value in [0, 1) like Math.random.
 */
export function backoffDelayMs(attempt: number, random: () => number = Math.random): number {
	const normalizedAttempt = attempt <= 1 ? 1 : attempt;
	const cap = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** (normalizedAttempt - 1));
	return Math.max(0, Math.round(random() * cap));
}

/**
 * Sleep, but wake immediately if the signal aborts. Resolves true if it slept the full duration,
 * false if it was cut short by the abort. An already-aborted signal resolves false immediately
 * without ever scheduling a timer.
 */
export function sleepUnlessAborted(ms: number, signal: AbortSignal): Promise<boolean> {
	if (signal.aborted) return Promise.resolve(false);

	return new Promise<boolean>((resolve) => {
		const onAbort = () => {
			clearTimeout(timer);
			resolve(false);
		};
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve(true);
		}, ms);
		signal.addEventListener("abort", onAbort, { once: true });
	});
}
