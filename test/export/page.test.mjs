import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const script = readFileSync(new URL("../../mpep/export/template/page.js", import.meta.url), "utf8");

// Exercise the shipped viewer's event handlers without a browser or a real clipboard.
function control() {
	return {
		addEventListener(name, listener) { this[name] = listener; },
		setAttribute(name, value) { this[name] = value; },
		getAttribute(name) { return this[name]; },
	};
}

function block(...parts) {
	const root = {
		...control(),
		classList: { contains: () => false },
		hasAttribute(name) { return name in this; },
		matches() { return this["data-open"] === "0"; },
		querySelectorAll: () => [],
		closest: () => null,
		normalizations: 0,
		normalize() { this.normalizations++; },
		get textContent() { return this.nodes.map(node => node.textContent).join(""); },
		replaceChild(next, previous) {
			const nodes = next.fragment ?? [next];
			for (const node of nodes) node.parentElement = node.parentNode = this;
			this.nodes.splice(this.nodes.indexOf(previous), 1, ...nodes);
		},
	};
	root.nodes = parts.map(nodeValue => ({ nodeValue, textContent: nodeValue, parentNode: root, parentElement: root }));
	return root;
}

// Match the template's structure: only a fold's direct .body is hidden.
// A header and the run's final answer remain visible when that fold closes.
function group(className, ...children) {
	const root = block();
	root.classList.contains = name => name === className;
	root.children = children;
	for (const child of children) child.parentElement = root;
	root.querySelectorAll = selector => descendants(root).filter(node =>
		node.hasAttribute("data-fold") && (selector === "[data-fold]" || node["data-open"] === "0"));
	return root;
}

function descendants(root) {
	return (root.children ?? []).flatMap(child => [child, ...descendants(child)]);
}

function fold(title, ...body) {
	const root = group("fold", group("head", block(title)), group("body", ...body));
	root["data-fold"] = "1";
	root["data-open"] = "0";
	return root;
}

function conversation() {
	const nested = fold("nested title", block("deep", "est hit"));
	const first = fold("first title", block("first result"), nested);
	const second = fold("second title", block("second result"));
	const third = fold("third title", block("third result"));
	const root = fold("run title", first, second, third);
	const answer = group("tail", block("final answer"));
	answer.parentElement = root;
	root.children.push(answer);
	const state = () => [root, first, nested, second, third].map(node => node["data-open"]).join("");
	return { root, first, nested, second, third, state };
}

function viewer(...timeline) {
	return createViewer(timeline);
}

function createViewer(timeline, libraries = {}) {
	const archive = block();
	archive.classList.contains = name => name === "archive";
	archive["data-fold"] = "1";
	archive["data-open"] = "0";
	let reads = 0;
	const code = { get textContent() { reads++; return '{"hidden":"raw-only"}'; } };
	const pre = {
		firstChild: code,
		get textContent() { return code.textContent; },
		querySelector: () => null,
		appendChild(button) { code.nextSibling = button; },
	};
	const transcript = group("transcript", ...timeline, archive);
	const findFolds = transcript.querySelectorAll;
	transcript.querySelectorAll = selector => {
		if (selector === "[data-md]") return descendants(transcript).filter(node => node.dataset);
		if (selector === "pre") return [pre, ...descendants(transcript).filter(node => node.tag === "pre")];
		return selector === "[data-fold]" ? findFolds(selector) : [];
	};
	const actions = ["expand", "collapse"].map(action => ({ ...control(), "data-act": action }));
	const ids = { transcript, q: control(), matches: {}, "toggle-hidden": control() };
	const document = {
		...control(),
		getElementById: id => ids[id],
		querySelectorAll: selector => selector === ".bar button[data-act]" ? actions : [],
		createElement: tag => ({ ...control(), tag }),
		createTextNode: nodeValue => ({ nodeValue, textContent: nodeValue }),
		createDocumentFragment: () => ({ fragment: [], appendChild(node) { this.fragment.push(node); } }),
		createTreeWalker(root) {
			assert.notEqual(root, archive, "the archive is never searched");
			root.walks = (root.walks ?? 0) + 1;
			const nodes = [root, ...descendants(root)].flatMap(node => node.nodes);
			let i = 0;
			return { nextNode() { return this.currentNode = nodes[i++]; } };
		},
	};
	const navigator = {};
	runInNewContext(script, {
		document, navigator, ...libraries,
		window: { MPEP: { matches: "{count} blocks" }, ...libraries },
		NodeFilter: { SHOW_TEXT: 4 },
		clearTimeout() {},
		setTimeout(callback, delay) { if (delay === 120) callback(); },
	});
	return {
		archive, navigator, button: code.nextSibling, reads: () => reads,
		search(value) { ids.q.value = value; ids.q.input(); return ids.matches.textContent; },
		toggle() { ids["toggle-hidden"].click(); return ids.matches.textContent; },
		click(fold) { document.click({ target: { closest: () => ({ parentElement: fold }) } }); },
		openArchive() { this.click(archive); },
		all(open) { actions[open ? 0 : 1].click(); },
		key(key) { document.keydown({ key }); },
	};
}

test("timeline search caps marks, counts blocks independently, and never searches or opens raw JSON", () => {
	const original = "a".repeat(20_000);
	const first = block(original);
	const second = block("İFoo[", "Bar]");
	const hidden = block("hidden");
	hidden["data-hidden-message"] = "";
	const page = viewer(first, second, hidden);
	assert.equal(page.search("a"), "2 blocks");
	assert.equal(first.nodes.filter(node => node.tag === "mark").length, 512);
	assert.equal(second.hidden, false);
	assert.equal(page.search("foo[bar]"), "1 blocks");
	assert.equal(first.normalizations, 1);
	assert.equal(first.textContent, original);
	assert.equal(second.nodes.filter(node => node.tag === "mark").map(node => node.textContent).join(""), "Foo[Bar]");
	assert.equal(page.search("hidden"), "no matches");
	assert.equal(page.toggle(), "1 blocks");
	assert.equal(page.toggle(), "no matches");
	assert.equal(page.search("raw-only"), "no matches");
	assert.equal(page.archive["data-open"], "0");
	page.openArchive();
	assert.equal(page.search(""), "");
	assert.equal(page.archive["data-open"], "1");
	assert.equal(page.reads(), 0);
	assert.equal(second.textContent, "İFoo[Bar]");
	assert.equal(hidden.hidden, true);
});

test("Bash timeline search locates literal command and output without taking over manual folds", () => {
	// The pre's text node contains decoded HTML characters, not markup.
	const command = "`literal`  <tag> &";
	const output = "# **heading**";
	const original = `$   ${command}\n\t${output}  \n`;
	const pre = block(original);
	const bash = group("user", group("meta", block("user")), pre);
	const other = conversation();
	const page = viewer(bash, other.root);
	page.click(other.root);
	page.click(other.second);
	for (const query of [command, output]) {
		assert.equal(page.search(query), "1 blocks");
		assert.equal(bash.hidden, false);
		assert.equal(other.root.hidden, true);
		assert.deepEqual(pre.nodes.filter(node => node.tag === "mark").map(node => node.textContent), [query]);
	}
	assert.equal(page.search("raw-only"), "no matches");
	page.search("");
	assert.equal(pre.textContent, original);
	assert.equal(other.state(), "10010");
	assert.equal(page.archive["data-open"], "0");
	assert.equal(page.reads(), 0);
});

// State order: run, first tool, its nested call, second tool, third tool.
test("search opens only bodies hiding matches, never the visible heading or final answer", () => {
	const { root, state } = conversation();
	const page = viewer(root);
	for (const [query, expected] of [
		["deepest hit", "11100"], // Split across text nodes.
		["nested title", "11000"],
		["first title", "10000"],
		["second result", "10010"],
		["result", "11011"],
		["run title", "00000"],
		["final answer", "00000"],
	]) {
		assert.equal(page.search(query), "1 blocks");
		assert.equal(state(), expected, query);
	}
	page.search("");
	assert.equal(state(), "00000");
});

test("manual fold choices survive query changes, hidden-message toggles and clearing", () => {
	const { root, first, nested, second, third, state } = conversation();
	const page = viewer(root);
	page.click(root);
	page.click(third);
	page.search("deepest");
	assert.equal(state(), "11101");
	page.click(nested); // Close an automatically opened result.
	page.click(first);
	page.click(first); // Reopen it manually, transferring control from search.
	page.click(second); // Open a non-hit.
	page.click(third); // Close an originally open result.
	page.toggle();
	assert.equal(state(), "11010");
	page.search("third result");
	assert.equal(state(), "11010");
	page.search("deepest hit");
	assert.equal(state(), "11010");
	page.search("");
	assert.equal(state(), "11010");
	// Once cleared, an independent search can reveal that body again.
	page.search("deepest");
	assert.equal(state(), "11110");
	page.search("");
	assert.equal(state(), "11010");
});

test("expand/collapse all via toolbar or keyboard overrides automatic disclosure", () => {
	for (const keyboard of [true, false]) {
		const { root, state } = conversation();
		const page = viewer(root);
		const all = open => keyboard ? page.key(open ? "e" : "c") : page.all(open);
		page.search("first result");
		all(true);
		page.search("third result");
		assert.equal(state(), "11111");
		page.search("");
		assert.equal(state(), "11111");
		assert.equal(page.archive["data-open"], "1");
		page.search("third result");
		all(false);
		page.search("deepest hit");
		assert.equal(state(), "00000");
		page.search("");
		assert.equal(state(), "00000");
		assert.equal(page.archive["data-open"], "0");
	}
});

test("the highlight budget never hides matching bodies in this or a later block", () => {
	const many = block("hit".repeat(512));
	const late = fold("late", block("h", "it"));
	const unrelated = fold("other", block("nothing"));
	const root = fold("parent", many, late, unrelated);
	const next = conversation();
	const page = viewer(root, next.root);
	assert.equal(page.search("hit"), "2 blocks");
	assert.equal(many.nodes.filter(node => node.tag === "mark").length, 512);
	assert.equal(late["data-open"], "1");
	assert.equal(unrelated["data-open"], "0");
	assert.equal(next.state(), "11100");
	page.search("");
	assert.equal(many.textContent, "hit".repeat(512));
	assert.equal(late["data-open"], "0");
	assert.equal(next.state(), "00000");
});

test("archive copy reads on demand and reports success only after a successful write", async () => {
	const page = viewer();
	const copy = () => page.button.click({ stopPropagation() {} });
	await copy();
	assert.equal(page.button.textContent, "copy");
	assert.equal(page.reads(), 0);
	const write = Promise.withResolvers();
	let copied;
	page.navigator.clipboard = { writeText(value) { copied = value; return write.promise; } };
	const pending = copy();
	assert.equal(page.button.textContent, "copy");
	write.resolve();
	await pending;
	assert.equal(copied, '{"hidden":"raw-only"}');
	assert.equal(page.button.textContent, "copied");
	page.navigator.clipboard.writeText = async () => { throw new Error("denied"); };
	await copy();
	assert.equal(page.button.textContent, "copy");
});

// Use Pi's Markdown parser. Model only the viewer's fenced-code HTML and the
// token spans produced by the highlighter spy, never a browser or clipboard.
const markedScript = readFileSync(new URL(
	"./core/export-html/vendor/marked.min.js",
	import.meta.resolve("@earendil-works/pi-coding-agent"),
), "utf8");

function decode(value) {
	return value.replaceAll("&lt;", "<").replaceAll("&gt;", ">")
		.replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&amp;", "&");
}

function fence(source, lang = "js") {
	const code = group("hljs");
	const pre = group("pre", code);
	const md = group("md", pre);
	md.dataset = {};
	Object.assign(pre, {
		tag: "pre",
		firstChild: code,
		querySelector: () => null,
		appendChild(button) { code.nextSibling = button; },
	});
	code.removeAttribute = name => { delete code[name]; };
	code.querySelector = selector => selector === "mark" && md.marks().length > 0;
	md.querySelectorAll = selector => selector === "code[data-lang]" && code.hasAttribute("data-lang") ? [code] : [];
	md.marks = () => code.children.flatMap(child => child.nodes.filter(node => node.tag === "mark").map(node => node.textContent));
	md.copy = () => code.nextSibling.click({ stopPropagation() {} });
	md.code = code;
	Object.defineProperties(code, {
		textContent: { get: () => code.children.map(child => child.textContent).join("") },
		innerHTML: { set(html) {
			code.children = html.split(/<\/?span[^>]*>/).filter(Boolean).map(part => {
				const child = block(decode(part));
				child.parentElement = code;
				return child;
			});
		} },
	});
	Object.defineProperties(md, {
		textContent: { get: () => "~~~" + lang + "\n" + source + "\n~~~" },
		innerHTML: { set(html) {
			const match = html.match(/^<pre><code class="hljs"(?: data-lang="([^"]*)")?>([\s\S]*)<\/code><\/pre>\s*$/);
			assert.ok(match, html);
			if (match[1] !== undefined) code["data-lang"] = decode(match[1]);
			code.innerHTML = match[2];
		} },
	});
	return md;
}

function codeViewer(...timeline) {
	const calls = [];
	function highlight(source, lang) {
		calls.push([lang, source]);
		if (source === "fail") throw new Error("unsupported input");
		const html = source.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
		return { value: html.replace(/^const/, '<span class="hljs-keyword">const</span>') };
	}
	const page = createViewer(timeline, {
		marked: runInNewContext(markedScript + "\n;marked"),
		hljs: {
			getLanguage: lang => lang === "js",
			highlight: (source, options) => highlight(source, options.language),
			highlightAuto: source => highlight(source, "auto"),
		},
	});
	return { ...page, calls };
}

test("visible tail highlights immediately; the body and nested folds wait for their own first display", async () => {
	const original = "const x = '<a> &amp; \"b\"';\n\treturn x;  ";
	const outer = fence(original);
	const inner = fence("nested", "unknown");
	const nested = fold("nested", inner);
	const root = fold("run", outer, nested);
	const tail = group("tail", fence("answer"), fence("automatic", ""));
	tail.parentElement = root;
	root.children.push(tail);
	const page = codeViewer(root);
	assert.deepEqual(page.calls, [["js", "answer"], ["auto", "automatic"]]);
	const copied = [];
	page.navigator.clipboard = { writeText: async value => copied.push(value) };
	await outer.copy();
	page.click(root);
	assert.deepEqual(page.calls.slice(2), [["js", original]]);
	page.click(nested);
	page.click(root);
	page.click(root);
	page.key("c");
	page.all(true);
	assert.deepEqual(page.calls.slice(3), [["auto", "nested"]]);
	await outer.copy();
	assert.deepEqual(copied, [original, original]);
});

test("search reveals code across token boundaries, preserves copy and respects manual closure", async () => {
	const source = "const answer = 42;";
	const md = fence(source);
	const inner = fold("details", md);
	const root = fold("run", inner, fence("sibling"));
	const page = codeViewer(root);
	assert.equal(page.search("run"), "1 blocks");
	assert.deepEqual(page.calls, []);
	assert.equal(page.search("details"), "1 blocks");
	assert.deepEqual(page.calls, [["js", "sibling"]]);
	assert.equal(page.search("const answer"), "1 blocks");
	assert.deepEqual(md.marks(), ["const", " answer"]);
	let copied;
	page.navigator.clipboard = { writeText: async value => { copied = value; } };
	await md.copy();
	assert.equal(copied, source);
	page.click(inner);
	assert.equal(page.search("answer"), "1 blocks");
	assert.equal(inner["data-open"], "0");
	page.search("");
	assert.deepEqual(md.marks(), []);
	assert.equal(md.code.textContent, source);
	assert.deepEqual(page.calls.slice(1), [["js", source]]);
});

test("first manual reveal while a query owns marks keeps the page-wide budget and other blocks", () => {
	const many = block("const x".repeat(510));
	const md = fence("const x");
	const root = fold("run", md);
	const other = fold("other", block("const x"));
	const unrelated = block("unrelated");
	const page = codeViewer(many, root, other, unrelated);
	page.search("run");
	page.all(false);
	assert.equal(page.search("const x"), "3 blocks");
	assert.deepEqual(page.calls, []);
	assert.equal(root["data-open"], "0");
	assert.deepEqual(md.marks(), ["const x"]);
	const walks = unrelated.walks;
	page.click(root);
	assert.equal(unrelated.walks, walks, "manual reveal does not rescan unrelated blocks");
	assert.deepEqual(page.calls, [["js", "const x"]]);
	assert.deepEqual(md.marks(), ["const", " x"]);
	assert.equal(other["data-open"], "0");
	assert.equal(descendants(other).flatMap(n => n.nodes).filter(n => n.tag === "mark").length, 0);
	assert.equal(many.nodes.filter(node => node.tag === "mark").length, 510);
	page.search("");
	assert.equal(md.code.textContent, "const x");
});

test("expand-all does not highlight filtered or terminal-hidden blocks until they are shown", () => {
	const hidden = fold("private", fence("secret"));
	hidden["data-hidden-message"] = "";
	hidden.hidden = true;
	const failed = fence("fail");
	const filtered = fold("filtered", failed);
	const page = codeViewer(hidden, filtered, block("public"));
	page.search("public");
	page.key("e");
	assert.deepEqual(page.calls, []);
	page.search("");
	assert.deepEqual(page.calls, [["js", "fail"]]);
	page.toggle();
	page.toggle();
	page.toggle();
	page.all(false);
	page.all(true);
	assert.deepEqual(page.calls, [["js", "fail"], ["js", "secret"]]);
	assert.equal(failed.code.textContent, "fail");
});

test("missing highlighter leaves escaped Markdown code searchable and copyable", async () => {
	const source = "<script> &amp; 'text'";
	const md = fence(source, "");
	const root = fold("run", md);
	const page = createViewer([root], { marked: runInNewContext(markedScript + "\n;marked") });
	assert.equal(md.code.textContent, source);
	assert.equal(md.code.hasAttribute("data-lang"), false);
	assert.equal(page.search("<script>"), "1 blocks");
	assert.deepEqual(md.marks(), ["<script>"]);
	let copied;
	page.navigator.clipboard = { writeText: async value => { copied = value; } };
	await md.copy();
	assert.equal(copied, source);
});

test("a first search hit beyond 512 marks still opens and highlights the matching code only", () => {
	const md = fence("const hit");
	const root = fold("run", fold("inner", md), fold("other", fence("unrelated")));
	const page = codeViewer(block("hit".repeat(512)), root);
	assert.deepEqual(page.calls, []);
	assert.equal(page.search("hit"), "2 blocks");
	assert.deepEqual(page.calls, [["js", "const hit"]]);
	assert.deepEqual(md.marks(), []);
	assert.equal(md.code.textContent, "const hit");
});
