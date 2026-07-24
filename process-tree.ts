import { spawn, type ChildProcess } from "node:child_process";

export function windowsTaskkillArgs(pid: number, _signal: NodeJS.Signals): string[] {
	// Windows has no reliable process-group SIGTERM equivalent. Force the whole
	// tree so descendants cannot outlive a job reported as cancelled.
	return ["/pid", String(pid), "/t", "/f"];
}

export function processGroupExists(pid: number): boolean {
	if (process.platform === "win32") return false;
	try {
		process.kill(-pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** Terminate the child and descendants. POSIX callers may later escalate SIGTERM to SIGKILL. */
export function terminateProcessTree(proc: ChildProcess, signal: NodeJS.Signals): void {
	if (!proc.pid) return;

	if (process.platform === "win32") {
		try {
			const killer = spawn("taskkill.exe", windowsTaskkillArgs(proc.pid, signal), {
				shell: false,
				stdio: "ignore",
				windowsHide: true,
			});
			killer.once("error", () => terminateDirectly(proc, signal));
			return;
		} catch {
			terminateDirectly(proc, signal);
			return;
		}
	}

	try {
		process.kill(-proc.pid, signal);
		return;
	} catch {
		terminateDirectly(proc, signal);
	}
}

function terminateDirectly(proc: ChildProcess, signal: NodeJS.Signals): void {
	try {
		proc.kill(signal);
	} catch {
		// The process already exited.
	}
}
