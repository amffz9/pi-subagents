import { createHash } from "node:crypto";
import * as path from "node:path";

export interface WorkerSessionConfig {
	cwd: string;
	parentSessionId?: string;
	agentName: string;
	systemPrompt: string;
	/** Explicit agent model, if configured. */
	model?: string;
	tools?: string[];
}

/**
 * Produce a stable provider-safe ID for a worker configuration. The task is
 * deliberately excluded so equivalent workers can reuse provider prompt cache.
 */
export function createWorkerSessionId(config: WorkerSessionConfig): string {
	const identity = JSON.stringify({
		version: 1,
		project: path.resolve(config.cwd),
		parent: config.parentSessionId ?? null,
		agent: config.agentName,
		prompt: config.systemPrompt,
		// An explicit --model determines the child model. Without it, Pi resolves
		// its own default in the child process, which is not necessarily the
		// parent's active model and cannot be known before launching the child.
		model: config.model === undefined ? { kind: "child-default" } : { kind: "explicit", value: config.model },
		tools: config.tools ?? [],
	});
	const digest = createHash("sha256").update(identity).digest("base64url");
	return `pi-sa-${digest}`;
}
