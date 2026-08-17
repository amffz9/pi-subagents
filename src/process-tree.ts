import { spawn, type ChildProcess } from "node:child_process";

export interface ProcessTreeDependencies {
	platform?: NodeJS.Platform;
	onTaskkillResult?: (succeeded: boolean) => void;
	spawnTaskkill?: (
		command: string,
		args: string[],
		options: { shell: false; stdio: "ignore"; windowsHide: true },
	) => Pick<ChildProcess, "once" | "unref">;
}

export function windowsTaskkillArgs(pid: number, _signal: NodeJS.Signals): string[] {
	// Windows has no reliable process-group SIGTERM equivalent. Force the whole
	// tree so descendants cannot outlive a job reported as cancelled.
	return ["/pid", String(pid), "/t", "/f"];
}

export function scheduleProcessAbortFallback(
	proc: ChildProcess,
	onTimeout: () => void,
	timeoutMs = 10_000,
): ReturnType<typeof setTimeout> {
	return setTimeout(() => {
		try {
			proc.kill("SIGKILL");
		} catch {
			// Access controls may still prevent termination; detaching below keeps
			// host shutdown bounded after all tree-kill attempts have failed.
		}
		proc.stdout?.destroy();
		proc.stderr?.destroy();
		proc.stdio[3]?.destroy();
		proc.unref();
		onTimeout();
	}, timeoutMs);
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
export function terminateProcessTree(
	proc: ChildProcess,
	signal: NodeJS.Signals,
	dependencies: ProcessTreeDependencies = {},
): void {
	if (!proc.pid) return;

	if ((dependencies.platform ?? process.platform) === "win32") {
		try {
			const killer = (dependencies.spawnTaskkill ?? spawn)("taskkill.exe", windowsTaskkillArgs(proc.pid, signal), {
				shell: false,
				stdio: "ignore",
				windowsHide: true,
			});
			killer.unref();
			let fellBack = false;
			const fallBackToDirectTermination = () => {
				if (fellBack) return;
				fellBack = true;
				terminateDirectly(proc, signal);
			};
			killer.once("error", () => {
				dependencies.onTaskkillResult?.(false);
				fallBackToDirectTermination();
			});
			killer.once("exit", (code) => {
				const succeeded = code === 0;
				dependencies.onTaskkillResult?.(succeeded);
				if (!succeeded) fallBackToDirectTermination();
			});
			return;
		} catch {
			dependencies.onTaskkillResult?.(false);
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
