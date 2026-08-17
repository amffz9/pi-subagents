import assert from "node:assert/strict";
import test from "node:test";
import {
	formatResponsePageForRetrieval,
	getResponsePage,
	MAX_RESPONSE_PAGE_BYTES,
} from "../src/response-pages.ts";

test("getResponsePage reports deterministic UTF-8 byte metadata", () => {
	const page = getResponsePage("hello world", 6, 5);

	assert.deepEqual(page, {
		text: "world",
		byteStart: 6,
		byteEnd: 11,
		byteTotal: 11,
		hasMore: false,
	});
});

test("getResponsePage does not split multibyte UTF-8 characters", () => {
	const text = "a😀bé"; // a=1, 😀=4, b=1, é=2 bytes

	assert.deepEqual(getResponsePage(text, 0, 4), {
		text: "a",
		byteStart: 0,
		byteEnd: 1,
		byteTotal: 8,
		hasMore: true,
	});
	assert.deepEqual(getResponsePage(text, 2, 6), {
		text: "bé",
		byteStart: 5,
		byteEnd: 8,
		byteTotal: 8,
		hasMore: false,
	});
});

test("getResponsePage handles empty, exhausted, and too-small pages", () => {
	assert.deepEqual(getResponsePage("", 0, 10), {
		text: "",
		byteStart: 0,
		byteEnd: 0,
		byteTotal: 0,
		hasMore: false,
	});
	assert.deepEqual(getResponsePage("ok", 99, 10), {
		text: "",
		byteStart: 2,
		byteEnd: 2,
		byteTotal: 2,
		hasMore: false,
	});
	assert.deepEqual(getResponsePage("😀", 0, 3), {
		text: "",
		byteStart: 0,
		byteEnd: 0,
		byteTotal: 4,
		hasMore: true,
	});
});

test("getResponsePage caps lines without skipping content in its byte offsets", () => {
	const page = getResponsePage("one\ntwo\nthree\nfour", 0, 100, 2);
	assert.equal(page.text, "one\ntwo");
	assert.equal(page.byteEnd, Buffer.byteLength("one\ntwo"));
	assert.equal(page.hasMore, true);
	assert.equal(getResponsePage("one\ntwo\nthree\nfour", page.byteEnd, 100, 2).text, "\nthree");
});

test("getResponsePage validates pagination bounds", () => {
	assert.throws(() => getResponsePage("x", -1, 1), RangeError);
	assert.throws(() => getResponsePage("x", 0.5, 1), RangeError);
	assert.throws(() => getResponsePage("x", 0, MAX_RESPONSE_PAGE_BYTES + 1), RangeError);
	assert.throws(() => getResponsePage("x", 0, 1, 1), RangeError);
});

test("formatResponsePageForRetrieval includes offsets and continuation state", () => {
	assert.equal(
		formatResponsePageForRetrieval(getResponsePage("abcdef", 0, 3)),
		"[Response bytes 0-3 of 6; more available]\nabc",
	);
	assert.equal(
		formatResponsePageForRetrieval(getResponsePage("abcdef", 3, 3)),
		"[Response bytes 3-6 of 6]\ndef",
	);
});
