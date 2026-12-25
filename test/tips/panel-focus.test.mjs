import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	Editor, getKeybindings, stripTerminalSequences, TuiAltScreen, visibleWidth, VStack,
} from "@earendil-works/pi-tui";
// jiti can expose TypeScript modules through a default namespace in ESM tests.
async function loadTs(path) {
	const module = await import(path);
	return module.default ?? module;
}

process.env.PI_CODING_AGENT_DIR = join(tmpdir(), `tips-ui-${randomUUID()}`);
process.env.LANGUAGE = "en";
process.env.LC_ALL = "en_US.UTF-8";
const { InteractiveMode, initTheme } = await import("@earendil-works/pi-coding-agent");
const { editorTheme, MemoryTerminal } = await loadTs("../path-links/terminal.ts");
const { openTipsPanel } = await loadTs("../../mpep/tips/panel.ts");
const { emptyState } = await loadTs("../../mpep/tips/model.ts");
initTheme("dark");

for (const via of ["mouse", "escape"]) {
	test(`tips: closing via ${via} returns typing to the original editor`, async t => {
		const terminal = new MemoryTerminal(84, 22);
		const tui = new TuiAltScreen(terminal, false, undefined, { copyOnSelect: false });
		const editor = new Editor(tui, editorTheme);
		const root = new VStack([{ component: editor }]);
		tui.addChild(root);
		tui.setLayoutRoot(root);
		tui.setFocus(editor);
		tui.start();
		t.after(() => tui.stop());

		// Run Pi's actual synchronous hide/dispose callback inside mouse dispatch.
		// A direct handleMouse() call would miss Pi's subsequent focus assignment.
		const host = { ui: tui, editor, keybindings: getKeybindings(), extensionOverlays: new Map() };
		const errors = [];
		const ui = {
			custom: InteractiveMode.prototype.showExtensionCustom.bind(host),
			notify: message => errors.push(message),
		};
		const panel = openTipsPanel({ hasUI: true, ui }, {
			isActive: () => true,
			getState: emptyState,
			subscribe: () => () => {},
		});
		await Promise.resolve();
		tui.renderNow();
		assert.equal(tui.isOverlayFocused(), true);
		if (via === "mouse") {
			const lines = tui.getScreenLines().map(stripTerminalSequences);
			const label = "[ Close ]";
			const y = lines.findIndex(line => line.includes(label));
			assert.ok(y >= 0, lines.join("\n"));
			const x = visibleWidth(lines[y].slice(0, lines[y].indexOf(label))) + 2;
			terminal.click(x, y);
		} else {
			terminal.input("\x1b");
		}
		assert.equal(tui.hasOverlay(), false);
		assert.equal(tui.getFocusedComponent() === editor, true, "focus must survive click dispatch");
		terminal.input("x");
		assert.equal(editor.getText(), "x");
		await panel;
		assert.deepEqual(errors, []);
	});
}
