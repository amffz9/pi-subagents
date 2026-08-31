export const MAX_OUTPUT_LINES = 2000;

function truncateUtf8Prefix(value: string, byteLimit: number): string {
	const bytes = Buffer.from(value, "utf8");
	if (bytes.length <= byteLimit) return value;
	const decoder = new TextDecoder("utf-8", { fatal: true });
	for (let end = byteLimit; end >= Math.max(0, byteLimit - 3); end--) {
		try {
			return decoder.decode(bytes.subarray(0, end));
		} catch {
			// Move to the previous complete UTF-8 code point.
		}
	}
	return "";
}

/**
 * Append to a rolling tail, discarding the oldest bytes past the budget.
 * Child stderr is unbounded, so it is retained as a diagnostic tail instead.
 */
export function appendBoundedTail(existing: string, chunk: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	const combined = existing + chunk;
	const bytes = Buffer.from(combined, "utf8");
	if (bytes.length <= maxBytes) return combined;
	const decoder = new TextDecoder("utf-8", { fatal: true });
	for (let start = bytes.length - maxBytes; start < bytes.length; start++) {
		try {
			return decoder.decode(bytes.subarray(start));
		} catch {
			// Advance past a partial UTF-8 code point left at the cut.
		}
	}
	return "";
}

/** Truncate model-visible text to Pi's standard line and UTF-8 byte limits. */
export function truncateModelOutput(
	output: string,
	byteLimit: number,
	fullOutputLocation: string,
	lineLimit = MAX_OUTPUT_LINES,
): string {
	const normalizedLineLimit = Math.max(3, Math.floor(lineLimit));
	const lines = output.split("\n");
	const originalBytes = Buffer.byteLength(output, "utf8");
	if (lines.length <= normalizedLineLimit && originalBytes <= byteLimit) return output;

	const notice = `[Output truncated from ${lines.length} lines / ${originalBytes} bytes to protect model context. Full output ${fullOutputLocation}.]`;
	const suffix = `\n\n${notice}`;
	const contentByteLimit = Math.max(0, byteLimit - Buffer.byteLength(suffix, "utf8"));
	const truncated = truncateUtf8Prefix(lines.slice(0, Math.max(0, normalizedLineLimit - 2)).join("\n"), contentByteLimit);
	if (contentByteLimit === 0) return truncateUtf8Prefix(notice, byteLimit);
	return `${truncated}${suffix}`;
}
