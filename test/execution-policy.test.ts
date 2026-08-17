import assert from "node:assert/strict";
import test from "node:test";
import { resolveBackgroundPolicy } from "../src/execution-policy.ts";

for (const mode of ["tui", "rpc"] as const) {
	test(`${mode} keeps background execution asynchronous by default`, () => {
		assert.deepEqual(resolveBackgroundPolicy(mode, undefined), { allowed: true, background: true });
		assert.deepEqual(resolveBackgroundPolicy(mode, true), { allowed: true, background: true });
		assert.deepEqual(resolveBackgroundPolicy(mode, false), { allowed: true, background: false });
	});
}

for (const mode of ["print", "json"] as const) {
	test(`${mode} rejects implicit and explicit background execution`, () => {
		for (const requested of [undefined, true]) {
			const policy = resolveBackgroundPolicy(mode, requested);
			assert.equal(policy.allowed, false);
			assert.equal(policy.background, true);
			assert.match(policy.reason!, /Retry with background:false/);
		}
		assert.deepEqual(resolveBackgroundPolicy(mode, false), { allowed: true, background: false });
	});
}
