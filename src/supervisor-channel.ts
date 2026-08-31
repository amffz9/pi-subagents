/**
 * Parent side of the worker ask/answer channel.
 *
 * A worker sometimes needs something only the supervisor can provide — a
 * decision, a credential-free clarification, a choice between two readings of
 * its task. Pi gives the parent a read-only view of the child (stdout JSONL and
 * the fd-3 metadata pipe); there is no documented parent-to-child channel for a
 * running print-mode child. So the two sides meet on the filesystem instead: a
 * private directory per worker, questions written by the child, answers written
 * by the parent, both as whole files that appear atomically via rename.
 *
 * A directory is used rather than an extra pipe because it is entirely within
 * documented behaviour — no assumption about which file descriptors Pi leaves
 * open in a child — and because it degrades safely: if the parent dies, the
 * child's poll simply times out instead of blocking forever on a pipe nobody
 * will ever write to.
 *
 * The directory is created 0700 under the OS temp dir and removed when the
 * worker ends. Question and answer bodies are capped, and a bounded number of
 * questions is accepted per worker, so a looping child cannot fill the disk.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** Env var naming the channel directory inside a spawned worker. */
export const CHANNEL_ENV_VAR = "PI_SUBAGENT_CHANNEL";

/** The child-side tool name; must be allowlisted when an agent restricts its tools. */
export const ASK_TOOL_NAME = "ask_supervisor";

export const MAX_QUESTION_BYTES = 8 * 1024;
export const MAX_ANSWER_BYTES = 16 * 1024;
/** Bounded so a child stuck in a loop cannot fill the channel directory. */
export const MAX_QUESTIONS_PER_WORKER = 50;

const QUESTION_PREFIX = "q-";
const ANSWER_PREFIX = "a-";
const JSON_SUFFIX = ".json";

export interface ChannelQuestion {
	id: string;
	text: string;
	askedAt: number;
}

/** Cap in bytes without splitting a multi-byte character in half. */
export function capBytes(text: string, maxBytes: number): string {
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	let buffer = Buffer.from(text, "utf8").subarray(0, maxBytes);
	while (buffer.length > 0) {
		const decoded = buffer.toString("utf8");
		if (Buffer.byteLength(decoded, "utf8") === buffer.length) return decoded;
		buffer = buffer.subarray(0, buffer.length - 1);
	}
	return "";
}

/**
 * Write a file so a reader never observes a partial one. The temp file is
 * created in the same directory so the rename cannot cross a filesystem.
 */
export function writeAtomic(filePath: string, contents: string): void {
	const temporary = `${filePath}.${process.pid}.tmp`;
	fs.writeFileSync(temporary, contents, { encoding: "utf8", mode: 0o600 });
	fs.renameSync(temporary, filePath);
}

function isSafeId(id: string): boolean {
	// Ids become file names; anything else could escape the channel directory.
	return /^[A-Za-z0-9_-]{1,64}$/.test(id);
}

/**
 * A worker's private question/answer directory, owned by the parent.
 *
 * `collect()` is polled rather than watched: fs.watch semantics vary by
 * platform and silently miss events on some of them, and a missed question
 * would hang a worker indefinitely.
 */
export class SupervisorChannel {
	readonly dir: string;
	private readonly seen = new Set<string>();
	private accepted = 0;
	private closed = false;

	private constructor(dir: string) {
		this.dir = dir;
	}

	static create(prefix = "pi-subagent-channel-"): SupervisorChannel {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
		// mkdtemp is already 0700, but say so explicitly: the channel carries task
		// content, and a permissive umask elsewhere must not widen it.
		fs.chmodSync(dir, 0o700);
		return new SupervisorChannel(dir);
	}

	/** Attach to an existing directory (the child side, and tests). */
	static attach(dir: string): SupervisorChannel {
		return new SupervisorChannel(dir);
	}

	/** Questions written since the last call. Never throws. */
	collect(): ChannelQuestion[] {
		if (this.closed) return [];
		let entries: string[];
		try {
			entries = fs.readdirSync(this.dir);
		} catch {
			return [];
		}
		const questions: ChannelQuestion[] = [];
		for (const entry of entries.sort()) {
			if (!entry.startsWith(QUESTION_PREFIX) || !entry.endsWith(JSON_SUFFIX)) continue;
			const id = entry.slice(QUESTION_PREFIX.length, -JSON_SUFFIX.length);
			if (!isSafeId(id) || this.seen.has(id)) continue;
			this.seen.add(id);
			if (this.accepted >= MAX_QUESTIONS_PER_WORKER) continue;
			let parsed: { text?: unknown; askedAt?: unknown };
			try {
				parsed = JSON.parse(fs.readFileSync(path.join(this.dir, entry), "utf8"));
			} catch {
				// A malformed or half-written question is skipped, not fatal.
				continue;
			}
			if (typeof parsed.text !== "string") continue;
			this.accepted++;
			questions.push({
				id,
				text: capBytes(parsed.text, MAX_QUESTION_BYTES),
				askedAt: typeof parsed.askedAt === "number" ? parsed.askedAt : Date.now(),
			});
		}
		return questions;
	}

	/** Answer a question. False when the id is unusable or the write fails. */
	answer(id: string, text: string): boolean {
		if (this.closed || !isSafeId(id)) return false;
		try {
			writeAtomic(
				path.join(this.dir, `${ANSWER_PREFIX}${id}${JSON_SUFFIX}`),
				JSON.stringify({ text: capBytes(text, MAX_ANSWER_BYTES), answeredAt: Date.now() }),
			);
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * Remove the directory. Any child still polling stops seeing answers and
	 * falls through to its own timeout, which is the intended degradation.
	 */
	close(): void {
		this.closed = true;
		try {
			fs.rmSync(this.dir, { recursive: true, force: true });
		} catch {
			// Best-effort cleanup must not affect a worker's outcome.
		}
	}
}

/** Child-side: write a question and return its id, or undefined if the channel is unusable. */
export function writeQuestion(dir: string, id: string, text: string): boolean {
	if (!isSafeId(id)) return false;
	try {
		writeAtomic(
			path.join(dir, `${QUESTION_PREFIX}${id}${JSON_SUFFIX}`),
			JSON.stringify({ text: capBytes(text, MAX_QUESTION_BYTES), askedAt: Date.now() }),
		);
		return true;
	} catch {
		return false;
	}
}

/** Child-side: read an answer if it has landed yet. */
export function readAnswer(dir: string, id: string): string | undefined {
	if (!isSafeId(id)) return undefined;
	try {
		const parsed = JSON.parse(fs.readFileSync(path.join(dir, `${ANSWER_PREFIX}${id}${JSON_SUFFIX}`), "utf8"));
		return typeof parsed.text === "string" ? parsed.text : undefined;
	} catch {
		return undefined;
	}
}
