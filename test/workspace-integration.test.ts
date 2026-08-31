import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { applyToMainTree, summarizeWorktreeChanges, validateOwnership } from "../src/workspace/integration.ts";
import { createWorktree, requireCleanBaseline } from "../src/workspace/worktree.ts";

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
	const dir = mkdtempSync(join(tmpdir(), "pi-subagent-integration-test-"));
	try {
		return run(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** Set up a repo with one commit, then a worktree checked out at that commit. */
function setUpRepoWithWorktree(root: string, jobId: string): { repo: string; baseSha: string; worktree: string } {
	const repo = join(root, "repo");
	initRepo(repo);
	writeFileSync(join(repo, "a.txt"), "line1\n");
	mkdirSync(join(repo, "sub"), { recursive: true });
	writeFileSync(join(repo, "sub", "b.txt"), "line1\n");
	const baseSha = commitAll(repo, "init");

	const worktreeResult = createWorktree({ repoRoot: repo, jobId, workerIndex: 0, baseSha });
	assert.equal(worktreeResult.created, true);
	if (!worktreeResult.created) throw new Error("failed to create worktree");
	return { repo, baseSha, worktree: worktreeResult.path };
}

test("summarizeWorktreeChanges returns an explicit no-changes result when the worker wrote nothing", (t) => {
	if (!gitAvailable()) return t.skip("git is not available");
	withTempDir((root) => {
		const { worktree } = setUpRepoWithWorktree(root, "job-1");
		const summary = summarizeWorktreeChanges(worktree);
		assert.equal(summary.hasChanges, false);
	});
});

test("summarizeWorktreeChanges reports changed files, insertions, and deletions for a worker's edits", (t) => {
	if (!gitAvailable()) return t.skip("git is not available");
	withTempDir((root) => {
		const { worktree } = setUpRepoWithWorktree(root, "job-1");
		writeFileSync(join(worktree, "a.txt"), "line1\nline2\n");
		writeFileSync(join(worktree, "new-file.txt"), "brand new\n");

		const summary = summarizeWorktreeChanges(worktree);
		assert.equal(summary.hasChanges, true);
		if (!summary.hasChanges) return;
		assert.deepEqual(summary.changedFiles.sort(), ["a.txt", "new-file.txt"]);
		assert.equal(summary.insertions, 2);
		assert.equal(summary.deletions, 0);
		assert.match(summary.sha, /^[0-9a-f]{40}$/);
	});
});

test("the glob subset matches ** across directory separators but requires * to stay within one segment", () => {
	assert.deepEqual(validateOwnership(["src/a.ts", "src/sub/b.ts"], ["src/*.ts"]), ["src/sub/b.ts"]);
	assert.deepEqual(validateOwnership(["src/a.ts", "src/sub/b.ts"], ["src/**/*.ts", "src/*.ts"]), []);
	assert.deepEqual(validateOwnership(["src/a.ts", "src/sub/deep/b.ts"], ["src/**"]), []);
});

test("the glob subset supports ? for a single character and a trailing / for a whole directory", () => {
	assert.deepEqual(validateOwnership(["a1.txt", "ab.txt"], ["a?.txt"]), []);
	assert.deepEqual(validateOwnership(["a12.txt"], ["a?.txt"]), ["a12.txt"]);
	assert.deepEqual(validateOwnership(["docs/readme.md", "docs/sub/notes.md", "other.md"], ["docs/"]), ["other.md"]);
});

test("validateOwnership reports files that fall outside the declared ownership globs", () => {
	const changedFiles = ["src/workspace/worktree.ts", "src/index.ts", "test/workspace-worktree.test.ts"];
	const globs = ["src/workspace/**", "test/workspace-*.test.ts"];
	assert.deepEqual(validateOwnership(changedFiles, globs), ["src/index.ts"]);
});

test("two workers writing disjoint files both apply cleanly to the main tree", (t) => {
	if (!gitAvailable()) return t.skip("git is not available");
	withTempDir((root) => {
		const repo = join(root, "repo");
		initRepo(repo);
		writeFileSync(join(repo, "a.txt"), "line1\n");
		writeFileSync(join(repo, "b.txt"), "line1\n");
		const baseSha = commitAll(repo, "init");

		const worktreeA = createWorktree({ repoRoot: repo, jobId: "job-a", workerIndex: 0, baseSha });
		const worktreeB = createWorktree({ repoRoot: repo, jobId: "job-b", workerIndex: 0, baseSha });
		assert.equal(worktreeA.created, true);
		assert.equal(worktreeB.created, true);
		if (!worktreeA.created || !worktreeB.created) return;

		writeFileSync(join(worktreeA.path, "a.txt"), "line1\nfrom worker A\n");
		writeFileSync(join(worktreeB.path, "b.txt"), "line1\nfrom worker B\n");

		const summaryA = summarizeWorktreeChanges(worktreeA.path);
		const summaryB = summarizeWorktreeChanges(worktreeB.path);
		assert.equal(summaryA.hasChanges, true);
		assert.equal(summaryB.hasChanges, true);
		if (!summaryA.hasChanges || !summaryB.hasChanges) return;

		const applyA = applyToMainTree({ repoRoot: repo, baseSha, worktreePath: worktreeA.path, sha: summaryA.sha });
		assert.equal(applyA.applied, true);
		if (!applyA.applied) return;

		// Re-derive the current baseline the way an orchestrator would before
		// applying the next worker.
		const baseline2 = requireCleanBaseline(repo);
		assert.equal(baseline2.clean, true);
		if (!baseline2.clean) return;

		const applyB = applyToMainTree({
			repoRoot: repo,
			baseSha: baseline2.headSha,
			worktreePath: worktreeB.path,
			sha: summaryB.sha,
		});
		assert.equal(applyB.applied, true);

		assert.equal(git(["show", "HEAD:a.txt"], repo), "line1\nfrom worker A\n");
		assert.equal(git(["show", "HEAD:b.txt"], repo), "line1\nfrom worker B\n");

		worktreeA.remove();
		worktreeB.remove();
	});
});

test("applyToMainTree refuses when the main tree has moved since the baseline, and preserves the worktree", (t) => {
	if (!gitAvailable()) return t.skip("git is not available");
	withTempDir((root) => {
		const { repo, baseSha, worktree } = setUpRepoWithWorktree(root, "job-1");
		writeFileSync(join(worktree, "a.txt"), "line1\nchanged by worker\n");
		const summary = summarizeWorktreeChanges(worktree);
		assert.equal(summary.hasChanges, true);
		if (!summary.hasChanges) return;

		// Move the main tree after the baseline was captured.
		writeFileSync(join(repo, "unrelated.txt"), "moved on\n");
		commitAll(repo, "unrelated commit");

		const result = applyToMainTree({ repoRoot: repo, baseSha, worktreePath: worktree, sha: summary.sha });
		assert.equal(result.applied, false);
		if (result.applied) return;
		assert.match(result.reason, /moved/i);
		assert.equal(result.worktreePath, worktree);
		assert.equal(existsSync(worktree), true, "worktree must be preserved for manual recovery");

		const status = git(["status", "--porcelain"], repo);
		assert.equal(status.trim(), "", "main tree must not be left half-applied");
	});
});

test("applyToMainTree refuses on a genuine content conflict, restores the main tree, and preserves the worktree", (t) => {
	if (!gitAvailable()) return t.skip("git is not available");
	withTempDir((root) => {
		const repo = join(root, "repo");
		initRepo(repo);
		writeFileSync(join(repo, "a.txt"), "line1\n");
		const baseSha = commitAll(repo, "init");

		const worktreeA = createWorktree({ repoRoot: repo, jobId: "job-a", workerIndex: 0, baseSha });
		const worktreeB = createWorktree({ repoRoot: repo, jobId: "job-b", workerIndex: 0, baseSha });
		assert.equal(worktreeA.created, true);
		assert.equal(worktreeB.created, true);
		if (!worktreeA.created || !worktreeB.created) return;

		// Both workers edit the same line of the same file.
		writeFileSync(join(worktreeA.path, "a.txt"), "line1 from worker A\n");
		writeFileSync(join(worktreeB.path, "a.txt"), "line1 from worker B\n");

		const summaryA = summarizeWorktreeChanges(worktreeA.path);
		const summaryB = summarizeWorktreeChanges(worktreeB.path);
		assert.equal(summaryA.hasChanges, true);
		assert.equal(summaryB.hasChanges, true);
		if (!summaryA.hasChanges || !summaryB.hasChanges) return;

		const applyA = applyToMainTree({ repoRoot: repo, baseSha, worktreePath: worktreeA.path, sha: summaryA.sha });
		assert.equal(applyA.applied, true);
		if (!applyA.applied) return;

		const result = applyToMainTree({
			repoRoot: repo,
			baseSha: applyA.sha,
			worktreePath: worktreeB.path,
			sha: summaryB.sha,
		});
		assert.equal(result.applied, false);
		if (result.applied) return;
		assert.match(result.reason, /conflict/i);
		assert.equal(existsSync(worktreeB.path), true, "conflicting worktree must be preserved for manual recovery");

		assert.equal(git(["rev-parse", "HEAD"], repo).trim(), applyA.sha, "main tree HEAD must be restored exactly");
		const status = git(["status", "--porcelain"], repo);
		assert.equal(status.trim(), "", "main tree must not be left half-applied after a conflict");
		assert.equal(git(["show", "HEAD:a.txt"], repo), "line1 from worker A\n");

		worktreeA.remove();
		worktreeB.remove();
	});
});
