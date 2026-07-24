/**
 * Subagent Tool - delegate work to isolated Pi processes.
 *
 * Background execution is the default. Each invocation gets a session-scoped
 * job ID, remains visible in the TUI, and reports completion back to the main
 * agent. Set background: false for the synchronous fallback.
 */

import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import { StringEnum } from "@earendil-works/pi-ai";
import {
	CONFIG_DIR_NAME,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	getMarkdownTheme,
	withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import { type AgentConfig, type AgentEffort, type AgentScope, discoverAgents } from "./agents.ts";
import {
	SubagentJobManager,
	type SubagentJob,
	type SubagentJobMode,
	type SubagentWorker,
	type SubagentWorkerStatus,
} from "./jobs.ts";
import { truncateModelOutput } from "./output.ts";

const MAX_PARALLEL_TASKS = 8;
const MAX_CONCURRENCY = 4;
const PER_TASK_OUTPUT_CAP = 50 * 1024;
const COMPLETION_OUTPUT_CAP = 50 * 1024;
const DESCRIPTION_LIMIT = 80;
const COMPLETION_MESSAGE_TYPE = "subagent-completion";
const STATUS_ID = "subagents";
const WIDGET_ID = "subagents-running";

interface UsageStats {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextTokens: number;
	turns: number;
}

interface SingleResult {
	agent: string;
	agentSource: "user" | "project" | "unknown";
	task: string;
	description: string;
	exitCode: number;
	messages: Message[];
	stderr: string;
	usage: UsageStats;
	model?: string;
	effort?: AgentEffort;
	stopReason?: string;
	errorMessage?: string;
	step?: number;
}

interface SubagentDetails {
	mode: SubagentJobMode;
	agentScope: AgentScope;
	projectAgentsDir: string | null;
	results: SingleResult[];
}

type SubagentToolResult = AgentToolResult<SubagentDetails>;

interface CompletionMessageDetails {
	jobId: string;
	status: SubagentJob<SubagentToolResult>["status"];
	mode: SubagentJobMode;
	description: string;
	startedAt: number;
	finishedAt?: number;
	result?: SubagentDetails;
	error?: string;
}

function emptyUsage(): UsageStats {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 };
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

function formatUsageStats(usage: Partial<UsageStats>, model?: string, effort?: AgentEffort): string {
	const parts: string[] = [];
	if (usage.turns) parts.push(`${usage.turns} turn${usage.turns > 1 ? "s" : ""}`);
	if (usage.input) parts.push(`↑${formatTokens(usage.input)}`);
	if (usage.output) parts.push(`↓${formatTokens(usage.output)}`);
	if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
	if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
	if (usage.cost) parts.push(`$${usage.cost.toFixed(4)}`);
	if (usage.contextTokens) parts.push(`ctx:${formatTokens(usage.contextTokens)}`);
	if (model) parts.push(effort ? `${model}:${effort}` : model);
	return parts.join(" ");
}

function aggregateUsage(results: SingleResult[]): UsageStats {
	const total = emptyUsage();
	for (const result of results) {
		total.input += result.usage.input;
		total.output += result.usage.output;
		total.cacheRead += result.usage.cacheRead;
		total.cacheWrite += result.usage.cacheWrite;
		total.cost += result.usage.cost;
		total.turns += result.usage.turns;
		total.contextTokens = Math.max(total.contextTokens, result.usage.contextTokens);
	}
	return total;
}

function getFinalOutput(messages: Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role !== "assistant") continue;
		for (const part of message.content) {
			if (part.type === "text") return part.text;
		}
	}
	return "";
}

function isFailedResult(result: SingleResult): boolean {
	return result.exitCode > 0 || result.stopReason === "error" || result.stopReason === "aborted";
}

function getResultOutput(result: SingleResult): string {
	if (isFailedResult(result)) {
		return result.errorMessage || result.stderr || getFinalOutput(result.messages) || "(no output)";
	}
	return getFinalOutput(result.messages) || "(no output)";
}

function resultHasFailure(result: SubagentToolResult): boolean {
	return result.details?.results.some(isFailedResult) ?? true;
}

function truncateParallelOutput(output: string): string {
	return truncateModelOutput(output, PER_TASK_OUTPUT_CAP, "is available in the expanded completion details");
}

function formatWorkflowContent(details: SubagentDetails): string {
	let content: string;
	if (details.results.length === 0) {
		content = "No subagent results.";
	} else if (details.mode === "single") {
		const result = details.results[0];
		content = `Subagent ${result.agent} ${isFailedResult(result) ? "failed" : "completed"}.\n\n${getResultOutput(result)}`;
	} else if (details.mode === "chain") {
		const completed = details.results.filter((result) => !isFailedResult(result)).length;
		const sections = details.results.map(
			(result) =>
				`### Step ${result.step}: ${result.agent} — ${isFailedResult(result) ? "failed" : "completed"}\n\n${truncateParallelOutput(getResultOutput(result))}`,
		);
		content = `Subagent chain: ${completed}/${details.results.length} steps succeeded.\n\n${sections.join("\n\n---\n\n")}`;
	} else {
		const succeeded = details.results.filter((result) => !isFailedResult(result)).length;
		const sections = details.results.map(
			(result) =>
				`### ${result.agent} — ${isFailedResult(result) ? "failed" : "completed"}\n\n${truncateParallelOutput(getResultOutput(result))}`,
		);
		content = `Parallel subagents: ${succeeded}/${details.results.length} succeeded.\n\n${sections.join("\n\n---\n\n")}`;
	}
	return truncateModelOutput(content, COMPLETION_OUTPUT_CAP, "is available in the expanded tool details");
}

class AbortableSemaphore {
	private active = 0;
	private readonly waiters: Array<{
		signal: AbortSignal;
		resolve: (release: () => void) => void;
		reject: (error: Error) => void;
		onAbort: () => void;
	}> = [];

	constructor(private readonly limit: number) {}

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

async function writePromptToTempFile(agentName: string, prompt: string): Promise<{ dir: string; filePath: string }> {
	const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-subagent-"));
	const safeName = agentName.replace(/[^\w.-]+/g, "_");
	const filePath = path.join(dir, `prompt-${safeName}.md`);
	await withFileMutationQueue(filePath, async () => {
		await fs.promises.writeFile(filePath, prompt, { encoding: "utf8", mode: 0o600 });
	});
	return { dir, filePath };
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

function processGroupExists(pid: number): boolean {
	if (process.platform === "win32") return false;
	try {
		process.kill(-pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function terminateProcessTree(proc: ChildProcess, signal: NodeJS.Signals): void {
	if (!proc.pid) return;
	if (process.platform !== "win32") {
		try {
			process.kill(-proc.pid, signal);
			return;
		} catch {
			// Fall back to the direct child when process groups are unavailable.
		}
	}
	try {
		proc.kill(signal);
	} catch {
		// The process already exited.
	}
}

type OnUpdateCallback = (partial: SubagentToolResult) => void;

async function runSingleAgent(
	defaultCwd: string,
	agents: AgentConfig[],
	agentName: string,
	task: string,
	description: string,
	cwd: string | undefined,
	step: number | undefined,
	signal: AbortSignal,
	onStart: () => void,
	onUpdate: OnUpdateCallback | undefined,
	makeDetails: (results: SingleResult[]) => SubagentDetails,
): Promise<SingleResult> {
	const agent = agents.find((candidate) => candidate.name === agentName);
	if (!agent) {
		const available = agents.map((candidate) => `"${candidate.name}"`).join(", ") || "none";
		return {
			agent: agentName,
			agentSource: "unknown",
			task,
			description,
			exitCode: 1,
			messages: [],
			stderr: `Unknown agent: "${agentName}". Available agents: ${available}.`,
			usage: emptyUsage(),
			step,
		};
	}

	const args = ["--mode", "json", "-p", "--no-session"];
	if (agent.model) args.push("--model", agent.model);
	if (agent.effort) args.push("--thinking", agent.effort);
	if (agent.tools?.length) args.push("--tools", agent.tools.join(","));

	let tempDir: string | undefined;
	const currentResult: SingleResult = {
		agent: agentName,
		agentSource: agent.source,
		task,
		description,
		exitCode: -1,
		messages: [],
		stderr: "",
		usage: emptyUsage(),
		model: agent.model,
		effort: agent.effort,
		step,
	};
	const emitUpdate = () => {
		onUpdate?.({
			content: [{ type: "text", text: getFinalOutput(currentResult.messages) || "(running...)" }],
			details: makeDetails([currentResult]),
		});
	};

	try {
		if (agent.systemPrompt.trim()) {
			const temp = await writePromptToTempFile(agent.name, agent.systemPrompt);
			tempDir = temp.dir;
			args.push("--append-system-prompt", temp.filePath);
		}
		if (signal.aborted) throw new Error("Subagent was aborted");
		args.push(`Task: ${task}`);

		const releaseProcessSlot = await processSlots.acquire(signal);
		onStart();
		let exitCode: number;
		try {
			exitCode = await new Promise<number>((resolve) => {
				const invocation = getPiInvocation(args);
				const proc = spawn(invocation.command, invocation.args, {
					cwd: cwd ?? defaultCwd,
					detached: process.platform !== "win32",
					shell: false,
					stdio: ["ignore", "pipe", "pipe"],
				});
			let buffer = "";
			let settled = false;
			let killTimer: ReturnType<typeof setTimeout> | undefined;
			let groupPollTimer: ReturnType<typeof setTimeout> | undefined;

			const finish = (code: number) => {
				if (settled) return;
				settled = true;
				if (killTimer) clearTimeout(killTimer);
				if (groupPollTimer) clearTimeout(groupPollTimer);
				signal.removeEventListener("abort", abortProcess);
				resolve(code);
			};
			const waitForAbortedProcessGroup = (code: number) => {
				if (!proc.pid || !processGroupExists(proc.pid)) {
					finish(code);
					return;
				}
				groupPollTimer = setTimeout(() => waitForAbortedProcessGroup(code), 50);
			};
			const abortProcess = () => {
				terminateProcessTree(proc, "SIGTERM");
				killTimer = setTimeout(() => {
					if (!settled) terminateProcessTree(proc, "SIGKILL");
				}, 5000);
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
						currentResult.usage.turns++;
						const usage = message.usage;
						if (usage) {
							currentResult.usage.input += usage.input || 0;
							currentResult.usage.output += usage.output || 0;
							currentResult.usage.cacheRead += usage.cacheRead || 0;
							currentResult.usage.cacheWrite += usage.cacheWrite || 0;
							currentResult.usage.cost += usage.cost?.total || 0;
							currentResult.usage.contextTokens = usage.totalTokens || 0;
						}
						if (!currentResult.model && message.model) currentResult.model = message.model;
						if (message.stopReason) currentResult.stopReason = message.stopReason;
						if (message.errorMessage) currentResult.errorMessage = message.errorMessage;
					}
					emitUpdate();
				} else if (event.type === "tool_result_end" && event.message) {
					currentResult.messages.push(event.message as Message);
					emitUpdate();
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
				proc.on("close", (code) => {
					if (buffer.trim()) processLine(buffer);
					const resolvedCode = code ?? 1;
					if (signal.aborted && proc.pid && processGroupExists(proc.pid)) {
						waitForAbortedProcessGroup(resolvedCode);
					} else {
						finish(resolvedCode);
					}
				});
				proc.on("error", (error) => {
					currentResult.stderr += `${error.message}\n`;
					finish(1);
				});
				signal.addEventListener("abort", abortProcess, { once: true });
				if (signal.aborted) abortProcess();
			});
		} finally {
			releaseProcessSlot();
		}

		currentResult.exitCode = exitCode;
		if (signal.aborted) throw new Error("Subagent was aborted");
		return currentResult;
	} finally {
		if (tempDir) {
			try {
				fs.rmSync(tempDir, { recursive: true, force: true });
			} catch {
				// Best-effort cleanup.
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

function requestedMode(params: SubagentInput): SubagentJobMode | undefined {
	const modes: SubagentJobMode[] = [];
	if (params.agent && params.task) modes.push("single");
	if (params.tasks?.length) modes.push("parallel");
	if (params.chain?.length) modes.push("chain");
	return modes.length === 1 ? modes[0] : undefined;
}

function buildWorkers(params: SubagentInput, mode: SubagentJobMode): SubagentWorker[] {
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

function jobDescription(workers: SubagentWorker[], mode: SubagentJobMode): string {
	if (mode === "single") return `${workers[0].agent} — ${workers[0].description}`;
	return `${mode} ${workers.length}: ${workers.map((worker) => worker.description).join("; ")}`;
}

async function runWorkflow(
	params: SubagentInput,
	mode: SubagentJobMode,
	defaultCwd: string,
	agents: AgentConfig[],
	agentScope: AgentScope,
	projectAgentsDir: string | null,
	signal: AbortSignal,
	onUpdate: OnUpdateCallback | undefined,
	setWorkerStatus: (index: number, status: SubagentWorkerStatus) => void,
): Promise<SubagentToolResult> {
	const makeDetails = (results: SingleResult[]): SubagentDetails => ({
		mode,
		agentScope,
		projectAgentsDir,
		results,
	});

	if (mode === "chain") {
		const results: SingleResult[] = [];
		let previousOutput = "";
		for (let index = 0; index < params.chain!.length; index++) {
			if (signal.aborted) throw new Error("Subagent job was cancelled");
			const step = params.chain![index];
			const task = step.task.replace(/\{previous\}/g, previousOutput);
			const description = oneLineDescription(step.description, step.task.replace(/\{previous\}/g, ""));
			let result: SingleResult;
			try {
				result = await runSingleAgent(
					defaultCwd,
					agents,
					step.agent,
					task,
					description,
					step.cwd,
					index + 1,
					signal,
					() => setWorkerStatus(index, "running"),
					onUpdate
						? (partial) => {
							const current = partial.details?.results[0];
							if (current) onUpdate({ content: partial.content, details: makeDetails([...results, current]) });
						}
						: undefined,
					makeDetails,
				);
			} catch (error) {
				setWorkerStatus(index, signal.aborted ? "cancelled" : "failed");
				throw error;
			}
			results.push(result);
			setWorkerStatus(index, isFailedResult(result) ? "failed" : "completed");
			if (isFailedResult(result)) {
				return {
					content: [{ type: "text", text: formatWorkflowContent(makeDetails(results)) }],
					details: makeDetails(results),
				};
			}
			previousOutput = getFinalOutput(result.messages);
		}
		const details = makeDetails(results);
		return { content: [{ type: "text", text: formatWorkflowContent(details) }], details };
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
					task.agent,
					task.task,
					oneLineDescription(task.description, task.task),
					task.cwd,
					undefined,
					signal,
					() => setWorkerStatus(index, "running"),
					(partial) => {
						if (partial.details?.results[0]) {
							allResults[index] = partial.details.results[0];
							emitUpdate();
						}
					},
					makeDetails,
				);
				allResults[index] = result;
				setWorkerStatus(index, isFailedResult(result) ? "failed" : "completed");
				emitUpdate();
				return result;
			} catch (error) {
				setWorkerStatus(index, signal.aborted ? "cancelled" : "failed");
				throw error;
			}
		});
		const details = makeDetails(results);
		return { content: [{ type: "text", text: formatWorkflowContent(details) }], details };
	}

	let result: SingleResult;
	try {
		result = await runSingleAgent(
			defaultCwd,
			agents,
			params.agent!,
			params.task!,
			oneLineDescription(params.description, params.task!),
			params.cwd,
			undefined,
			signal,
			() => setWorkerStatus(0, "running"),
			onUpdate,
			makeDetails,
		);
	} catch (error) {
		setWorkerStatus(0, signal.aborted ? "cancelled" : "failed");
		throw error;
	}
	setWorkerStatus(0, isFailedResult(result) ? "failed" : "completed");
	const details = makeDetails([result]);
	return { content: [{ type: "text", text: formatWorkflowContent(details) }], details };
}

function formatToolCall(toolName: string, args: Record<string, unknown>, theme: any): string {
	const shortenPath = (value: string) => {
		const home = os.homedir();
		return value.startsWith(home) ? `~${value.slice(home.length)}` : value;
	};
	if (toolName === "bash") {
		const command = String(args.command || "...");
		return theme.fg("muted", "$ ") + theme.fg("toolOutput", command.length > 100 ? `${command.slice(0, 100)}…` : command);
	}
	if (["read", "write", "edit", "ls"].includes(toolName)) {
		const filePath = shortenPath(String(args.file_path || args.path || "."));
		return theme.fg("muted", `${toolName} `) + theme.fg("accent", filePath);
	}
	const serialized = JSON.stringify(args);
	return theme.fg("accent", toolName) + theme.fg("dim", ` ${serialized.length > 100 ? `${serialized.slice(0, 100)}…` : serialized}`);
}

function renderExpandedResult(details: SubagentDetails, theme: any): Container {
	const container = new Container();
	const succeeded = details.results.filter((result) => !isFailedResult(result)).length;
	const icon = succeeded === details.results.length ? theme.fg("success", "✓") : theme.fg("error", "✗");
	container.addChild(
		new Text(
			`${icon} ${theme.fg("toolTitle", theme.bold(`subagent ${details.mode}`))} ${theme.fg("accent", `${succeeded}/${details.results.length} succeeded`)}`,
			0,
			0,
		),
	);
	const markdownTheme = getMarkdownTheme();
	for (const result of details.results) {
		container.addChild(new Spacer(1));
		const label = result.step ? `Step ${result.step}: ${result.agent}` : result.agent;
		const resultIcon = isFailedResult(result) ? theme.fg("error", "✗") : theme.fg("success", "✓");
		container.addChild(new Text(`${theme.fg("muted", "─── ")}${theme.fg("accent", label)} ${resultIcon}`, 0, 0));
		container.addChild(new Text(theme.fg("muted", "Description: ") + theme.fg("dim", result.description), 0, 0));
		container.addChild(new Text(theme.fg("muted", "Task: ") + theme.fg("dim", result.task), 0, 0));
		let renderedOutput = false;
		for (const message of result.messages) {
			if (message.role === "assistant") {
				for (const part of message.content) {
					if (part.type === "toolCall") {
						container.addChild(
							new Text(theme.fg("muted", "→ ") + formatToolCall(part.name, part.arguments, theme), 0, 0),
						);
					} else if (part.type === "text" && part.text.trim()) {
						container.addChild(new Spacer(1));
						container.addChild(new Markdown(part.text.trim(), 0, 0, markdownTheme));
						renderedOutput = true;
					}
				}
			} else if (message.role === "toolResult") {
				const toolName = "toolName" in message ? message.toolName : "tool";
				container.addChild(new Text(theme.fg("muted", `← ${toolName}`), 0, 0));
				for (const part of message.content) {
					if (part.type === "text" && part.text.trim()) {
						container.addChild(new Markdown(part.text.trim(), 0, 0, markdownTheme));
						renderedOutput = true;
					}
				}
			}
		}
		if (!renderedOutput) {
			container.addChild(new Spacer(1));
			container.addChild(new Markdown(getResultOutput(result).trim(), 0, 0, markdownTheme));
		}
		const usage = formatUsageStats(result.usage, result.model, result.effort);
		if (usage) container.addChild(new Text(theme.fg("dim", usage), 0, 0));
	}
	if (details.results.length > 1) {
		const total = formatUsageStats(aggregateUsage(details.results));
		if (total) {
			container.addChild(new Spacer(1));
			container.addChild(new Text(theme.fg("dim", `Total: ${total}`), 0, 0));
		}
	}
	return container;
}

export default function subagentExtension(pi: ExtensionAPI): void {
	let latestContext: ExtensionContext | undefined;
	let shuttingDown = false;

	const updateUi = () => {
		const ctx = latestContext;
		if (!ctx?.hasUI) return;
		const activeJobs = jobs.active();
		const runningWorkers = activeJobs.flatMap((job) =>
			job.workers.filter((worker) => worker.status === "running").map((worker) => ({ job, worker })),
		);
		if (activeJobs.length === 0) {
			ctx.ui.setWidget(WIDGET_ID, undefined);
			ctx.ui.setStatus(STATUS_ID, undefined);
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
		ctx.ui.setStatus(STATUS_ID, `subagents: ${runningWorkers.length}`);
	};

	const jobs = new SubagentJobManager<SubagentToolResult>({
		onChange: updateUi,
		onFinish: (job) => {
			if (shuttingDown) return;
			const fullContent = job.result
				? `Subagent background job ${job.id} finished with status ${job.status}.\n\n${job.result.content
						.filter((part): part is { type: "text"; text: string } => part.type === "text")
						.map((part) => part.text)
						.join("\n")}`
				: `Subagent background job ${job.id} finished with status ${job.status}.\n\n${job.error || "No result was returned."}`;
			const content = truncateModelOutput(
				fullContent,
				COMPLETION_OUTPUT_CAP,
				"remains available with Ctrl+O",
			);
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
		if (!expanded) return new Text(summary, 0, 0);
		const container = new Container();
		container.addChild(new Text(summary, 0, 0));
		container.addChild(new Spacer(1));
		if (details?.result?.results.length) {
			container.addChild(renderExpandedResult(details.result, theme));
		} else {
			const content = typeof message.content === "string" ? message.content : details?.error || "No completion details.";
			container.addChild(new Markdown(content, 0, 0, getMarkdownTheme()));
		}
		return container;
	});

	pi.registerCommand("subagents", {
		description: "Inspect active and recently completed subagent jobs",
		handler: async (_args, ctx) => {
			latestContext = ctx;
			const allJobs = jobs.list();
			if (allJobs.length === 0) {
				ctx.ui.notify("No active or recent subagent jobs.", "info");
				return;
			}
			const lines = allJobs.map((job) => {
				const elapsed = Math.max(0, (job.finishedAt ?? Date.now()) - job.startedAt);
				const workers = job.workers.map((worker) => `${worker.agent}:${worker.status}`).join(", ");
				return `${job.id}  ${job.status}  ${(elapsed / 1000).toFixed(1)}s\n  ${job.description}\n  ${workers}`;
			});
			ctx.ui.notify(`Subagent jobs:\n${lines.join("\n")}`, "info");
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
		updateUi();
	});

	pi.on("session_shutdown", async () => {
		shuttingDown = true;
		latestContext?.ui.setWidget(WIDGET_ID, undefined);
		latestContext?.ui.setStatus(STATUS_ID, undefined);
		await jobs.cancelAll(false);
		latestContext = undefined;
	});

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: [
			"Delegate tasks to specialized agents with isolated context.",
			"Runs in the background by default and returns a job ID immediately; set background:false to wait synchronously.",
			"Modes: single (agent + task), parallel (tasks array), chain (sequential with {previous} placeholder).",
			"Background write-capable workers can race with main-thread edits; prefer read-only scouts and reviewers.",
			`Default agent scope is user (${path.join(getAgentDir(), "agents")}); set agentScope to both or project for ${CONFIG_DIR_NAME}/agents.`,
		].join(" "),
		promptSnippet: "Delegate isolated tasks to background or synchronous subagents",
		promptGuidelines: [
			"Prefer read-only scout and reviewer agents for unattended background subagent work; asynchronous write-capable subagents can race with main-thread edits.",
		],
		parameters: SubagentParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			latestContext = ctx;
			const mode = requestedMode(params);
			const agentScope: AgentScope = params.agentScope ?? "user";
			const discovery = discoverAgents(ctx.cwd, agentScope);
			if (!mode) {
				const available = discovery.agents.map((agent) => `${agent.name} (${agent.source})`).join(", ") || "none";
				return {
					content: [{ type: "text", text: `Invalid parameters. Provide exactly one mode. Available agents: ${available}` }],
					details: { mode: "single", agentScope, projectAgentsDir: discovery.projectAgentsDir, results: [] },
				};
			}
			if (mode === "parallel" && params.tasks!.length > MAX_PARALLEL_TASKS) {
				return {
					content: [{ type: "text", text: `Too many parallel tasks (${params.tasks!.length}). Maximum: ${MAX_PARALLEL_TASKS}.` }],
					details: { mode, agentScope, projectAgentsDir: discovery.projectAgentsDir, results: [] },
				};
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
							details: { mode, agentScope, projectAgentsDir: discovery.projectAgentsDir, results: [] },
						};
					}
				}
			}

			const workers = buildWorkers(params, mode);
			const background = params.background ?? true;
			const job = jobs.start({
				mode,
				description: jobDescription(workers, mode),
				workers,
				notifyOnFinish: background,
				cancelWhen: background ? undefined : signal,
				isFailure: resultHasFailure,
				run: (jobSignal, jobId) =>
					runWorkflow(
						params,
						mode,
						ctx.cwd,
						discovery.agents,
						agentScope,
						discovery.projectAgentsDir,
						jobSignal,
						background ? undefined : onUpdate,
						(index, status) => jobs.updateWorker(jobId, index, status),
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
					details: { mode, agentScope, projectAgentsDir: discovery.projectAgentsDir, results: [] },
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
			if (!expanded) return new Container();
			const details = result.details as SubagentDetails | undefined;
			if (!details?.results.length) {
				const content = result.content.find((part) => part.type === "text");
				return new Text(content?.type === "text" ? content.text : "(no output)", 0, 0);
			}
			return renderExpandedResult(details, theme);
		},
	});
}
