import assert from "node:assert/strict";
import test from "node:test";
import { appendBoundedTail, truncateModelOutput } from "../src/output.ts";

test("model output is capped by line count", () => {
	const output = Array.from({ length: 2500 }, (_, index) => `line ${index + 1}`).join("\n");
	const truncated = truncateModelOutput(output, 50 * 1024, "is available in details");

	assert.ok(truncated.split("\n").length <= 2000);
	assert.ok(Buffer.byteLength(truncated, "utf8") <= 50 * 1024);
	assert.match(truncated, /Output truncated from 2500 lines/);
});

test("model output is capped by UTF-8 byte count", () => {
	const truncated = truncateModelOutput("🧭".repeat(20_000), 1024, "is available in details");

	assert.ok(Buffer.byteLength(truncated, "utf8") <= 1024);
	assert.match(truncated, /Output truncated/);
	assert.doesNotMatch(truncated, /�/);
});

test("appendBoundedTail returns the concatenation untouched when under budget", () => {
	assert.equal(appendBoundedTail("existing ", "chunk", 1024), "existing chunk");
	assert.equal(appendBoundedTail("", "only chunk", 1024), "only chunk");
});

test("appendBoundedTail keeps the newest bytes and drops the oldest when over budget", () => {
	const existing = "a".repeat(50);
	const chunk = "b".repeat(50);
	const result = appendBoundedTail(existing, chunk, 60);
	assert.equal(result.length, 60);
	assert.equal(result, "a".repeat(10) + "b".repeat(50));
});

test("appendBoundedTail never exceeds maxBytes", () => {
	const result = appendBoundedTail("x".repeat(500), "y".repeat(500), 123);
	assert.ok(Buffer.byteLength(result, "utf8") <= 123);
});

test("appendBoundedTail stays bounded across many repeated appends", () => {
	const maxBytes = 200;
	let tail = "";
	for (let i = 0; i < 500; i++) {
		tail = appendBoundedTail(tail, `chunk-${i} `, maxBytes);
		assert.ok(Buffer.byteLength(tail, "utf8") <= maxBytes);
	}
	assert.match(tail, /chunk-499/);
});

test("appendBoundedTail never splits a multi-byte character", () => {
	const existing = "🧭".repeat(100);
	const chunk = "🧭".repeat(100);
	const result = appendBoundedTail(existing, chunk, 101);
	assert.ok(Buffer.byteLength(result, "utf8") <= 101);
	assert.doesNotMatch(result, /�/);
});

test("appendBoundedTail returns an empty string when maxBytes is not positive", () => {
	assert.equal(appendBoundedTail("existing", "chunk", 0), "");
	assert.equal(appendBoundedTail("existing", "chunk", -5), "");
});
