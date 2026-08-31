import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { ASK_TOOL_NAME } from "./supervisor-channel.ts";

export interface WorkerInvocationConfig {
	sessionId: string;
	reporterPath: string;
	model?: string;
	effort?: string;
	tools?: string[];
	promptFile?: string;
	/** True when this worker was given an ask/answer channel and may call ask_supervisor. */
	askChannel?: boolean;
}

/**
 * Build the child command line for Pi 0.84.x's ephemeral-session mode.
 *
 * The child is launched isolated from whatever extensions/skills/prompt-templates/
 * context files are globally discovered on this machine — otherwise a globally
 * installed copy of this very extension would load inside its own children,
 * enabling recursive delegation. --extension still loads the child-reporter
 * explicitly even under --no-extensions.
 *
 * tools is a three-way switch, not a boolean: undefined means "don't pass
 * --tools at all" (child gets Pi's default toolset), [] means "the agent
 * explicitly wants no tools" (--no-tools), and a non-empty list restricts the
 * child to exactly those tools.
 *
 * Note that --tools is an allowlist over extension tools as well as built-ins,
 * so a restricted worker that should be able to reach the supervisor has to
 * name ask_supervisor explicitly; with [] the ask channel cannot exist at all,
 * which askChannelUsable reports so the caller does not offer a dead channel.
 */
export function createWorkerArgs(config: WorkerInvocationConfig): string[] {
	const args = [
		"--mode",
		"json",
		"-p",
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
		if (config.tools.length) {
			// --tools is a strict allowlist over extension tools too, so the ask
			// channel has to be named explicitly or the child would advertise a
			// tool that Pi then filters away.
			const tools = config.askChannel ? [...config.tools, ASK_TOOL_NAME] : config.tools;
			args.push("--tools", [...new Set(tools)].join(","));
		} else {
			args.push("--no-tools");
		}
	}
	if (config.promptFile) args.push("--append-system-prompt", config.promptFile);
	return args;
}

/**
 * Whether an ask channel can work for this tool configuration. `--no-tools`
 * disables every tool including the reporter's, so a worker configured that way
 * can never ask a question, and the parent should not pretend otherwise.
 */
export function askChannelUsable(tools: string[] | undefined): boolean {
	return tools === undefined || tools.length > 0;
}

/**
 * The task never travels in argv: a chained step can interpolate an entire
 * previous step's output, which can exceed ARG_MAX and leaks prompts into
 * `ps` output. Pi merges piped stdin into the initial prompt in print mode,
 * so the caller writes this to the child's stdin instead.
 */
export function createTaskInput(task: string): string {
	return `Task: ${task}\n`;
}

export interface TemporaryPromptFile {
	path: string;
	cleanup(): Promise<void>;
}

/**
 * Create the only on-disk child input: Pi's appended system-prompt file.
 * Call cleanup from a finally block after the child has exited.
 */
export async function createTemporaryPromptFile(agentName: string, prompt: string): Promise<TemporaryPromptFile | undefined> {
	if (!prompt.trim()) return undefined;
	const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-subagent-prompt-"));
	const safeName = agentName.replace(/[^\w.-]+/g, "_");
	const filePath = path.join(dir, `prompt-${safeName}.md`);
	try {
		await withFileMutationQueue(filePath, async () => {
			await fs.promises.writeFile(filePath, prompt, { encoding: "utf8", mode: 0o600 });
		});
	} catch (error) {
		await fs.promises.rm(dir, { recursive: true, force: true });
		throw error;
	}
	return {
		path: filePath,
		cleanup: () => fs.promises.rm(dir, { recursive: true, force: true }),
	};
}
