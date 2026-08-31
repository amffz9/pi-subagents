import assert from "node:assert/strict";
import test from "node:test";
import type { FailureKind } from "../src/failures.ts";
import {
	BASE_BACKOFF_MS,
	MAX_BACKOFF_MS,
	MAX_RETRIES,
	backoffDelayMs,
	clampRetries,
	isRetryableFailure,
	sleepUnlessAborted,
} from "../src/retry.ts";

// Pins the retryability table by name so a future edit to the policy shows up as a diff here,
// not as a silent behavior change.
const EXPECTED_RETRYABILITY: Record<FailureKind, boolean> = {
	spawn: true,
	exit: true,
	model: true,
	"unknown-agent": false,
	config: false,
	cancelled: false,
	budget: false,
	timeout: false,
	dependency: false,
};

for (const [kind, expected] of Object.entries(EXPECTED_RETRYABILITY) as [FailureKind, boolean][]) {
	test(`isRetryableFailure("${kind}") is ${expected}`, () => {
		assert.equal(isRetryableFailure(kind), expected);
	});
}

test("clampRetries accepts integers in range unchanged", () => {
	assert.equal(clampRetries(0), 0);
	assert.equal(clampRetries(1), 1);
	assert.equal(clampRetries(MAX_RETRIES), MAX_RETRIES);
});

test("clampRetries truncates floats toward zero", () => {
	assert.equal(clampRetries(2.9), 2);
	assert.equal(clampRetries(0.9), 0);
});

test("clampRetries caps huge values at MAX_RETRIES", () => {
	assert.equal(clampRetries(1_000_000), MAX_RETRIES);
	assert.equal(clampRetries(Number.MAX_SAFE_INTEGER), MAX_RETRIES);
});

test("clampRetries floors negative values at 0", () => {
	assert.equal(clampRetries(-1), 0);
	assert.equal(clampRetries(-100), 0);
});

test("clampRetries treats non-numbers, NaN, and infinities as 0", () => {
	assert.equal(clampRetries(undefined), 0);
	assert.equal(clampRetries(null), 0);
	assert.equal(clampRetries("2"), 0);
	assert.equal(clampRetries({}), 0);
	assert.equal(clampRetries(Number.NaN), 0);
	assert.equal(clampRetries(Number.POSITIVE_INFINITY), 0);
});

test("backoffDelayMs scales the random draw by BASE_BACKOFF_MS on the first attempt", () => {
	assert.equal(backoffDelayMs(1, () => 0), 0);
	assert.equal(backoffDelayMs(1, () => 1), BASE_BACKOFF_MS);
	assert.equal(backoffDelayMs(1, () => 0.5), Math.round(0.5 * BASE_BACKOFF_MS));
});

test("backoffDelayMs doubles the cap with each attempt before hitting MAX_BACKOFF_MS", () => {
	assert.equal(backoffDelayMs(2, () => 1), BASE_BACKOFF_MS * 2);
	assert.equal(backoffDelayMs(3, () => 1), BASE_BACKOFF_MS * 4);
	assert.equal(backoffDelayMs(4, () => 1), BASE_BACKOFF_MS * 8);
});

test("backoffDelayMs clamps the cap at MAX_BACKOFF_MS for large attempts", () => {
	assert.equal(backoffDelayMs(10, () => 1), MAX_BACKOFF_MS);
	assert.equal(backoffDelayMs(1000, () => 1), MAX_BACKOFF_MS);
});

test("backoffDelayMs treats attempt <= 0 as attempt 1 instead of producing a nonsense delay", () => {
	assert.equal(backoffDelayMs(0, () => 1), BASE_BACKOFF_MS);
	assert.equal(backoffDelayMs(-5, () => 1), BASE_BACKOFF_MS);
});

test("backoffDelayMs never returns a negative delay", () => {
	assert.equal(backoffDelayMs(1, () => 0), 0);
	assert.ok(backoffDelayMs(5, () => 0) >= 0);
});

test("backoffDelayMs rounds to an integer", () => {
	const delay = backoffDelayMs(2, () => 0.3333);
	assert.equal(delay, Math.round(delay));
});

test("sleepUnlessAborted resolves true after the full duration when never aborted", async () => {
	const controller = new AbortController();
	const started = Date.now();
	const result = await sleepUnlessAborted(30, controller.signal);
	const elapsed = Date.now() - started;
	assert.equal(result, true);
	assert.ok(elapsed >= 25, `expected at least ~30ms to elapse, got ${elapsed}ms`);
});

test("sleepUnlessAborted resolves false immediately when the signal is already aborted", async () => {
	const controller = new AbortController();
	controller.abort();
	const started = Date.now();
	const result = await sleepUnlessAborted(10_000, controller.signal);
	const elapsed = Date.now() - started;
	assert.equal(result, false);
	assert.ok(elapsed < 100, `expected an already-aborted signal to resolve near-instantly, took ${elapsed}ms`);
});

test("sleepUnlessAborted resolves false quickly when aborted mid-sleep", async () => {
	const controller = new AbortController();
	const started = Date.now();
	setTimeout(() => controller.abort(), 10);
	const result = await sleepUnlessAborted(10_000, controller.signal);
	const elapsed = Date.now() - started;
	assert.equal(result, false);
	// Generous margin so this isn't flaky on a loaded machine: it should cut short well before
	// the 10s duration, even if the abort itself is a bit late.
	assert.ok(elapsed < 2000, `expected the abort to cut the sleep short, took ${elapsed}ms`);
});
