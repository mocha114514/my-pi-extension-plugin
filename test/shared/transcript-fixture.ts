import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolve as resolveModule } from "import-meta-resolve";
import type { KeybindingsManager as AppKeys, SessionEntry } from "@earendil-works/pi-coding-agent";
import {
	Container, KeybindingsManager, setKeybindings, stripTerminalSequences, TUI_KEYBINDINGS, TuiAltScreen,
	type ScrollView, type Terminal, type VStack,
} from "@earendil-works/pi-tui";

// Resolve preferences and themes only against an unused, isolated agent directory.
const agentDir = join(tmpdir(), `mpep-transcript-${randomUUID()}`);
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.LANGUAGE = "en";
process.env.LC_ALL = "en_US.UTF-8";
const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
const { AssistantMessageComponent, CustomEditor, getAgentDir, initTheme, UserMessageComponent } =
	await import("@earendil-works/pi-coding-agent");
const { createChatViewport } = await import(new URL(
	"./modes/interactive/chat-viewport.js",
	resolveModule("@earendil-works/pi-coding-agent", import.meta.url),
).href);
assert.equal(getAgentDir(), agentDir);
initTheme("dark");
setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS));

class MemoryTerminal implements Terminal {
	kittyProtocolActive = false;
	columns = 72;
	rows = 14;
	private input?: (data: string) => void;

	start(onInput: (data: string) => void) { this.input = onInput; }
	stop() { this.input = undefined; }
	async drainInput() {}
	write() {}
	moveBy() {}
	hideCursor() {}
	showCursor() {}
	clearLine() {}
	clearFromCursor() {}
	clearScreen() {}
	setTitle() {}
	setProgramStatus() {}
	setProgress() {}
	mouse(button: number, x: number, y: number, release = false) {
		this.input?.(`\x1b[<${button};${x + 1};${y + 1}${release ? "m" : "M"}`);
	}
}

const identity = (text: string) => text;
export const theme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text, bold: identity };

/** Real Pi layout, message components and mouse dispatch, without a session or process terminal. */
export function transcriptFixture(embedded = false) {
	const terminal = new MemoryTerminal();
	const tui = new TuiAltScreen(terminal, false, undefined, { copyOnSelect: false });
	const document = new Container();
	const header = new Container();
	const chat = new Container();
	document.addChild(header);
	document.addChild(chat);
	const prefix = { render: () => ["header", ""], invalidate() {} };
	header.addChild(prefix);
	const entries: SessionEntry[] = [];
	for (const seconds of [7, 23]) {
		const id = `user-${seconds}`;
		const timestamp = seconds * 100_000;
		const message = fauxAssistantMessage(Array.from({ length: 16 }, (_, i) => `reply ${seconds}.${i}`).join("\n\n"));
		entries.push({
			type: "message", id, parentId: entries.at(-1)?.id ?? null, timestamp: new Date(timestamp).toISOString(),
			message: { role: "user", content: "again", timestamp },
		}, {
			type: "message", id: `reply-${seconds}`, parentId: id, timestamp: new Date(timestamp + seconds * 1000).toISOString(), message,
		});
		chat.addChild(new UserMessageComponent("again"));
		chat.addChild(new AssistantMessageComponent(message));
	}

	const widgetsAbove = new Container();
	const editor = new Container();
	editor.addChild(new CustomEditor(tui, {
		borderColor: identity,
		selectList: { selectedPrefix: identity, selectedText: identity, description: identity, scrollInfo: identity, noMatch: identity },
	}, { matches: () => false } as unknown as AppKeys, { embedWorkingStatus: embedded }));
	const components = { document, pendingMessages: new Container(), status: new Container(), widgetsAbove, editor, footer: new Container() };
	const { root, transcript } = createChatViewport({ ...components, scrollbar: "always" }) as { root: VStack; transcript: ScrollView };
	for (const component of Object.values(components)) tui.addChild(component);
	tui.setLayoutRoot(root);
	tui.start();

	// renderNow() always marks content dirty. Flush the scheduled frame through
	// Pi's normal path instead, retaining the viewport-only cache semantics.
	function flushFrame() {
		assert.equal(Reflect.get(tui, "renderRequested"), true, "expected a scheduled frame");
		Reflect.set(tui, "renderRequested", false);
		Reflect.get(tui, "renderFrame").call(tui);
	}
	return {
		tui, terminal, root, transcript, document, chat, prefix, entries, widgetsAbove, flushFrame,
		screen: () => tui.getScreenLines().map(stripTerminalSequences),
	};
}
