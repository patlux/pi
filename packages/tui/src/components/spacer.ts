import type { Component } from "../tui.ts";

/**
 * Spacer component that renders empty lines
 */
export class Spacer implements Component {
	private lines: number;
	private cachedLines?: readonly string[];

	constructor(lines: number = 1) {
		this.lines = lines;
	}

	setLines(lines: number): void {
		if (lines === this.lines) return;
		this.lines = lines;
		this.cachedLines = undefined;
	}

	invalidate(): void {
		this.cachedLines = undefined;
	}

	render(_width: number): readonly string[] {
		if (!this.cachedLines) {
			const count = Math.max(0, this.lines);
			const result: string[] = new Array(count);
			for (let i = 0; i < count; i++) {
				result[i] = "";
			}
			this.cachedLines = result;
		}
		return this.cachedLines;
	}
}
