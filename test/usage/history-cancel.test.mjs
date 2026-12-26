import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { join, resolve } from "node:path";
import test, { before, beforeEach } from "node:test";

// Load the real extension, history parser and job lifecycle. Bind everything else
// to this fixture: no host profile, process probe, socket, ledger lock or terminal.
const moduleUrl = name => new URL(`../../mpep/usage/${name}.ts`, import.meta.url).href;
const sources = new Set(["index", "session-usage", "data", "types", "ui/controller"].map(moduleUrl));
let usageExtension, SessionUsageHistory, UsageUI;
before(async () => {
	const hooks = registerHooks({
		load(url, context, next) {
			if (!sources.has(url)) return next(url, context);
			const source = stripTypeScriptTypes(readFileSync(new URL(url), "utf8"));
			return { format: "module", source, shortCircuit: true };
		},
		resolve(specifier, context, next) {
			if (!sources.has(context.parentURL) || specifier === "node:path") return next(specifier, context);
			const url = new URL(specifier, context.parentURL).href;
			return { url: sources.has(url) ? url : import.meta.url, shortCircuit: true };
		},
	});
	try {
		({ default: usageExtension } = await import(moduleUrl("index")));
		({ SessionUsageHistory } = await import(moduleUrl("session-usage")));
		({ UsageUI } = await import(moduleUrl("ui/controller")));
	} finally {
		hooks.deregister();
	}
});

export const getAgentDir = () => resolve("synthetic-agent");
export const getCacheDir = getAgentDir;
export const currentOwner = async () => ({});
export function registerSessionResourceCleanup(cleanup) {
	const subscriptions = fixture.subscriptions;
	subscriptions.add(cleanup);
	return () => subscriptions.delete(cleanup);
}
export const isPluginEnabled = () => true;
export const t = key => key;
export const errorCode = error => error.code;
export const SessionManager = { listAll: (...args) => fixture.list(...args) };
export class UncertainUsageWrite extends Error {}
export class UsagePanel {}
export class PriceSync {
	async start() {}
	async close() { fixture.syncClosed.resolve(); }
}
export class Recorder {
	async start() {}
	async append(row) {
		fixture.writes.push(row.input);
		if (fixture.retry && fixture.writes.length === 1) throw new Error("confirmed rollback");
	}
	async flush() { fixture.events.push("flush"); }
	async close() { fixture.events.push("close"); }
}
export class UsageLedger {
	async run() {
		fixture.entered.resolve();
		await fixture.commit;
		fixture.events.push("commit", "unlock");
		return { timeZone: "UTC", daily: [] };
	}
}
function unexpected() { throw new Error("Unexpected operation in history fixture"); }
export {
	unexpected as priceActions, unexpected as refreshPrices,
	unexpected as Text, unexpected as PriceEditor, unexpected as formatNumber, unexpected as renderReport,
};

const custom = resolve("synthetic-custom");
const active = join(custom, "active.jsonl");
const archive = join(getAgentDir(), "sessions", "other", "archive.jsonl");
function entry(id, input) {
	return {
		type: "usage", id, timestamp: "2026-01-01T00:00:00Z", kind: "warm",
		provider: "p", model: "m", usage: { input },
	};
}
let fixture;
beforeEach(() => {
	fixture = {
		files: new Map([[archive, [entry("old", 7)]], [active, [entry("current", 3)]]]),
		session: {
			getSessionId: () => "fixture",
			getSessionFile: () => active,
			getSessionDir: () => custom,
			getEntries: () => [entry("current", 3)],
			getLeafEntry: () => undefined,
		},
		list: async dir => [{ path: dir ? active : archive }],
		entered: Promise.withResolvers(), syncClosed: Promise.withResolvers(),
		subscriptions: new Set(), reads: [], closed: [], events: [], writes: [],
	};
});

// Retirement checks whether standalone usage has already reached the session file.
export async function stat(path) {
	assert.equal(path, active);
	return { size: fixture.files.get(active).length };
}

export async function open(path, mode) {
	assert.equal(mode, "r");
	const rows = fixture.files.get(path);
	assert.ok(rows);
	return {
		async stat() { return { dev: 1, ino: 1, size: rows.length, mtimeMs: 1, ctimeMs: 1 }; },
		async *readLines() {
			for (const row of rows) {
				fixture.reads.push(row.id);
				fixture.onLine?.(row.id);
				yield JSON.stringify(row);
			}
		},
		async close() { fixture.closed.push(path); },
	};
}

async function launch() {
	const events = {};
	let report;
	usageExtension({
		on: (name, callback) => { events[name] = callback; },
		registerCommand: (name, command) => { if (name === "m-usg") report = command.handler; },
	});
	const ctx = {
		sessionManager: fixture.session, mode: "tui", hasUI: true,
		get modelRegistry() {
			if (fixture.registryError) throw fixture.registryError;
			return { getAll: () => [] };
		},
		ui: {
			notify: unexpected,
			async custom(factory, options) {
				if (options.overlayOptions.nonCapturing) {
					fixture.events.push("toast");
					return;
				}
				// Close just the overlay while the background job is still pending.
				const panel = factory({ requestRender() {} }, {}, {}, () => {});
				panel.dispose();
			},
		},
	};
	await events.session_start({ reason: "resume" }, ctx);
	await report("all", ctx);
	return reason => events.session_shutdown({ reason }, ctx);
}

test("closing only the usage panel keeps both history lists and the completion notice", async t => {
	const watch = t.mock.method(UsageUI.prototype, "watch");
	const calls = t.mock.method(fixture, "list");
	const shutdown = await launch();
	const job = watch.mock.calls[0].arguments[0];
	await job.promise;
	assert.equal(job.error, undefined);
	assert.equal(job.state.ledger.daily[0].input, 10);
	const signal = calls.mock.calls[0].arguments[1];
	assert.equal(signal.aborted, false);
	assert.deepEqual(calls.mock.calls.map(c => c.arguments), [[undefined, signal], [custom, undefined, signal]]);
	assert.deepEqual(fixture.events, ["flush", "commit", "unlock", "toast"]);
	await shutdown("quit");
});

test("reload aborts both pending lists, not the next instance on the same manager", async t => {
	const watch = t.mock.method(UsageUI.prototype, "watch");
	const started = Promise.withResolvers();
	const finish = Promise.withResolvers();
	const original = fixture.list;
	const signals = [];
	fixture.list = async (...args) => {
		signals.push(args.at(-1));
		if (signals.length === 2) started.resolve();
		await finish.promise;
		// Even a late successful response after cancellation must not be merged.
		return original(...args);
	};
	const shutdown = await launch();
	await started.promise;
	const closing = shutdown("reload");
	assert.equal(signals[0], signals[1]);
	assert.equal(signals[0].aborted, true);
	finish.resolve();
	await closing;
	assert.ok(watch.mock.calls[0].arguments[0].error);
	assert.deepEqual(fixture.reads, []);
	assert.ok(!fixture.events.includes("toast"));

	const quit = await launch();
	const next = watch.mock.calls[1].arguments[0];
	await next.promise;
	assert.equal(next.error, undefined);
	assert.equal(next.state.ledger.daily[0].input, 10);
	assert.notEqual(signals[2], signals[0]);
	await quit("quit");
});

test("shutdown during ledger work still awaits commit and release, then skips history", async t => {
	const end = Promise.withResolvers();
	fixture.commit = end.promise;
	const calls = t.mock.method(fixture, "list");
	const shutdown = await launch();
	await fixture.entered.promise;
	// First observed at retirement: ordinary rollback still gets its one retry.
	fixture.retry = true;
	fixture.session.getEntries = () => [{
		...entry("last", 25), type: "message",
		message: { role: "assistant", provider: "p", model: "m", usage: { input: 25 } },
	}];
	const closing = shutdown("quit");
	await fixture.syncClosed.promise;
	assert.deepEqual(fixture.writes, [25, 25]);
	assert.deepEqual(fixture.events, ["flush"]);
	end.resolve();
	await closing;
	assert.deepEqual(fixture.events, ["flush", "commit", "unlock", "close"]);
	assert.equal(calls.mock.callCount(), 0);
});

test("direct disposal drains the final retry and releases the ledger before closing the recorder", async t => {
	const end = Promise.withResolvers();
	fixture.commit = end.promise;
	const list = t.mock.method(fixture, "list");
	await launch();
	await fixture.entered.promise;
	const broadcast = () => {
		for (const handler of fixture.subscriptions) handler("fixture");
	};

	// The same ID can belong to another live runner. Unrelated errors are not disposal.
	broadcast();
	fixture.registryError = new Error("unrelated failure");
	assert.throws(broadcast, /unrelated failure/);
	assert.equal(fixture.subscriptions.size, 1);
	fixture.retry = true;
	fixture.session.getEntries = () => [{
		...entry("pending", 18), type: "message",
		message: { role: "assistant", provider: "p", model: "m", usage: { input: 18 } },
	}];
	fixture.registryError = new Error("This extension ctx is stale after session replacement or reload.");
	broadcast();
	assert.equal(fixture.subscriptions.size, 0);
	await fixture.syncClosed.promise;
	assert.deepEqual(fixture.writes, [18, 18]);
	assert.deepEqual(fixture.events, ["flush"]);
	end.resolve();
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(fixture.events, ["flush", "commit", "unlock", "close"]);
	assert.equal(list.mock.callCount(), 0);
});

test("a disposed in-memory runner stops polling without retiring its live namesake", async t => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	function install() {
		const events = {};
		const entries = [];
		let stale = false;
		const manager = {
			...fixture.session,
			getSessionFile: () => undefined,
			getEntries: () => entries.slice(),
			getLeafEntry: () => entries.at(-1),
		};
		const ctx = new Proxy({ sessionManager: manager, ui: { notify: unexpected } }, {
			get(target, key) {
				if (stale) throw new Error("This extension ctx is stale after session replacement or reload.");
				return target[key];
			},
		});
		usageExtension({
			on: (name, callback) => { events[name] = callback; },
			registerCommand() {},
		});
		return {
			entries,
			bind: () => events.session_start({ reason: "startup" }, ctx),
			shutdown: () => events.session_shutdown({ reason: "quit" }, ctx),
			dispose() {
				stale = true;
				for (const handler of fixture.subscriptions) handler(manager.getSessionId());
			},
		};
	}

	const a = install();
	const b = install();
	await a.bind();
	await b.bind();
	await b.bind();
	a.entries.push(entry("last", 19));
	a.dispose();
	b.entries.push(entry("live", 31));
	t.mock.timers.tick(1000);
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(fixture.writes, [19, 31]);
	assert.deepEqual(fixture.events, ["close"]);
	assert.equal(fixture.subscriptions.size, 1);
	await b.shutdown();
	b.dispose();
	t.mock.timers.tick(2000);
	assert.equal(fixture.subscriptions.size, 0);
	assert.deepEqual(fixture.events, ["close", "close"]);
	assert.deepEqual(fixture.writes, [19, 31]);
});

test("mid-file abort closes handles and publishes neither a partial file nor a partial cache", async () => {
	const history = new SessionUsageHistory();
	const controller = new AbortController();
	fixture.files.get(active).push(entry("cancel", 5), entry("later", 11));
	fixture.onLine = id => { if (id === "cancel") controller.abort(); };
	await assert.rejects(history.collect(fixture.session, "UTC", controller.signal), { name: "AbortError" });
	assert.deepEqual(fixture.reads, ["old", "current", "cancel"]);
	assert.deepEqual(fixture.closed, [archive, active]);

	fixture.onLine = undefined;
	fixture.reads.length = 0;
	assert.equal((await history.collect(fixture.session, "UTC"))[0].input, 26);
	assert.deepEqual(fixture.reads, ["old", "current", "cancel", "later"]);
	fixture.reads.length = 0;
	assert.equal((await history.collect(fixture.session, "UTC"))[0].input, 26);
	assert.deepEqual(fixture.reads, []);
});
