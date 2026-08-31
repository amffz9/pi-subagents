/**
 * Turning a worker's worktree into something the main tree can review and
 * accept.
 *
 * A worker's edits are summarized by staging them and creating a dangling
 * commit object (`git write-tree` + `git commit-tree`) rather than moving
 * an actual branch pointer or leaving the change in `git stash`. That
 * keeps the worktree's own HEAD untouched (nothing here depends on the
 * worker not having its own detached-HEAD housekeeping), needs no
 * stash-list bookkeeping to find or drop an entry later, and `add -A`
 * (unlike `git stash create`) captures new untracked files a worker wrote,
 * not just edits to files that already existed. The resulting sha is a
 * self-contained, content-addressed handle to "the diff this worker
 * produced" that lives in the object database the worktree and main tree
 * already share.
 *
 * Applying that sha back to the main tree is a compare-and-swap: we only
 * accept the change if the main tree is still exactly where the caller
 * last observed it (no other worker applied first, no one touched the
 * tree by hand) — checked again immediately before the git operation that
 * mutates it, to close the gap between "the caller decided to apply" and
 * "the apply actually runs". The apply itself is a `git cherry-pick`
 * rather than a fast-forward merge: the worker's commit was built on top
 * of its *original* baseSha, which may no longer be HEAD if another
 * worker's disjoint change already landed, so we need cherry-pick's
 * three-way merge rather than requiring literal fast-forward ancestry. On
 * any CAS mismatch, or a real content conflict during the cherry-pick, we
 * refuse, restore the main tree to exactly what it was, and preserve the
 * worktree so the change is not lost.
 */

import { spawnSync } from "node:child_process";

const GIT_TIMEOUT_MS = 15_000;

interface GitRunResult {
	status: number | null;
	stdout: string;
	stderr: string;
}

function runGit(args: string[], cwd: string, timeoutMs = GIT_TIMEOUT_MS): GitRunResult {
	const result = spawnSync("git", args, {
		cwd,
		shell: false,
		timeout: timeoutMs,
		encoding: "utf8",
	});
	return {
		status: result.status,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? "",
	};
}

export type WorktreeChangesSummary =
	| { hasChanges: true; changedFiles: string[]; insertions: number; deletions: number; sha: string }
	| { hasChanges: false; error?: string };

/**
 * Stage everything in the worktree (including new/untracked files and
 * deletions) and package it as a dangling commit object. See the module
 * header for why a commit object rather than a branch or stash entry.
 */
export function summarizeWorktreeChanges(worktreePath: string): WorktreeChangesSummary {
	const add = runGit(["add", "-A"], worktreePath);
	if (add.status !== 0) {
		return { hasChanges: false, error: add.stderr.trim() || "git add failed" };
	}

	const diffStat = runGit(["diff", "--cached", "--numstat"], worktreePath);
	if (diffStat.status !== 0) {
		return { hasChanges: false, error: diffStat.stderr.trim() || "git diff failed" };
	}

	const changedFiles: string[] = [];
	let insertions = 0;
	let deletions = 0;
	for (const line of diffStat.stdout.split("\n")) {
		if (!line.trim()) continue;
		const [addedRaw, deletedRaw, ...rest] = line.split("\t");
		changedFiles.push(rest.join("\t"));
		if (addedRaw !== "-") insertions += Number(addedRaw);
		if (deletedRaw !== "-") deletions += Number(deletedRaw);
	}

	if (changedFiles.length === 0) {
		runGit(["reset"], worktreePath); // undo the `add -A` probe; nothing to commit
		return { hasChanges: false };
	}

	const parent = runGit(["rev-parse", "HEAD"], worktreePath);
	if (parent.status !== 0) {
		return { hasChanges: false, error: parent.stderr.trim() || "git rev-parse HEAD failed" };
	}
	const tree = runGit(["write-tree"], worktreePath);
	if (tree.status !== 0) {
		return { hasChanges: false, error: tree.stderr.trim() || "git write-tree failed" };
	}
	const commit = runGit(
		["commit-tree", tree.stdout.trim(), "-p", parent.stdout.trim(), "-m", "Worker changes"],
		worktreePath,
	);
	if (commit.status !== 0) {
		return { hasChanges: false, error: commit.stderr.trim() || "git commit-tree failed" };
	}

	return { hasChanges: true, changedFiles, insertions, deletions, sha: commit.stdout.trim() };
}

const REGEXP_SPECIAL = /[.+^${}()|[\]\\]/;

/**
 * Glob matcher for the subset needed to express ownership globs: `*` (any
 * run of characters except `/`), `**` (any run of characters, crossing
 * `/`), `?` (exactly one non-`/` character), and a trailing `/` meaning
 * "everything under this directory".
 */
function globToRegExp(glob: string): RegExp {
	const pattern = glob.endsWith("/") ? `${glob}**` : glob;
	let source = "";
	let i = 0;
	while (i < pattern.length) {
		const char = pattern[i];
		if (char === "*" && pattern[i + 1] === "*") {
			source += ".*";
			i += 2;
			if (pattern[i] === "/") i += 1; // "**/" also matches zero path segments
			continue;
		}
		if (char === "*") {
			source += "[^/]*";
			i += 1;
			continue;
		}
		if (char === "?") {
			source += "[^/]";
			i += 1;
			continue;
		}
		source += REGEXP_SPECIAL.test(char) ? `\\${char}` : char;
		i += 1;
	}
	return new RegExp(`^${source}$`);
}

/** Return the files that are not covered by any of the given ownership globs. */
export function validateOwnership(changedFiles: readonly string[], globs: readonly string[]): string[] {
	const matchers = globs.map(globToRegExp);
	return changedFiles.filter((file) => !matchers.some((matcher) => matcher.test(file)));
}

export interface ApplyToMainTreeInput {
	repoRoot: string;
	baseSha: string;
	worktreePath: string;
	sha: string;
}

export type ApplyToMainTreeResult =
	| { applied: true; sha: string; previousSha: string }
	| { applied: false; reason: string; worktreePath: string };

/**
 * Apply a worker's summarized change to the main tree, but only if the
 * main tree is still exactly at `baseSha` with no tracked modifications
 * (see module header). The check is re-run here, right before the git
 * operation that mutates the tree, rather than trusted from an earlier
 * caller-side check, to close the window in which another worker's apply
 * (or a manual edit) could have landed in between. Never leaves the tree
 * half-applied: either the check fails and nothing is touched, the
 * cherry-pick conflicts and is aborted back to a clean tree, or it fully
 * succeeds.
 */
export function applyToMainTree(input: ApplyToMainTreeInput): ApplyToMainTreeResult {
	const { repoRoot, baseSha, worktreePath, sha } = input;

	const head = runGit(["rev-parse", "HEAD"], repoRoot);
	if (head.status !== 0) {
		return {
			applied: false,
			reason: `Could not resolve main tree HEAD: ${head.stderr.trim() || "unknown error"}`,
			worktreePath,
		};
	}
	if (head.stdout.trim() !== baseSha) {
		return {
			applied: false,
			reason: `Main tree has moved to ${head.stdout.trim()} since baseline ${baseSha}; refusing to apply.`,
			worktreePath,
		};
	}

	const status = runGit(["status", "--porcelain"], repoRoot);
	if (status.status !== 0) {
		return {
			applied: false,
			reason: `"git status" failed: ${status.stderr.trim() || "unknown error"}`,
			worktreePath,
		};
	}
	const trackedModifications = status.stdout.split("\n").filter((line) => line.length > 0 && !line.startsWith("??"));
	if (trackedModifications.length > 0) {
		return {
			applied: false,
			reason: `Main tree has ${trackedModifications.length} uncommitted tracked change(s); refusing to apply.`,
			worktreePath,
		};
	}

	const cherryPick = runGit(["cherry-pick", sha], repoRoot);
	if (cherryPick.status !== 0) {
		runGit(["cherry-pick", "--abort"], repoRoot);
		// Belt-and-suspenders: guarantee a clean tree even if --abort left
		// something behind (we already confirmed HEAD was baseSha above).
		runGit(["reset", "--hard", baseSha], repoRoot);
		return {
			applied: false,
			reason: `Applying worker changes conflicted: ${cherryPick.stderr.trim() || cherryPick.stdout.trim() || "unknown conflict"}`,
			worktreePath,
		};
	}

	const newHead = runGit(["rev-parse", "HEAD"], repoRoot);
	return { applied: true, sha: newHead.stdout.trim(), previousSha: baseSha };
}
