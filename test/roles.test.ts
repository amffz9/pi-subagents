import assert from "node:assert/strict";
import test from "node:test";
import type { AgentConfig } from "../src/agents.ts";
import { applyRoleRouting, parseRoleRoutes } from "../src/roles.ts";

function makeAgent(overrides: Partial<AgentConfig> = {}): AgentConfig {
	return {
		name: "worker",
		description: "a worker agent",
		systemPrompt: "do the task",
		source: "user",
		filePath: "/agents/worker.md",
		...overrides,
	};
}

// --- parseRoleRoutes -------------------------------------------------------

test("parseRoleRoutes returns {} for non-object input", () => {
	assert.deepEqual(parseRoleRoutes(undefined), {});
	assert.deepEqual(parseRoleRoutes(null), {});
	assert.deepEqual(parseRoleRoutes("reviewer"), {});
	assert.deepEqual(parseRoleRoutes(42), {});
	assert.deepEqual(parseRoleRoutes(["reviewer"]), {});
});

test("parseRoleRoutes drops keys that are empty or whitespace-only after trimming", () => {
	assert.deepEqual(
		parseRoleRoutes({
			"": { model: "gpt-5" },
			"   ": { model: "gpt-5" },
		}),
		{},
	);
});

test("parseRoleRoutes trims role name keys", () => {
	const routes = parseRoleRoutes({ "  reviewer  ": { model: "gpt-5" } });
	assert.deepEqual(routes, { reviewer: { model: "gpt-5" } });
});

test("parseRoleRoutes drops keys longer than 64 characters", () => {
	const longKey = "a".repeat(65);
	const okKey = "b".repeat(64);
	const routes = parseRoleRoutes({
		[longKey]: { model: "gpt-5" },
		[okKey]: { model: "gpt-5" },
	});
	assert.deepEqual(routes, { [okKey]: { model: "gpt-5" } });
});

test("parseRoleRoutes drops entries whose value is not a plain object", () => {
	assert.deepEqual(
		parseRoleRoutes({
			reviewer: "gpt-5",
			scout: null,
			auditor: ["gpt-5"],
			valid: { model: "gpt-5" },
		}),
		{ valid: { model: "gpt-5" } },
	);
});

test("parseRoleRoutes drops an empty or whitespace-only model string", () => {
	assert.deepEqual(parseRoleRoutes({ reviewer: { model: "" } }), {});
	assert.deepEqual(parseRoleRoutes({ reviewer: { model: "   " } }), {});
});

test("parseRoleRoutes trims a valid model string", () => {
	assert.deepEqual(parseRoleRoutes({ reviewer: { model: "  gpt-5  " } }), { reviewer: { model: "gpt-5" } });
});

test("parseRoleRoutes drops an invalid effort value", () => {
	assert.deepEqual(parseRoleRoutes({ reviewer: { effort: "ultra" } }), {});
	assert.deepEqual(parseRoleRoutes({ reviewer: { effort: 5 } }), {});
});

test("parseRoleRoutes accepts each of the seven valid effort values", () => {
	const efforts = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
	for (const effort of efforts) {
		assert.deepEqual(parseRoleRoutes({ reviewer: { effort } }), { reviewer: { effort } });
	}
});

test("parseRoleRoutes drops a route with neither a usable model nor a usable effort", () => {
	assert.deepEqual(parseRoleRoutes({ reviewer: {} }), {});
	assert.deepEqual(parseRoleRoutes({ reviewer: { model: "", effort: "bogus" } }), {});
	assert.deepEqual(parseRoleRoutes({ reviewer: { unrelated: true } }), {});
});

test("parseRoleRoutes keeps a route with only a valid effort even if model is bad", () => {
	assert.deepEqual(parseRoleRoutes({ reviewer: { model: "", effort: "high" } }), { reviewer: { effort: "high" } });
});

test("parseRoleRoutes parses a valid mixed map, dropping bad entries individually", () => {
	const routes = parseRoleRoutes({
		reviewer: { model: "gpt-5", effort: "high" },
		scout: { model: "haiku" },
		auditor: { effort: "low" },
		bogus: { effort: "nope" },
		"": { model: "gpt-5" },
	});
	assert.deepEqual(routes, {
		reviewer: { model: "gpt-5", effort: "high" },
		scout: { model: "haiku" },
		auditor: { effort: "low" },
	});
});

// --- applyRoleRouting -------------------------------------------------------

test("applyRoleRouting returns the same object when role is undefined", () => {
	const agent = makeAgent();
	assert.equal(applyRoleRouting(agent, undefined, { reviewer: { model: "gpt-5" } }), agent);
});

test("applyRoleRouting returns the same object when the role has no configured route", () => {
	const agent = makeAgent();
	assert.equal(applyRoleRouting(agent, "reviewer", {}), agent);
	assert.equal(applyRoleRouting(agent, "reviewer", { scout: { model: "gpt-5" } }), agent);
});

test("applyRoleRouting overrides only model, leaving effort intact", () => {
	const agent = makeAgent({ model: "sonnet", effort: "low" });
	const routed = applyRoleRouting(agent, "reviewer", { reviewer: { model: "opus" } });
	assert.deepEqual(routed, { ...agent, model: "opus", effort: "low" });
});

test("applyRoleRouting overrides only effort, leaving model intact", () => {
	const agent = makeAgent({ model: "sonnet", effort: "low" });
	const routed = applyRoleRouting(agent, "reviewer", { reviewer: { effort: "high" } });
	assert.deepEqual(routed, { ...agent, model: "sonnet", effort: "high" });
});

test("applyRoleRouting overrides both model and effort when both are set", () => {
	const agent = makeAgent({ model: "sonnet", effort: "low" });
	const routed = applyRoleRouting(agent, "reviewer", { reviewer: { model: "opus", effort: "high" } });
	assert.deepEqual(routed, { ...agent, model: "opus", effort: "high" });
});

test("applyRoleRouting never mutates its input agent", () => {
	const agent = makeAgent({ model: "sonnet", effort: "low" });
	const snapshot = { ...agent };
	applyRoleRouting(agent, "reviewer", { reviewer: { model: "opus", effort: "high" } });
	assert.deepEqual(agent, snapshot);
});

test("applyRoleRouting role lookup is exact and case-sensitive", () => {
	const agent = makeAgent({ model: "sonnet" });
	const routes = { Reviewer: { model: "opus" } };
	assert.equal(applyRoleRouting(agent, "reviewer", routes), agent);
	assert.deepEqual(applyRoleRouting(agent, "Reviewer", routes), { ...agent, model: "opus" });
});
