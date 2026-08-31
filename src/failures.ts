import type { StopReason } from "@earendil-works/pi-ai";

export type FailureKind =
	| "unknown-agent"
	| "spawn"
	| "exit"
	| "model"
	| "cancelled"
	| "config"
	| "timeout"
	| "budget"
	/** Never ran: a task it declared `needs` on failed, so its input never existed. */
	| "dependency";

export interface FailureDetails {
	kind: FailureKind;
	message: string;
	exitCode?: number;
	signal?: NodeJS.Signals;
}

export interface ProcessFailureInput {
	existing?: FailureDetails;
	stopReason?: StopReason;
	errorMessage?: string;
	exitCode: number;
	signal?: NodeJS.Signals;
	stderr?: string;
}

/** Resolve the most useful failure reason after a child process exits. */
export function resolveProcessFailure(input: ProcessFailureInput): FailureDetails | undefined {
	if (input.existing) return input.existing;
	if (input.stopReason === "error" || input.stopReason === "aborted") {
		return {
			kind: input.stopReason === "aborted" ? "cancelled" : "model",
			message: input.errorMessage || `Subagent model stopped with reason: ${input.stopReason}.`,
			exitCode: input.exitCode,
			signal: input.signal,
		};
	}
	if (input.exitCode !== 0) {
		const stderr = input.stderr?.trim();
		const signalText = input.signal ? ` (signal ${input.signal})` : "";
		return {
			kind: "exit",
			message: stderr || `Subagent process exited with code ${input.exitCode}${signalText}.`,
			exitCode: input.exitCode,
			signal: input.signal,
		};
	}
	return undefined;
}
