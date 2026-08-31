/**
 * Workflow orchestration: turning subagent tool parameters into workers and
 * running single/parallel/chain workflows over the worker transport.
 */

import type { Usage } from "@earendil-works/pi-ai";
import type { AgentConfig, AgentDiagnostic, AgentScope } from "./agents.ts";
import { BudgetTracker } from "./budgets.ts";
import type { FailureDetails, FailureKind } from "./failures.ts";
import { applyRoleRouting } from "./roles.ts";
import { backoffDelayMs, clampRetries, isRetryableFailure, sleepUnlessAborted } from "./retry.ts";
import { DagScheduler, validateDag } from "./scheduler.ts";
import type { SubagentJobMode, SubagentWorker, SubagentWorkerStatus } from "./jobs.ts";
import { truncateModelOutput } from "./output.ts";
import { emptyUsage, getFinalOutput } from "./results.ts";
import { mapWithConcurrencyLimit, MAX_CONCURRENCY, runSingleAgent } from "./transports/oneshot.ts";
import type { WorkerTransport } from "./transports/types.ts";
import type { SubagentInput } from "./tool-params.ts";
import { applyToMainTree, summarizeWorktreeChanges, validateOwnership } from "./workspace/integration.ts";
import { type CleanBaselineResult, createWorktree, requireCleanBaseline } from "./workspace/worktree.ts";
import {
	aggregateResultUsage,
	formatWorkflowContent,
	isFailedResult,
	oneLineDescription,
	type OnUpdateCallback,
	type SingleResult,
	type SubagentDetails,
	type SubagentToolResult,
	type WorkerRuntime,
	type WorkflowRuntime,
} from "./workflow-types.ts";
import { replaceOutputPlaceholders, replacePreviousPlaceholder } from "./workflow-content.ts";

/**
 * Per-workflow state for `writeMode: "worktree"` workers: the shared
 * baseline resolution, the confirm hook, and a serializer that keeps
 * applies to the main tree one-at-a-time even though workers themselves run
 * in parallel.
 */
interface WorktreeWorkflowContext {
	jobId: string;
	confirmWorktreeApply: WorkflowRuntime["confirmWorktreeApply"];
	resolveBaseline: () => CleanBaselineResult;
	serializeApply: <T>(fn: () => Promise<T>) => Promise<T>;
}

/**
 * Resolves `requireCleanBaseline` at most once, no matter how many
 * worktree workers ask for it. Safe without locking: every step here is a
 * synchronous `spawnSync` call, so nothing else can run between the
 * "is it cached yet" check and the assignment — there is no window for two
 * concurrent parallel workers to race into `requireCleanBaseline` twice.
 */
function makeBaselineResolver(cwd: string): () => CleanBaselineResult {
	let cached: CleanBaselineResult | undefined;
	return () => {
		cached ??= requireCleanBaseline(cwd);
		return cached;
	};
}

/** Runs `fn`s one at a time, in call order, regardless of how many callers invoke this concurrently. */
function makeApplySerializer(): <T>(fn: () => Promise<T>) => Promise<T> {
	let chain: Promise<unknown> = Promise.resolve();
	return <T>(fn: () => Promise<T>): Promise<T> => {
		const run = chain.then(fn, fn);
		chain = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	};
}

/** Builds the failed-result shape used when a worker is refused before it ever gets to spawn a child. */
function earlyFailure(
	agentName: string,
	task: string,
	description: string,
	step: number | undefined,
	kind: FailureKind,
	message: string,
): SingleResult {
	return {
		agent: agentName,
		agentSource: "unknown",
		task,
		description,
		exitCode: 1,
		messages: [],
		stderr: message,
		usage: emptyUsage(),
		turns: 0,
		failure: { kind, message, exitCode: 1 },
		step,
	};
}

/**
 * A worker died (failed, was cancelled, or breached its budget) after its
 * worktree was created. Never leak the worktree, but never throw away real
 * work either: if the worker left uncommitted changes behind, preserve the
 * worktree for manual recovery and say so; otherwise there is nothing worth
 * keeping, so remove it.
 */
function preserveOrRemoveAfterFailure(created: { path: string; remove: () => void }, failureReason: string): string {
	const summary = summarizeWorktreeChanges(created.path);
	if (summary.hasChanges) {
		return `Worktree isolation: worker did not complete (${failureReason}), but left uncommitted changes; preserved at ${created.path} for manual recovery.`;
	}
	created.remove();
	return `Worktree isolation: worker did not complete (${failureReason}); no changes to preserve, worktree removed.`;
}

/**
 * A worker succeeded and its worktree was created. Summarize its changes,
 * validate ownership, and — only if a caller-supplied confirm hook accepts
 * them — apply them back to the main tree. No hook, or a decline, or a
 * compare-and-swap/conflict refusal, all preserve the worktree rather than
 * lose the work or apply it unattended.
 */
async function applyWorktreeChanges(
	ctx: WorktreeWorkflowContext,
	repoRoot: string,
	created: { path: string; remove: () => void },
	agentName: string,
	paths: string[] | undefined,
	workerIndex: number,
): Promise<string> {
	const summary = summarizeWorktreeChanges(created.path);
	if (!summary.hasChanges) {
		created.remove();
		return summary.error
			? `Worktree isolation: could not inspect the worker's changes (${summary.error}); worktree removed.`
			: "Worktree isolation: worker made no changes; worktree removed.";
	}

	const violations = paths?.length ? validateOwnership(summary.changedFiles, paths) : [];
	const violationSuffix = violations.length ? ` Ownership violations outside declared paths: ${violations.join(", ")}.` : "";

	if (!ctx.confirmWorktreeApply) {
		return `Worktree isolation: ${summary.changedFiles.length} file(s) changed (+${summary.insertions}/-${summary.deletions}), but not applied — no confirmation hook is available for this session; changes preserved at ${created.path}.${violationSuffix}`;
	}

	const accepted = await ctx.confirmWorktreeApply({
		jobId: ctx.jobId,
		workerIndex,
		agentName,
		changedFiles: summary.changedFiles,
		insertions: summary.insertions,
		deletions: summary.deletions,
		ownershipViolations: violations,
	});
	if (!accepted) {
		return `Worktree isolation: changes declined; preserved at ${created.path}.${violationSuffix}`;
	}

	// Applies are serialized across the whole workflow (see makeApplySerializer), so
	// re-resolving the baseline right before applying — rather than reusing the
	// workflow's original baseline sha — picks up a sibling worker's already-applied
	// change as the new compare-and-swap point, exactly as workspace/integration.ts
	// expects.
	const applyResult = await ctx.serializeApply(async () => {
		const currentBaseline = requireCleanBaseline(repoRoot);
		if (!currentBaseline.clean) {
			return { applied: false as const, reason: currentBaseline.reason, worktreePath: created.path };
		}
		return applyToMainTree({ repoRoot, baseSha: currentBaseline.headSha, worktreePath: created.path, sha: summary.sha });
	});

	if (!applyResult.applied) {
		return `Worktree isolation: apply refused (${applyResult.reason}); preserved at ${created.path}.${violationSuffix}`;
	}
	created.remove();
	return `Worktree isolation: applied ${summary.changedFiles.length} file(s) (+${summary.insertions}/-${summary.deletions}) to the main tree.${violationSuffix}`;
}

/**
 * Run one worker, retrying while its failure still looks transient.
 *
 * The attempt callback is expected to resolve with a failed result rather than
 * throw; a throw means the worker was cancelled or its budget was spent, and
 * neither is worth repeating, so it propagates untouched. The backoff is
 * abortable for the same reason: sleeping through a cancellation and then
 * spawning another child would spend money on a job the caller already stopped.
 */
async function runWithRetries(
	retries: number,
	signal: AbortSignal,
	attempt: () => Promise<SingleResult>,
): Promise<SingleResult> {
	let used = 0;
	while (true) {
		const result = await attempt();
		const failure: FailureDetails | undefined = result.failure;
		if (!failure || used >= retries || !isRetryableFailure(failure.kind)) {
			if (used > 0) result.retryCount = used;
			return result;
		}
		if (!(await sleepUnlessAborted(backoffDelayMs(used + 1), signal))) {
			result.retryCount = used;
			return result;
		}
		used += 1;
	}
}

/**
 * Route a worker to the configured transport, keeping `runSingleAgent`'s
 * signature so every call site stays identical.
 *
 * An unknown agent deliberately falls back to `runSingleAgent`, which owns the
 * "unknown agent" diagnostic; a transport needs an already-resolved agent and
 * has nothing useful to say about one that does not exist.
 */
function makeWorkerInvoker(transport: WorkerTransport | undefined): typeof runSingleAgent {
	if (!transport) return runSingleAgent;
	return async (
		defaultCwd,
		agents,
		diagnostics,
		agentName,
		task,
		description,
		cwd,
		step,
		signal,
		onStart,
		onCancelledResult,
		onLifecycleFailure,
		onUpdate,
		makeDetails,
		parentSessionId,
		runtime,
	) => {
		const agent = agents.find((candidate) => candidate.name === agentName);
		if (!agent) {
			return runSingleAgent(
				defaultCwd,
				agents,
				diagnostics,
				agentName,
				task,
				description,
				cwd,
				step,
				signal,
				onStart,
				onCancelledResult,
				onLifecycleFailure,
				onUpdate,
				makeDetails,
				parentSessionId,
				runtime,
			);
		}
		return transport.run({
			agent,
			task,
			description,
			cwd: cwd ?? defaultCwd,
			step,
			sessionId: parentSessionId,
			signal,
			runtime,
			onStart,
			onCancelledResult,
			onLifecycleFailure,
			onUpdate,
			makeDetails,
		});
	};
}

interface RunWorkerInput {
	defaultCwd: string;
	agents: AgentConfig[];
	diagnostics: AgentDiagnostic[];
	agentName: string;
	task: string;
	description: string;
	cwd: string | undefined;
	writeMode: "shared" | "worktree" | undefined;
	paths: string[] | undefined;
	workerIndex: number;
	step: number | undefined;
	signal: AbortSignal;
	onStart: () => void;
	onCancelledResult: (result: SingleResult) => void;
	onLifecycleFailure: (message: string) => void;
	onUpdate: OnUpdateCallback | undefined;
	makeDetails: (results: SingleResult[]) => SubagentDetails;
	parentSessionId: string | undefined;
	runtime: WorkerRuntime;
	invokeWorker: typeof runSingleAgent;
}

/**
 * Runs one worker for `single`/`parallel` mode, adding opt-in worktree
 * isolation on top of `runSingleAgent`. `writeMode: "shared"` (or omitted)
 * delegates straight through with no behavioural change from before this
 * feature existed.
 */
async function runWorkerWithWriteMode(ctx: WorktreeWorkflowContext, input: RunWorkerInput): Promise<SingleResult> {
	const {
		defaultCwd,
		agents,
		diagnostics,
		agentName,
		task,
		description,
		cwd,
		writeMode,
		paths,
		workerIndex,
		step,
		signal,
		onStart,
		onCancelledResult,
		onLifecycleFailure,
		onUpdate,
		makeDetails,
		parentSessionId,
		runtime,
		invokeWorker,
	} = input;

	if ((writeMode ?? "shared") === "shared") {
		return invokeWorker(
			defaultCwd,
			agents,
			diagnostics,
			agentName,
			task,
			description,
			cwd,
			step,
			signal,
			onStart,
			onCancelledResult,
			onLifecycleFailure,
			onUpdate,
			makeDetails,
			parentSessionId,
			runtime,
		);
	}

	if (cwd) {
		return earlyFailure(
			agentName,
			task,
			description,
			step,
			"config",
			`Worker requested writeMode "worktree" together with an explicit cwd ("${cwd}"); worktree isolation is anchored to the workflow's own working directory, so drop cwd or use writeMode "shared".`,
		);
	}

	const baseline = ctx.resolveBaseline();
	if (!baseline.clean) {
		return earlyFailure(agentName, task, description, step, "spawn", `Cannot start an isolated worktree worker: ${baseline.reason}`);
	}

	const created = createWorktree({ repoRoot: baseline.repoRoot, jobId: ctx.jobId, workerIndex, baseSha: baseline.headSha });
	if (!created.created) {
		return earlyFailure(agentName, task, description, step, "spawn", `Could not create an isolated worktree: ${created.reason}`);
	}

	// `runSingleAgent` invokes onCancelledResult synchronously, right before it throws,
	// for both an outer abort (cancellation) and a budget breach it terminated itself
	// for. Deciding the worktree's fate inside that callback guarantees cleanup runs
	// even though the caller only ever sees the thrown Error, never this result.
	let handledByCancellation = false;
	const cleanupOnCancel = (cancelledResult: SingleResult) => {
		handledByCancellation = true;
		cancelledResult.worktreeOutcome = preserveOrRemoveAfterFailure(created, cancelledResult.failure?.message ?? "cancelled");
		onCancelledResult(cancelledResult);
	};

	let result: SingleResult;
	try {
		result = await invokeWorker(
			defaultCwd,
			agents,
			diagnostics,
			agentName,
			task,
			description,
			created.path,
			step,
			signal,
			onStart,
			cleanupOnCancel,
			onLifecycleFailure,
			onUpdate,
			makeDetails,
			parentSessionId,
			runtime,
		);
	} catch (error) {
		// A throw without going through cleanupOnCancel means the child never ran
		// (e.g. the signal was already aborted before spawning) — nothing was
		// produced, so there is nothing to preserve.
		if (!handledByCancellation) created.remove();
		throw error;
	}

	if (isFailedResult(result)) {
		result.worktreeOutcome = preserveOrRemoveAfterFailure(created, result.failure!.message);
		return result;
	}
	result.worktreeOutcome = await applyWorktreeChanges(ctx, baseline.repoRoot, created, agentName, paths, workerIndex);
	return result;
}

export function requestedMode(params: SubagentInput): SubagentJobMode | undefined {
	const modes: SubagentJobMode[] = [];
	if (params.agent && params.task) modes.push("single");
	if (params.tasks?.length) modes.push("parallel");
	if (params.chain?.length) modes.push("chain");
	return modes.length === 1 ? modes[0] : undefined;
}

export function buildWorkers(params: SubagentInput, mode: SubagentJobMode): SubagentWorker<SingleResult>[] {
	if (mode === "single") {
		return [{ agent: params.agent!, description: oneLineDescription(params.description, params.task!), status: "queued" }];
	}
	if (mode === "parallel") {
		return params.tasks!.map((task) => ({
			agent: task.agent,
			description: oneLineDescription(task.description, task.task),
			status: "queued",
		}));
	}
	return params.chain!.map((step, index) => ({
		agent: step.agent,
		description: oneLineDescription(step.description, step.task.replace(/\{previous\}/g, "")),
		status: "queued",
		step: index + 1,
	}));
}

export function jobDescription(workers: SubagentWorker<SingleResult>[], mode: SubagentJobMode): string {
	if (mode === "single") return `${workers[0].agent} — ${workers[0].description}`;
	return `${mode} ${workers.length}: ${workers.map((worker) => worker.description).join("; ")}`;
}

export async function runWorkflow(
	params: SubagentInput,
	mode: SubagentJobMode,
	jobId: string,
	defaultCwd: string,
	agents: AgentConfig[],
	diagnostics: AgentDiagnostic[],
	agentScope: AgentScope,
	projectAgentsDir: string | null,
	signal: AbortSignal,
	onUpdate: OnUpdateCallback | undefined,
	setWorkerStatus: (index: number, status: SubagentWorkerStatus, result?: SingleResult) => void,
	reportLifecycleFailure: (message: string) => void,
	resolveModelEffort: (result: SingleResult) => void,
	parentSessionId: string | undefined,
	runtime: WorkflowRuntime,
): Promise<SubagentToolResult> {
	const settings = runtime.settings;

	/** Quorum is a parallel-only notion: single and chain jobs have nothing to count. */
	const quorum = mode === "parallel" ? params.quorum : undefined;

	/**
	 * A task names a role; the user's settings decide what that role runs on.
	 * The model can therefore ask for "reviewer" but cannot promote itself onto
	 * a costlier model, because only the settings file maps the name.
	 */
	const routedAgents = (role: string | undefined): AgentConfig[] =>
		role ? agents.map((agent) => applyRoleRouting(agent, role, settings.roles)) : agents;

	// A budget is a property of the workflow, not of one worker: the worker that
	// trips it stamps its own failure and dies, and this controller stops its
	// siblings so a breached workflow cannot keep spending in parallel.
	const tracker = new BudgetTracker(runtime.budget ?? {});
	const budgetController = new AbortController();
	const stopForBudget = () => budgetController.abort();
	if (signal.aborted) budgetController.abort();
	else signal.addEventListener("abort", stopForBudget, { once: true });
	const workSignal = budgetController.signal;
	const noteUsage = (index: number, usage: Usage, turns: number): string | undefined => {
		const breach = tracker.record(`w${index}`, usage, turns);
		if (breach) budgetController.abort();
		return breach?.message;
	};

	const invokeWorker = makeWorkerInvoker(runtime.workerTransport);
	const workerRuntime = (index: number): WorkerRuntime => ({
		settings,
		onSpawn: (pid, sessionMarker) => runtime.onWorkerSpawn?.(index, pid, sessionMarker),
		onExit: () => runtime.onWorkerExit?.(index),
		onUsage: (usage, turns) => noteUsage(index, usage, turns),
		askChannelDir: runtime.askChannelFor?.(index),
	});
	// Shared across every worker in this workflow so a clean-baseline check and
	// applies to the main tree are each resolved/serialized once per workflow,
	// not once per worker (see the helpers' own comments for why that's safe).
	const worktreeCtx: WorktreeWorkflowContext = {
		jobId,
		confirmWorktreeApply: runtime.confirmWorktreeApply,
		resolveBaseline: makeBaselineResolver(defaultCwd),
		serializeApply: makeApplySerializer(),
	};
	/** A breached budget is the real reason a worker died; it outranks the generic cancellation. */
	const budgetError = (): Error | undefined => {
		const breach = tracker.check();
		return breach ? new Error(breach.message) : undefined;
	};
	const makeDetails = (results: SingleResult[]): SubagentDetails => {
		const failed = results.find(isFailedResult);
		const running = results.some((result) => result.exitCode === -1);
		// With a quorum, "enough succeeded" outranks "something failed": the job
		// asked for N good answers, not for every worker to survive.
		const succeeded = results.filter((result) => result.exitCode !== -1 && !isFailedResult(result)).length;
		const workflowStatus =
			quorum !== undefined
				? succeeded >= quorum
					? "completed"
					: running
						? "running"
						: "failed"
				: failed
					? "failed"
					: running
						? "running"
						: "completed";
		return {
			jobId,
			mode,
			agentScope,
			projectAgentsDir,
			workflowStatus,
			// Only report a reason when the job actually failed; a quorum job that
			// met its target must not be recorded as failed because a sibling died.
			failureReason: workflowStatus === "failed" ? failed?.failure?.message : undefined,
			results,
		};
	};

	if (mode === "chain") {
		const results: SingleResult[] = [];
		let previousOutput = "";
		for (let index = 0; index < params.chain!.length; index++) {
			if (workSignal.aborted) throw budgetError() ?? new Error("Subagent job was cancelled");
			const step = params.chain![index];
			// A previous step's full response can be arbitrarily large; cap it
			// before interpolation so one chain cannot build an unbounded prompt.
			const task = replacePreviousPlaceholder(
				step.task,
				truncateModelOutput(previousOutput, settings.maxChainPreviousBytes, "was clipped before this chain step"),
			);
			const description = oneLineDescription(step.description, step.task.replace(/\{previous\}/g, ""));
			let result: SingleResult;
			try {
				result = await runWithRetries(clampRetries(step.retries ?? params.retries), workSignal, () =>
					invokeWorker(
						defaultCwd,
						routedAgents(step.role),
						diagnostics,
						step.agent,
						task,
						description,
						step.cwd,
						index + 1,
						workSignal,
						() => setWorkerStatus(index, "running"),
						(cancelled) => setWorkerStatus(index, "cancelled", cancelled),
						reportLifecycleFailure,
						onUpdate
							? (partial) => {
								const current = partial.details?.results[0];
								if (current) onUpdate({ content: partial.content, details: makeDetails([...results, current]) });
							}
							: undefined,
						makeDetails,
						parentSessionId,
						workerRuntime(index),
					),
				);
			} catch (error) {
				setWorkerStatus(index, signal.aborted ? "cancelled" : "failed");
				throw budgetError() ?? error;
			}
			resolveModelEffort(result);
			results.push(result);
			setWorkerStatus(index, isFailedResult(result) ? "failed" : "completed", result);
			if (isFailedResult(result)) {
				const details = makeDetails(results);
				return {
					content: [{ type: "text", text: formatWorkflowContent(details) }],
					details,
					usage: aggregateResultUsage(results),
				};
			}
			previousOutput = getFinalOutput(result.messages);
		}
		const details = makeDetails(results);
		return {
			content: [{ type: "text", text: formatWorkflowContent(details) }],
			details,
			usage: aggregateResultUsage(results),
		};
	}

	if (mode === "parallel") {
		const tasks = params.tasks!;
		const allResults: SingleResult[] = tasks.map((task) => ({
			agent: task.agent,
			agentSource: "unknown",
			task: task.task,
			description: oneLineDescription(task.description, task.task),
			exitCode: -1,
			messages: [],
			stderr: "",
			usage: emptyUsage(),
			turns: 0,
		}));
		const emitUpdate = () => {
			const done = allResults.filter((result) => result.exitCode !== -1).length;
			onUpdate?.({
				content: [{ type: "text", text: `Parallel: ${done}/${allResults.length} done` }],
				details: makeDetails([...allResults]),
			});
		};

		// A graph that cannot run must cost nothing, so the ids, the dependencies
		// and the quorum are all checked before a single child is spawned.
		const validation = validateDag(tasks);
		const refusal = !validation.ok
			? validation.reason
			: quorum !== undefined && quorum > tasks.length
				? `a quorum of ${quorum} cannot be met by ${tasks.length} task(s).`
				: undefined;
		if (refusal) {
			for (let index = 0; index < tasks.length; index++) {
				const task = tasks[index];
				const result = earlyFailure(
					task.agent,
					task.task,
					oneLineDescription(task.description, task.task),
					undefined,
					"config",
					`Parallel job refused before starting: ${refusal}`,
				);
				allResults[index] = result;
				setWorkerStatus(index, "failed", result);
			}
			const refusedDetails = makeDetails(allResults);
			return {
				content: [{ type: "text", text: formatWorkflowContent(refusedDetails) }],
				details: refusedDetails,
				usage: aggregateResultUsage(allResults),
			};
		}

		const scheduler = new DagScheduler(tasks);
		/** Named outputs, capped as they are recorded so a dependent task cannot build an unbounded prompt. */
		const outputs = new Map<string, string>();
		// Reaching the quorum stops the siblings, but must not look like a budget
		// breach or a user cancellation to anything downstream, so it gets its own
		// controller layered on top of the workflow signal.
		const quorumController = new AbortController();
		const taskSignal = AbortSignal.any([workSignal, quorumController.signal]);
		let quorumReached = false;
		let successes = 0;

		/** Turn tasks whose dependency failed into explicit dependency failures, exactly once each. */
		const skipDependents = (indexes: number[], causeIndex: number) => {
			const cause = tasks[causeIndex].id ?? `task ${causeIndex + 1}`;
			for (const index of indexes) {
				const task = tasks[index];
				const result = earlyFailure(
					task.agent,
					task.task,
					oneLineDescription(task.description, task.task),
					undefined,
					"dependency",
					`Never ran: it depends on ${cause}, which did not succeed.`,
				);
				allResults[index] = result;
				setWorkerStatus(index, "failed", result);
			}
			if (indexes.length) emitUpdate();
		};

		const runTask = async (index: number): Promise<void> => {
			const task = tasks[index];
			const description = oneLineDescription(task.description, task.task);
			// Dependencies have all succeeded by the time this runs, so every
			// placeholder a valid graph can resolve is already in `outputs`.
			const text = replaceOutputPlaceholders(task.task, outputs);
			try {
				const result = await runWithRetries(clampRetries(task.retries ?? params.retries), taskSignal, () =>
					runWorkerWithWriteMode(worktreeCtx, {
						defaultCwd,
						agents: routedAgents(task.role),
						diagnostics,
						agentName: task.agent,
						task: text,
						description,
						cwd: task.cwd,
						writeMode: task.writeMode,
						paths: task.paths,
						workerIndex: index,
						step: undefined,
						signal: taskSignal,
						onStart: () => setWorkerStatus(index, "running"),
						onCancelledResult: (cancelled) => setWorkerStatus(index, "cancelled", cancelled),
						onLifecycleFailure: reportLifecycleFailure,
						onUpdate: (partial) => {
							if (partial.details?.results[0]) {
								allResults[index] = partial.details.results[0];
								emitUpdate();
							}
						},
						makeDetails,
						parentSessionId,
						runtime: workerRuntime(index),
						invokeWorker,
					}),
				);
				resolveModelEffort(result);
				allResults[index] = result;
				const failed = isFailedResult(result);
				setWorkerStatus(index, failed ? "failed" : "completed", result);
				emitUpdate();
				if (!failed) {
					if (task.id) {
						outputs.set(
							task.id,
							truncateModelOutput(
								getFinalOutput(result.messages),
								settings.maxChainPreviousBytes,
								"was clipped before the dependent task",
							),
						);
					}
					successes += 1;
					if (quorum !== undefined && successes >= quorum && !quorumReached) {
						quorumReached = true;
						quorumController.abort();
					}
				}
				skipDependents(scheduler.markSettled(index, !failed), index);
			} catch (error) {
				// A worker stopped because the job already has the successes it asked
				// for did not fail; it was never allowed to finish.
				if (quorumReached && !workSignal.aborted) {
					const stopped = earlyFailure(
						task.agent,
						text,
						description,
						undefined,
						"cancelled",
						`Stopped: the job already reached its quorum of ${quorum} successful task(s).`,
					);
					allResults[index] = stopped;
					setWorkerStatus(index, "cancelled", stopped);
					skipDependents(scheduler.markSettled(index, false), index);
					emitUpdate();
					return;
				}
				setWorkerStatus(index, signal.aborted ? "cancelled" : "failed");
				throw budgetError() ?? error;
			}
		};

		// Dependency-aware dispatch: everything whose dependencies have succeeded
		// runs as soon as there is room, so an independent task never waits behind
		// an unrelated branch the way a wave-by-wave scheduler would make it.
		const inFlight = new Set<Promise<void>>();
		const launched: Promise<void>[] = [];
		const errors: unknown[] = [];
		while (true) {
			if (!quorumReached && !workSignal.aborted) {
				for (const index of scheduler.ready()) {
					if (inFlight.size >= MAX_CONCURRENCY) break;
					scheduler.markStarted(index);
					// Errors are collected rather than thrown here: a rejection with no
					// handler while siblings are still running would take down the process.
					const promise = runTask(index)
						.catch((error: unknown) => {
							errors.push(error);
						})
						.finally(() => {
							inFlight.delete(promise);
						});
					inFlight.add(promise);
					launched.push(promise);
				}
			}
			if (inFlight.size === 0) break;
			await Promise.race([...inFlight]);
		}
		await Promise.all(launched);

		// Anything never dispatched — the quorum was met, or the job was stopped
		// first — still needs a result, or it would be reported as still running.
		for (let index = 0; index < tasks.length; index++) {
			if (allResults[index].exitCode !== -1) continue;
			const task = tasks[index];
			const result = earlyFailure(
				task.agent,
				task.task,
				oneLineDescription(task.description, task.task),
				undefined,
				"cancelled",
				quorumReached
					? `Not started: the job already reached its quorum of ${quorum} successful task(s).`
					: "Not started: the job ended before this task could run.",
			);
			allResults[index] = result;
			setWorkerStatus(index, "cancelled", result);
		}
		if (errors.length) throw budgetError() ?? errors[0];

		const details = makeDetails(allResults);
		return {
			content: [{ type: "text", text: formatWorkflowContent(details) }],
			details,
			usage: aggregateResultUsage(allResults),
		};
	}

	let result: SingleResult;
	try {
		result = await runWithRetries(clampRetries(params.retries), workSignal, () =>
			runWorkerWithWriteMode(worktreeCtx, {
				defaultCwd,
				agents: routedAgents(params.role),
				diagnostics,
				agentName: params.agent!,
			task: params.task!,
			description: oneLineDescription(params.description, params.task!),
			cwd: params.cwd,
			writeMode: params.writeMode,
			paths: params.paths,
			workerIndex: 0,
			step: undefined,
			signal: workSignal,
			onStart: () => setWorkerStatus(0, "running"),
			onCancelledResult: (cancelled) => setWorkerStatus(0, "cancelled", cancelled),
			onLifecycleFailure: reportLifecycleFailure,
			onUpdate,
			makeDetails,
			parentSessionId,
				runtime: workerRuntime(0),
				invokeWorker,
			}),
		);
	} catch (error) {
		setWorkerStatus(0, signal.aborted ? "cancelled" : "failed");
		throw budgetError() ?? error;
	}
	resolveModelEffort(result);
	setWorkerStatus(0, isFailedResult(result) ? "failed" : "completed", result);
	const details = makeDetails([result]);
	return {
		content: [{ type: "text", text: formatWorkflowContent(details) }],
		details,
		usage: result.usage,
	};
}
