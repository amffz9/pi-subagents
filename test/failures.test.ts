import assert from "node:assert/strict";
import test from "node:test";
import { resolveProcessFailure, type FailureDetails } from "../src/failures.ts";

test("model errors retain the provider reason even when the process also exits nonzero", () => {
	assert.deepEqual(
		resolveProcessFailure({ stopReason: "error", errorMessage: "rate limited", exitCode: 1, stderr: "generic stderr" }),
		{ kind: "model", message: "rate limited", exitCode: 1, signal: undefined },
	);
});

test("nonzero exits use stderr and otherwise report exit code and signal", () => {
	assert.equal(resolveProcessFailure({ exitCode: 2, stderr: "compiler failed\n" })?.message, "compiler failed");
	assert.equal(resolveProcessFailure({ exitCode: 1, signal: "SIGTERM" })?.message, "Subagent process exited with code 1 (signal SIGTERM).");
});

test("spawn failures and successful exits are preserved correctly", () => {
	const spawnFailure: FailureDetails = { kind: "spawn", message: "ENOENT" };
	assert.equal(resolveProcessFailure({ existing: spawnFailure, exitCode: 1 }), spawnFailure);
	assert.equal(resolveProcessFailure({ exitCode: 0, stopReason: "stop" }), undefined);
});
