/**
 * The persistent-worker transport: launches `pi --mode rpc` once per worker
 * identity and reuses that child across later prompts instead of spawning a
 * fresh process per call (see transports/oneshot.ts for the one-shot
 * sibling). Prompts for a given worker are serialized: a second prompt is
 * never written to the child while an earlier one is still outstanding.
 *
 * Protocol reference: node_modules/@earendil-works/pi-coding-agent/docs/rpc.md.
 * Everything this file assumes about the wire protocol traces back to that
 * document (or, where noted, to pi-coding-agent's own RPC-mode source as a
 * cross-check) -- see the assumption notes on `createRpcWorkerArgs` and
 * `abortCurrentJob` for the two points the doc left underspecified.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { Message, Usage } from "@earendil-works/pi-ai";
import type { AgentConfig, AgentEffort } from "../agents.ts";
import { resolveProcessFailure, type FailureDetails } from "../failures.ts";
import { appendBoundedTail } from "../output.ts";
import { scheduleProcessAbortFallback, terminateProcessTree } from "../process-tree.ts";
import {
	aggregateUsage as aggregatePiUsage,
	collectUsage,
	emptyUsage,
	getFinalOutput,
	getResponseModel,
} from "../results.ts";
import { DEFAULT_SETTINGS, type SubagentSettings } from "../settings.ts";
import { CHILD_REPORTER_PATH, getPiInvocation } from "./oneshot.ts";
import type { WorkerCallParams, WorkerTransport } from "./types.ts";
import { createTaskInput, createTemporaryPromptFile, type TemporaryPromptFile } from "../worker-invocation.ts";
import { createWorkerSessionId } from "../worker-session-id.ts";
import type { OnUpdateCallback, SingleResult, SubagentDetails, WorkerRuntime } from "../workflow-types.ts";

/** How many recent protocol event types to retain for diagnostics on an unexpected child exit. */
const EVENT_RING_CAPACITY = 20;

/** SIGTERM-to-SIGKILL grace period, matching oneshot.ts's escalation timing. */
const KILL_GRACE_MS = 5000;

interface RpcWorkerInvocationConfig {
	sessionId: string;
	reporterPath: string;
	model?: string;
	effort?: string;
	tools?: string[];
	promptFile?: string;
}

/**
 * Build the persistent child's command line for `--mode rpc`, mirroring
 * worker-invocation.ts's createWorkerArgs (used for the one-shot `--mode
 * json` children) but without `-p`, which is a print-mode-only flag that
 * does not apply here.
 *
 * ASSUMPTION (rpc.md gap): the doc's "Common options" list for `pi --mode
 * rpc` names --provider, --model, --name, --no-session, and --session-dir,
 * but not --session-id, --thinking, --tools/--no-tools, or
 * --append-system-prompt. Cross-checking pi-coding-agent's own
 * cli/args.js confirms these are parsed as general CLI flags independent of
 * --mode (the same parser handles all modes), and --no-session plus
 * --session-id are explicitly supported together (an in-memory session
 * pinned to that id) per main.js's createSessionManager. Rather than
 * inventing rpc-specific syntax, this reuses exactly the flags oneshot.ts
 * already relies on for its own children. Flagged here, and in the report,
 * as the highest-risk assumption in this file.
 */
function createRpcWorkerArgs(config: RpcWorkerInvocationConfig): string[] {
	const args = [
		"--mode",
		"rpc",
		"--no-session",
		"--session-id",
		config.sessionId,
		"--no-extensions",
		"--no-skills",
		"--no-prompt-templates",
		"--no-context-files",
		"--extension",
		config.reporterPath,
	];
	if (config.model) args.push("--model", config.model);
	if (config.effort) args.push("--thinking", config.effort);
	if (config.tools !== undefined) {
		if (config.tools.length) args.push("--tools", config.tools.join(","));
		else args.push("--no-tools");
	}
	if (config.promptFile) args.push("--append-system-prompt", config.promptFile);
	return args;
}

function measureMessage(message: Message): number {
	try {
		return Buffer.byteLength(JSON.stringify(message), "utf8");
	} catch {
		return 0;
	}
}

/** Fixed-capacity tail of recent protocol event type names, for diagnostics on an unexpected exit. */
class EventRing {
	private items: string[] = [];
	private readonly capacity: number;
	constructor(capacity: number) {
		this.capacity = capacity;
	}
	push(item: string): void {
		this.items.push(item);
		if (this.items.length > this.capacity) this.items.shift();
	}
	clear(): void {
		this.items = [];
	}
	toArray(): string[] {
		return [...this.items];
	}
}

interface RpcJob {
	agent: AgentConfig;
	task: string;
	cwd: string;
	signal: AbortSignal;
	settings: SubagentSettings;
	runtime: WorkerRuntime;
	onStart: () => void;
	onCancelledResult: (result: SingleResult) => void;
	onLifecycleFailure: (message: string) => void;
	onUpdate: OnUpdateCallback | undefined;
	makeDetails: (results: SingleResult[]) => SubagentDetails;
	currentResult: SingleResult;
	retainedBytes: number;
	evictedUsage: Usage;
	requestId?: string;
	/** Resolves the caller's run() promise with a completed (possibly failed) result. */
	finish: (result: SingleResult) => void;
	/** Rejects the caller's run() promise -- the cancellation path, matching oneshot.ts's contract. */
	cancel: (error: Error) => void;
}

function buildInitialResult(params: WorkerCallParams): SingleResult {
	return {
		agent: params.agent.name,
		agentSource: params.agent.source,
		task: params.task,
		description: params.description,
		exitCode: -1,
		messages: [],
		stderr: "",
		usage: emptyUsage(),
		turns: 0,
		requestedModel: params.agent.model,
		requestedEffort: params.agent.effort,
		step: params.step,
	};
}

/** Evict toolResult messages first once a job's retained bytes exceed the configured cap, folding their usage aside. */
function evictOverflow(result: SingleResult, job: RpcJob, maxBytes: number): void {
	for (let index = 0; index < result.messages.length - 1; index++) {
		if (job.retainedBytes <= maxBytes) break;
		const candidate = result.messages[index];
		if (candidate.role !== "toolResult") continue;
		job.retainedBytes -= measureMessage(candidate);
		if (candidate.usage) job.evictedUsage = aggregatePiUsage([job.evictedUsage, candidate.usage]);
		result.messages.splice(index, 1);
		index--;
	}
}

/** One persistent `pi --mode rpc` child and the serialized queue of prompts sent to it. */
class RpcWorker {
	private proc: ChildProcess | undefined;
	private exited = true;
	private dead = false;
	private terminating = false;
	private readonly queue: RpcJob[] = [];
	private currentJob: RpcJob | undefined;
	private killTimer: ReturnType<typeof setTimeout> | undefined;
	private abortFallbackTimer: ReturnType<typeof setTimeout> | undefined;
	/** A cooperative stop lets the in-flight turn produce its final answer first. */
	private stopAfterCurrent = false;
	private stderrTail = "";
	private settings: SubagentSettings | undefined;
	private runtime: WorkerRuntime | undefined;
	private invocationCommand = "";
	private promptFileCleanup: (() => Promise<void>) | undefined;
	private metadataProvider: string | undefined;
	private metadataModel: string | undefined;
	private metadataEffort: AgentEffort | undefined;
	private readonly eventRing = new EventRing(EVENT_RING_CAPACITY);
	private stopWaiters: Array<() => void> = [];
	private readonly key: string;
	private readonly onRemove: (key: string) => void;

	constructor(key: string, onRemove: (key: string) => void) {
		this.key = key;
		this.onRemove = onRemove;
	}

	enqueue(params: WorkerCallParams): Promise<SingleResult> {
		if (params.signal.aborted) return Promise.reject(new Error("Subagent was aborted"));
		return new Promise<SingleResult>((resolvePromise, rejectPromise) => {
			let detach: () => void = () => {};
			const job: RpcJob = {
				agent: params.agent,
				task: params.task,
				cwd: params.cwd,
				signal: params.signal,
				settings: params.runtime.settings,
				runtime: params.runtime,
				onStart: params.onStart,
				onCancelledResult: params.onCancelledResult,
				onLifecycleFailure: params.onLifecycleFailure,
				onUpdate: params.onUpdate,
				makeDetails: params.makeDetails,
				currentResult: buildInitialResult(params),
				retainedBytes: 0,
				evictedUsage: emptyUsage(),
				finish: (result) => {
					detach();
					resolvePromise(result);
				},
				cancel: (error) => {
					detach();
					rejectPromise(error);
				},
			};
			const onAbort = () => this.handleJobAbort(job);
			detach = () => job.signal.removeEventListener("abort", onAbort);
			job.signal.addEventListener("abort", onAbort, { once: true });
			this.queue.push(job);
			this.pump();
		});
	}

	/**
	 * Inject a steering message into the turn that is running right now.
	 * Returns false when there is nothing in flight to steer: a steer queued
	 * against an idle worker would be silently swallowed by the child, so the
	 * caller is told to send a follow-up prompt instead.
	 */
	steer(text: string): boolean {
		if (this.dead || this.exited || !this.proc || !this.currentJob) return false;
		this.writeCommand({ id: randomUUID(), type: "steer", message: text });
		return true;
	}

	/** Terminate the process tree (if any) and settle every pending job. Idempotent. */
	async stop(): Promise<void> {
		if (this.dead) return;
		if (!this.proc) {
			this.stopBeforeSpawn();
			return;
		}
		if (this.exited) return;
		const completion = this.waitForStop();
		this.terminateSelf();
		await completion;
	}

	/**
	 * Ask an active turn to finish at its next safe boundary, then reap its
	 * process. Idle workers are reaped now. The returned promise always tracks
	 * actual process cleanup, not merely acceptance of the request.
	 */
	cooperativeStop(): { requested: boolean; completion: Promise<void> } {
		if (this.dead) return { requested: false, completion: Promise.resolve() };
		// Spawn preparation is asynchronous. Remember the request so the first
		// prompt is immediately steered once the child is ready, rather than
		// reporting a completed stop and leaking that just-starting child.
		if (!this.proc) {
			if (!this.currentJob) return { requested: false, completion: Promise.resolve() };
			this.stopAfterCurrent = true;
			return { requested: true, completion: new Promise<void>((resolve) => this.stopWaiters.push(resolve)) };
		}
		if (this.exited) return { requested: false, completion: Promise.resolve() };
		const completion = this.waitForStop();
		if (this.terminating || !this.currentJob) {
			this.terminateSelf();
			return { requested: false, completion };
		}
		this.stopAfterCurrent = true;
		this.steer("Please stop work and return your final response at the next safe boundary.");
		return { requested: true, completion };
	}

	private waitForStop(): Promise<void> {
		if (this.dead || this.exited) return Promise.resolve();
		return new Promise<void>((resolve) => this.stopWaiters.push(resolve));
	}

	// ------------------------------------------------------------------
	// Queue draining
	// ------------------------------------------------------------------

	private stopBeforeSpawn(): void {
		if (this.dead) return;
		this.dead = true;
		this.onRemove(this.key);
		const job = this.currentJob;
		this.currentJob = undefined;
		if (job) job.cancel(new Error("Subagent RPC worker was stopped before it could start."));
		for (const queuedJob of this.queue.splice(0)) queuedJob.cancel(new Error("Subagent RPC worker was stopped before it could start."));
		for (const resolve of this.stopWaiters.splice(0)) resolve();
	}

	private pump(): void {
		if (this.currentJob || this.dead) return;
		const job = this.queue.shift();
		if (!job) return;
		if (job.signal.aborted) {
			job.cancel(new Error("Subagent job was cancelled"));
			this.pump();
			return;
		}
		this.currentJob = job;
		void this.beginJob(job);
	}

	private async beginJob(job: RpcJob): Promise<void> {
		if (!this.proc || this.exited) {
			await this.spawnChild(job);
			if (this.currentJob !== job) return; // Settled already (e.g. spawn failure moved on).
		}
		if (this.currentJob !== job) return;
		if (job.signal.aborted) {
			// Aborted during the async spawn-prep window, before any command could be sent.
			this.abortCurrentJob();
			return;
		}
		job.onStart();
		this.sendPrompt(job);
	}

	// ------------------------------------------------------------------
	// Spawning
	// ------------------------------------------------------------------

	private async spawnChild(job: RpcJob): Promise<void> {
		if (this.dead) return;
		let promptFile: TemporaryPromptFile | undefined;
		try {
			promptFile = await createTemporaryPromptFile(job.agent.name, job.agent.systemPrompt);
		} catch (error) {
			this.settleSpawnFailure(
				job,
				`Failed to prepare the subagent's system prompt: ${error instanceof Error ? error.message : String(error)}`,
			);
			return;
		}
		if (this.dead) {
			await promptFile?.cleanup();
			return;
		}
		this.promptFileCleanup = promptFile?.cleanup;
		const args = createRpcWorkerArgs({
			sessionId: this.key,
			reporterPath: CHILD_REPORTER_PATH,
			model: job.agent.model,
			effort: job.agent.effort,
			tools: job.agent.tools,
			promptFile: promptFile?.path,
		});
		const invocation = getPiInvocation(args, job.settings.piCommand);
		this.invocationCommand = invocation.command;
		this.settings = job.settings;
		const proc = spawn(invocation.command, invocation.args, {
			cwd: job.cwd,
			detached: process.platform !== "win32",
			shell: false,
			stdio: ["pipe", "pipe", "pipe", "pipe"],
		});
		this.proc = proc;
		this.exited = false;
		this.runtime = job.runtime;
		try {
			if (proc.pid) job.runtime.onSpawn?.(proc.pid, this.key);
		} catch {
			// Lease bookkeeping must never change a worker's outcome.
		}
		this.attachListeners(proc);
	}

	private settleSpawnFailure(job: RpcJob, message: string): void {
		this.currentJob = undefined;
		const result = this.finalizeResult(job);
		result.exitCode = 1;
		result.failure = { kind: "spawn", message };
		job.finish(result);
		// Nothing was spawned; this instance is unusable, so a future call spawns fresh.
		this.dead = true;
		this.onRemove(this.key);
		for (const queuedJob of this.queue.splice(0)) {
			queuedJob.cancel(new Error("Subagent RPC worker could not start."));
		}
		for (const resolve of this.stopWaiters.splice(0)) resolve();
	}

	private attachListeners(proc: ChildProcess): void {
		let stdoutBuffer = "";
		let metadataBuffer = "";
		proc.stdout?.on("data", (data) => {
			stdoutBuffer += data.toString();
			const lines = stdoutBuffer.split("\n");
			stdoutBuffer = lines.pop() ?? "";
			for (const line of lines) this.handleLine(line);
		});
		proc.stderr?.on("data", (data) => {
			this.stderrTail = appendBoundedTail(
				this.stderrTail,
				data.toString(),
				this.settings?.maxStderrBytes ?? DEFAULT_SETTINGS.maxStderrBytes,
			);
		});
		proc.stdio[3]?.on("data", (data) => {
			metadataBuffer += data.toString();
			const lines = metadataBuffer.split("\n");
			metadataBuffer = lines.pop() ?? "";
			for (const line of lines) this.handleMetadataLine(line);
		});
		proc.stdin?.on("error", () => {
			// A child that can no longer accept writes surfaces through close/error instead.
		});
		proc.on("close", (code, signal) => {
			if (stdoutBuffer.trim()) this.handleLine(stdoutBuffer);
			if (metadataBuffer.trim()) this.handleMetadataLine(metadataBuffer);
			this.handleClose(code ?? 1, signal ?? undefined);
		});
		proc.on("error", (error) => {
			if (this.currentJob) {
				this.currentJob.currentResult.failure = {
					kind: "spawn",
					message: `Failed to start subagent RPC worker using "${this.invocationCommand}": ${error.message}`,
				};
			}
			this.handleClose(1, undefined);
		});
	}

	// ------------------------------------------------------------------
	// Protocol I/O
	// ------------------------------------------------------------------

	private writeCommand(command: Record<string, unknown>): void {
		try {
			this.proc?.stdin?.write(`${JSON.stringify(command)}\n`);
		} catch {
			// A dead/dying child surfaces through close/error instead of a write exception.
		}
	}

	private sendPrompt(job: RpcJob): void {
		const requestId = randomUUID();
		job.requestId = requestId;
		this.eventRing.clear();
		this.writeCommand({ id: requestId, type: "prompt", message: createTaskInput(job.task) });
		if (this.stopAfterCurrent) {
			this.writeCommand({ id: randomUUID(), type: "steer", message: "Please stop work and return your final response at the next safe boundary." });
		}
	}

	/** A malformed line must never crash the parent: skip anything that isn't a JSON object. */
	private handleLine(line: string): void {
		if (!line.trim()) return;
		let event: any;
		try {
			event = JSON.parse(line);
		} catch {
			return;
		}
		if (!event || typeof event.type !== "string") return;
		this.eventRing.push(event.type);
		if (event.type === "response") {
			this.handleResponse(event);
			return;
		}
		if (!this.currentJob) return;
		if (event.type === "message_end" && event.message) {
			this.handleMessageEnd(event.message as Message);
		} else if (event.type === "agent_settled") {
			this.handleAgentSettled();
		}
	}

	private handleMetadataLine(line: string): void {
		try {
			const metadata = JSON.parse(line) as { type?: string; provider?: string; model?: string; effort?: AgentEffort };
			if (metadata.type !== "subagent-runtime") return;
			if (metadata.provider) this.metadataProvider = metadata.provider;
			if (metadata.model) this.metadataModel = metadata.model;
			if (metadata.effort) this.metadataEffort = metadata.effort;
		} catch {
			// Ignore malformed optional runtime metadata.
		}
	}

	private handleResponse(event: any): void {
		if (event.command !== "prompt") return; // Responses to our own "abort" commands need no handling.
		const job = this.currentJob;
		if (!job || event.id !== job.requestId) return;
		if (event.success === false) {
			const message = typeof event.error === "string" && event.error ? event.error : "The RPC prompt command was rejected.";
			this.failCurrentJob({ kind: "model", message, exitCode: 1 });
		}
		// success: true only means the prompt was accepted; completion is signaled by agent_settled.
	}

	private handleMessageEnd(message: Message): void {
		const job = this.currentJob;
		if (!job) return;
		const result = job.currentResult;
		result.messages.push(message);
		job.retainedBytes += measureMessage(message);
		evictOverflow(result, job, job.settings.maxMessageBytes);
		if (message.role === "assistant") {
			result.turns++;
			result.usage = aggregatePiUsage([result.usage, message.usage]);
			result.selectedProvider ??= message.provider;
			result.selectedModel ??= message.model;
			result.provider = message.provider;
			result.model = getResponseModel(message);
			result.stopReason = message.stopReason;
			if (message.errorMessage) result.errorMessage = message.errorMessage;
		} else if (message.role === "toolResult" && message.usage) {
			result.usage = aggregatePiUsage([result.usage, message.usage]);
		}
		this.emitUpdate(job);
	}

	private emitUpdate(job: RpcJob): void {
		job.onUpdate?.({
			content: [{ type: "text", text: getFinalOutput(job.currentResult.messages) || "(running...)" }],
			details: job.makeDetails([job.currentResult]),
		});
	}

	// ------------------------------------------------------------------
	// Job completion
	// ------------------------------------------------------------------

	private finalizeResult(job: RpcJob): SingleResult {
		const result = job.currentResult;
		const collected = collectUsage(result.messages);
		result.usage = aggregatePiUsage([collected.usage, job.evictedUsage]);
		result.turns = collected.turns;
		result.stderr = this.stderrTail;
		if (this.metadataProvider) {
			result.selectedProvider = this.metadataProvider;
			result.provider ??= this.metadataProvider;
		}
		if (this.metadataModel) {
			result.selectedModel = this.metadataModel;
			result.model ??= this.metadataModel;
		}
		if (this.metadataEffort) result.effort = this.metadataEffort;
		return result;
	}

	private handleAgentSettled(): void {
		const job = this.currentJob;
		if (!job) return;
		this.currentJob = undefined;
		const result = this.finalizeResult(job);
		result.exitCode = 0;
		result.failure = resolveProcessFailure({
			existing: result.failure,
			stopReason: result.stopReason,
			errorMessage: result.errorMessage,
			exitCode: 0,
			signal: undefined,
			stderr: this.stderrTail,
		});
		job.finish(result);
		if (this.stopAfterCurrent) this.terminateSelf();
		else this.pump();
	}

	private failCurrentJob(failure: FailureDetails): void {
		const job = this.currentJob;
		if (!job) return;
		this.currentJob = undefined;
		const result = this.finalizeResult(job);
		result.exitCode = failure.exitCode ?? 1;
		result.failure = failure;
		job.finish(result);
		if (this.stopAfterCurrent) this.terminateSelf();
		else this.pump();
	}

	private finalizeDeath(code: number, signal?: NodeJS.Signals): void {
		if (this.dead) return;
		this.dead = true;
		try {
			this.runtime?.onExit?.();
		} catch {
			// Lease bookkeeping must never change a worker's outcome.
		}
		this.onRemove(this.key);
		const job = this.currentJob;
		this.currentJob = undefined;
		if (job) {
			if (job.signal.aborted) this.resolveCancelled(job, code, signal);
			else this.resolveUnexpectedExit(job, code, signal);
		}
		for (const queuedJob of this.queue.splice(0)) {
			queuedJob.cancel(new Error("Subagent RPC worker exited before this prompt could be sent."));
		}
		try {
			void this.promptFileCleanup?.();
		} catch {
			// Best-effort cleanup must not hide a child result or failure.
		}
		for (const resolve of this.stopWaiters.splice(0)) resolve();
	}

	private resolveCancelled(job: RpcJob, code: number, signal?: NodeJS.Signals): void {
		const result = this.finalizeResult(job);
		result.exitCode = code;
		result.exitSignal = signal;
		result.failure = { kind: "cancelled", message: "Subagent was cancelled", exitCode: code, signal };
		job.onCancelledResult(result);
		job.cancel(new Error("Subagent was cancelled"));
	}

	private resolveUnexpectedExit(job: RpcJob, code: number, signal?: NodeJS.Signals): void {
		const result = this.finalizeResult(job);
		result.exitCode = code;
		result.exitSignal = signal;
		const recentEvents = this.eventRing.toArray().join(", ") || "none";
		result.failure = resolveProcessFailure({
			existing: result.failure,
			stopReason: result.stopReason,
			errorMessage: result.errorMessage,
			exitCode: code,
			signal,
			stderr: this.stderrTail,
		}) ?? {
			kind: "exit",
			message: `Subagent RPC worker exited unexpectedly${signal ? ` (signal ${signal})` : ""} while a prompt was in flight. Recent events: ${recentEvents}.`,
			exitCode: code,
			signal,
		};
		job.finish(result);
	}

	// ------------------------------------------------------------------
	// Abort / termination
	// ------------------------------------------------------------------

	private handleJobAbort(job: RpcJob): void {
		if (this.currentJob === job) {
			this.abortCurrentJob();
			return;
		}
		const index = this.queue.indexOf(job);
		if (index >= 0) {
			this.queue.splice(index, 1);
			job.cancel(new Error("Subagent job was cancelled"));
		}
	}

	/**
	 * ASSUMPTION (rpc.md gap): the doc's `abort` command stops the current
	 * agent turn but says nothing about the process itself, and
	 * pi-coding-agent's rpc-mode.js confirms the child stays alive after
	 * handling it. A persistent worker's lease must not survive its caller's
	 * cancellation, though, so this sends the protocol abort message
	 * best-effort (for a clean in-agent stop) and unconditionally also tears
	 * down the process tree via the same SIGTERM/SIGKILL escalation as
	 * oneshot.ts. A later run() for the same worker identity spawns fresh.
	 */
	private abortCurrentJob(): void {
		if (!this.proc) {
			this.stopBeforeSpawn();
			return;
		}
		this.writeCommand({ type: "abort" });
		this.terminateSelf();
	}

	private terminateSelf(): void {
		if (!this.proc || this.exited || this.terminating) return;
		this.terminating = true;
		terminateProcessTree(this.proc, "SIGTERM");
		this.killTimer = setTimeout(() => {
			if (!this.exited && this.proc) terminateProcessTree(this.proc, "SIGKILL");
		}, KILL_GRACE_MS);
		this.killTimer.unref?.();
		this.abortFallbackTimer = scheduleProcessAbortFallback(this.proc, () => {
			if (this.exited) return;
			this.currentJob?.onLifecycleFailure(
				"Subagent RPC worker termination timed out after taskkill/process-group and direct SIGKILL attempts; process-tree termination could not be confirmed.",
			);
			this.handleClose(-1, "SIGKILL");
		});
	}

	private handleClose(code: number, signal?: NodeJS.Signals): void {
		this.exited = true;
		if (this.killTimer) {
			clearTimeout(this.killTimer);
			this.killTimer = undefined;
		}
		if (this.abortFallbackTimer) {
			clearTimeout(this.abortFallbackTimer);
			this.abortFallbackTimer = undefined;
		}
		this.finalizeDeath(code, signal);
	}

}

/**
 * Persistent-worker implementation of WorkerTransport: one `pi --mode rpc`
 * child per distinct worker identity (derived the same way oneshot.ts
 * derives its --session-id, via createWorkerSessionId), reused across
 * prompts until explicitly stopped or the session shuts down.
 */
export class RpcWorkerTransport implements WorkerTransport {
	private readonly workers = new Map<string, RpcWorker>();

	constructor() {}

	async run(params: WorkerCallParams): Promise<SingleResult> {
		const key = createWorkerSessionId({
			cwd: params.cwd,
			parentSessionId: params.sessionId,
			agentName: params.agent.name,
			systemPrompt: params.agent.systemPrompt,
			model: params.agent.model,
			tools: params.agent.tools,
		});
		return this.getOrCreateWorker(key).enqueue(params);
	}

	/**
	 * Steer whichever of this transport's workers is mid-turn. A keepAlive job
	 * owns one transport with a single worker, so "whichever" is unambiguous
	 * there; returns false when no worker is currently running a turn.
	 */
	steer(text: string): boolean {
		for (const worker of this.workers.values()) {
			if (worker.steer(text)) return true;
		}
		return false;
	}

	/** Stop every live worker, terminating each process tree. Safe to call repeatedly. */
	async stopAll(): Promise<void> {
		await Promise.all(Array.from(this.workers.values()).map((worker) => worker.stop()));
	}

	/** Request cooperative termination for active turns and return their cleanup promise. */
	cooperativeStopAll(): { requested: boolean; completion: Promise<void> } {
		const stops = Array.from(this.workers.values()).map((worker) => worker.cooperativeStop());
		return { requested: stops.some((stop) => stop.requested), completion: Promise.all(stops.map((stop) => stop.completion)).then(() => undefined) };
	}

	private getOrCreateWorker(key: string): RpcWorker {
		const existing = this.workers.get(key);
		if (existing) return existing;
		const worker = new RpcWorker(key, (deadKey) => {
			if (this.workers.get(deadKey) === worker) this.workers.delete(deadKey);
		});
		this.workers.set(key, worker);
		return worker;
	}
}

export const rpcTransport: WorkerTransport = new RpcWorkerTransport();
