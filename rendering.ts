import { truncateToWidth, type Component } from "@earendil-works/pi-tui";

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
