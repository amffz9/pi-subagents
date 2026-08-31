/**
 * End-to-end coverage of workflow spend budgets.
 *
 * A budget is only meaningful if it can stop a child that is already running,
 * so these tests drive the real spawn path via `piCommand` and a fake `pi`
 * that streams costed turns and then refuses to exit. If enforcement were
 * broken the fake child would sit there until its wall-clock deadline, so
 * these tests would stall rather than quietly pass — which is why several of
 * them assert on elapsed time as well as on the outcome.
 *
 * The fake script is a POSIX shebang executable spawned with shell:false, so
 * this whole file is skipped on Windows.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import subagentExtension from "../src/index.ts";
import { discoverAgents } from "../src/agents.ts";
import { loadSettings } from "../src/settings.ts";
import { runSingleAgent } from "../src/transports/oneshot.ts";

const FAKE_PI_PATH = fileURLToPath(new URL("./helpers/fake-pi.mjs", import.meta.url));
const IS_WINDOWS = process.platform === "win32";

/** Well under the fake child's 60s idle loop, so a stalled test fails instead of hanging. */
const ENFORCEMENT_BUDGET_MS = 15_000;

function loadExtension(): Map<string, any> {
	const tools = new Map<string, any>();
	subagentExtension({
		registerTool(definition: any) {
			tools.set(definition.name, definition);
		},
		registerMessageRenderer() {},
		registerCommand() {},
		on() {},
		appendEntry() {},
		sendMessage() {},
	} as any);
	return tools;
}

function context(): any {
	return {
		cwd: process.cwd(),
		mode: "tui",
		hasUI: false,
		isProjectTrusted: () => true,
		modelRegistry: { find: () => undefined },
		ui: { setWidget() {}, setStatus() {}, notify() {}, confirm: async () => true },
	};
}

/**
 * Isolated agent dir with two user agents and a settings file pointing at the
 * fake pi binary. `env` entries are exported for the spawned child (which
 * inherits the parent environment) and restored afterwards.
 */
async function withSandbox(
	settings: Record<string, unknown>,
	env: Record<string, string>,
	run: (root: string) => Promise<void>,
): Promise<void> {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-budget-"));
	const agentsDir = path.join(root, "agents");
	fs.mkdirSync(agentsDir, { recursive: true });
	for (const name of ["spender", "spender-two"]) {
		fs.writeFileSync(path.join(agentsDir, `${name}.md`), `---\nname: ${name}\ndescription: test agent\n---\nPrompt`);
	}
	fs.writeFileSync(
		path.join(root, "pi-subagents.json"),
		JSON.stringify({ piCommand: FAKE_PI_PATH, workerDeadlineMs: 60_000, ...settings }),
	);

	const previous = new Map<string, string | undefined>();
	const setEnv = (key: string, value: string | undefined) => {
		if (!previous.has(key)) previous.set(key, process.env[key]);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	};
	setEnv("PI_CODING_AGENT_DIR", root);
	setEnv("FAKE_PI_LOG", undefined);
	setEnv("FAKE_PI_HANG", undefined);
	for (const [key, value] of Object.entries(env)) setEnv(key, value);

	try {
		await run(root);
	} finally {
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		fs.rmSync(root, { recursive: true, force: true });
	}
}

/** Each turn costs $0.03, so a $0.05 budget is breached on the second turn. */
const SPENDING_CHILD = { FAKE_PI_MESSAGES: "8", FAKE_PI_SPEND_USD: "0.03" };
/** Free turns, but many of them, for exercising the turn budget. */
const CHATTY_CHILD = { FAKE_PI_MESSAGES: "8", FAKE_PI_SPEND_USD: "0" };

function callSubagent(tools: Map<string, any>, params: Record<string, unknown>): Promise<any> {
	return tools
		.get("subagent")
		.execute("call-1", { background: false, ...params }, new AbortController().signal, undefined, context());
}

test("a workflow that spends past its cost budget is stopped, naming the limit and what it observed", { skip: IS_WINDOWS }, async () => {
	await withSandbox({}, SPENDING_CHILD, async () => {
		const tools = loadExtension();
		const startedAt = Date.now();
		await assert.rejects(
			callSubagent(tools, { agent: "spender", task: "spend freely", budget: { maxCostUsd: 0.05 } }),
			/exceeded its 0\.05 USD cost budget \(observed 0\.0[6-9]/,
		);
		// The fake child never exits on its own; a prompt rejection proves the
		// parent terminated it rather than waiting out the deadline.
		assert.ok(Date.now() - startedAt < ENFORCEMENT_BUDGET_MS, "the breach must terminate the child promptly");
	});
});

test("a turn budget stops a workflow that would otherwise keep taking turns", { skip: IS_WINDOWS }, async () => {
	await withSandbox({}, CHATTY_CHILD, async () => {
		const tools = loadExtension();
		await assert.rejects(
			callSubagent(tools, { agent: "spender", task: "keep going", budget: { maxTurns: 3 } }),
			/exceeded its 3 turn budget \(observed 3 turns\)/,
		);
	});
});

test("a breached budget stops the workflow's other parallel workers too", { skip: IS_WINDOWS }, async () => {
	await withSandbox({}, SPENDING_CHILD, async () => {
		const tools = loadExtension();
		const startedAt = Date.now();
		await assert.rejects(
			callSubagent(tools, {
				tasks: [
					{ agent: "spender", task: "first" },
					{ agent: "spender-two", task: "second" },
				],
				budget: { maxCostUsd: 0.05 },
			}),
			/exceeded its 0\.05 USD cost budget/,
		);
		// Both children hang forever unless stopped. If the breach only killed the
		// worker that tripped it, the workflow would still be awaiting its sibling.
		assert.ok(Date.now() - startedAt < ENFORCEMENT_BUDGET_MS, "a breach must stop every worker, not just the one that tripped it");
	});
});

test("the user's configured default budget applies when the call names none", { skip: IS_WINDOWS }, async () => {
	await withSandbox({ defaultBudget: { maxCostUsd: 0.05 } }, SPENDING_CHILD, async () => {
		const tools = loadExtension();
		await assert.rejects(
			callSubagent(tools, { agent: "spender", task: "spend freely" }),
			/exceeded its 0\.05 USD cost budget/,
		);
	});
});

test("an explicit budget overrides the user's configured default", { skip: IS_WINDOWS }, async () => {
	// The default alone would trip at one turn; the call asks for more headroom.
	await withSandbox({ defaultBudget: { maxTurns: 1 } }, CHATTY_CHILD, async () => {
		const tools = loadExtension();
		await assert.rejects(
			callSubagent(tools, { agent: "spender", task: "keep going", budget: { maxTurns: 5 } }),
			/exceeded its 5 turn budget/,
		);
	});
});

test("a workflow with no budget configured is never capped", { skip: IS_WINDOWS }, async () => {
	await withSandbox({}, { FAKE_PI_MESSAGES: "1", FAKE_PI_SPEND_USD: "5" }, async () => {
		const tools = loadExtension();
		const result = await callSubagent(tools, { agent: "spender", task: "spend without a cap" });

		assert.equal(result.details.workflowStatus, "completed");
		assert.equal(result.details.results[0].failure, undefined);
	});
});

test("a malformed budget is dropped rather than rejecting the call or capping it at zero", { skip: IS_WINDOWS }, async () => {
	await withSandbox({}, { FAKE_PI_MESSAGES: "1", FAKE_PI_SPEND_USD: "5" }, async () => {
		const tools = loadExtension();
		const result = await callSubagent(tools, {
			agent: "spender",
			task: "spend",
			budget: { maxCostUsd: -1, maxTurns: 0, maxTokens: "lots" },
		});

		assert.equal(result.details.workflowStatus, "completed");
	});
});

test("the worker that trips a budget records why it died, not merely that it was stopped", { skip: IS_WINDOWS }, async () => {
	await withSandbox({}, CHATTY_CHILD, async (root) => {
		const discovery = await discoverAgents(process.cwd(), "user");
		const settings = loadSettings();
		let turnsSeen = 0;
		const result = await runSingleAgent(
			process.cwd(),
			discovery.agents,
			discovery.diagnostics,
			"spender",
			"keep going",
			"keep going",
			undefined,
			undefined,
			new AbortController().signal,
			() => {},
			() => {},
			() => {},
			undefined,
			(results) => ({
				jobId: "job-1",
				mode: "single",
				agentScope: "user",
				projectAgentsDir: null,
				workflowStatus: "running",
				results,
			}),
			undefined,
			{
				settings,
				// Stand in for a workflow budget that trips on the third turn.
				onUsage: (_usage, turns) => {
					turnsSeen = turns;
					return turns >= 3 ? "Subagent workflow exceeded its 3 turn budget (observed 3 turns)." : undefined;
				},
			},
		);

		assert.ok(turnsSeen >= 3, `expected the child to stream at least three turns, saw ${turnsSeen}`);
		assert.equal(result.failure?.kind, "budget", `expected a budget failure, got ${JSON.stringify(result.failure)}`);
		assert.match(result.failure!.message, /3 turn budget/);
		assert.ok(root.length > 0);
	});
});
