import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import test from "node:test";
import {
	createWorktree,
	reapWorktreesFor,
	requireCleanBaseline,
	worktreePathFor,
} from "../src/workspace/worktree.ts";

const GIT_ENV = {
	...process.env,
	GIT_AUTHOR_NAME: "Test",
	GIT_AUTHOR_EMAIL: "test@example.com",
	GIT_COMMITTER_NAME: "Test",
	GIT_COMMITTER_EMAIL: "test@example.com",
};

function gitAvailable(): boolean {
	return spawnSync("git", ["--version"], { shell: false }).status === 0;
}

function git(args: string[], cwd: string): string {
	const result = spawnSync("git", args, { cwd, shell: false, encoding: "utf8", env: GIT_ENV, timeout: 15_000 });
	if (result.status !== 0) {
		throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${result.stderr}`);
	}
	return result.stdout;
}

function initRepo(dir: string): void {
	mkdirSync(dir, { recursive: true });
	git(["init", "-b", "main"], dir);
	git(["config", "user.email", "test@example.com"], dir);
	git(["config", "user.name", "Test"], dir);
}

function commitAll(dir: string, message: string): string {
	git(["add", "-A"], dir);
	git(["commit", "-m", message], dir);
	return git(["rev-parse", "HEAD"], dir).trim();
}

function withTempDir<T>(run: (dir: string) => T): T {
	const dir = mkdtempSync(join(tmpdir(), "pi-subagent-worktree-test-"));
	try {
		return run(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("requireCleanBaseline refuses a repository with uncommitted tracked modifications", (t) => {
	if (!gitAvailable()) return t.skip("git is not available");
	withTempDir((root) => {
		const repo = join(root, "repo");
		initRepo(repo);
		writeFileSync(join(repo, "a.txt"), "one\n");
		commitAll(repo, "init");
		writeFileSync(join(repo, "a.txt"), "two\n");

		const result = requireCleanBaseline(repo);
		assert.equal(result.clean, false);
		if (!result.clean) {
			assert.match(result.reason, /uncommitted/i);
		}
	});
});

test("requireCleanBaseline reports the repo root and HEAD sha for a clean repository", (t) => {
	if (!gitAvailable()) return t.skip("git is not available");
	withTempDir((root) => {
		const repo = join(root, "repo");
		initRepo(repo);
		writeFileSync(join(repo, "a.txt"), "one\n");
		const headSha = commitAll(repo, "init");

		const result = requireCleanBaseline(repo);
		assert.equal(result.clean, true);
		if (result.clean) {
			assert.equal(result.repoRoot, git(["rev-parse", "--show-toplevel"], repo).trim());
			assert.equal(result.headSha, headSha);
		}
	});
});

test("requireCleanBaseline tolerates untracked files that are not part of the tracked baseline", (t) => {
	if (!gitAvailable()) return t.skip("git is not available");
	withTempDir((root) => {
		const repo = join(root, "repo");
		initRepo(repo);
		writeFileSync(join(repo, "a.txt"), "one\n");
		commitAll(repo, "init");
		writeFileSync(join(repo, "untracked.txt"), "scratch\n");

		const result = requireCleanBaseline(repo);
		assert.equal(result.clean, true);
	});
});

test("requireCleanBaseline refuses a directory that is not a git repository, with a clear reason", (t) => {
	if (!gitAvailable()) return t.skip("git is not available");
	withTempDir((root) => {
		const plain = join(root, "not-a-repo");
		mkdirSync(plain, { recursive: true });

		const result = requireCleanBaseline(plain);
		assert.equal(result.clean, false);
		if (!result.clean) {
			assert.match(result.reason, /not.*git repository/i);
		}
	});
});

test("a created worktree lives outside the repository root and is removable", (t) => {
	if (!gitAvailable()) return t.skip("git is not available");
	withTempDir((root) => {
		const repo = join(root, "repo");
		initRepo(repo);
		writeFileSync(join(repo, "a.txt"), "one\n");
		const baseSha = commitAll(repo, "init");

		const expectedPath = worktreePathFor(repo, "job-1", 0);
		const result = createWorktree({ repoRoot: repo, jobId: "job-1", workerIndex: 0, baseSha });
		assert.equal(result.created, true);
		if (!result.created) return;

		assert.equal(result.path, expectedPath);
		assert.equal(existsSync(result.path), true);
		assert.ok(
			!result.path.startsWith(repo + sep),
			`worktree path ${result.path} must live outside the repo root ${repo}`,
		);
		assert.equal(dirname(dirname(dirname(result.path))), dirname(repo));

		result.remove();
		assert.equal(existsSync(result.path), false);

		const worktreeList = git(["worktree", "list", "--porcelain"], repo);
		assert.ok(!worktreeList.includes(result.path), "removed worktree should no longer be registered");
	});
});

test("reapWorktreesFor removes only the named jobs' worktrees, and never one that still holds work", (t) => {
	if (!gitAvailable()) return t.skip("git is not available");
	withTempDir((root) => {
		const repo = join(root, "repo");
		initRepo(repo);
		writeFileSync(join(repo, "a.txt"), "one\n");
		const baseSha = commitAll(repo, "init");

		const other = createWorktree({ repoRoot: repo, jobId: "job-other-session", workerIndex: 0, baseSha });
		const empty = createWorktree({ repoRoot: repo, jobId: "job-empty", workerIndex: 0, baseSha });
		const dirty = createWorktree({ repoRoot: repo, jobId: "job-dirty", workerIndex: 0, baseSha });
		assert.equal(other.created, true);
		assert.equal(empty.created, true);
		assert.equal(dirty.created, true);
		if (!other.created || !empty.created || !dirty.created) return;

		// Unapplied worker output: the whole point of keeping the worktree.
		writeFileSync(join(dirty.path, "worker-output.txt"), "work nobody applied yet\n");

		const report = reapWorktreesFor(repo, ["job-empty", "job-dirty"]);

		assert.equal(existsSync(empty.path), false, "an empty worktree for a named job should be removed");
		assert.deepEqual(report.removed, [empty.path]);
		assert.equal(existsSync(dirty.path), true, "a worktree holding changes must never be deleted");
		assert.deepEqual(report.kept, [dirty.path]);
		assert.equal(existsSync(other.path), true, "a job that was not named must be left completely alone");

		other.remove();
		dirty.remove();
	});
});

test("removeWorktree and reapWorktreesFor are best-effort and never throw for a missing path", (t) => {
	if (!gitAvailable()) return t.skip("git is not available");
	withTempDir((root) => {
		const repo = join(root, "repo");
		initRepo(repo);
		writeFileSync(join(repo, "a.txt"), "one\n");
		commitAll(repo, "init");

		assert.doesNotThrow(() => reapWorktreesFor(join(root, "does-not-exist"), ["job-1"]));
		assert.doesNotThrow(() => reapWorktreesFor(repo, []));
	});
});
