const MAX_OUTPUT_LINES = 2000;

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

/** Truncate model-visible text to Pi's standard line and UTF-8 byte limits. */
export function truncateModelOutput(output: string, byteLimit: number, fullOutputLocation: string): string {
	const lines = output.split("\n");
	const originalBytes = Buffer.byteLength(output, "utf8");
	if (lines.length <= MAX_OUTPUT_LINES && originalBytes <= byteLimit) return output;

	const notice = `[Output truncated from ${lines.length} lines / ${originalBytes} bytes to protect model context. Full output ${fullOutputLocation}.]`;
	const suffix = `\n\n${notice}`;
	const contentByteLimit = Math.max(0, byteLimit - Buffer.byteLength(suffix, "utf8"));
	const truncated = truncateUtf8Prefix(lines.slice(0, MAX_OUTPUT_LINES - 2).join("\n"), contentByteLimit);
	if (contentByteLimit === 0) return truncateUtf8Prefix(notice, byteLimit);
	return `${truncated}${suffix}`;
}
