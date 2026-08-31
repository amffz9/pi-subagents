/**
 * End-to-end coverage of `writeMode: "worktree"` isolation wired into the
 * workflow orchestrator (src/workflow-manager.ts).
 *
 * Like test/extension-spawn.test.ts, this drives the real spawn path —
 * piCommand points at test/helpers/fake-pi.mjs, a directly executable fake
 * `pi` binary — rather than stubbing runSingleAgent out. Unlike that file,
 * these tests call runWorkflow() directly instead of going through the
 * registered tool: runWorkflow already takes agents/diagnostics as plain
 * values and a WorkflowRuntime with the confirmWorktreeApply hook this
 * feature adds, so no on-disk agent discovery or extension registration is
 * needed to exercise it.
 *
 * Every scenario builds a real throwaway git repo under os.tmpdir() and is
 * skipped (not failed) when git is unavailable, matching
 * test/workspace-worktree.test.ts and test/workspace-integration.test.ts.
 * The fake binary is a POSIX shebang script spawned with shell:false, so
 * this whole file is skipped on Windows, matching test/extension-spawn.test.ts.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { AgentConfig } from "../src/agents.ts";
import type { SubagentSettings } from "../src/settings.ts";
import type { SubagentInput } from "../src/tool-params.ts";
import { worktreePathFor } from "../src/workspace/worktree.ts";
import { runWorkflow } from "../src/workflow-manager.ts";
import type { SingleResult, WorkflowRuntime, WorktreeApplyRequest } from "../src/workflow-types.ts";

const FAKE_PI_PATH = fileURLToPath(new URL("./helpers/fake-pi.mjs", import.meta.url));
const IS_WINDOWS = process.platform === "win32";

function gitAvailable(): boolean {
	return spawnSync("git", ["--version"], { shell: false }).status === 0;
}

const SKIP_REASON = IS_WINDOWS ? "requires POSIX shebang spawning" : gitAvailable() ? undefined : "git is not available";

const GIT_ENV = {
	...process.env,
	GIT_AUTHOR_NAME: "Test",
	GIT_AUTHOR_EMAIL: "test@example.com",
	GIT_COMMITTER_NAME: "Test",
	GIT_COMMITTER_EMAIL: "test@example.com",
};

function git(args: string[], cwd: string): string {
	const result = spawnSync("git", args, { cwd, shell: false, encoding: "utf8", env: GIT_ENV, timeout: 15_000 });
	if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${result.stderr}`);
	return result.stdout;
}

function initRepo(dir: string): void {
	mkdirSync(dir, { recursive: true });
	git(["init", "-b", "main"], dir);
	git(["config", "user.email", "test@example.com"], dir);
	git(["config", "user.name", "Test"], dir);
}

function commitAll(dir: string, message: string): void {
	git(["add", "-A"], dir);
	git(["commit", "-m", message], dir);
}

async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
	const dir = mkdtempSync(join(tmpdir(), "pi-subagent-workflow-worktree-test-"));
	try {
		return await run(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** Sets env vars for the duration of `run`, restoring (or deleting) the previous values in `finally`. */
async function withEnv(overrides: Record<string, string | undefined>, run: () => Promise<void>): Promise<void> {
	const previous: Record<string, string | undefined> = {};
	for (const key of Object.keys(overrides)) previous[key] = process.env[key];
	for (const [key, value] of Object.entries(overrides)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		await run();
	} finally {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

interface FakePiRecord {
	argv: string[];
	stdin: string;
	cwd: string;
}

function readFakePiLog(logPath: string): FakePiRecord[] {
	if (!existsSync(logPath)) return [];
	return readFileSync(logPath, "utf8")
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean)
		.map((line) => JSON.parse(line) as FakePiRecord);
}

function echoAgent(name = "echo-agent"): AgentConfig {
	return { name, description: "test agent", systemPrompt: "", source: "user", filePath: "/dev/null" };
}

function makeSettings(overrides: Partial<SubagentSettings> = {}): SubagentSettings {
	return {
		confirmProjectAgents: "always",
		workerDeadlineMs: 15 * 60 * 1000,
		maxStderrBytes: 8 * 1024,
		maxMessageBytes: 2 * 1024 * 1024,
		maxChainPreviousBytes: 256 * 1024,
		piCommand: FAKE_PI_PATH,
		defaultBudget: {},
		roles: {},
		...overrides,
	};
}

let jobSequence = 0;
function nextJobId(): string {
	jobSequence += 1;
	return `wf-worktree-test-${jobSequence}`;
}

/** Runs runWorkflow directly for "single" mode, matching what index.ts's subagent tool does internally. */
async function runSingle(params: SubagentInput, defaultCwd: string, runtime: WorkflowRuntime, jobId = nextJobId()) {
	return runWorkflow(
		params,
		"single",
		jobId,
		defaultCwd,
		[echoAgent()],
		[],
		"user",
		null,
		new AbortController().signal,
		undefined,
		() => {},
		() => {},
		() => {},
		undefined,
		runtime,
	);
}

/** Runs runWorkflow directly for "parallel" mode. */
async function runParallel(params: SubagentInput, defaultCwd: string, runtime: WorkflowRuntime, jobId = nextJobId()) {
	return runWorkflow(
		params,
		"parallel",
		jobId,
		defaultCwd,
		[echoAgent()],
		[],
		"user",
		null,
		new AbortController().signal,
		undefined,
		() => {},
		() => {},
		() => {},
		undefined,
		runtime,
	);
}

function firstResult(result: Awaited<ReturnType<typeof runSingle>>): SingleResult {
	return result.details.results[0];
}

test("a dirty baseline fails the worker with writeMode worktree without spawning a child", { skip: SKIP_REASON }, async () => {
	await withTempDir(async (root) => {
		const repo = join(root, "repo");
		initRepo(repo);
		writeFileSync(join(repo, "a.txt"), "one\n");
		commitAll(repo, "init");
		writeFileSync(join(repo, "a.txt"), "two\n"); // uncommitted tracked change: dirty baseline

		const logPath = join(root, "fake-pi.log");
		await withEnv({ FAKE_PI_LOG: logPath }, async () => {
			const result = await runSingle({ agent: "echo-agent", task: "do work", writeMode: "worktree" }, repo, {
				settings: makeSettings(),
			});
			assert.equal(result.details.workflowStatus, "failed");
			const single = firstResult(result);
			assert.equal(single.failure?.kind, "spawn");
			assert.match(single.failure?.message ?? "", /uncommitted/i);
			assert.equal(readFakePiLog(logPath).length, 0, "no child process should have been spawned");
		});
	});
});

test("a worktree worker's edits do not appear in the main tree until applied", { skip: SKIP_REASON }, async () => {
	await withTempDir(async (root) => {
		const repo = join(root, "repo");
		initRepo(repo);
		writeFileSync(join(repo, "a.txt"), "one\n");
		commitAll(repo, "init");

		const jobId = nextJobId();
		await withEnv({ FAKE_PI_WRITE_FILE: "new-file.txt", FAKE_PI_WRITE_CONTENT: "from the worker\n" }, async () => {
			const result = await runSingle(
				{ agent: "echo-agent", task: "write a file", writeMode: "worktree" },
				repo,
				{ settings: makeSettings() }, // no confirmWorktreeApply hook
				jobId,
			);
			assert.equal(result.details.workflowStatus, "completed");
			const single = firstResult(result);
			assert.equal(existsSync(join(repo, "new-file.txt")), false, "main tree must not see the worker's edit yet");

			const worktreePath = worktreePathFor(repo, jobId, 0);
			assert.equal(existsSync(worktreePath), true, "the worktree must be preserved so the edit is not lost");
			assert.equal(readFileSync(join(worktreePath, "new-file.txt"), "utf8"), "from the worker\n");
			assert.match(single.worktreeOutcome ?? "", /preserved/i);
		});
	});
});

test("omitting confirmWorktreeApply never applies a worktree worker's changes", { skip: SKIP_REASON }, async () => {
	await withTempDir(async (root) => {
		const repo = join(root, "repo");
		initRepo(repo);
		writeFileSync(join(repo, "a.txt"), "one\n");
		commitAll(repo, "init");

		await withEnv({ FAKE_PI_WRITE_FILE: "new-file.txt" }, async () => {
			const result = await runSingle({ agent: "echo-agent", task: "write a file", writeMode: "worktree" }, repo, {
				settings: makeSettings(),
				// confirmWorktreeApply intentionally absent.
			});
			const single = firstResult(result);
			assert.match(single.worktreeOutcome ?? "", /no confirmation hook/i);
			assert.equal(git(["status", "--porcelain"], repo).trim(), "", "main tree must stay untouched with no hook configured");
		});
	});
});

test("an accepted apply lands the worker's edits in the main tree and removes the worktree", { skip: SKIP_REASON }, async () => {
	await withTempDir(async (root) => {
		const repo = join(root, "repo");
		initRepo(repo);
		writeFileSync(join(repo, "a.txt"), "one\n");
		commitAll(repo, "init");

		const jobId = nextJobId();
		const requests: WorktreeApplyRequest[] = [];
		await withEnv({ FAKE_PI_WRITE_FILE: "new-file.txt", FAKE_PI_WRITE_CONTENT: "accepted content\n" }, async () => {
			const result = await runSingle(
				{ agent: "echo-agent", task: "write a file", writeMode: "worktree" },
				repo,
				{
					settings: makeSettings(),
					confirmWorktreeApply: async (request) => {
						requests.push(request);
						return true;
					},
				},
				jobId,
			);
			const single = firstResult(result);
			assert.equal(requests.length, 1);
			assert.deepEqual(requests[0].changedFiles, ["new-file.txt"]);
			assert.equal(requests[0].jobId, jobId);
			assert.equal(requests[0].workerIndex, 0);

			assert.equal(readFileSync(join(repo, "new-file.txt"), "utf8"), "accepted content\n", "the accepted edit must land in the main tree");
			assert.equal(existsSync(worktreePathFor(repo, jobId, 0)), false, "the worktree must be removed after a successful apply");
			assert.match(single.worktreeOutcome ?? "", /applied/i);
		});
	});
});

test("a declined apply preserves the worktree and leaves the main tree untouched", { skip: SKIP_REASON }, async () => {
	await withTempDir(async (root) => {
		const repo = join(root, "repo");
		initRepo(repo);
		writeFileSync(join(repo, "a.txt"), "one\n");
		commitAll(repo, "init");

		const jobId = nextJobId();
		await withEnv({ FAKE_PI_WRITE_FILE: "new-file.txt" }, async () => {
			const result = await runSingle(
				{ agent: "echo-agent", task: "write a file", writeMode: "worktree" },
				repo,
				{ settings: makeSettings(), confirmWorktreeApply: async () => false },
				jobId,
			);
			const single = firstResult(result);
			assert.equal(existsSync(join(repo, "new-file.txt")), false, "a declined apply must not touch the main tree");
			assert.equal(existsSync(worktreePathFor(repo, jobId, 0)), true, "a declined apply must preserve the worktree");
			assert.match(single.worktreeOutcome ?? "", /declined/i);
		});
	});
});

test("two disjoint parallel writers with writeMode worktree both land in the main tree", { skip: SKIP_REASON }, async () => {
	await withTempDir(async (root) => {
		const repo = join(root, "repo");
		initRepo(repo);
		writeFileSync(join(repo, "a.txt"), "one\n");
		commitAll(repo, "init");

		await withEnv({ FAKE_PI_WRITE_FROM_TASK: "1" }, async () => {
			const result = await runParallel(
				{
					tasks: [
						{ agent: "echo-agent", task: "FAKE_PI_WRITE:worker-a.txt:from worker A", writeMode: "worktree" },
						{ agent: "echo-agent", task: "FAKE_PI_WRITE:worker-b.txt:from worker B", writeMode: "worktree" },
					],
				},
				repo,
				{ settings: makeSettings(), confirmWorktreeApply: async () => true },
			);

			assert.equal(result.details.workflowStatus, "completed");
			for (const single of result.details.results) assert.match(single.worktreeOutcome ?? "", /applied/i);

			assert.equal(readFileSync(join(repo, "worker-a.txt"), "utf8"), "from worker A\n");
			assert.equal(readFileSync(join(repo, "worker-b.txt"), "utf8"), "from worker B\n");
			assert.equal(git(["status", "--porcelain"], repo).trim(), "", "the main tree must end up clean after both applies");
		});
	});
});

test("ownership-glob violations are reported but do not block the worker or its apply", { skip: SKIP_REASON }, async () => {
	await withTempDir(async (root) => {
		const repo = join(root, "repo");
		initRepo(repo);
		writeFileSync(join(repo, "a.txt"), "one\n");
		commitAll(repo, "init");

		const requests: WorktreeApplyRequest[] = [];
		await withEnv({ FAKE_PI_WRITE_FILE: "outside-owned-paths.txt" }, async () => {
			const result = await runSingle(
				{
					agent: "echo-agent",
					task: "write a file",
					writeMode: "worktree",
					paths: ["src/**"],
				},
				repo,
				{
					settings: makeSettings(),
					confirmWorktreeApply: async (request) => {
						requests.push(request);
						return true;
					},
				},
			);
			const single = firstResult(result);
			assert.deepEqual(requests[0].ownershipViolations, ["outside-owned-paths.txt"]);
			assert.match(single.worktreeOutcome ?? "", /ownership violation/i);
			// A violation is reported, not enforced: the change still applies.
			assert.equal(readFileSync(join(repo, "outside-owned-paths.txt"), "utf8"), "worker output\n");
		});
	});
});

test(
	"a worker that times out after writing a file preserves its worktree instead of losing the work",
	{ skip: SKIP_REASON },
	async () => {
		await withTempDir(async (root) => {
			const repo = join(root, "repo");
			initRepo(repo);
			writeFileSync(join(repo, "a.txt"), "one\n");
			commitAll(repo, "init");

			const jobId = nextJobId();
			await withEnv({ FAKE_PI_HANG: "1", FAKE_PI_WRITE_FILE: "partial-work.txt" }, async () => {
				const result = await runSingle(
					{ agent: "echo-agent", task: "hang forever", writeMode: "worktree" },
					repo,
					{ settings: makeSettings({ workerDeadlineMs: 500 }) },
					jobId,
				);
				assert.equal(result.details.workflowStatus, "failed");
				const single = firstResult(result);
				assert.equal(single.failure?.kind, "timeout");

				const worktreePath = worktreePathFor(repo, jobId, 0);
				assert.equal(existsSync(worktreePath), true, "a failed worker's uncommitted edits must be preserved, not deleted");
				assert.equal(readFileSync(join(worktreePath, "partial-work.txt"), "utf8"), "worker output\n");
				assert.match(single.worktreeOutcome ?? "", /preserved/i);
			});
		});
	},
);

test("a worktree worker that makes no changes is cleaned up automatically", { skip: SKIP_REASON }, async () => {
	await withTempDir(async (root) => {
		const repo = join(root, "repo");
		initRepo(repo);
		writeFileSync(join(repo, "a.txt"), "one\n");
		commitAll(repo, "init");

		const jobId = nextJobId();
		const result = await runSingle(
			{ agent: "echo-agent", task: "look around but change nothing", writeMode: "worktree" },
			repo,
			{ settings: makeSettings() },
			jobId,
		);
		assert.equal(result.details.workflowStatus, "completed");
		const single = firstResult(result);
		assert.equal(existsSync(worktreePathFor(repo, jobId, 0)), false, "an empty worktree must not be left behind");
		assert.match(single.worktreeOutcome ?? "", /no changes/i);
	});
});

test("writeMode worktree combined with an explicit cwd fails without spawning a child", { skip: SKIP_REASON }, async () => {
	await withTempDir(async (root) => {
		const repo = join(root, "repo");
		initRepo(repo);
		writeFileSync(join(repo, "a.txt"), "one\n");
		commitAll(repo, "init");

		const logPath = join(root, "fake-pi.log");
		await withEnv({ FAKE_PI_LOG: logPath }, async () => {
			const result = await runSingle(
				{ agent: "echo-agent", task: "do work", writeMode: "worktree", cwd: repo },
				repo,
				{ settings: makeSettings() },
			);
			assert.equal(result.details.workflowStatus, "failed");
			const single = firstResult(result);
			assert.equal(single.failure?.kind, "config");
			assert.equal(readFakePiLog(logPath).length, 0, "no child process should have been spawned");
		});
	});
});

test("writeMode shared behaves exactly as before, running directly in the parent's cwd", { skip: SKIP_REASON }, async () => {
	await withTempDir(async (root) => {
		const repo = join(root, "repo");
		initRepo(repo);
		writeFileSync(join(repo, "a.txt"), "one\n");
		commitAll(repo, "init");
		writeFileSync(join(repo, "a.txt"), "two\n"); // dirty tracked change: irrelevant to shared mode

		const logPath = join(root, "fake-pi.log");
		await withEnv({ FAKE_PI_LOG: logPath, FAKE_PI_WRITE_FILE: "shared-write.txt" }, async () => {
			const result = await runSingle({ agent: "echo-agent", task: "do work", writeMode: "shared" }, repo, {
				settings: makeSettings(),
			});
			assert.equal(result.details.workflowStatus, "completed");
			const single = firstResult(result);
			assert.equal(single.worktreeOutcome, undefined, "shared mode never sets a worktree outcome");
			const [record] = readFakePiLog(logPath);
			// realpath both sides: on macOS os.tmpdir() returns a /var path that is
			// actually a symlink to /private/var, which a spawned child resolves.
			assert.equal(realpathSync(record.cwd), realpathSync(repo), "a shared-mode worker must run directly in the parent's cwd");
			assert.equal(readFileSync(join(repo, "shared-write.txt"), "utf8"), "worker output\n");
		});
	});
});

test("omitting writeMode behaves exactly like writeMode shared", { skip: SKIP_REASON }, async () => {
	await withTempDir(async (root) => {
		const repo = join(root, "repo");
		initRepo(repo);
		writeFileSync(join(repo, "a.txt"), "one\n");
		commitAll(repo, "init");

		const logPath = join(root, "fake-pi.log");
		await withEnv({ FAKE_PI_LOG: logPath }, async () => {
			const result = await runSingle({ agent: "echo-agent", task: "do work" }, repo, { settings: makeSettings() });
			assert.equal(result.details.workflowStatus, "completed");
			const single = firstResult(result);
			assert.equal(single.worktreeOutcome, undefined);
			const [record] = readFakePiLog(logPath);
			assert.equal(realpathSync(record.cwd), realpathSync(repo));
		});
	});
});
