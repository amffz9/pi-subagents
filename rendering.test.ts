import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth, type Component } from "@earendil-works/pi-tui";
import { HeightLimitedComponent } from "./rendering.ts";

class Lines implements Component {
	invalidated = 0;
	private readonly lines: string[];

	constructor(lines: string[]) {
		this.lines = lines;
	}

	render(_width: number): string[] {
		return this.lines;
	}

	invalidate(): void {
		this.invalidated++;
	}
}

test("height-limited component leaves under-limit output unchanged and forwards invalidation", () => {
	const child = new Lines(["one", "two"]);
	const component = new HeightLimitedComponent(child, { maxRows: 3 });

	assert.deepEqual(component.render(20), ["one", "two"]);
	component.invalidate();
	assert.equal(child.invalidated, 1);
});

test("height-limited component exactly honors its row cap", () => {
	const component = new HeightLimitedComponent(new Lines(["one", "two", "three", "four"]), { maxRows: 3 });
	const rendered = component.render(80);

	assert.equal(rendered.length, 3);
	assert.match(rendered[0], /clipped/);
	assert.equal(rendered[2], "four");
});

test("height-limited component retains headers and the tail when clipping", () => {
	const component = new HeightLimitedComponent(new Lines(["header", "old 1", "old 2", "new 1", "new 2"]), {
		maxRows: 4,
		headerRows: 1,
	});

	assert.deepEqual(component.render(80), ["header", "… 2 clipped…", "new 1", "new 2"]);
});

test("height-limited component treats ANSI and wrapped child output as rendered rows", () => {
	const red = "\x1b[31mlatest\x1b[0m";
	const component = new HeightLimitedComponent(new Lines(["title", "wrapped one", "wrapped two", red]), {
		maxRows: 3,
		headerRows: 1,
	});
	const rendered = component.render(12);

	assert.equal(rendered.length, 3);
	assert.equal(rendered[0], "title");
	assert.equal(rendered[2], red);
	assert.ok(visibleWidth(rendered[1]) <= 12);
	assert.match(rendered[1], /clipped/);
});
