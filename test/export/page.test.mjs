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
	const transcript = {
		children: [...timeline, archive],
		querySelectorAll: selector => selector === "pre" ? [pre] : [],
	};
	const ids = { transcript, q: control(), matches: {}, "toggle-hidden": control() };
	const document = {
		...control(),
		getElementById: id => ids[id],
		querySelectorAll: () => [],
		createElement: tag => ({ ...control(), tag }),
		createTextNode: nodeValue => ({ nodeValue, textContent: nodeValue }),
		createDocumentFragment: () => ({ fragment: [], appendChild(node) { this.fragment.push(node); } }),
		createTreeWalker(root) {
			assert.notEqual(root, archive, "the archive is never searched");
			let i = 0;
			return { nextNode() { return this.currentNode = root.nodes[i++]; } };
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
		openArchive() { document.click({ target: { closest: () => ({ parentElement: archive }) } }); },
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
