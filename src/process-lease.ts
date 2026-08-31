/**
 * Orphaned-worker reaping.
 *
 * Workers are spawned detached (a process group) so the whole tree can be
 * signalled together. If the parent Pi process dies without a clean shutdown
 * (crash, `kill -9`, a reload), nothing reaps those children and they keep
 * running and burning tokens forever. On the next session start we restore
 * the persisted `ProcessLease` list and must terminate any of those
 * processes that are still alive.
 *
 * PIDs are recycled by the OS. Terminating a bare PID read from stale state
 * could kill an unrelated process that has since been assigned that number
 * — potentially something important belonging to the user. So a lease is
 * only ever reaped when the live process's command line still contains that
 * lease's `sessionMarker` (the deterministic `pi-sa-…` worker session id,
 * passed to the child as `--session-id` and therefore visible in its
 * command line). No marker match, no kill. This check is the whole point of
 * this module.
 */

import { spawnSync } from "node:child_process";
import { processGroupExists } from "./process-tree.ts";
import type { ProcessLease } from "./state.ts";

export interface LeaseEnvironment {
	/** Whether any process/group with this pid still exists. */
	exists(pid: number): boolean;
	/** The live command line for a pid, or undefined when it cannot be read. */
	commandLine(pid: number): string | undefined;
	/** Terminate the process tree for this pid. */
	terminate(pid: number): void;
}

export interface ReapOutcome {
	reaped: ProcessLease[];
	/** Alive but the marker did not match — deliberately left alone. */
	mismatched: ProcessLease[];
	/** Already gone. */
	gone: ProcessLease[];
}

/** Default environment backed by the real OS. */
export function createLeaseEnvironment(): LeaseEnvironment {
	return {
		exists(pid) {
			try {
				return processGroupExists(pid);
			} catch {
				return false;
			}
		},
		commandLine(pid) {
			try {
				if (process.platform === "win32") return windowsCommandLine(pid);
				return posixCommandLine(pid);
			} catch {
				return undefined;
			}
		},
		terminate(pid) {
			try {
				if (process.platform === "win32") {
					spawnSync("taskkill.exe", ["/pid", String(pid), "/t", "/f"], {
						shell: false,
						stdio: "ignore",
						windowsHide: true,
					});
					return;
				}
				try {
					process.kill(-pid, "SIGTERM");
				} catch {
					process.kill(pid, "SIGTERM");
				}
			} catch {
				// Best effort: the process may already be gone.
			}
		},
	};
}

function posixCommandLine(pid: number): string | undefined {
	const result = spawnSync("ps", ["-o", "command=", "-p", String(pid)], {
		shell: false,
		encoding: "utf8",
	});
	if (result.error || result.status !== 0) return undefined;
	const output = result.stdout.trim();
	return output.length > 0 ? output : undefined;
}

function windowsCommandLine(pid: number): string | undefined {
	const result = spawnSync("wmic", ["process", "where", `processid=${pid}`, "get", "commandline"], {
		shell: false,
		encoding: "utf8",
		windowsHide: true,
	});
	if (result.error || result.status !== 0) return undefined;
	const lines = result.stdout
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && line.toLowerCase() !== "commandline");
	const output = lines[0];
	return output && output.length > 0 ? output : undefined;
}

/** Terminate still-running workers from a previous session. Never throws. */
export function reapLeases(leases: readonly ProcessLease[], environment: LeaseEnvironment = createLeaseEnvironment()): ReapOutcome {
	const outcome: ReapOutcome = { reaped: [], mismatched: [], gone: [] };
	for (const lease of leases) {
		try {
			reapLease(lease, environment, outcome);
		} catch {
			// A throwing environment must never abort reaping the rest of the leases.
		}
	}
	return outcome;
}

function reapLease(lease: ProcessLease, environment: LeaseEnvironment, outcome: ReapOutcome): void {
	// Never signal pid 0, negative pids, or low system pids by accident.
	if (!Number.isInteger(lease.pid) || lease.pid <= 1) {
		outcome.gone.push(lease);
		return;
	}

	let alive: boolean;
	try {
		alive = environment.exists(lease.pid);
	} catch {
		alive = false;
	}
	if (!alive) {
		outcome.gone.push(lease);
		return;
	}

	let commandLine: string | undefined;
	try {
		commandLine = environment.commandLine(lease.pid);
	} catch {
		commandLine = undefined;
	}

	// The safety property that matters most: an unreadable command line, or
	// one that no longer contains this lease's session marker, means the PID
	// may have been recycled for an unrelated process. Leave it alone.
	if (commandLine === undefined || !commandLine.includes(lease.sessionMarker)) {
		outcome.mismatched.push(lease);
		return;
	}

	try {
		environment.terminate(lease.pid);
	} catch {
		// Best effort: fall through and still report it as reaped since we tried.
	}
	outcome.reaped.push(lease);
}
