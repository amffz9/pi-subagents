/**
 * Lifecycle management for per-worker git worktrees.
 *
 * Every worker used to share the parent process's cwd, so two workers
 * writing files at the same time clobbered each other's changes. Giving
 * each worker its own git worktree isolates its working directory while
 * everyone still shares one object database, so a worker's commits are
 * visible to (and mergeable into) the main tree without copying files
 * around.
 *
 * Worktrees are created *outside* the repository root (in a sibling
 * `.pi-subagent-worktrees/<repo-name>/` directory) rather than nested
 * inside it. A worker is itself a `pi` coding agent that walks the
 * filesystem looking for files to read and edit; a worktree nested inside
 * the repo it is meant to isolate work from would be discoverable (and
 * editable) by that very process, defeating the isolation.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";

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

export type CleanBaselineResult =
	| { clean: true; repoRoot: string; headSha: string }
	| { clean: false; reason: string };

/**
 * Resolve the repository root for `repoCwd` and confirm it has no tracked
 * modifications, so a worker's worktree (and any later apply back to this
 * tree) starts from a known-good, reproducible point. Untracked files are
 * ignored here: they cannot conflict with a worktree checkout the way an
 * uncommitted tracked edit can.
 */
export function requireCleanBaseline(repoCwd: string): CleanBaselineResult {
	const topLevel = runGit(["rev-parse", "--show-toplevel"], repoCwd);
	if (topLevel.status !== 0) {
		return { clean: false, reason: `"${repoCwd}" is not inside a git repository.` };
	}
	const repoRoot = topLevel.stdout.trim();
	if (!repoRoot) {
		return { clean: false, reason: "Could not determine the repository root." };
	}

	const status = runGit(["status", "--porcelain"], repoRoot);
	if (status.status !== 0) {
		return { clean: false, reason: `"git status" failed: ${status.stderr.trim() || "unknown error"}` };
	}
	const trackedModifications = status.stdout.split("\n").filter((line) => line.length > 0 && !line.startsWith("??"));
	if (trackedModifications.length > 0) {
		return {
			clean: false,
			reason: `Repository has ${trackedModifications.length} uncommitted tracked change(s): ${trackedModifications
				.slice(0, 5)
				.join(", ")}`,
		};
	}

	const head = runGit(["rev-parse", "HEAD"], repoRoot);
	if (head.status !== 0) {
		return { clean: false, reason: `Could not resolve HEAD: ${head.stderr.trim() || "unknown error"}` };
	}

	return { clean: true, repoRoot, headSha: head.stdout.trim() };
}

/** Directory holding every worktree for a given repository, kept outside the repo itself. */
function containerDir(repoRoot: string): string {
	return join(dirname(repoRoot), ".pi-subagent-worktrees", basename(repoRoot));
}

export function worktreePathFor(repoRoot: string, jobId: string, workerIndex: number): string {
	return join(containerDir(repoRoot), `${jobId}-${workerIndex}`);
}

export interface CreateWorktreeInput {
	repoRoot: string;
	jobId: string;
	workerIndex: number;
	baseSha: string;
}

export type CreateWorktreeResult =
	| { created: true; path: string; remove: () => void }
	| { created: false; reason: string };

/**
 * Create a detached worktree checked out at `baseSha`, living outside the
 * repository (see the module header). `git worktree add` creates any
 * missing intermediate directories itself.
 */
export function createWorktree(input: CreateWorktreeInput): CreateWorktreeResult {
	const path = worktreePathFor(input.repoRoot, input.jobId, input.workerIndex);
	const result = runGit(["worktree", "add", "--detach", path, input.baseSha], input.repoRoot);
	if (result.status !== 0) {
		return { created: false, reason: result.stderr.trim() || "git worktree add failed" };
	}
	return { created: true, path, remove: () => removeWorktree(path) };
}

/**
 * Remove one worktree. Best-effort and never throws: callers use this for
 * cleanup paths (including after failures) where a removal error should
 * not mask the original problem.
 */
export function removeWorktree(path: string): void {
	try {
		if (existsSync(path)) {
			const result = spawnSync("git", ["worktree", "remove", "--force", path], {
				cwd: path,
				shell: false,
				timeout: GIT_TIMEOUT_MS,
				encoding: "utf8",
			});
			if (result.status === 0) return;
		}
	} catch {
		// Fall through to a manual filesystem cleanup below.
	}
	try {
		rmSync(path, { recursive: true, force: true });
	} catch {
		// Best-effort: nothing more we can do if this also fails.
	}
}

/** Resolve the git repository root containing `cwd`, or undefined if there is none. */
export function resolveRepoRoot(cwd: string): string | undefined {
	try {
		const result = runGit(["rev-parse", "--show-toplevel"], cwd);
		if (result.status !== 0) return undefined;
		return result.stdout.trim() || undefined;
	} catch {
		return undefined;
	}
}

/** Whether a worktree still holds work — anything at all, untracked included. */
function hasUnappliedWork(path: string): boolean {
	const status = runGit(["status", "--porcelain"], path);
	// A worktree we cannot inspect is treated as holding work: refusing to
	// delete something we do not understand is the safe direction to fail.
	if (status.status !== 0) return true;
	return status.stdout.trim().length > 0;
}

export interface ReapReport {
	/** Worktrees deleted because they held nothing. */
	removed: string[];
	/** Worktrees left in place because they still hold unapplied work. */
	kept: string[];
}

/**
 * Clean up the worktrees belonging to `jobIds` — jobs this session owns that
 * are no longer running.
 *
 * Two deliberate restrictions. First, the caller names the jobs to reap
 * rather than the jobs to keep: several Pi sessions can share one repository,
 * and a "delete everything not in my live set" rule would delete another
 * session's worktrees out from under it. Second, a worktree that still has
 * changes is kept and reported, never deleted — an interrupted worker's
 * output is exactly the thing worth recovering by hand.
 */
export function reapWorktreesFor(repoRoot: string, jobIds: readonly string[]): ReapReport {
	const report: ReapReport = { removed: [], kept: [] };
	if (jobIds.length === 0) return report;

	const container = containerDir(repoRoot);
	let entries: string[];
	try {
		entries = readdirSync(container, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name);
	} catch {
		return report;
	}

	const targets = new Set(jobIds);
	for (const entry of entries) {
		// Worktree directories are named "<jobId>-<workerIndex>"; peel off the
		// trailing numeric index to recover the job id even when the job id
		// itself contains hyphens.
		const match = /^(.+)-\d+$/.exec(entry);
		const jobId = match ? match[1] : entry;
		if (!targets.has(jobId)) continue;
		const path = join(container, entry);
		if (hasUnappliedWork(path)) {
			report.kept.push(path);
			continue;
		}
		removeWorktree(path);
		report.removed.push(path);
	}

	try {
		spawnSync("git", ["worktree", "prune"], { cwd: repoRoot, shell: false, timeout: GIT_TIMEOUT_MS });
	} catch {
		// Best-effort.
	}
	return report;
}
