import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type {
	ExtensionAPI, ExtensionCommandContext, ExtensionContext, ExtensionUIContext, KeybindingsManager, Theme,
} from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };

const withdrawn = "All tips in earlier notices are withdrawn.";

async function fixture(t: TestContext) {
	const { harness } = await import("../shared/compaction-fixture.ts");
	const { default: tips } = await import("../../mpep/tips/index.ts");
	const { getKeybindings } = await import("@earendil-works/pi-tui");
	let command!: Parameters<ExtensionAPI["registerCommand"]>[1]["handler"];
	let context!: ExtensionContext;
	const h = harness(t, pi => {
		pi.registerCommand = (name, options) => {
			if (name === "m-tips") command = options.handler;
		};
		pi.on("session_start", (_, ctx) => { context = ctx; });
		tips(pi);
	});

	// Drive the registered command and its real panel without a terminal or clipboard.
	async function panel(...keys: string[]) {
		const ui = {
			...context.ui,
			async custom(factory: Parameters<ExtensionUIContext["custom"]>[0]) {
				const tui = { terminal: { rows: 24, columns: 80 }, requestRender() {} };
				const theme = { fg: (_: string, s: string) => s, bold: (s: string) => s } as Theme;
				const view = await factory(
					tui as Parameters<typeof factory>[0], theme, getKeybindings() as KeybindingsManager, () => {},
				);
				for (const key of [...keys, "\x1b"]) {
					view.render(80);
					view.handleInput!(key);
				}
				view.dispose?.();
			},
		};
		await command("", { ...context, mode: "tui", hasUI: true, ui } as unknown as ExtensionCommandContext);
	}

	const add = (text: string) => panel("a", ...text, "\x13");
	const remove = () => panel("\r", "\t", "\t", "\t", "\r", "k", "\r");
	function deliver() {
		h.emit("input");
		h.flush();
		return h.manager.getLeafId()!;
	}
	function compact(keep: string | null = null) {
		h.manager.appendCompaction("Neutral summary", keep, 500);
		h.emit("session_compact", { reason: "manual" });
	}
	async function pendingRemoval() {
		await add("Original");
		const id = deliver();
		assert.match(JSON.stringify(h.project()), /Original/);
		await remove();
		assert.equal(h.queue.length, 0);
		return id;
	}
	h.emit("session_start");
	return { ...h, add, remove, deliver, compact, pendingRemoval };
}

for (const keep of [false, true]) {
	test("tips: panel withdrawal survives compaction with the old notice " + (keep ? "retained" : "cut"), async t => {
		const h = await fixture(t);
		const old = await h.pendingRemoval();
		h.compact(keep ? old : null);
		assert.equal(JSON.stringify(h.manager.buildSessionProjection().messages).includes("Original"), keep);
		assert.equal(h.queue.length, 1);
		assert.match(String(h.queue[0].content), /post-compaction/);
		assert.ok(String(h.queue[0].content).includes(withdrawn));

		// Pi can request context before flushing a passive notice. Retries and
		// the eventual durable copy must not create a second withdrawal.
		const first = h.project();
		assert.deepEqual(h.project(), first);
		assert.equal(JSON.stringify(first).split(withdrawn).length - 1, 1);
		h.deliver();
		assert.equal(JSON.stringify(h.project()).split(withdrawn).length - 1, 1);
		h.compact();
		assert.deepEqual(h.queue, []);
		assert.deepEqual(h.prompts, []);
	});
}

test("tips: losing the last matching model template withdraws its delivered notice across a cut", async t => {
	const h = await fixture(t);
	const directory = join(h.manager.getCwd(), "mpep-cache", "tips");
	const name = "tips-model-fixture.md";
	t.mock.method(fs, "readdirSync", (path: string) => {
		assert.equal(path, directory);
		return [{ name, isFile: () => true }];
	});
	t.mock.method(fs, "readFileSync", (path: string) => {
		assert.equal(path, join(directory, name));
		return "---\nmodel: [local/one]\n---\n- Model note\n";
	});
	syncBuiltinESMExports();
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	});
	const select = (id: string) => h.emit("model_select", { model: { provider: "local", id } });
	select("one");
	h.deliver();
	assert.match(JSON.stringify(h.project()), /Model note/);
	select("two");
	h.compact();
	assert.equal(h.queue.length, 1);
	assert.ok(String(h.queue[0].content).includes(withdrawn));
	assert.doesNotMatch(JSON.stringify(h.project()), /Model note/);
});

test("tips: an empty session or an unannounced add/remove needs no withdrawal", async t => {
	const h = await fixture(t);
	h.compact();
	const tool = h.manager.appendMessage({
		role: "toolResult", toolName: "tips", toolCallId: "fixture", timestamp: 1, isError: false,
		content: [{ type: "text", text: "Session reminders (tips):\n1. Historical text" }],
	});
	await h.add("Never announced");
	await h.remove();
	h.compact(tool);
	h.emit("input");
	assert.deepEqual(h.queue, []);
});

test("tips: a queued reminder still needs withdrawal if another cut precedes its flush", async t => {
	const h = await fixture(t);
	await h.add("Queued");
	h.compact();
	assert.match(String(h.queue[0].content), /Queued/);
	await h.remove();
	h.manager.appendCompaction("Boundary", null, 500);
	const request = h.project();
	assert.equal(h.queue.length, 2);
	assert.ok(String(h.queue[1].content).includes(withdrawn));
	assert.doesNotMatch(JSON.stringify(request), /Queued/);
	assert.ok(JSON.stringify(request).includes(withdrawn));
});

test("tips: a replacement before compaction supersedes a pending withdrawal", async t => {
	const h = await fixture(t);
	await h.pendingRemoval();
	await h.add("Replacement");
	h.compact();
	assert.equal(h.queue.length, 1);
	assert.match(String(h.queue[0].content), /post-compaction[\s\S]*Replacement/);
	assert.doesNotMatch(String(h.queue[0].content), /withdrawn|Original/);
});

test("tips: failed or cancelled compaction leaves delivery to the next input", async t => {
	const h = await fixture(t);
	await h.pendingRemoval();
	for (const aborted of [false, true]) {
		h.emit("session_before_compact", { reason: "manual" });
		h.emit("session_compact_failed", { reason: "manual", aborted, willRetry: false, fromExtension: false });
		assert.deepEqual(h.queue, []);
	}
	h.emit("input");
	assert.equal(h.queue.length, 1);
	assert.ok(String(h.queue[0].content).includes(withdrawn));
	h.flush();
	h.compact();
	assert.deepEqual(h.queue, []);
});

test("tips: a pending withdrawal does not follow a switch to a new session", async t => {
	const h = await fixture(t);
	await h.pendingRemoval();
	h.emit("session_shutdown", { reason: "new" });
	h.manager.newSession();
	h.emit("session_start", { reason: "new" });
	h.compact();
	h.emit("input");
	assert.deepEqual(h.queue, []);
});
