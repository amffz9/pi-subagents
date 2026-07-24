/** The largest UTF-8 byte page that may be returned for a response. */
export const MAX_RESPONSE_PAGE_BYTES = 50 * 1024;

/** A UTF-8-safe slice of a final subagent response. */
export interface ResponsePage {
	text: string;
	byteStart: number;
	byteEnd: number;
	byteTotal: number;
	hasMore: boolean;
}

function requireNonNegativeInteger(value: number, name: string): void {
	if (!Number.isSafeInteger(value) || value < 0) {
		throw new RangeError(`${name} must be a non-negative safe integer`);
	}
}

/**
 * Returns a byte- and line-bounded page of a response using UTF-8 byte positions.
 *
 * An offset in the middle of a UTF-8 code point is advanced to the next code
 * point boundary. Likewise, a page end is moved back to its preceding
 * boundary. This means a returned page never contains a partial code point.
 */
export function getResponsePage(
	text: string,
	byteOffset: number,
	byteLimit: number,
	lineLimit = Number.MAX_SAFE_INTEGER,
): ResponsePage {
	requireNonNegativeInteger(byteOffset, "byteOffset");
	requireNonNegativeInteger(byteLimit, "byteLimit");
	if (!Number.isSafeInteger(lineLimit) || lineLimit < 2) throw new RangeError("lineLimit must be a safe integer of at least 2");
	if (byteLimit > MAX_RESPONSE_PAGE_BYTES) {
		throw new RangeError(`byteLimit must not exceed ${MAX_RESPONSE_PAGE_BYTES}`);
	}

	const bytes = Buffer.from(text, "utf8");
	const byteTotal = bytes.length;
	let byteStart = Math.min(byteOffset, byteTotal);

	// UTF-8 continuation bytes have the form 10xxxxxx. Starting at one would
	// produce an invalid decoded prefix, so move to the next code point instead.
	while (byteStart < byteTotal && (bytes[byteStart] & 0xc0) === 0x80) byteStart++;

	let byteEnd = Math.min(byteStart + byteLimit, byteTotal);
	while (byteEnd > byteStart && byteEnd < byteTotal && (bytes[byteEnd] & 0xc0) === 0x80) byteEnd--;

	let newlines = 0;
	for (let index = byteStart; index < byteEnd; index++) {
		if (bytes[index] !== 0x0a) continue;
		newlines++;
		if (newlines === lineLimit) {
			byteEnd = index;
			break;
		}
	}

	return {
		text: bytes.subarray(byteStart, byteEnd).toString("utf8"),
		byteStart,
		byteEnd,
		byteTotal,
		hasMore: byteEnd < byteTotal,
	};
}

/** Formats page metadata and content for a response-retrieval tool result. */
export function formatResponsePageForRetrieval(page: ResponsePage): string {
	const more = page.hasMore ? "; more available" : "";
	return `[Response bytes ${page.byteStart}-${page.byteEnd} of ${page.byteTotal}${more}]\n${page.text}`;
}
