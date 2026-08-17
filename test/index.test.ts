import assert from "node:assert/strict";
import test from "node:test";
import { truncateModelOutput } from "../src/output.ts";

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
