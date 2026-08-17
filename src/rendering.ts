import { truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";

export interface DistributedPreviewEntry {
	summary: Component;
	response?: Component;
}

/**
 * Renders a compact header plus every result summary and a fair share of each
 * response tail. This prevents one wrapped response from hiding its siblings.
 */
export class DistributedPreviewComponent implements Component {
	private readonly header: Component;
	private readonly entries: DistributedPreviewEntry[];
	private readonly maxRows: number;

	constructor(header: Component, entries: DistributedPreviewEntry[], maxRows: number) {
		this.header = header;
		this.entries = entries;
		this.maxRows = maxRows;
	}

	invalidate(): void {
		this.header.invalidate();
		for (const entry of this.entries) {
			entry.summary.invalidate();
			entry.response?.invalidate();
		}
	}

	handleInput(data: string): void {
		this.header.handleInput?.(data);
		for (const entry of this.entries) {
			entry.summary.handleInput?.(data);
			entry.response?.handleInput?.(data);
		}
	}

	render(width: number): string[] {
		const rowLimit = Math.max(0, Math.floor(this.maxRows));
		if (rowLimit === 0) return [];
		const compactRow = (component: Component): string => {
			const rendered = component.render(width);
			if (rendered.length <= 1) return truncateToWidth(rendered[0] ?? "", width);
			const tail = rendered[rendered.length - 1];
			const separator = " | ";
			const headWidth = Math.max(0, width - visibleWidth(tail) - visibleWidth(separator));
			if (headWidth === 0) return truncateToWidth(tail, width);
			return `${truncateToWidth(rendered[0], headWidth)}${separator}${truncateToWidth(tail, width - headWidth - visibleWidth(separator))}`;
		};
		const header = compactRow(this.header);
		const summaries = this.entries.map((entry) => compactRow(entry.summary));
		const responseRows = this.entries.map((entry) => entry.response?.render(width) ?? []);
		const allocations: number[] = responseRows.map(() => 0);
		let remaining = Math.max(0, rowLimit - 1 - summaries.length);
		for (let index = 0; index < responseRows.length && remaining > 0; index++) {
			if (responseRows[index].length === 0) continue;
			allocations[index] = 1;
			remaining--;
		}

		while (remaining > 0) {
			let added = false;
			for (let index = 0; index < responseRows.length && remaining > 0; index++) {
				if (allocations[index] >= responseRows[index].length) continue;
				allocations[index]++;
				remaining--;
				added = true;
			}
			if (!added) break;
		}

		const lines = [header];
		for (let index = 0; index < this.entries.length; index++) {
			if (lines.length >= rowLimit) break;
			lines.push(summaries[index]);
			const count = Math.min(allocations[index], rowLimit - lines.length);
			if (count > 0) lines.push(...responseRows[index].slice(-count));
		}
		return lines.slice(0, rowLimit);
	}
}

export interface HeightLimitedComponentOptions {
	/** Maximum number of rendered rows, including the clipped-output indicator. */
	maxRows: number;
	/** Number of leading rows to retain when the child is clipped. Defaults to zero. */
	headerRows?: number;
	/** Text shown between retained headers and tail rows when output is clipped. */
	indicator?: string | ((clippedRows: number) => string);
}

const defaultIndicator = (clippedRows: number) => `… ${clippedRows} clipped…`;

/**
 * Caps a component's rendered height while retaining its most recent output.
 * When clipping is necessary, optional leading header rows are followed by an
 * indicator and then as many trailing rows as fit within the cap.
 */
export class HeightLimitedComponent implements Component {
	private readonly child: Component;
	private readonly options: HeightLimitedComponentOptions;

	constructor(child: Component, options: HeightLimitedComponentOptions) {
		this.child = child;
		this.options = options;
	}

	get wantsKeyRelease(): boolean | undefined {
		return this.child.wantsKeyRelease;
	}

	handleInput(data: string): void {
		this.child.handleInput?.(data);
	}

	invalidate(): void {
		this.child.invalidate();
	}

	render(width: number): string[] {
		const lines = this.child.render(width);
		const maxRows = Math.max(0, Math.floor(this.options.maxRows));
		if (lines.length <= maxRows) return lines;
		if (maxRows === 0) return [];

		// Always reserve one row for the indicator, even when that means no tail
		// rows fit (for example, a one-row cap).
		const headerRows = Math.min(Math.max(0, Math.floor(this.options.headerRows ?? 0)), maxRows - 1, lines.length);
		const tailRows = maxRows - headerRows - 1;
		const clippedRows = lines.length - headerRows - tailRows;
		const indicator = typeof this.options.indicator === "function" ? this.options.indicator(clippedRows) : this.options.indicator;

		return [
			...lines.slice(0, headerRows),
			truncateToWidth(indicator ?? defaultIndicator(clippedRows), width),
			...(tailRows === 0 ? [] : lines.slice(-tailRows)),
		];
	}
}
