import type { Terminal } from "@earendil-works/pi-tui";

// Only the terminal is synthetic. Pi still performs layout, hit testing,
// selection, input dispatch, hyperlink lookup and screen composition.
export class MemoryTerminal implements Terminal {
	kittyProtocolActive = false;
	input?: (data: string) => void;

	constructor(public columns = 80, public rows = 12) {}

	start(input: (data: string) => void) { this.input = input; }
	stop() { this.input = undefined; }
	write() {}
	async drainInput() {}
	moveBy() {}
	hideCursor() {}
	showCursor() {}
	clearLine() {}
	clearFromCursor() {}
	clearScreen() {}
	setTitle() {}
	setProgress() {}
	setProgramStatus() {}

	click(x: number, y: number) {
		this.input!(`\x1b[<0;${x + 1};${y + 1}M`);
		this.input!(`\x1b[<0;${x + 1};${y + 1}m`);
	}

	drag(x: number, y: number, toX: number, toY = y) {
		this.input!(`\x1b[<0;${x + 1};${y + 1}M`);
		this.input!(`\x1b[<32;${toX + 1};${toY + 1}M`);
		this.input!(`\x1b[<0;${toX + 1};${toY + 1}m`);
	}
}

export const plain = (text: string) => text;
export const pathTheme = () => ({ fg: (_key: string, text: string) => text });
export const editorTheme = {
	borderColor: plain,
	selectList: { selectedPrefix: plain, selectedText: plain, description: plain, scrollInfo: plain, noMatch: plain },
};
