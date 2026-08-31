/**
 * The transport seam: what running one worker requires and returns,
 * independent of how the worker actually executes. Today the only
 * implementation spawns a Pi child process per worker (see
 * transports/oneshot.ts); a future persistent-RPC-worker transport
 * implements the same contract.
 */

import type { AgentConfig } from "../agents.ts";
import type { OnUpdateCallback, SingleResult, SubagentDetails, WorkerRuntime } from "../workflow-types.ts";

/** Per-worker call parameters, mirroring what runSingleAgent needs today. */
export interface WorkerCallParams {
	/** The already-resolved agent definition to run. */
	agent: AgentConfig;
	task: string;
	description: string;
	cwd: string;
	step: number | undefined;
	/** The parent session id, from which a worker-scoped session id is derived. */
	sessionId: string | undefined;
	signal: AbortSignal;
	runtime: WorkerRuntime;
	onStart: () => void;
	onCancelledResult: (result: SingleResult) => void;
	onLifecycleFailure: (message: string) => void;
	onUpdate: OnUpdateCallback | undefined;
	makeDetails: (results: SingleResult[]) => SubagentDetails;
}

export interface WorkerTransport {
	run(params: WorkerCallParams): Promise<SingleResult>;
}
