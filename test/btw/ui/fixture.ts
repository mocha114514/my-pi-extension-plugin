import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { theme } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { Editor, stripTerminalSequences, TuiAltScreen, visibleWidth, VStack } from "@earendil-works/pi-tui";
import type { BtwRequest, BtwResult } from "../../../mpep/btw/core/contracts.ts";
import { BtwPanel, type BtwPanelOptions } from "../../../mpep/btw/ui/panel.ts";
import { editorTheme, MemoryTerminal } from "../../path-links/terminal.ts";

initTheme("dark");

/** Pi owns overlay geometry, focus, keyboard and mouse dispatch. Both clipboard
 * routes and the URL opener terminate here; no terminal or provider is used. */
export async function fixture(t: TestContext, options: Partial<BtwPanelOptions> = {}) {
	const terminal = new MemoryTerminal(86, 28);
	const copies: string[] = [];
	const outside: string[] = [];
	const notices: string[] = [];
	const tui = new TuiAltScreen(terminal, false, undefined, {
		copyOnSelect: true,
		copySelection: async () => { outside.push("host copy"); return true; },
		openUrl: () => outside.push("link"),
		onRightClickPaste: () => outside.push("paste"),
	});
	const main = new Editor(tui, editorTheme);
	main.setText("main draft");
	main.onSubmit = () => outside.push("submit");
	const root = new VStack([{ component: main }]);
	tui.addChild(root);
	tui.setLayoutRoot(root);
	tui.setFocus(main);
	tui.start();
	const calls: { request: BtwRequest; result: PromiseWithResolvers<BtwResult>; id: number }[] = [];
	const released: number[] = [];
	let captures = 0;
	let available = true;
	const panel = new BtwPanel({
		tui, theme, label: key => key,
		copy: value => { copies.push(value); return true; },
		notify: message => notices.push(message),
		capture() {
			const id = ++captures;
			if (!available) return undefined;
			return {
				respond(request) {
					const result = Promise.withResolvers<BtwResult>();
					calls.push({ request, result, id });
					return result.promise;
				},
				release() { released.push(id); },
			};
		},
		...options,
	});
	t.after(() => {
		panel.dispose();
		tui.stop();
		assert.deepEqual(outside, []);
		assert.equal(main.getText(), "main draft");
	});
	function lines() {
		tui.renderNow();
		return tui.getScreenLines().map(stripTerminalSequences);
	}
	function point(text: string) {
		const screen = lines();
		const y = screen.findIndex(row => row.includes(text));
		assert.ok(y >= 0, `missing ${text}:\n${screen.join("\n")}`);
		return { x: visibleWidth(screen[y].slice(0, screen[y].indexOf(text))), y };
	}
	function input(...keys: string[]) {
		for (const key of keys) terminal.input!(key);
	}
	function click(button: string) {
		const close = button === "close";
		const { x, y } = point(close ? "× ╮" : `[ ${button} ]`);
		terminal.click(close ? x : x + 2, y);
	}
	function resize(columns: number, rows: number) {
		terminal.columns = columns;
		terminal.rows = rows;
		tui.renderNow(true);
	}
	async function settle() {
		await tick();
		return lines().join("\n");
	}
	await panel.toggle();
	lines();
	return {
		tui, main, terminal, panel, calls, copies, released, notices,
		lines, point, input, click, resize, settle,
		captures: () => captures,
		availability(value: boolean) { available = value; },
	};
}
