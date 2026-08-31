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
	/** Whether this worker was given the ask/answer channel, which adds a tool. */
	askChannel?: boolean;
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
		// An absent tool list lets Pi enable its defaults in the child; an empty
		// list explicitly grants none. Those are different children and must not
		// share a provider prompt cache.
		tools: config.tools === undefined ? { kind: "child-default" } : { kind: "explicit", value: config.tools },
		// The ask channel adds ask_supervisor to the child's toolset, so two
		// otherwise-identical workers with and without it are different children
		// and must not share a provider prompt cache.
		askChannel: config.askChannel === true,
	});
	const digest = createHash("sha256").update(identity).digest("base64url");
	return `pi-sa-${digest}`;
}
