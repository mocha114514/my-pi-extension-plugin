import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI, MarkdownTransformer } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };

async function fixture(t: TestContext) {
	const { Marked } = await import("@earendil-works/pi-tui");
	const { setupMarkdownEnhancements } = await import("../../mpep/markdown-enhancer/markdown-rendering-enhancer.ts");
	let transform: MarkdownTransformer;
	t.after(setupMarkdownEnhancements({
		registerMarkdownTransformer(fn) { transform = fn; },
	} as ExtensionAPI));
	// Observe only the extension's source pass, not Pi's subsequent Markdown render.
	const lex = t.mock.method(new Marked().Lexer.prototype, "lex");
	function apply(source: string, messageType: "assistant" | "user" | "assistant-thinking" = "assistant") {
		return transform(source, { messageType, isStreaming: messageType === "assistant", availableWidth: 80 });
	}
	return { apply, lex };
}

test("ordinary prose bypasses source lexing without normalizing whitespace or line endings", async t => {
	const { apply, lex } = await fixture(t);
	for (const source of [
		"",
		"\tA plain paragraph.  \r\nNext line!\rLast line.\n",
		"普通正文，包含数字 123、组合字符 e\u0301 和 emoji 🌱。\n".repeat(100),
		"- one\n- two\n\n`code` and $x + y$ with [label](https://example.invalid/path).",
		"| A | B |\n|---|---|\n| 1 | 2 |\n",
	]) {
		assert.equal(apply(source), source);
		assert.equal(apply(source, "user"), source);
	}
	assert.equal(apply("x != y", "assistant-thinking"), "x != y");
	assert.equal(lex.mock.callCount(), 0);
	assert.equal(apply("x != y"), "x ≠ y");
	assert.ok(lex.mock.callCount() > 0, "the control must reach Pi's source lexer");
});

test("each source enhancement still runs with a lone candidate anywhere in the document", async t => {
	const { apply } = await fixture(t);
	const plain = "ordinary text\r\n".repeat(50);
	for (const [source, expected] of [
		["# Heading", "# ◆ Heading"],
		["###### Deep", "## · Deep"],
		["> [!Tip] value", "> **[Tip]** value"],
		["** spaced **", "**spaced**"],
		["a <=> b", "a ⇔ b"],
		["a ==> b", "a ⇒ b"],
		["a --> b", "a → b"],
		["a -> b", "a → b"],
		["a => b", "a ⇒ b"],
		["a <- b", "a ← b"],
		["a <= b", "a ≤ b"],
		["a >= b", "a ≥ b"],
		["a != b", "a ≠ b"],
	]) {
		assert.equal(apply(`${source}\r${plain}`), `${expected}\r${plain}`);
		assert.equal(apply(`${plain}${source}`, "user"), `${plain}${expected}`);
	}
});

test("a blank quote line does not consume the indentation of the following code", async t => {
	const { apply, lex } = await fixture(t);
	const source = [
		"> example",
		">",
		">     const f = x => x != null;",
		">     const ok = n => n >= 0;",
	].join("\n");
	assert.equal(apply(source), source);
	assert.equal(lex.mock.callCount(), 1);

	// Streaming can add a quoted paragraph after the code without changing its source.
	const continued = `${source}\n>\n> x => y and \`x != y\``;
	assert.equal(apply(continued), `${source}\n>\n> x ⇒ y and \`x != y\``);
	assert.equal(lex.mock.callCount(), 2);
});

test("only Markdown code, not matching quoted prose, keeps its operators inside containers", async t => {
	const { apply } = await fixture(t);
	for (const prefix of ["> ", "> > ", "  > "]) {
		const item = prefix.startsWith("  ") ? "- item\r\n\r\n" : "";
		const block = (prose: string) => item + [
			`${prefix}${prose}`,
			prefix.trimEnd(),
			`${prefix}    a -> b`,
			prefix.trimEnd(),
			`${prefix}   ${prose}`,
		].join("\r\n");
		assert.equal(apply(block("a -> b")), block("a → b"));
	}
});

test("mixed streaming input retains full-document protection and revisits earlier text", async t => {
	const { apply } = await fixture(t);
	const prefix = "Plain opening.\r\n\r\n";
	const code = "```ts\r\na -> b\r\n```\r\n\r\n";
	const math = "$$\nx <= y\n$$\n\n";
	const link = "[a != b](https://example.invalid/q?x=1)";
	const protectedText = prefix + code + math + link;
	assert.equal(apply(prefix), prefix);
	assert.equal(apply(prefix + "```ts\r\na -> b"), prefix + "```ts\r\na -> b");
	assert.equal(apply(protectedText + " and a -> b"), protectedText + " and a → b");

	// Appending a reference definition changes the meaning of the earlier label.
	const label = "[a -> b][ref]";
	const resolved = label + "\n\n[ref]: https://example.invalid/docs\n";
	assert.equal(apply(label), "[a → b][ref]");
	assert.equal(apply(resolved), resolved);
	assert.equal(apply(prefix), prefix);
});
