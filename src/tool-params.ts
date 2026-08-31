/**
 * Typebox parameter schemas for the subagent, subagent_result, and
 * subagent_wait tools, and their derived static input types.
 */

import { StringEnum } from "@earendil-works/pi-ai";
import { Type, type Static } from "typebox";
import { COMPLETION_POLICIES } from "./completion-message.ts";
import { MAX_RESPONSE_PAGE_BYTES } from "./response-pages.ts";
import { MAX_RETRIES } from "./retry.ts";

export const DEFAULT_WAIT_TIMEOUT_MS = 120_000;
export const MAX_WAIT_TIMEOUT_MS = 600_000;

/**
 * Isolation mode for a worker's working directory. "shared" (the default,
 * and the only mode before this field existed) runs the worker directly in
 * the parent's cwd, exactly as before — parallel writers can clobber each
 * other there. "worktree" gives the worker its own git worktree so its
 * edits are invisible to the shared tree (and to sibling workers) until the
 * workflow orchestrator explicitly applies them back.
 */
export const WriteModeSchema = StringEnum(["shared", "worktree"] as const, {
	description:
		'Working-directory isolation for this worker. "shared" (default) runs in the parent\'s cwd, as today. "worktree" runs the worker in its own git worktree; its edits are only applied back to the shared tree after review, so parallel writers cannot clobber each other.',
	default: "shared",
});

const OwnershipPaths = Type.Optional(
	Type.Array(Type.String(), {
		description:
			'Glob patterns (e.g. "src/foo/**") describing the files this worker is expected to own. Only meaningful with writeMode "worktree": changes outside these globs are reported, not blocked.',
	}),
);

/**
 * A task's retry allowance. Deliberately opt-in and small: a retry doubles
 * spend, and only transient failures (a child that could not spawn, died, or
 * hit a provider error) are ever retried — see src/retry.ts for the table.
 */
const Retries = Type.Optional(
	Type.Integer({
		minimum: 0,
		maximum: MAX_RETRIES,
		description: `Retry this worker up to this many times if it fails for a transient reason (spawn, process exit, provider error). Timeouts, budget breaches, cancellations and configuration errors are never retried. Default: 0, max ${MAX_RETRIES}.`,
		default: 0,
	}),
);

/**
 * The role label a task is running as. The user's settings file maps a role to
 * a model/effort; naming a role that is not configured changes nothing. The
 * split is deliberate — the model picks a role name, the user picks the model
 * it resolves to — so a delegation can never escalate itself onto a costlier
 * model.
 */
const Role = Type.Optional(
	Type.String({
		description:
			"Role label for this worker (e.g. \"reviewer\"). If the user's settings map that role to a model or effort, it overrides the agent's own; an unmapped role changes nothing.",
	}),
);

export const TaskItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task to delegate to the agent" }),
	description: Type.Optional(Type.String({ description: "Concise one-line task description" })),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
	writeMode: Type.Optional(WriteModeSchema),
	paths: OwnershipPaths,
	id: Type.Optional(
		Type.String({
			description:
				"Name for this task, so a sibling can declare needs on it and interpolate its output with {outputs.<id>}. Letters, digits, dash and underscore; at most 32 characters.",
		}),
	),
	needs: Type.Optional(
		Type.Array(Type.String(), {
			description:
				"Ids of sibling tasks that must succeed before this one starts. Tasks with unmet dependencies wait; if a dependency fails, this task never runs and is reported as a dependency failure. The whole job is refused before anything spawns if the dependencies are unknown or cyclic.",
		}),
	),
	retries: Retries,
	role: Role,
});

// ChainItem intentionally has no writeMode/paths: chain steps run sequentially
// against one evolving working tree by design (each step's {previous} depends
// on the last step's actual output), so per-step worktree isolation is a
// different feature and out of scope here.
export const ChainItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task with optional {previous} placeholder for prior output" }),
	description: Type.Optional(Type.String({ description: "Concise one-line step description" })),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
	retries: Retries,
	role: Role,
});

export const AgentScopeSchema = StringEnum(["user", "project", "both"] as const, {
	description: 'Which agent directories to use. Default: "user". Use "both" to include project-local agents.',
	default: "user",
});

export const SubagentParams = Type.Object({
	agent: Type.Optional(Type.String({ description: "Name of the agent to invoke (for single mode)" })),
	task: Type.Optional(Type.String({ description: "Task to delegate (for single mode)" })),
	description: Type.Optional(Type.String({ description: "Concise one-line description (single mode)" })),
	tasks: Type.Optional(Type.Array(TaskItem, { description: "Parallel tasks" })),
	chain: Type.Optional(Type.Array(ChainItem, { description: "Sequential chain steps" })),
	background: Type.Optional(Type.Boolean({ description: "Run asynchronously. Default: true.", default: true })),
	completion: Type.Optional(
		StringEnum(COMPLETION_POLICIES, {
			description:
				'How a finished background job reports back. "notify" (default) updates the TUI only; collect results with subagent_wait or subagent_result. "nextTurn" attaches a bounded summary to the user\'s next turn. "resume" hands this delegation the final answer: stop after calling the tool, and every resume job from this turn is delivered once, together, when all of them finish.',
			default: "notify",
		}),
	),
	keepAlive: Type.Optional(
		Type.Boolean({
			description:
				"Keep this job's worker processes alive between prompts so subagent_send can continue the conversation. Stop them with subagent_stop. Default: false.",
			default: false,
		}),
	),
	budget: Type.Optional(
		Type.Object(
			{
				maxCostUsd: Type.Optional(Type.Number({ description: "Abort the workflow once aggregate cost reaches this many USD" })),
				maxTokens: Type.Optional(Type.Number({ description: "Abort the workflow once aggregate tokens reach this count" })),
				maxTurns: Type.Optional(Type.Number({ description: "Abort the workflow once aggregate assistant turns reach this count" })),
				maxWallMs: Type.Optional(Type.Number({ description: "Abort the workflow once it has run this many milliseconds" })),
			},
			{ description: "Spend ceiling for this workflow. Overrides the user's configured default budget." },
		),
	),
	quorum: Type.Optional(
		Type.Integer({
			minimum: 1,
			description:
				"Parallel jobs only: how many tasks must succeed for the job to count as successful. Once that many have, the workers still running are cancelled and the rest are skipped. Omit to require every task to succeed.",
		}),
	),
	retries: Retries,
	role: Role,
	agentScope: Type.Optional(AgentScopeSchema),
	confirmProjectAgents: Type.Optional(
		Type.Boolean({
			description:
				"Deprecated and ignored. Whether project-local agents require confirmation is user policy, set by confirmProjectAgents in pi-subagents.json.",
		}),
	),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process (single mode)" })),
	writeMode: Type.Optional(WriteModeSchema),
	paths: OwnershipPaths,
});

export type SubagentInput = Static<typeof SubagentParams>;

export const SubagentResponseParams = Type.Object({
	jobId: Type.String({ description: "Session-scoped subagent job ID" }),
	worker: Type.Optional(Type.Integer({ minimum: 1, description: "One-based worker number. Omit to list worker availability." })),
	offset: Type.Optional(Type.Integer({ minimum: 0, description: "UTF-8 byte offset. Default: 0.", default: 0 })),
	limit: Type.Optional(
		Type.Integer({ minimum: 4, maximum: MAX_RESPONSE_PAGE_BYTES, description: "Maximum UTF-8 response bytes to return." }),
	),
});

export type SubagentResponseInput = Static<typeof SubagentResponseParams>;

export const SubagentWaitParams = Type.Object({
	jobIds: Type.Optional(
		Type.Array(Type.String(), { description: "Session-scoped job IDs to wait for. Omit to wait for every active job." }),
	),
	mode: Type.Optional(
		StringEnum(["all", "any"] as const, {
			description: 'Wait for "all" named jobs or return as soon as "any" one finishes. Default: "all".',
			default: "all",
		}),
	),
	timeoutMs: Type.Optional(
		Type.Integer({
			minimum: 1000,
			maximum: MAX_WAIT_TIMEOUT_MS,
			description: `Bounded wait in milliseconds. Default: ${DEFAULT_WAIT_TIMEOUT_MS}. A timeout is reported, not an error.`,
			default: DEFAULT_WAIT_TIMEOUT_MS,
		}),
	),
});

export type SubagentWaitInput = Static<typeof SubagentWaitParams>;

export const SubagentSendParams = Type.Object({
	jobId: Type.String({ description: "Job whose persistent worker should receive the message" }),
	text: Type.String({ description: "Message to send to the worker" }),
	delivery: Type.Optional(
		StringEnum(["followUp", "steer"] as const, {
			description:
				"followUp (default) sends a new prompt and waits for the worker's reply. steer interrupts a worker that is running right now, delivering the message after its current tool calls and before its next model call; it returns immediately and fails if the worker is idle.",
			default: "followUp",
		}),
	),
});

export type SubagentSendInput = Static<typeof SubagentSendParams>;

export const SubagentAnswerParams = Type.Object({
	jobId: Type.String({ description: "Job whose worker is waiting on an answer" }),
	questionId: Type.Optional(
		Type.String({
			description:
				"Which question to answer. Optional when the job has exactly one worker waiting; required when several are, and the tool will list them rather than guess.",
		}),
	),
	text: Type.String({ description: "The answer to deliver to the waiting worker" }),
});

export type SubagentAnswerInput = Static<typeof SubagentAnswerParams>;

export const SubagentStopParams = Type.Object({
	jobId: Type.String({ description: "Job whose persistent workers should be stopped" }),
});

export type SubagentStopInput = Static<typeof SubagentStopParams>;
