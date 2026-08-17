import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";

export interface WorkerInvocationConfig {
	sessionId: string;
	reporterPath: string;
	model?: string;
	effort?: string;
	tools?: string[];
	promptFile?: string;
	task: string;
}

/** Build the child command line for Pi 0.84.x's ephemeral-session mode. */
export function createWorkerArgs(config: WorkerInvocationConfig): string[] {
	const args = [
		"--mode",
		"json",
		"-p",
		"--no-session",
		"--session-id",
		config.sessionId,
		"--extension",
		config.reporterPath,
	];
	if (config.model) args.push("--model", config.model);
	if (config.effort) args.push("--thinking", config.effort);
	if (config.tools?.length) args.push("--tools", config.tools.join(","));
	if (config.promptFile) args.push("--append-system-prompt", config.promptFile);
	args.push(`Task: ${config.task}`);
	return args;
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
