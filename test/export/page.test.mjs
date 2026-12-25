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
		if (selector === "pre") return [pre];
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
			const nodes = [root, ...descendants(root)].flatMap(node => node.nodes);
			let i = 0;
			return { nextNode() { return this.currentNode = nodes[i++]; } };
		},
	};
	const navigator = {};
	runInNewContext(script, {
		document, navigator, window: { MPEP: { matches: "{count} blocks" } }, NodeFilter: { SHOW_TEXT: 4 },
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
