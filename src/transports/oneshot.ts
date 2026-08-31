/**
 * The print-mode worker transport: spawns one Pi child process per worker,
 * streams its JSONL message events, and resolves a SingleResult.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { Message } from "@earendil-works/pi-ai";
import type { AgentConfig, AgentDiagnostic, AgentEffort } from "../agents.ts";
import { resolveProcessFailure } from "../failures.ts";
import { appendBoundedTail } from "../output.ts";
import { processGroupExists, scheduleProcessAbortFallback, terminateProcessTree } from "../process-tree.ts";
import {
	aggregateUsage as aggregatePiUsage,
	collectUsage,
	emptyUsage,
	getFinalOutput,
	getResponseModel,
} from "../results.ts";
import type { WorkerTransport } from "./types.ts";
import { askChannelUsable, createTaskInput, createTemporaryPromptFile, createWorkerArgs } from "../worker-invocation.ts";
import { CHANNEL_ENV_VAR } from "../supervisor-channel.ts";
import { createWorkerSessionId } from "../worker-session-id.ts";
import type { OnUpdateCallback, SingleResult, SubagentDetails, WorkerRuntime } from "../workflow-types.ts";

export const CHILD_REPORTER_PATH = fileURLToPath(new URL("../child-reporter.ts", import.meta.url));
export const MAX_CONCURRENCY = 4;

export class AbortableSemaphore {
	private active = 0;
	private readonly limit: number;
	private readonly waiters: Array<{
		signal: AbortSignal;
		resolve: (release: () => void) => void;
		reject: (error: Error) => void;
		onAbort: () => void;
	}> = [];

	constructor(limit: number) {
		this.limit = limit;
	}

	async acquire(signal: AbortSignal): Promise<() => void> {
		if (signal.aborted) throw new Error("Subagent job was cancelled");
		if (this.active < this.limit) {
			this.active++;
			return this.makeRelease();
		}
		return new Promise<() => void>((resolve, reject) => {
			const waiter = {
				signal,
				resolve,
				reject,
				onAbort: () => {
					const index = this.waiters.indexOf(waiter);
					if (index >= 0) this.waiters.splice(index, 1);
					reject(new Error("Subagent job was cancelled"));
				},
			};
			signal.addEventListener("abort", waiter.onAbort, { once: true });
			this.waiters.push(waiter);
		});
	}

	private makeRelease(): () => void {
		let released = false;
		return () => {
			if (released) return;
			released = true;
			while (this.waiters.length) {
				const waiter = this.waiters.shift()!;
				waiter.signal.removeEventListener("abort", waiter.onAbort);
				if (waiter.signal.aborted) continue;
				waiter.resolve(this.makeRelease());
				return;
			}
			this.active--;
		};
	}
}

const processSlots = new AbortableSemaphore(MAX_CONCURRENCY);

export async function mapWithConcurrencyLimit<TIn, TOut>(
	items: TIn[],
	concurrency: number,
	fn: (item: TIn, index: number) => Promise<TOut>,
): Promise<TOut[]> {
	if (items.length === 0) return [];
	const results: TOut[] = new Array(items.length);
	let nextIndex = 0;
	const workers = new Array(Math.max(1, Math.min(concurrency, items.length))).fill(null).map(async () => {
		while (true) {
			const index = nextIndex++;
			if (index >= items.length) return;
			results[index] = await fn(items[index], index);
		}
	});
	const settled = await Promise.allSettled(workers);
	const rejected = settled.find((result): result is PromiseRejectedResult => result.status === "rejected");
	if (rejected) throw rejected.reason;
	return results;
}

export function getPiInvocation(args: string[], piCommand?: string): { command: string; args: string[] } {
	if (piCommand) return { command: piCommand, args };
	const currentScript = process.argv[1];
	const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
	if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}
	const execName = path.basename(process.execPath).toLowerCase();
	if (!/^(node|bun)(\.exe)?$/.test(execName)) return { command: process.execPath, args };
	return { command: "pi", args };
}

export async function runSingleAgent(
	defaultCwd: string,
	agents: AgentConfig[],
	diagnostics: AgentDiagnostic[],
	agentName: string,
	task: string,
	description: string,
	cwd: string | undefined,
	step: number | undefined,
	signal: AbortSignal,
	onStart: () => void,
	onCancelledResult: (result: SingleResult) => void,
	onLifecycleFailure: (message: string) => void,
	onUpdate: OnUpdateCallback | undefined,
	makeDetails: (results: SingleResult[]) => SubagentDetails,
	parentSessionId: string | undefined,
	runtime: WorkerRuntime,
): Promise<SingleResult> {
	const settings = runtime.settings;
	const agent = agents.find((candidate) => candidate.name === agentName);
	if (!agent) {
		const diagnostic = diagnostics.find((candidate) => candidate.agentName === agentName);
		const available = agents.map((candidate) => `"${candidate.name}"`).join(", ") || "none";
		const discoveryWarning = diagnostics.length
			? ` ${diagnostics.length} agent definition${diagnostics.length === 1 ? " was" : "s were"} invalid; first warning (${diagnostics[0].filePath}): ${diagnostics[0].message}`
			: "";
		const message = diagnostic
			? `Invalid configuration for agent "${agentName}" (${diagnostic.filePath}): ${diagnostic.message}`
			: `Unknown agent: "${agentName}". Available agents: ${available}.${discoveryWarning}`;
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
			failure: { kind: diagnostic ? "config" : "unknown-agent", message, exitCode: 1 },
			step,
		};
	}

	const workerCwd = cwd ?? defaultCwd;
	// A channel is only usable when the child will actually have tools; with
	// --no-tools the reporter's ask tool is filtered away, so we neither export
	// the directory nor claim the child can reach us. Decided before the session
	// id because the channel adds a tool, and so changes cache identity.
	const askChannelDir = askChannelUsable(agent.tools) ? runtime.askChannelDir : undefined;
	const sessionId = createWorkerSessionId({
		cwd: workerCwd,
		parentSessionId,
		agentName: agent.name,
		systemPrompt: agent.systemPrompt,
		model: agent.model,
		tools: agent.tools,
		askChannel: askChannelDir !== undefined,
	});
	let promptFile: Awaited<ReturnType<typeof createTemporaryPromptFile>>;
	const currentResult: SingleResult = {
		agent: agentName,
		agentSource: agent.source,
		task,
		description,
		exitCode: -1,
		messages: [],
		stderr: "",
		usage: emptyUsage(),
		turns: 0,
		requestedModel: agent.model,
		requestedEffort: agent.effort,
		step,
	};
	const emitUpdate = () => {
		onUpdate?.({
			content: [{ type: "text", text: getFinalOutput(currentResult.messages) || "(running...)" }],
			details: makeDetails([currentResult]),
		});
	};

	let retainedMessageBytes = 0;
	let evictedUsage = emptyUsage();
	const measureMessage = (message: Message): number => {
		try {
			return Buffer.byteLength(JSON.stringify(message), "utf8");
		} catch {
			return 0;
		}
	};
	/**
	 * A child transcript grows without limit. Retain the newest messages within
	 * a byte budget, evicting tool results first and folding their usage into a
	 * separate total so accounting survives the eviction. Assistant messages are
	 * never evicted, which keeps both the turn count and the final response.
	 */
	const retainMessage = (message: Message) => {
		currentResult.messages.push(message);
		retainedMessageBytes += measureMessage(message);
		for (let index = 0; index < currentResult.messages.length - 1; index++) {
			if (retainedMessageBytes <= settings.maxMessageBytes) break;
			const candidate = currentResult.messages[index];
			if (candidate.role !== "toolResult") continue;
			retainedMessageBytes -= measureMessage(candidate);
			if (candidate.usage) evictedUsage = aggregatePiUsage([evictedUsage, candidate.usage]);
			currentResult.messages.splice(index, 1);
			index--;
		}
	};

	try {
		promptFile = await createTemporaryPromptFile(agent.name, agent.systemPrompt);
		const args = createWorkerArgs({
			sessionId,
			reporterPath: CHILD_REPORTER_PATH,
			model: agent.model,
			effort: agent.effort,
			tools: agent.tools,
			promptFile: promptFile?.path,
			askChannel: askChannelDir !== undefined,
		});
		if (signal.aborted) throw new Error("Subagent was aborted");

		const releaseProcessSlot = await processSlots.acquire(signal);
		onStart();
		let exit: { code: number; signal?: NodeJS.Signals };
		try {
			exit = await new Promise<{ code: number; signal?: NodeJS.Signals }>((resolve) => {
				const invocation = getPiInvocation(args, settings.piCommand);
				const proc = spawn(invocation.command, invocation.args, {
					cwd: workerCwd,
					detached: process.platform !== "win32",
					shell: false,
					stdio: ["pipe", "pipe", "pipe", "pipe"],
					env: askChannelDir ? { ...process.env, [CHANNEL_ENV_VAR]: askChannelDir } : process.env,
				});
				try {
					if (proc.pid) runtime.onSpawn?.(proc.pid, sessionId);
				} catch {
					// Lease bookkeeping must never change a worker's outcome.
				}
			let buffer = "";
			let metadataBuffer = "";
			let settled = false;
			let killTimer: ReturnType<typeof setTimeout> | undefined;
			let abortFallbackTimer: ReturnType<typeof setTimeout> | undefined;
			let groupPollTimer: ReturnType<typeof setTimeout> | undefined;
			let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
			let windowsTreeTerminationFailed = false;

			const finish = (code: number, exitSignal?: NodeJS.Signals) => {
				if (settled) return;
				settled = true;
				if (killTimer) clearTimeout(killTimer);
				if (abortFallbackTimer) clearTimeout(abortFallbackTimer);
				if (groupPollTimer) clearTimeout(groupPollTimer);
				if (deadlineTimer) clearTimeout(deadlineTimer);
				signal.removeEventListener("abort", abortProcess);
				try {
					runtime.onExit?.();
				} catch {
					// Lease bookkeeping must never change a worker's outcome.
				}
				resolve({ code, signal: exitSignal });
			};
			const waitForAbortedProcessGroup = (code: number, exitSignal?: NodeJS.Signals) => {
				const processTreeGone = !proc.pid || !processGroupExists(proc.pid);
				if (!windowsTreeTerminationFailed && processTreeGone) {
					finish(code, exitSignal);
					return;
				}
				groupPollTimer = setTimeout(() => waitForAbortedProcessGroup(code, exitSignal), 50);
			};
			const terminate = (terminationSignal: NodeJS.Signals) => {
				if (process.platform === "win32") windowsTreeTerminationFailed = true;
				terminateProcessTree(proc, terminationSignal, {
					onTaskkillResult: (succeeded) => {
						windowsTreeTerminationFailed = !succeeded;
					},
				});
			};
			const escalateTermination = () => {
				terminate("SIGTERM");
				if (killTimer) clearTimeout(killTimer);
				killTimer = setTimeout(() => {
					if (!settled) terminate("SIGKILL");
				}, 5000);
			};
			const abortProcess = () => {
				escalateTermination();
				abortFallbackTimer = scheduleProcessAbortFallback(proc, () => {
					if (!settled) {
						onLifecycleFailure(
							"Subagent cancellation timed out after taskkill/process-group and direct SIGKILL attempts; process-tree termination could not be confirmed.",
						);
						finish(-1, "SIGKILL");
					}
				});
			};
			const processLine = (line: string) => {
				if (!line.trim()) return;
				let event: any;
				try {
					event = JSON.parse(line);
				} catch {
					return;
				}
				if (event.type === "message_end" && event.message) {
					const message = event.message as Message;
					retainMessage(message);
					if (message.role === "assistant") {
						currentResult.turns++;
						currentResult.usage = aggregatePiUsage([currentResult.usage, message.usage]);
						currentResult.selectedProvider ??= message.provider;
						currentResult.selectedModel ??= message.model;
						currentResult.provider = message.provider;
						currentResult.model = getResponseModel(message);
						currentResult.stopReason = message.stopReason;
						if (message.errorMessage) currentResult.errorMessage = message.errorMessage;
					}
					emitUpdate();
					reportUsage();
				} else if (event.type === "tool_result_end" && event.message) {
					const message = event.message as Message;
					retainMessage(message);
					if (message.role === "toolResult" && message.usage) {
						currentResult.usage = aggregatePiUsage([currentResult.usage, message.usage]);
					}
					emitUpdate();
					reportUsage();
				}
			};

				/**
				 * A budget breach is handled exactly like the wall-clock deadline: the
				 * worker records why it is dying before anything kills it, so the result
				 * carries a concrete reason instead of a bare cancellation.
				 */
				const reportUsage = () => {
					if (settled) return;
					let breachMessage: string | undefined;
					try {
						breachMessage = runtime.onUsage?.(currentResult.usage, currentResult.turns);
					} catch {
						// Budget accounting must never change a worker's outcome.
						return;
					}
					if (!breachMessage) return;
					currentResult.failure ??= { kind: "budget", message: breachMessage };
					escalateTermination();
				};

				const processMetadataLine = (line: string) => {
					try {
						const metadata = JSON.parse(line) as {
							type?: string;
							provider?: string;
							model?: string;
							effort?: AgentEffort;
						};
						if (metadata.type !== "subagent-runtime") return;
						if (metadata.provider) {
							currentResult.selectedProvider = metadata.provider;
							currentResult.provider ??= metadata.provider;
						}
						if (metadata.model) {
							currentResult.selectedModel = metadata.model;
							currentResult.model ??= metadata.model;
						}
						if (metadata.effort) currentResult.effort = metadata.effort;
					} catch {
						// Ignore malformed optional runtime metadata.
					}
				};

				proc.stdout?.on("data", (data) => {
					buffer += data.toString();
					const lines = buffer.split("\n");
					buffer = lines.pop() || "";
					for (const line of lines) processLine(line);
				});
				proc.stderr?.on("data", (data) => {
					currentResult.stderr = appendBoundedTail(currentResult.stderr, data.toString(), settings.maxStderrBytes);
				});
				proc.stdio[3]?.on("data", (data) => {
					metadataBuffer += data.toString();
					const lines = metadataBuffer.split("\n");
					metadataBuffer = lines.pop() || "";
					for (const line of lines) processMetadataLine(line);
				});
				proc.on("close", (code, exitSignal) => {
					if (buffer.trim()) processLine(buffer);
					if (metadataBuffer.trim()) processMetadataLine(metadataBuffer);
					const resolvedCode = code ?? 1;
					const resolvedSignal = exitSignal ?? undefined;
					if (signal.aborted && (windowsTreeTerminationFailed || (proc.pid && processGroupExists(proc.pid)))) {
						waitForAbortedProcessGroup(resolvedCode, resolvedSignal);
					} else {
						finish(resolvedCode, resolvedSignal);
					}
				});
				proc.on("error", (error) => {
					currentResult.stderr = appendBoundedTail(currentResult.stderr, `${error.message}\n`, settings.maxStderrBytes);
					currentResult.failure = {
						kind: "spawn",
						message: `Failed to start subagent using "${invocation.command}": ${error.message}`,
					};
					finish(1);
				});
				// The task travels on stdin so it never appears in argv, where a
				// chained step's interpolated output could exceed ARG_MAX and leak
				// prompts into process listings.
				proc.stdin?.on("error", () => {
					// A child that exits before reading its prompt reports through close/error.
				});
				proc.stdin?.end(createTaskInput(task));
				if (settings.workerDeadlineMs > 0) {
					deadlineTimer = setTimeout(() => {
						if (settled) return;
						currentResult.failure ??= {
							kind: "timeout",
							message: `Subagent exceeded its ${Math.round(settings.workerDeadlineMs / 1000)}s deadline and was terminated.`,
						};
						escalateTermination();
					}, settings.workerDeadlineMs);
					deadlineTimer.unref?.();
				}
				signal.addEventListener("abort", abortProcess, { once: true });
				if (signal.aborted) abortProcess();
			});
		} finally {
			releaseProcessSlot();
		}

		currentResult.exitCode = exit.code;
		currentResult.exitSignal = exit.signal;
		const collected = collectUsage(currentResult.messages);
		currentResult.usage = aggregatePiUsage([collected.usage, evictedUsage]);
		currentResult.turns = collected.turns;
		if (signal.aborted) {
			// A reason already recorded (a breached budget, a spawn error) is more
			// useful than "cancelled" — the abort is how it died, not why.
			currentResult.failure ??= {
				kind: "cancelled",
				message: "Subagent was cancelled",
				exitCode: exit.code,
				signal: exit.signal,
			};
			onCancelledResult(currentResult);
			throw new Error("Subagent was cancelled");
		}
		currentResult.failure = resolveProcessFailure({
			existing: currentResult.failure,
			stopReason: currentResult.stopReason,
			errorMessage: currentResult.errorMessage,
			exitCode: exit.code,
			signal: exit.signal,
			stderr: currentResult.stderr,
		});
		return currentResult;
	} finally {
		if (promptFile) {
			try {
				await promptFile.cleanup();
			} catch {
				// Best-effort cleanup must not hide a child result or failure.
			}
		}
	}
}

/** Adapts runSingleAgent's positional call to the WorkerTransport contract. */
export const oneshotTransport: WorkerTransport = {
	run: (params) =>
		runSingleAgent(
			params.cwd,
			[params.agent],
			[],
			params.agent.name,
			params.task,
			params.description,
			params.cwd,
			params.step,
			params.signal,
			params.onStart,
			params.onCancelledResult,
			params.onLifecycleFailure,
			params.onUpdate,
			params.makeDetails,
			params.sessionId,
			params.runtime,
		),
};
