import * as fs from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ASK_TOOL_NAME, CHANNEL_ENV_VAR, readAnswer, writeQuestion } from "./supervisor-channel.ts";

/** How often the child looks for an answer, and how long it waits before giving up. */
const POLL_INTERVAL_MS = 200;
const DEFAULT_ASK_TIMEOUT_MS = 10 * 60 * 1000;

let nextQuestion = 0;

/** Reports child runtime metadata to the parent over the dedicated fd 3 pipe. */
export default function childReporter(pi: ExtensionAPI): void {
	pi.on("session_start", (_event, ctx) => {
		try {
			fs.writeSync(
				3,
				`${JSON.stringify({
					type: "subagent-runtime",
					provider: ctx.model?.provider,
					model: ctx.model?.id,
					effort: ctx.thinkingLevel,
				})}\n`,
			);
		} catch {
			// The reporter is optional when the parent did not provide a metadata pipe.
		}
	});

	const channelDir = process.env[CHANNEL_ENV_VAR];
	if (!channelDir) return;

	/**
	 * Ask the supervising session a question and block until it answers.
	 *
	 * Registered only when the parent provided a channel directory, so a child
	 * run outside this extension never advertises a tool that cannot work. Note
	 * that Pi's `--tools` allowlist covers extension tools: an agent that
	 * restricts its tools must include this one for the channel to be reachable.
	 */
	pi.registerTool({
		name: ASK_TOOL_NAME,
		label: "Ask Supervisor",
		description:
			"Ask the supervising agent a question and wait for its answer. Use when the delegated task is ambiguous and guessing would waste the work.",
		promptSnippet: "Ask the supervising agent a blocking question",
		promptGuidelines: [
			`Use ${ASK_TOOL_NAME} only when the task is genuinely ambiguous and a wrong guess would waste the work; it blocks until a human or the supervising agent replies.`,
		],
		parameters: Type.Object({
			question: Type.String({ description: "The question to ask the supervising agent" }),
			timeoutMs: Type.Optional(
				Type.Integer({
					minimum: 1000,
					maximum: DEFAULT_ASK_TIMEOUT_MS,
					description: "How long to wait for an answer before giving up",
				}),
			),
		}),
		async execute(_toolCallId, params: { question: string; timeoutMs?: number }, signal) {
			const id = `${process.pid.toString(36)}-${(++nextQuestion).toString(36)}`;
			if (!writeQuestion(channelDir, id, params.question)) {
				return {
					content: [{ type: "text", text: "The supervisor channel is unavailable; proceed using your own judgement." }],
					details: { questionId: id, outcome: "unavailable" },
					isError: true,
				};
			}
			const deadline = Date.now() + (params.timeoutMs ?? DEFAULT_ASK_TIMEOUT_MS);
			while (Date.now() < deadline) {
				if (signal?.aborted) {
					return {
						content: [{ type: "text", text: "The question was cancelled." }],
						details: { questionId: id, outcome: "cancelled" },
						isError: true,
					};
				}
				const answer = readAnswer(channelDir, id);
				if (answer !== undefined) {
					return { content: [{ type: "text", text: answer }], details: { questionId: id, outcome: "answered" } };
				}
				// Deliberately not unref'd: this tool call is the child's only work
				// while it waits, and an unref'd timer would let the process exit
				// out from under a question that is about to be answered.
				await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
			}
			return {
				content: [
					{
						type: "text",
						text: "The supervising agent did not answer in time; proceed using your own judgement and say what you assumed.",
					},
				],
				details: { questionId: id, outcome: "timed-out" },
				isError: true,
			};
		},
	});
}
