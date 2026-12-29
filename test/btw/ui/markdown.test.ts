import assert from "node:assert/strict";
import test from "node:test";
import { getMarkdownTheme, type ExtensionAPI, type MarkdownTransformer } from "@earendil-works/pi-coding-agent";
import { getCapabilities, getOsc8LinkAtColumn, Markdown, setCapabilities, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
// These are the locked Pi host's actual renderers. Only the offline comparison
// imports Pi's internals; production receives the display pipeline by injection.
import { createMarkdownTransform } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/markdown-transform.js";
import { createMermaidMarkdownTransformer } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/mermaid.js";
import { theme } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { Transcript } from "../../../mpep/btw/ui/transcript.ts";
import { setupMarkdownEnhancements } from "../../../mpep/markdown-enhancer/markdown-rendering-enhancer.ts";
import { installEditorPathChips } from "../../../mpep/path-links/editor.ts";
import { installMarkdownLinkColor } from "../../../mpep/path-links/link-color.ts";
import { transformPathMarkdown } from "../../../mpep/path-links/paths.ts";
import { fixture } from "./fixture.ts";

const samples = [
	"### Heading\n\n**bold** and `inline`",
	"```ts\nconst color = 12;\n```",
	"Formula: $\\alpha^2 + \\sqrt{9}$",
	"| City | Value |\n|---|---:|\n| 北京 | 3 |\n| 東京 | 4 |",
	"```mermaid\ngraph LR\nA --> B\n```",
	"Read ./synthetic/path/example.ts:42 now.",
];

test("BTW3: Pi main Markdown parity at two widths, live and settled, with inert path labels", t => {
	const capabilities = getCapabilities();
	setCapabilities({ ...capabilities, hyperlinks: true });
	t.after(() => setCapabilities(capabilities));
	const transforms: MarkdownTransformer[] = [createMermaidMarkdownTransformer({ getMode: () => "streaming", theme })];
	const release = setupMarkdownEnhancements({
		registerMarkdownTransformer(transform: MarkdownTransformer) { transforms.push(transform); },
	} as ExtensionAPI);
	t.after(release);
	t.after(installMarkdownLinkColor({ fullscreen: () => true }));
	transforms.push(source => transformPathMarkdown(source, "fullscreen"));
	const display = { theme, label: (key: string) => key, transformers: transforms };
	for (const width of [66, 33]) {
		for (const live of [true, false]) {
			for (const [i, answer] of samples.entries()) {
				const expected = new Markdown(answer, 0, 0, getMarkdownTheme(), undefined, {
					transform: createMarkdownTransform("assistant", () => live, transforms),
				}).render(width);
				const exchange = { question: "synthetic", answer };
				const rows = new Transcript(display).render({
					open: true, background: "ready", draft: "",
					generating: live ? exchange : undefined,
					turns: live ? [] : [{ ...exchange, outcome: "done" }],
				}, width);
				if (!live) assert.equal(rows.at(-1), theme.fg("muted", "─".repeat(width)));
				const actual = rows.slice(3, live ? undefined : -1);
				const visible = actual.map(stripTerminalSequences);
				assert.deepEqual(visible, expected.map(stripTerminalSequences), `sample ${i}, width ${width}, live=${live}`);
				assert.doesNotMatch(actual.join(""), /\x1b\]|mpep-path:/);
				assert.ok(visible.every(line => visibleWidth(line) <= width));
				if (i === 0) assert.match(visible.join(""), /▸ Heading/);
				if (i === 1) {
					// Main-window selection metadata is deliberately not copied into this overlay.
					const colors = (line: string) => line.match(/\x1b\[[0-9;:]*m/g);
					assert.deepEqual(actual.map(colors), expected.map(colors), "keep syntax highlighting");
				}
				if (i === 4 && width === 66) assert.doesNotMatch(visible.join(""), /graph LR/);
				if (i === 5) {
					assert.match(visible.join(""), /example\.ts/);
					assert.doesNotMatch(visible.join(""), /synthetic\/path/);
				}
			}
		}
	}
});

test("BTW3: enhancer failure is local; final render re-runs transformers without the streaming flag", async t => {
	const calls: boolean[] = [];
	const h = await fixture(t, {
		transformers: [
			() => { throw new Error("private transformer failure"); },
			(source, context) => {
				if (context.messageType !== "assistant") return source;
				calls.push(context.isStreaming);
				return source.replace("label", context.isStreaming ? "stream" : "final");
			},
		],
		markdownTheme: () => ({ ...getMarkdownTheme(), highlightCode() { throw new Error("unsupported"); } }),
	});
	h.input("q", "\r");
	const answer = "label\n\n```x\nkept text\n```";
	h.calls[0].request.onDelta(answer);
	const live = await h.settle();
	assert.match(live, /stream/);
	assert.match(live, /kept text/);
	h.calls[0].result.resolve({ kind: "done", text: answer });
	assert.match(await h.settle(), /final/);
	const before = calls.length;
	h.input(..."next draft");
	await h.settle();
	assert.equal(calls.length, before, "draft edits should not re-render settled Markdown");
	assert.ok(calls.includes(true) && calls.at(-1) === false);
});

test("BTW3: Pi path chips in the editor must not expose clickable terminal links", async t => {
	const h = await fixture(t);
	const capabilities = getCapabilities();
	setCapabilities({ ...capabilities, hyperlinks: true });
	t.after(() => setCapabilities(capabilities));
	t.after(installEditorPathChips(() => theme));
	const path = process.platform === "win32" ? String.raw`C:\synthetic\path\example.png` : "/synthetic/path/example.png";
	h.input(...path, " ");
	const point = h.point("example.png");
	assert.doesNotMatch(h.lines()[point.y], /synthetic/);
	// The compositor itself emits OSC 8 resets. Test the destination, not reset bytes.
	assert.equal(getOsc8LinkAtColumn(h.tui.getScreenLines()[point.y], point.x), undefined);
	h.terminal.click(point.x, point.y);
	assert.equal(h.panel.state.draft, path + " ");
	// The chip click places the cursor after a backslash on Windows, where
	// Pi intentionally treats Enter as a newline. Submit via the panel button.
	h.click("send");
	assert.equal(h.calls[0].request.question, path + " ");
});

test("BTW3: raw text fallback is readable and never replays terminal instructions", async t => {
	const h = await fixture(t, { markdownTheme() { throw new Error("offline"); } });
	h.input("q", "\r");
	h.calls[0].request.onDelta("**visible**\x1b]52;c;ZXZpbA==\x07\n```mermaid\ngraph LR\nA --> B\n```\x1b[2J");
	const frame = await h.settle();
	assert.match(frame, /visible/);
	assert.match(frame, /graph LR/);
	assert.doesNotMatch(h.tui.getScreenLines().join(""), /\x1b\]52|\x1b\[2J|ZXZpbA/);
});
