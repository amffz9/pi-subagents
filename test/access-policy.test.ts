import assert from "node:assert/strict";
import test from "node:test";
import { canUseAgentScope, projectScopeRequiresTrust } from "../src/access-policy.ts";

test("user agents do not require project trust", () => {
	assert.equal(projectScopeRequiresTrust("user"), false);
	assert.equal(canUseAgentScope("user", false), true);
});

test("project and combined scopes require project trust", () => {
	for (const scope of ["project", "both"] as const) {
		assert.equal(projectScopeRequiresTrust(scope), true);
		assert.equal(canUseAgentScope(scope, false), false);
		assert.equal(canUseAgentScope(scope, true), true);
	}
});
