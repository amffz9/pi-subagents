import assert from "node:assert/strict";
import test from "node:test";
import subagentExtension from "./index.ts";

function loadExtension(): {
	tool: any;
	toolResultHandler: (event: any, ctx: any) => unknown;
} {
	let tool: any;
	let toolResultHandler = (_event: any, _ctx: any): unknown => undefined;
	const pi = {
		registerTool(definition: any) {
			tool = definition;
		},
		registerMessageRenderer() {},
		registerCommand() {},
		on(event: string, handler: any) {
			if (event === "tool_result") toolResultHandler = handler;
		},
		sendMessage() {},
	} as any;
	subagentExtension(pi);
	return { tool, toolResultHandler };
}

function context(mode: "tui" | "rpc" | "json" | "print", trusted: boolean): any {
	return {
		cwd: process.cwd(),
		mode,
		hasUI: false,
		isProjectTrusted: () => trusted,
		ui: { setWidget() {}, setStatus() {}, notify() {} },
	};
}

test("the registered tool rejects untrusted project agents before discovery", async () => {
	const { tool, toolResultHandler } = loadExtension();
	const result = await tool.execute(
		"call-1",
		{ agent: "project-worker", task: "work", agentScope: "project", background: false },
		new AbortController().signal,
		undefined,
		context("tui", false),
	);
	assert.match(result.content[0].text, /require a trusted project/);
	assert.equal(result.details.workflowStatus, "failed");
	assert.deepEqual(toolResultHandler({ toolName: "subagent", details: result.details }, context("tui", false)), {
		isError: true,
	});
});

test("the registered tool rejects background execution in print and JSON modes with a reason", async () => {
	for (const mode of ["print", "json"] as const) {
		const { tool } = loadExtension();
		const result = await tool.execute(
			"call-1",
			{ agent: "worker", task: "work" },
			new AbortController().signal,
			undefined,
			context(mode, true),
		);
		assert.equal(result.details.workflowStatus, "failed");
		assert.match(result.details.failureReason, /Retry with background:false/);
	}
});
