/**
 * The /subagents command's wiring: what it lists, and what it must never show.
 *
 * These drive the extension's real command handler with no `ctx.ui.custom`, so
 * they exercise the text fallback that RPC-mode sessions get. The overlay
 * component itself is covered by test/dashboard-overlay.test.ts.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import subagentExtension from "../src/index.ts";

interface Loaded {
	tools: Map<string, any>;
	commands: Map<string, any>;
	notices: string[];
}

function loadExtension(): Loaded {
	const tools = new Map<string, any>();
	const commands = new Map<string, any>();
	subagentExtension({
		registerTool(definition: any) {
			tools.set(definition.name, definition);
		},
		registerCommand(name: string, definition: any) {
			commands.set(name, definition);
		},
		registerMessageRenderer() {},
		on() {},
		appendEntry() {},
		sendMessage() {},
	} as any);
	return { tools, commands, notices: [] };
}

/** No `custom`, mirroring an RPC-mode session where the overlay cannot open. */
function context(loaded: Loaded): any {
	return {
		cwd: process.cwd(),
		mode: "tui",
		hasUI: false,
		isProjectTrusted: () => true,
		isIdle: () => true,
		modelRegistry: { find: () => undefined },
		sessionManager: { getSessionId: () => "parent", getEntries: () => [] },
		ui: {
			setStatus() {},
			setWidget() {},
			notify(text: string) {
				loaded.notices.push(text);
			},
			confirm: async () => true,
		},
	};
}

async function withTempAgentDir(run: () => Promise<void>): Promise<void> {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-dashboard-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = root;
	try {
		await run();
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		fs.rmSync(root, { recursive: true, force: true });
	}
}

test("/subagents reports nothing to show when no job has ever run", async () => {
	await withTempAgentDir(async () => {
		const loaded = loadExtension();
		await loaded.commands.get("subagents").handler("", context(loaded));

		assert.equal(loaded.notices.length, 1);
		assert.match(loaded.notices[0], /No active or recent subagent jobs/);
		assert.match(loaded.notices[0], /Background usage/);
	});
});

test("/subagents lists a synchronous job, not only background ones", async () => {
	await withTempAgentDir(async () => {
		const loaded = loadExtension();
		const ctx = context(loaded);
		// An unknown agent fails fast without spawning anything.
		await loaded.tools
			.get("subagent")
			.execute("call-1", { agent: "missing-agent", task: "sync work", background: false }, new AbortController().signal, undefined, ctx);

		await loaded.commands.get("subagents").handler("", ctx);
		const listing = loaded.notices.at(-1)!;
		assert.match(listing, /sa-/, "the synchronous job should appear in the listing");
		assert.doesNotMatch(listing, /No active or recent/);
	});
});

test("/subagents shows a finished job as finished rather than perpetually running", async () => {
	await withTempAgentDir(async () => {
		const loaded = loadExtension();
		const ctx = context(loaded);
		await loaded.tools
			.get("subagent")
			.execute("call-1", { agent: "missing-agent", task: "sync work", background: false }, new AbortController().signal, undefined, ctx);

		await loaded.commands.get("subagents").handler("", ctx);
		const listing = loaded.notices.at(-1)!;
		assert.doesNotMatch(listing, /running/, `a completed synchronous job must not still read as running: ${listing}`);
	});
});

test("/subagents never puts the delegated task body in the listing", async () => {
	await withTempAgentDir(async () => {
		const loaded = loadExtension();
		const ctx = context(loaded);
		const secret = "SECRET-TASK-BODY-4f19ab";
		// Long enough that the bounded description cannot carry the trailing marker.
		const task = `${"padding ".repeat(40)}${secret}`;
		await loaded.tools
			.get("subagent")
			.execute("call-1", { agent: "missing-agent", task, background: false }, new AbortController().signal, undefined, ctx);

		await loaded.commands.get("subagents").handler("", ctx);
		assert.ok(!loaded.notices.at(-1)!.includes(secret), "the full task body must never reach the dashboard");
	});
});
