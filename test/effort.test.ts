import assert from "node:assert/strict";
import test from "node:test";
import { selectDisplayEffort } from "../src/effort.ts";

test("effort display prefers model mapping, then effective level, then configuration", () => {
	assert.equal(selectDisplayEffort({ modelEffort: "provider-high", effectiveEffort: "medium", configuredEffort: "low" }), "provider-high");
	assert.equal(selectDisplayEffort({ effectiveEffort: "medium", configuredEffort: "low" }), "medium");
	assert.equal(selectDisplayEffort({ configuredEffort: "low" }), "low");
	assert.equal(selectDisplayEffort({}), "default");
});
