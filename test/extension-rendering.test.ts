import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import subagentExtension from "../src/index.ts";
import { emptyUsage } from "../src/results.ts";

function registeredTool(): any {
	let tool: any;
	subagentExtension({
		registerTool(definition: any) {
			tool = definition;
		},
		registerMessageRenderer() {},
		registerCommand() {},
		on() {},
		sendMessage() {},
	} as any);
	return tool;
}

const theme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
};

test("expanded subagent tool blocks are capped and show the response tail", () => {
	const tool = registeredTool();
	const response = Array.from({ length: 40 }, (_, index) => `response-line-${index}`).join("\n");
	const message: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text: response }],
		api: "openai-completions",
		provider: "openai",
		model: "gpt-test",
		usage: emptyUsage(),
		stopReason: "stop",
		timestamp: 0,
	};
	const details = {
		mode: "single",
		agentScope: "user",
		projectAgentsDir: null,
		workflowStatus: "completed",
		results: [
			{
				agent: "worker",
				agentSource: "user",
				task: "work",
				description: "work",
				exitCode: 0,
				messages: [message],
				stderr: "",
				usage: emptyUsage(),
				turns: 1,
				model: "gpt-test",
				effort: "high",
			},
		],
	};
	const component = tool.renderResult({ content: [{ type: "text", text: response }], details }, { expanded: true }, theme);
	const rendered = component.render(100);
	assert.ok(rendered.length <= 24);
	const text = rendered.join("\n");
	assert.match(text, /response-line-39/);
	assert.doesNotMatch(text, /response-line-0(?:\D|$)/);
	assert.match(text, /gpt-test:high/);
	assert.match(text, /tok:0/);
});

test("eight wrapped parallel responses each retain their tail within 24 rows", () => {
	const tool = registeredTool();
	const results = Array.from({ length: 8 }, (_, index) => {
		const response = Array.from({ length: 20 }, (_unused, line) => `worker-${index}-${line === 19 ? "tail" : `old-${line}`}`).join("\n");
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: response }],
			api: "openai-completions",
			provider: "openai",
			model: "gpt-test",
			usage: emptyUsage(),
			stopReason: "stop",
			timestamp: 0,
		};
		return {
			agent: `worker-${index}`,
			agentSource: "user",
			task: "work",
			description: "work",
			exitCode: 0,
			messages: [message],
			stderr: "",
			usage: emptyUsage(),
			turns: 1,
		};
	});
	const details = {
		mode: "parallel",
		agentScope: "user",
		projectAgentsDir: null,
		workflowStatus: "completed",
		results,
	};
	const component = tool.renderResult({ content: [{ type: "text", text: "done" }], details }, { expanded: true }, theme);
	const rendered = component.render(30);
	const text = rendered.join("\n");
	assert.ok(rendered.length <= 24);
	for (let index = 0; index < 8; index++) assert.match(text, new RegExp(`worker-${index}-tail`));
});

test("failed expanded blocks display the concrete reason", () => {
	const tool = registeredTool();
	const details = {
		mode: "single",
		agentScope: "user",
		projectAgentsDir: null,
		workflowStatus: "failed",
		failureReason: "provider rate limited",
		results: [
			{
				agent: "worker",
				agentSource: "user",
				task: "work",
				description: "work",
				exitCode: 1,
				messages: [],
				stderr: "",
				usage: emptyUsage(),
				turns: 0,
				failure: { kind: "model", message: "provider rate limited", exitCode: 1 },
			},
		],
	};
	const component = tool.renderResult({ content: [{ type: "text", text: "failed" }], details }, { expanded: true }, theme);
	assert.match(component.render(100).join("\n"), /provider rate limited/);
});
