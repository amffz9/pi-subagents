/**
 * The tool-layer gate on applying a worker's isolated changes.
 *
 * `test/workflow-worktrees.test.ts` proves the orchestrator never applies
 * without a confirmation hook. This file proves the piece above it: the
 * extension only supplies that hook when the session can actually prompt, so
 * a non-interactive session can never rewrite the user's working tree.
 *
 * Uses a real throwaway git repo and the real spawn path; skipped when git is
 * unavailable rather than failed.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import subagentExtension from "../src/index.ts";

const FAKE_PI_PATH = fileURLToPath(new URL("./helpers/fake-pi.mjs", import.meta.url));
const WORKER_FILE = "worker-wrote-this.txt";

const GIT_AVAILABLE = spawnSync("git", ["--version"], { shell: false }).status === 0;
const SKIP_REASON = process.platform === "win32" ? "POSIX-only fake pi" : GIT_AVAILABLE ? false : "git is unavailable";

function git(args: string[], cwd: string): string {
	const result = spawnSync("git", args, {
		cwd,
		shell: false,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "Test",
			GIT_AUTHOR_EMAIL: "test@example.invalid",
			GIT_COMMITTER_NAME: "Test",
			GIT_COMMITTER_EMAIL: "test@example.invalid",
		},
	});
	return result.stdout ?? "";
}

function loadExtension(): Map<string, any> {
	const tools = new Map<string, any>();
	subagentExtension({
		registerTool(definition: any) {
			tools.set(definition.name, definition);
		},
		registerCommand() {},
		registerMessageRenderer() {},
		on() {},
		appendEntry() {},
		sendMessage() {},
	} as any);
	return tools;
}

interface Harness {
	repo: string;
	tools: Map<string, any>;
	confirmCalls: number;
	context(hasUI: boolean, approve: boolean): any;
}

async function withHarness(run: (harness: Harness) => Promise<void>): Promise<void> {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-gate-"));
	const repo = path.join(root, "repo");
	const agentDir = path.join(root, "agent");
	fs.mkdirSync(path.join(agentDir, "agents"), { recursive: true });
	fs.mkdirSync(repo, { recursive: true });
	git(["init", "-b", "main"], repo);
	fs.writeFileSync(path.join(repo, "seed.txt"), "seed\n");
	git(["add", "-A"], repo);
	git(["commit", "-m", "init"], repo);

	fs.writeFileSync(
		path.join(agentDir, "agents", "writer.md"),
		"---\nname: writer\ndescription: writes a file\n---\nPrompt",
	);
	fs.writeFileSync(path.join(agentDir, "pi-subagents.json"), JSON.stringify({ piCommand: FAKE_PI_PATH }));

	const previous = new Map<string, string | undefined>();
	const setEnv = (key: string, value: string | undefined) => {
		if (!previous.has(key)) previous.set(key, process.env[key]);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	};
	setEnv("PI_CODING_AGENT_DIR", agentDir);
	setEnv("FAKE_PI_WRITE_FILE", WORKER_FILE);
	setEnv("FAKE_PI_WRITE_CONTENT", "written by the worker\n");
	setEnv("FAKE_PI_LOG", undefined);
	setEnv("FAKE_PI_HANG", undefined);

	const harness: Harness = {
		repo,
		tools: loadExtension(),
		confirmCalls: 0,
		context(hasUI: boolean, approve: boolean) {
			return {
				cwd: repo,
				mode: "tui",
				hasUI,
				isProjectTrusted: () => true,
				isIdle: () => true,
				modelRegistry: { find: () => undefined },
				sessionManager: { getSessionId: () => "parent", getEntries: () => [] },
				ui: {
					setStatus() {},
					setWidget() {},
					notify() {},
					confirm: async () => {
						harness.confirmCalls++;
						return approve;
					},
				},
			};
		},
	};

	try {
		await run(harness);
	} finally {
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		fs.rmSync(root, { recursive: true, force: true });
	}
}

function callWriter(harness: Harness, ctx: any): Promise<any> {
	return harness.tools
		.get("subagent")
		.execute(
			"call-1",
			{ agent: "writer", task: "write the file", background: false, writeMode: "worktree" },
			new AbortController().signal,
			undefined,
			ctx,
		);
}

test("a session that cannot prompt never applies a worker's changes to the working tree", { skip: SKIP_REASON }, async () => {
	await withHarness(async (harness) => {
		await callWriter(harness, harness.context(false, true));

		assert.equal(harness.confirmCalls, 0, "a session with no UI must not be asked to confirm");
		assert.equal(
			fs.existsSync(path.join(harness.repo, WORKER_FILE)),
			false,
			"the working tree must be untouched when nothing could confirm the apply",
		);
		assert.equal(git(["status", "--porcelain"], harness.repo).trim(), "", "the working tree must stay clean");
	});
});

test("an interactive session is asked, and a decline leaves the working tree untouched", { skip: SKIP_REASON }, async () => {
	await withHarness(async (harness) => {
		const result = await callWriter(harness, harness.context(true, false));

		assert.equal(harness.confirmCalls, 1, "an interactive session must be asked exactly once");
		assert.equal(fs.existsSync(path.join(harness.repo, WORKER_FILE)), false);
		// Declining must preserve the work rather than discard it.
		assert.match(result.details.results[0].worktreeOutcome ?? "", /preserved/i);
	});
});

test("an interactive session that approves gets the worker's changes in its working tree", { skip: SKIP_REASON }, async () => {
	await withHarness(async (harness) => {
		await callWriter(harness, harness.context(true, true));

		assert.equal(harness.confirmCalls, 1);
		assert.equal(
			fs.readFileSync(path.join(harness.repo, WORKER_FILE), "utf8"),
			"written by the worker\n",
			"an approved apply must land the worker's file",
		);
	});
});
