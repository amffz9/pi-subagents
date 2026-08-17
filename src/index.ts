/**
 * Subagent Tool - delegate work to isolated Pi processes.
 *
 * Background execution is the default. Each invocation gets a session-scoped
 * job ID, remains visible in the TUI, and reports completion back to the main
 * agent. Set background: false for the synchronous fallback.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { Message, StopReason, Usage } from "@earendil-works/pi-ai";
import { StringEnum } from "@earendil-works/pi-ai";
import {
	CONFIG_DIR_NAME,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	getMarkdownTheme,
	keyHint,
} from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Text } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import { canUseAgentScope } from "./access-policy.ts";
import { type AgentConfig, type AgentDiagnostic, type AgentEffort, type AgentScope, discoverAgents } from "./agents.ts";
import {
	BACKGROUND_USAGE_ENTRY_TYPE,
	BackgroundUsageLedger,
	type BackgroundUsageSnapshot,
} from "./background-usage.ts";
import {
	SubagentJobManager,
	type SubagentJob,
	type SubagentJobMode,
	type SubagentWorker,
	type SubagentWorkerStatus,
} from "./jobs.ts";
import { selectDisplayEffort } from "./effort.ts";
import { resolveBackgroundPolicy } from "./execution-policy.ts";
import { type FailureDetails, resolveProcessFailure } from "./failures.ts";
import { processGroupExists, scheduleProcessAbortFallback, terminateProcessTree } from "./process-tree.ts";
import { DistributedPreviewComponent, HeightLimitedComponent } from "./rendering.ts";
import { formatResponsePageForRetrieval, getResponsePage, MAX_RESPONSE_PAGE_BYTES } from "./response-pages.ts";
import {
	aggregateUsage as aggregatePiUsage,
	collectUsage,
	emptyUsage,
	getFinalOutput,
	getResponseModel,
	tailOutputLines,
} from "./results.ts";
import { truncateModelOutput } from "./output.ts";
import { formatWorkflowResponse, replacePreviousPlaceholder } from "./workflow-content.ts";
import { createWorkerSessionId } from "./worker-session-id.ts";
import { createTemporaryPromptFile, createWorkerArgs } from "./worker-invocation.ts";

const MAX_PARALLEL_TASKS = 8;
const MAX_CONCURRENCY = 4;
const COMPLETION_OUTPUT_CAP = 50 * 1024;
const DESCRIPTION_LIMIT = 80;
const COMPLETION_MESSAGE_TYPE = "subagent-completion";
const STATUS_ID = "subagents";
const WIDGET_ID = "subagents-running";
const EXPANDED_MAX_ROWS = 24;
const RETRIEVAL_FRAMING_RESERVE = 512;
const RETRIEVAL_RESPONSE_LINE_LIMIT = 1996;
const CHILD_REPORTER_PATH = fileURLToPath(new URL("./child-reporter.ts", import.meta.url));

interface SingleResult {
	agent: string;
	agentSource: "user" | "project" | "unknown";
	task: string;
	description: string;
	exitCode: number;
	exitSignal?: NodeJS.Signals;
	messages: Message[];
	stderr: string;
	usage: Usage;
	turns: number;
	/** Actual provider/model reported by the response, including provider routing. */
	provider?: string;
	model?: string;
	/** Runtime-selected model used to resolve model-specific effort mappings. */
	selectedProvider?: string;
	selectedModel?: string;
	requestedModel?: string;
	requestedEffort?: AgentEffort;
	effort?: AgentEffort;
	modelEffort?: string;
	stopReason?: StopReason;
	errorMessage?: string;
	failure?: FailureDetails;
	step?: number;
}

interface SubagentDetails {
	jobId?: string;
	mode: SubagentJobMode;
	agentScope: AgentScope;
	projectAgentsDir: string | null;
	workflowStatus: "running" | "completed" | "failed" | "cancelled";
	failureReason?: string;
	results: SingleResult[];
}

type SubagentToolResult = AgentToolResult<SubagentDetails>;

interface SubagentResponseDetails {
	jobId: string;
	worker?: number;
	status?: SubagentWorkerStatus;
	byteStart?: number;
	byteEnd?: number;
	byteTotal?: number;
	hasMore?: boolean;
	isError?: boolean;
}

type SubagentResponseToolResult = AgentToolResult<SubagentResponseDetails>;

interface CompletionMessageDetails {
	jobId: string;
	status: SubagentJob<SubagentToolResult, SingleResult>["status"];
	mode: SubagentJobMode;
	description: string;
	startedAt: number;
	finishedAt?: number;
	result?: SubagentDetails;
	error?: string;
}

function oneLineDescription(description: string | undefined, task: string): string {
	const source = description?.trim() || task;
	const oneLine = source.replace(/\s+/g, " ").trim() || "Delegated task";
	return oneLine.length > DESCRIPTION_LIMIT ? `${oneLine.slice(0, DESCRIPTION_LIMIT - 1).trimEnd()}…` : oneLine;
}

function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1000000).toFixed(1)}M`;
}

function formatUsageStats(usage: Usage, turns = 0, model?: string, effort?: string): string {
	const parts: string[] = [];
	if (turns) parts.push(`${turns} turn${turns > 1 ? "s" : ""}`);
	parts.push(`↑${formatTokens(usage.input)}`, `↓${formatTokens(usage.output)}`);
	if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
	if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
	parts.push(`tok:${formatTokens(usage.totalTokens)}`);
	if (usage.cost.total) parts.push(`$${usage.cost.total.toFixed(4)}`);
	if (model) parts.push(effort ? `${model}:${effort}` : model);
	else if (effort) parts.push(`effort:${effort}`);
	return parts.join(" ");
}

function aggregateResultUsage(results: SingleResult[]): Usage {
	return aggregatePiUsage(results.map((result) => result.usage));
}

function isFailedResult(result: SingleResult): boolean {
	return result.failure !== undefined;
}

function getResultOutput(result: SingleResult): string {
	return getFinalOutput(result.messages) || (result.failure ? result.failure.message : "(no output)");
}

function getWorkflowFailureReason(result: SubagentToolResult): string | undefined {
	return result.details?.failureReason ?? result.details?.results.find(isFailedResult)?.failure?.message;
}

function formatWorkflowContent(details: SubagentDetails, byteLimit = COMPLETION_OUTPUT_CAP): string {
	return formatWorkflowResponse(
		details.mode,
		details.results.map((result, index) => ({
			agent: result.agent,
			step: result.step,
			response: getResultOutput(result),
			failureReason: result.failure?.message,
			retrievalHint:
				details.mode === "parallel" && details.jobId
					? `Full response: call subagent_result with jobId ${details.jobId} and worker ${index + 1}`
					: undefined,
		})),
		byteLimit,
		details.failureReason,
	);
}

class AbortableSemaphore {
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

async function mapWithConcurrencyLimit<TIn, TOut>(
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

function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
	if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}
	const execName = path.basename(process.execPath).toLowerCase();
	if (!/^(node|bun)(\.exe)?$/.test(execName)) return { command: process.execPath, args };
	return { command: "pi", args };
}

type OnUpdateCallback = (partial: SubagentToolResult) => void;

async function runSingleAgent(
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
): Promise<SingleResult> {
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
	const sessionId = createWorkerSessionId({
		cwd: workerCwd,
		parentSessionId,
		agentName: agent.name,
		systemPrompt: agent.systemPrompt,
		model: agent.model,
		tools: agent.tools,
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

	try {
		promptFile = await createTemporaryPromptFile(agent.name, agent.systemPrompt);
		const args = createWorkerArgs({
			sessionId,
			reporterPath: CHILD_REPORTER_PATH,
			model: agent.model,
			effort: agent.effort,
			tools: agent.tools,
			promptFile: promptFile?.path,
			task,
		});
		if (signal.aborted) throw new Error("Subagent was aborted");

		const releaseProcessSlot = await processSlots.acquire(signal);
		onStart();
		let exit: { code: number; signal?: NodeJS.Signals };
		try {
			exit = await new Promise<{ code: number; signal?: NodeJS.Signals }>((resolve) => {
				const invocation = getPiInvocation(args);
				const proc = spawn(invocation.command, invocation.args, {
					cwd: workerCwd,
					detached: process.platform !== "win32",
					shell: false,
					stdio: ["ignore", "pipe", "pipe", "pipe"],
				});
			let buffer = "";
			let metadataBuffer = "";
			let settled = false;
			let killTimer: ReturnType<typeof setTimeout> | undefined;
			let abortFallbackTimer: ReturnType<typeof setTimeout> | undefined;
			let groupPollTimer: ReturnType<typeof setTimeout> | undefined;
			let windowsTreeTerminationFailed = false;

			const finish = (code: number, exitSignal?: NodeJS.Signals) => {
				if (settled) return;
				settled = true;
				if (killTimer) clearTimeout(killTimer);
				if (abortFallbackTimer) clearTimeout(abortFallbackTimer);
				if (groupPollTimer) clearTimeout(groupPollTimer);
				signal.removeEventListener("abort", abortProcess);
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
			const abortProcess = () => {
				terminate("SIGTERM");
				killTimer = setTimeout(() => {
					if (!settled) terminate("SIGKILL");
				}, 5000);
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
					currentResult.messages.push(message);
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
				} else if (event.type === "tool_result_end" && event.message) {
					const message = event.message as Message;
					currentResult.messages.push(message);
					if (message.role === "toolResult" && message.usage) {
						currentResult.usage = aggregatePiUsage([currentResult.usage, message.usage]);
					}
					emitUpdate();
				}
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
					currentResult.stderr += data.toString();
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
					currentResult.stderr += `${error.message}\n`;
					currentResult.failure = { kind: "spawn", message: `Failed to start subagent: ${error.message}` };
					finish(1);
				});
				signal.addEventListener("abort", abortProcess, { once: true });
				if (signal.aborted) abortProcess();
			});
		} finally {
			releaseProcessSlot();
		}

		currentResult.exitCode = exit.code;
		currentResult.exitSignal = exit.signal;
		const collected = collectUsage(currentResult.messages);
		currentResult.usage = collected.usage;
		currentResult.turns = collected.turns;
		if (signal.aborted) {
			currentResult.failure = {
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

const TaskItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task to delegate to the agent" }),
	description: Type.Optional(Type.String({ description: "Concise one-line task description" })),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
});

const ChainItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task with optional {previous} placeholder for prior output" }),
	description: Type.Optional(Type.String({ description: "Concise one-line step description" })),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
});

const AgentScopeSchema = StringEnum(["user", "project", "both"] as const, {
	description: 'Which agent directories to use. Default: "user". Use "both" to include project-local agents.',
	default: "user",
});

const SubagentParams = Type.Object({
	agent: Type.Optional(Type.String({ description: "Name of the agent to invoke (for single mode)" })),
	task: Type.Optional(Type.String({ description: "Task to delegate (for single mode)" })),
	description: Type.Optional(Type.String({ description: "Concise one-line description (single mode)" })),
	tasks: Type.Optional(Type.Array(TaskItem, { description: "Parallel tasks" })),
	chain: Type.Optional(Type.Array(ChainItem, { description: "Sequential chain steps" })),
	background: Type.Optional(Type.Boolean({ description: "Run asynchronously. Default: true.", default: true })),
	agentScope: Type.Optional(AgentScopeSchema),
	confirmProjectAgents: Type.Optional(
		Type.Boolean({ description: "Prompt before running project-local agents. Default: true.", default: true }),
	),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process (single mode)" })),
});

type SubagentInput = Static<typeof SubagentParams>;

const SubagentResponseParams = Type.Object({
	jobId: Type.String({ description: "Session-scoped subagent job ID" }),
	worker: Type.Optional(Type.Integer({ minimum: 1, description: "One-based worker number. Omit to list worker availability." })),
	offset: Type.Optional(Type.Integer({ minimum: 0, description: "UTF-8 byte offset. Default: 0.", default: 0 })),
	limit: Type.Optional(
		Type.Integer({ minimum: 4, maximum: MAX_RESPONSE_PAGE_BYTES, description: "Maximum UTF-8 response bytes to return." }),
	),
});

type SubagentResponseInput = Static<typeof SubagentResponseParams>;

function requestedMode(params: SubagentInput): SubagentJobMode | undefined {
	const modes: SubagentJobMode[] = [];
	if (params.agent && params.task) modes.push("single");
	if (params.tasks?.length) modes.push("parallel");
	if (params.chain?.length) modes.push("chain");
	return modes.length === 1 ? modes[0] : undefined;
}

function buildWorkers(params: SubagentInput, mode: SubagentJobMode): SubagentWorker<SingleResult>[] {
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

function jobDescription(workers: SubagentWorker<SingleResult>[], mode: SubagentJobMode): string {
	if (mode === "single") return `${workers[0].agent} — ${workers[0].description}`;
	return `${mode} ${workers.length}: ${workers.map((worker) => worker.description).join("; ")}`;
}

async function runWorkflow(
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
): Promise<SubagentToolResult> {
	const makeDetails = (results: SingleResult[]): SubagentDetails => {
		const failed = results.find(isFailedResult);
		return {
			jobId,
			mode,
			agentScope,
			projectAgentsDir,
			workflowStatus: failed ? "failed" : results.some((result) => result.exitCode === -1) ? "running" : "completed",
			failureReason: failed?.failure?.message,
			results,
		};
	};

	if (mode === "chain") {
		const results: SingleResult[] = [];
		let previousOutput = "";
		for (let index = 0; index < params.chain!.length; index++) {
			if (signal.aborted) throw new Error("Subagent job was cancelled");
			const step = params.chain![index];
			const task = replacePreviousPlaceholder(step.task, previousOutput);
			const description = oneLineDescription(step.description, step.task.replace(/\{previous\}/g, ""));
			let result: SingleResult;
			try {
				result = await runSingleAgent(
					defaultCwd,
					agents,
					diagnostics,
					step.agent,
					task,
					description,
					step.cwd,
					index + 1,
					signal,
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
				);
			} catch (error) {
				setWorkerStatus(index, signal.aborted ? "cancelled" : "failed");
				throw error;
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
		const results = await mapWithConcurrencyLimit(tasks, MAX_CONCURRENCY, async (task, index) => {
			if (signal.aborted) throw new Error("Subagent job was cancelled");
			try {
				const result = await runSingleAgent(
					defaultCwd,
					agents,
					diagnostics,
					task.agent,
					task.task,
					oneLineDescription(task.description, task.task),
					task.cwd,
					undefined,
					signal,
					() => setWorkerStatus(index, "running"),
					(cancelled) => setWorkerStatus(index, "cancelled", cancelled),
					reportLifecycleFailure,
					(partial) => {
						if (partial.details?.results[0]) {
							allResults[index] = partial.details.results[0];
							emitUpdate();
						}
					},
					makeDetails,
					parentSessionId,
				);
				resolveModelEffort(result);
				allResults[index] = result;
				setWorkerStatus(index, isFailedResult(result) ? "failed" : "completed", result);
				emitUpdate();
				return result;
			} catch (error) {
				setWorkerStatus(index, signal.aborted ? "cancelled" : "failed");
				throw error;
			}
		});
		const details = makeDetails(results);
		return {
			content: [{ type: "text", text: formatWorkflowContent(details) }],
			details,
			usage: aggregateResultUsage(results),
		};
	}

	let result: SingleResult;
	try {
		result = await runSingleAgent(
			defaultCwd,
			agents,
			diagnostics,
			params.agent!,
			params.task!,
			oneLineDescription(params.description, params.task!),
			params.cwd,
			undefined,
			signal,
			() => setWorkerStatus(0, "running"),
			(cancelled) => setWorkerStatus(0, "cancelled", cancelled),
			reportLifecycleFailure,
			onUpdate,
			makeDetails,
			parentSessionId,
		);
	} catch (error) {
		setWorkerStatus(0, signal.aborted ? "cancelled" : "failed");
		throw error;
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

function resultState(result: SingleResult): "running" | "completed" | "failed" {
	if (result.exitCode === -1) return "running";
	return isFailedResult(result) ? "failed" : "completed";
}

function formatResultSummary(result: SingleResult, theme: any): string {
	const state = resultState(result);
	const icon =
		state === "running" ? theme.fg("warning", "⏳") : state === "failed" ? theme.fg("error", "✗") : theme.fg("success", "✓");
	const model = result.model ?? result.requestedModel ?? "default model";
	const effort = selectDisplayEffort({
		modelEffort: result.modelEffort,
		effectiveEffort: result.effort,
		configuredEffort: result.requestedEffort,
	});
	const label = result.step ? `Step ${result.step}: ${result.agent}` : result.agent;
	let summary = `${icon} ${theme.fg("accent", label)} ${theme.fg("dim", formatUsageStats(result.usage, result.turns, model, effort))}`;
	if (result.failure) summary += `\n${theme.fg("error", oneLineDescription(undefined, result.failure.message))}`;
	return summary;
}

function renderCollapsedResult(details: SubagentDetails, theme: any): Text {
	if (details.results.length === 0) {
		return new Text(theme.fg(details.workflowStatus === "failed" ? "error" : "muted", details.failureReason ?? "No subagent results."), 0, 0);
	}
	const lines = details.results.map((result) => formatResultSummary(result, theme));
	if (details.results.length > 1) {
		const turns = details.results.reduce((sum, result) => sum + result.turns, 0);
		lines.push(theme.fg("dim", `Total: ${formatUsageStats(aggregateResultUsage(details.results), turns)}`));
	}
	lines.push(theme.fg("muted", keyHint("app.tools.expand", "to expand")));
	return new Text(lines.join("\n"), 0, 0);
}

function renderExpandedResult(details: SubagentDetails, theme: any): DistributedPreviewComponent {
	const succeeded = details.results.filter((result) => resultState(result) === "completed").length;
	const running = details.results.filter((result) => resultState(result) === "running").length;
	const icon = running
		? theme.fg("warning", "⏳")
		: succeeded === details.results.length
			? theme.fg("success", "✓")
			: theme.fg("error", "✗");
	const header = new Text(
		`${icon} ${theme.fg("toolTitle", theme.bold(`subagent ${details.mode}`))} ${theme.fg("accent", running ? `${running} running` : `${succeeded}/${details.results.length} succeeded`)}`,
		0,
		0,
	);
	const entries = details.results.map((result) => {
		const output = getFinalOutput(result.messages).trim();
		return {
			summary: new Text(formatResultSummary(result, theme), 0, 0),
			response: output ? new Markdown(output, 0, 0, getMarkdownTheme()) : undefined,
		};
	});
	return new DistributedPreviewComponent(header, entries, EXPANDED_MAX_ROWS);
}

export default function subagentExtension(pi: ExtensionAPI): void {
	let latestContext: ExtensionContext | undefined;
	let shuttingDown = false;
	const backgroundUsage = new BackgroundUsageLedger();

	const formatBackgroundUsage = () => {
		const snapshot = backgroundUsage.snapshot();
		return `${snapshot.workerCount} worker${snapshot.workerCount === 1 ? "" : "s"} · ${formatUsageStats(snapshot.usage)}`;
	};

	const updateUi = () => {
		const ctx = latestContext;
		if (!ctx?.hasUI) return;
		const activeJobs = jobs.active();
		const runningWorkers = activeJobs.flatMap((job) =>
			job.workers.filter((worker) => worker.status === "running").map((worker) => ({ job, worker })),
		);
		const backgroundSnapshot = backgroundUsage.snapshot();
		const backgroundStatus = backgroundSnapshot.workerCount
			? `bg ${formatTokens(backgroundSnapshot.usage.totalTokens)} tok${backgroundSnapshot.usage.cost.total ? ` $${backgroundSnapshot.usage.cost.total.toFixed(4)}` : ""}`
			: "";
		if (activeJobs.length === 0) {
			ctx.ui.setWidget(WIDGET_ID, undefined);
			ctx.ui.setStatus(STATUS_ID, backgroundStatus ? `subagents: ${backgroundStatus}` : undefined);
			return;
		}
		const lines = [
			`Subagents running: ${runningWorkers.length}`,
			...runningWorkers.map(({ job, worker }) => `  ${worker.agent} — ${worker.description} (${job.id})`),
		];
		if (runningWorkers.length === 0) {
			lines.push(...activeJobs.map((job) => `  ${job.id} — ${job.status}: ${job.description}`));
		}
		ctx.ui.setWidget(WIDGET_ID, lines);
		ctx.ui.setStatus(STATUS_ID, `subagents: ${runningWorkers.length}${backgroundStatus ? ` · ${backgroundStatus}` : ""}`);
	};

	const jobs = new SubagentJobManager<SubagentToolResult, SingleResult>({
		onChange: updateUi,
		onFinish: (job) => {
			if (shuttingDown) return;
			const prefix = `Subagent background job ${job.id} ${job.status}.\n\n`;
			const responseText = job.result?.details
				? formatWorkflowContent(
						job.result.details,
						Math.max(0, COMPLETION_OUTPUT_CAP - Buffer.byteLength(prefix, "utf8")),
					)
				: undefined;
			const fullContent = responseText
				? `${prefix}${responseText}`
				: `Subagent background job ${job.id} ${job.status}: ${job.error || "No result was returned."}`;
			const content = truncateModelOutput(fullContent, COMPLETION_OUTPUT_CAP, "is available through subagent_result");
			pi.sendMessage(
				{
					customType: COMPLETION_MESSAGE_TYPE,
					content,
					display: true,
					details: {
						jobId: job.id,
						status: job.status,
						mode: job.mode,
						description: job.description,
						startedAt: job.startedAt,
						finishedAt: job.finishedAt,
						result: job.result?.details,
						error: job.error,
					} satisfies CompletionMessageDetails,
				},
				{ deliverAs: "followUp", triggerTurn: true },
			);
			latestContext?.ui.notify(
				`Subagent job ${job.id} ${job.status}: ${job.description}`,
				job.status === "completed" ? "info" : job.status === "cancelled" ? "warning" : "error",
			);
		},
	});

	pi.registerMessageRenderer(COMPLETION_MESSAGE_TYPE, (message, { expanded }, theme) => {
		const details = message.details as CompletionMessageDetails | undefined;
		const status = details?.status ?? "completed";
		const icon = status === "completed" ? theme.fg("success", "✓") : status === "cancelled" ? theme.fg("warning", "■") : theme.fg("error", "✗");
		const summary = `${icon} ${theme.fg("toolTitle", theme.bold(`Subagent ${details?.jobId ?? "job"}`))} ${theme.fg("muted", `${status} — ${details?.description ?? "background task"}`)}`;
		if (details?.result?.results.length) {
			if (expanded) return renderExpandedResult(details.result, theme);
			const container = new Container();
			container.addChild(new Text(summary, 0, 0));
			container.addChild(renderCollapsedResult(details.result, theme));
			return container;
		}
		const content = typeof message.content === "string" ? message.content : details?.error || "No completion details.";
		if (!expanded) return new Text(`${summary}\n${theme.fg("error", content)}`, 0, 0);
		const container = new Container();
		container.addChild(new Text(summary, 0, 0));
		container.addChild(new Markdown(tailOutputLines(content, EXPANDED_MAX_ROWS - 2), 0, 0, getMarkdownTheme()));
		return new HeightLimitedComponent(container, { maxRows: EXPANDED_MAX_ROWS, headerRows: 1 });
	});

	pi.registerCommand("subagents", {
		description: "Inspect active and recently completed subagent jobs",
		handler: async (_args, ctx) => {
			latestContext = ctx;
			const allJobs = jobs.list();
			if (allJobs.length === 0) {
				ctx.ui.notify(`No active or recent subagent jobs.\nBackground usage: ${formatBackgroundUsage()}`, "info");
				return;
			}
			const lines = allJobs.map((job) => {
				const elapsed = Math.max(0, (job.finishedAt ?? Date.now()) - job.startedAt);
				const workers = job.workers.map((worker) => `${worker.agent}:${worker.status}`).join(", ");
				const reason = job.error ? `\n  Reason: ${job.error}` : "";
				const results = job.result?.details?.results ?? [];
				const usage = results.length
					? `\n  ${formatUsageStats(aggregateResultUsage(results), results.reduce((sum, result) => sum + result.turns, 0))}`
					: "";
				return `${job.id}  ${job.status}  ${(elapsed / 1000).toFixed(1)}s\n  ${job.description}\n  ${workers}${reason}${usage}`;
			});
			ctx.ui.notify(`Subagent jobs:\n${lines.join("\n")}\n\nBackground usage: ${formatBackgroundUsage()}`, "info");
		},
	});

	pi.registerCommand("subagent-usage", {
		description: "Show extension-tracked background subagent usage",
		handler: async (_args, ctx) => {
			latestContext = ctx;
			ctx.ui.notify(`Background subagent usage: ${formatBackgroundUsage()}\nThis is separate from Pi's official session totals.`, "info");
		},
	});

	pi.registerCommand("subagent-cancel", {
		description: "Cancel a running subagent job: /subagent-cancel <job-id>",
		getArgumentCompletions: (prefix) => {
			const matches = jobs.active().filter((job) => job.id.startsWith(prefix));
			return matches.length ? matches.map((job) => ({ value: job.id, label: job.id, description: job.description })) : null;
		},
		handler: async (args, ctx) => {
			latestContext = ctx;
			const jobId = args.trim();
			if (!jobId) {
				ctx.ui.notify("Usage: /subagent-cancel <job-id>", "warning");
				return;
			}
			ctx.ui.notify(`Cancelling ${jobId}…`, "info");
			const cancelled = await jobs.cancel(jobId);
			if (!cancelled) ctx.ui.notify(`No active subagent job: ${jobId}`, "warning");
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		latestContext = ctx;
		shuttingDown = false;
		backgroundUsage.restore(undefined);
		const entries = ctx.sessionManager.getEntries();
		for (let index = entries.length - 1; index >= 0; index--) {
			const entry = entries[index];
			if (
				entry.type === "custom" &&
				entry.customType === BACKGROUND_USAGE_ENTRY_TYPE &&
				backgroundUsage.restore(entry.data as BackgroundUsageSnapshot | undefined)
			) break;
		}
		updateUi();
	});

	pi.on("session_shutdown", async () => {
		shuttingDown = true;
		latestContext?.ui.setWidget(WIDGET_ID, undefined);
		latestContext?.ui.setStatus(STATUS_ID, undefined);
		await jobs.cancelAll(false);
		latestContext = undefined;
	});

	pi.on("tool_result", (event) => {
		if (event.toolName === "subagent") {
			const details = event.details as SubagentDetails | undefined;
			if (details?.workflowStatus === "failed") return { isError: true };
		}
		if (event.toolName === "subagent_result") {
			const details = event.details as SubagentResponseDetails | undefined;
			if (details?.isError) return { isError: true };
		}
	});

	pi.registerTool({
		name: "subagent_result",
		label: "Subagent Result",
		description:
			"Retrieve an individual final response from a session-scoped subagent job. Completed workers can be read while sibling parallel workers are still running. Omit worker to list availability; use offset and limit to page large UTF-8 responses.",
		parameters: SubagentResponseParams,
		async execute(_toolCallId, params: SubagentResponseInput): Promise<SubagentResponseToolResult> {
			const job = jobs.get(params.jobId);
			if (!job) {
				return {
					content: [{ type: "text", text: `Unknown or expired subagent job: ${params.jobId}. Use /subagents to list retained jobs.` }],
					details: { jobId: params.jobId, isError: true },
				};
			}
			if (params.worker === undefined) {
				const lines = job.workers.map(
					(worker, index) =>
						`${index + 1}. ${worker.agent} — ${worker.status}${worker.result ? " (response ready)" : ""}`,
				);
				return {
					content: [{ type: "text", text: `Subagent job ${job.id} is ${job.status}.\n${lines.join("\n")}` }],
					details: { jobId: job.id },
				};
			}
			const workerIndex = params.worker - 1;
			const worker = job.workers[workerIndex];
			if (!worker) {
				return {
					content: [{ type: "text", text: `Worker ${params.worker} does not exist in job ${job.id}; expected 1-${job.workers.length}.` }],
					details: { jobId: job.id, worker: params.worker, isError: true },
				};
			}
			if (!worker.result) {
				const failed = worker.status === "failed" || worker.status === "cancelled";
				return {
					content: [
						{
							type: "text",
							text: failed
								? `Worker ${params.worker} (${worker.agent}) ${worker.status} without a retained response: ${job.error ?? "no result"}`
								: `Worker ${params.worker} (${worker.agent}) is ${worker.status}; its response is not ready yet.`,
						},
					],
					details: { jobId: job.id, worker: params.worker, status: worker.status, isError: failed },
				};
			}
			const response = getResultOutput(worker.result);
			const responseByteLimit = Math.min(
				params.limit ?? 32 * 1024,
				MAX_RESPONSE_PAGE_BYTES - RETRIEVAL_FRAMING_RESERVE,
			);
			const page = getResponsePage(
				response,
				params.offset ?? 0,
				responseByteLimit,
				RETRIEVAL_RESPONSE_LINE_LIMIT,
			);
			const workerLabel = oneLineDescription(undefined, worker.agent);
			const content = `${workerLabel} response from job ${job.id}, worker ${params.worker}\n${formatResponsePageForRetrieval(page)}${
				page.hasMore ? `\n[Retrieve the next page with offset ${page.byteEnd}.]` : ""
			}`;
			return {
				content: [{ type: "text", text: content }],
				details: {
					jobId: job.id,
					worker: params.worker,
					status: worker.status,
					byteStart: page.byteStart,
					byteEnd: page.byteEnd,
					byteTotal: page.byteTotal,
					hasMore: page.hasMore,
				},
			};
		},
		renderCall(args, theme) {
			const worker = (args as SubagentResponseInput).worker;
			return new Text(
				theme.fg("toolTitle", `subagent_result ${(args as SubagentResponseInput).jobId}${worker ? ` worker ${worker}` : ""}`),
				0,
				0,
			);
		},
		renderResult(result, { expanded }, theme) {
			const text = result.content.find((part) => part.type === "text");
			const content = text?.type === "text" ? text.text : "(no response)";
			const details = result.details as SubagentResponseDetails | undefined;
			if (!expanded) {
				const range = details?.byteStart !== undefined ? ` bytes ${details.byteStart}-${details.byteEnd}/${details.byteTotal}` : "";
				return new Text(theme.fg(details?.isError ? "error" : "muted", `subagent response${range}`), 0, 0);
			}
			return new HeightLimitedComponent(new Markdown(content, 0, 0, getMarkdownTheme()), {
				maxRows: EXPANDED_MAX_ROWS,
			});
		},
	});

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: [
			"Delegate tasks to specialized agents with isolated context.",
			"Runs in the background by default and returns a job ID immediately; set background:false to wait synchronously. Background mode is unavailable in print and JSON sessions.",
			"Modes: single (agent + task), parallel (tasks array), chain (sequential with {previous} placeholder).",
			"Parallel output reserves context for every worker; use subagent_result with the job ID and worker number to retrieve individual completed responses, including while siblings run.",
			"Background write-capable workers can race with main-thread edits; prefer read-only scouts and reviewers.",
			`Default agent scope is user (${path.join(getAgentDir(), "agents")}); set agentScope to both or project for ${CONFIG_DIR_NAME}/agents.`,
		].join(" "),
		promptSnippet: "Delegate isolated tasks to background or synchronous subagents",
		promptGuidelines: [
			"Prefer read-only scout and reviewer agents for unattended background subagent work; asynchronous write-capable subagents can race with main-thread edits.",
			"For parallel jobs, use subagent_result to retrieve a completed worker individually when its bounded excerpt is insufficient or siblings are still running.",
		],
		parameters: SubagentParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			latestContext = ctx;
			const mode = requestedMode(params);
			const agentScope: AgentScope = params.agentScope ?? "user";
			const rejected = (reason: string, rejectedMode: SubagentJobMode = mode ?? "single"): SubagentToolResult => ({
				content: [{ type: "text", text: reason }],
				details: {
					mode: rejectedMode,
					agentScope,
					projectAgentsDir: null,
					workflowStatus: "failed",
					failureReason: reason,
					results: [],
				},
			});

			if (!canUseAgentScope(agentScope, ctx.isProjectTrusted())) {
				return rejected("Project-local subagents require a trusted project. Trust the project or use agentScope:user.");
			}

			const backgroundPolicy = resolveBackgroundPolicy(ctx.mode, params.background);
			if (!backgroundPolicy.allowed) return rejected(backgroundPolicy.reason!);

			const discovery = discoverAgents(ctx.cwd, agentScope);
			if (!mode) {
				const available = discovery.agents.map((agent) => `${agent.name} (${agent.source})`).join(", ") || "none";
				const diagnostic = discovery.diagnostics[0]?.message;
				return rejected(
					`Invalid parameters. Provide exactly one mode. Available agents: ${available}${diagnostic ? ` Agent definition warning: ${diagnostic}` : ""}`,
				);
			}
			if (mode === "parallel" && params.tasks!.length > MAX_PARALLEL_TASKS) {
				return rejected(`Too many parallel tasks (${params.tasks!.length}). Maximum: ${MAX_PARALLEL_TASKS}.`, mode);
			}

			if ((agentScope === "project" || agentScope === "both") && (params.confirmProjectAgents ?? true) && ctx.hasUI) {
				const requestedNames = new Set<string>();
				if (params.agent) requestedNames.add(params.agent);
				for (const task of params.tasks ?? []) requestedNames.add(task.agent);
				for (const step of params.chain ?? []) requestedNames.add(step.agent);
				const projectAgents = [...requestedNames]
					.map((name) => discovery.agents.find((agent) => agent.name === name))
					.filter((agent): agent is AgentConfig => agent?.source === "project");
				if (projectAgents.length) {
					const approved = await ctx.ui.confirm(
						"Run project-local agents?",
						`Agents: ${projectAgents.map((agent) => agent.name).join(", ")}\nSource: ${discovery.projectAgentsDir ?? "(unknown)"}\n\nProject agents are repository-controlled. Continue only for trusted repositories.`,
					);
					if (!approved) {
						return {
							content: [{ type: "text", text: "Cancelled: project-local agents not approved." }],
							details: {
								mode,
								agentScope,
								projectAgentsDir: discovery.projectAgentsDir,
								workflowStatus: "cancelled",
								failureReason: "Project-local agents were not approved.",
								results: [],
							},
						};
					}
				}
			}

			const workers = buildWorkers(params, mode);
			const background = backgroundPolicy.background;
			const resolveModelEffort = (result: SingleResult) => {
				const provider = result.selectedProvider ?? result.provider;
				const modelId = result.selectedModel ?? result.model;
				if (!provider || !modelId || !result.effort) return;
				const model = ctx.modelRegistry.find(provider, modelId);
				const mapped = model?.thinkingLevelMap?.[result.effort];
				result.modelEffort = typeof mapped === "string" ? mapped : result.effort;
			};
			const recordBackgroundUsage = (jobId: string, index: number, result: SingleResult | undefined) => {
				if (
					!background ||
					!result ||
					result.agentSource === "unknown" ||
					!backgroundUsage.record(`${jobId}:${index + 1}`, result.usage)
				) return;
				try {
					pi.appendEntry(BACKGROUND_USAGE_ENTRY_TYPE, backgroundUsage.snapshot());
				} catch {
					// Usage persistence must never change worker/job success.
				}
				try {
					updateUi();
				} catch {
					// Usage rendering must never change worker/job success.
				}
			};
			const job = jobs.start({
				mode,
				description: jobDescription(workers, mode),
				workers,
				notifyOnFinish: background,
				cancelWhen: background ? undefined : signal,
				failureReason: getWorkflowFailureReason,
				run: (jobSignal, jobId) =>
					runWorkflow(
						params,
						mode,
						jobId,
						ctx.cwd,
						discovery.agents,
						discovery.diagnostics,
						agentScope,
						discovery.projectAgentsDir,
						jobSignal,
						background ? undefined : onUpdate,
						(index, status, result) => {
							jobs.updateWorker(jobId, index, status, result);
							recordBackgroundUsage(jobId, index, result);
						},
						(message) => jobs.setError(jobId, message),
						resolveModelEffort,
						ctx.sessionManager?.getSessionId?.(),
					),
			});

			if (background) {
				return {
					content: [
						{
							type: "text",
							text: `Started background subagent job ${job.id}. The main agent can continue. Use /subagents to inspect it or /subagent-cancel ${job.id} to cancel it. Warning: write-capable background workers can race with main-thread edits; prefer read-only scouts and reviewers.`,
						},
					],
					details: {
						jobId: job.id,
						mode,
						agentScope,
						projectAgentsDir: discovery.projectAgentsDir,
						workflowStatus: "running",
						results: [],
					},
				};
			}

			const finished = await jobs.wait(job.id);
			if (finished?.result) return finished.result;
			if (finished?.status === "cancelled") throw new Error(`Subagent job ${job.id} was cancelled.`);
			throw new Error(finished?.error || `Subagent job ${job.id} failed.`);
		},

		renderCall(args, theme) {
			const mode = requestedMode(args as SubagentInput);
			const icon = (args as SubagentInput).background === false ? "▶" : "⏳";
			if (!mode) return new Text(theme.fg("toolTitle", theme.bold("subagent")), 0, 0);
			const workers = buildWorkers(args as SubagentInput, mode);
			if (mode === "single") {
				return new Text(
					`${theme.fg("warning", icon)} ${theme.fg("accent", workers[0].agent)} ${theme.fg("muted", `— ${workers[0].description}`)}`,
					0,
					0,
				);
			}
			let text = `${theme.fg("warning", icon)} ${theme.fg("toolTitle", theme.bold(`subagent ${mode}`))} ${theme.fg("muted", `(${workers.length})`)}`;
			for (const worker of workers) text += `\n  ${theme.fg("accent", worker.agent)} ${theme.fg("muted", `— ${worker.description}`)}`;
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded }, theme) {
			const details = result.details as SubagentDetails | undefined;
			if (!details?.results.length) {
				const content = result.content.find((part) => part.type === "text");
				const text = content?.type === "text" ? content.text : "(no output)";
				return expanded
					? new HeightLimitedComponent(new Markdown(tailOutputLines(text, EXPANDED_MAX_ROWS), 0, 0, getMarkdownTheme()), {
							maxRows: EXPANDED_MAX_ROWS,
						})
					: new Text(text, 0, 0);
			}
			return expanded ? renderExpandedResult(details, theme) : renderCollapsedResult(details, theme);
		},
	});
}
