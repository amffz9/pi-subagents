import assert from "node:assert/strict";
import test from "node:test";
import subagentExtension from "../src/index.ts";

function loadTools(): Map<string, any> {
	const tools = new Map<string, any>();
	subagentExtension({
		registerTool(definition: any) {
			tools.set(definition.name, definition);
		},
		registerMessageRenderer() {},
		registerCommand() {},
		on() {},
		sendMessage() {},
	} as any);
	return tools;
}

const context = {
	cwd: process.cwd(),
	mode: "tui",
	hasUI: false,
	isProjectTrusted: () => true,
	modelRegistry: { find: () => undefined },
	ui: { setWidget() {}, setStatus() {}, notify() {} },
};

test("individual parallel worker responses can be retrieved by job and worker", async () => {
	const tools = loadTools();
	const subagent = tools.get("subagent");
	const retrieval = tools.get("subagent_result");
	const result = await subagent.execute(
		"call-1",
		{
			tasks: [
				{ agent: "missing-one", task: "first" },
				{ agent: "missing-two", task: "second" },
			],
			background: false,
		},
		new AbortController().signal,
		undefined,
		context,
	);
	const jobId = result.details.jobId as string;
	assert.ok(jobId);
	assert.match(result.content[0].text, new RegExp(`subagent_result.*${jobId}`));

	const listing = await retrieval.execute("call-2", { jobId });
	assert.match(listing.content[0].text, /1\. missing-one — failed \(response ready\)/);
	assert.match(listing.content[0].text, /2\. missing-two — failed \(response ready\)/);

	const worker = await retrieval.execute("call-3", { jobId, worker: 2, offset: 0, limit: 1024 });
	assert.match(worker.content[0].text, /Unknown agent: "missing-two"/);
	assert.equal(worker.details.worker, 2);
	assert.equal(worker.details.hasMore, false);
});

test("maximum retrieval pages include framing within byte and line caps", async () => {
	const tools = loadTools();
	const subagent = tools.get("subagent");
	const retrieval = tools.get("subagent_result");
	const hugeName = Array.from({ length: 5000 }, (_, index) => `missing-${index}`).join("\n");
	const result = await subagent.execute(
		"call-1",
		{ tasks: [{ agent: hugeName, task: "work" }], background: false },
		new AbortController().signal,
		undefined,
		context,
	);
	const page = await retrieval.execute("call-2", {
		jobId: result.details.jobId,
		worker: 1,
		offset: 0,
		limit: 50 * 1024,
	});
	const content = page.content[0].text as string;
	assert.ok(Buffer.byteLength(content, "utf8") <= 50 * 1024);
	assert.ok(content.split("\n").length <= 2000);
	assert.equal(page.details.hasMore, true);
	assert.ok(page.details.byteEnd > 0);
});
