import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test, { before, beforeEach } from "node:test";
import { getKeybindings, stripTerminalSequences, TuiAltScreen } from "@earendil-works/pi-tui";

const root = join(tmpdir(), `price-result-${randomUUID()}`);
const file = join(root, "models.json");
const backup = `${file}.usage-backup`;
const target = { provider: "fixture", model: "chat", chatApi: "openai-completions" };
const rates = input => ({ input, output: 2, cacheRead: 3, cacheWrite: 4 });
const model = input => ({
	provider: target.provider, id: target.model, type: "chat", api: target.chatApi,
	baseUrl: "https://fixture.invalid/private", cost: rates(input),
});
const original = JSON.stringify({
	providers: {
		fixture: {
			models: [{ id: "chat", cost: rates(1) }],
			apiKey: "synthetic-secret",
		},
	},
});
const save = "\x13";
let priceActions, refreshPrices, PriceSync, ReloadedPriceSync, sendPriceRefresh;
let PriceEditor, MemoryTerminal, translate, reloadLanguageSettings;

// Bind only the pricing modules' I/O. The real JSONC editor, refresh queue,
// translations and Pi overlay run without a host profile, sockets or processes.
before(async () => {
	process.env.PI_CODING_AGENT_DIR = root;
	const prices = new URL("../../mpep/usage/pricing/prices.ts", import.meta.url).href;
	const sync = new URL("./sync.ts", prices).href;
	// A second module identity simulates the new extension graph after a reload.
	const reloaded = sync + "?reloaded";
	const sources = new Set([
		prices, sync, reloaded, ...["data", "types", "storage"].map(name => new URL("../" + name + ".ts", prices).href),
	]);
	const virtual = new Set([
		"node:fs/promises", "node:net", "../process/index.ts", "../../shared/write-claim.ts",
	]);
	const hooks = registerHooks({
		load(url, context, next) {
			if (!sources.has(url)) return next(url, context);
			const source = stripTypeScriptTypes(readFileSync(new URL(url), "utf8"));
			return { format: "module", source, shortCircuit: true };
		},
		resolve(name, context, next) {
			if (name === reloaded) return { url: reloaded, shortCircuit: true };
			if (sources.has(context.parentURL) && name.endsWith("/shared/i18n/index.ts")) {
				return { url: import.meta.url, shortCircuit: true };
			}
			if ([prices, sync, reloaded].includes(context.parentURL) && virtual.has(name)) {
				return { url: import.meta.url, shortCircuit: true };
			}
			return next(name, context);
		},
	});
	try {
		({ priceActions, refreshPrices } = await import(prices));
		({ PriceSync, sendPriceRefresh } = await import(sync));
		({ PriceSync: ReloadedPriceSync } = await import(reloaded));
	} finally {
		hooks.deregister();
	}
	const local = async name => {
		const module = await import(name);
		return module.default ?? module;
	};
	({ PriceEditor } = await local("../../mpep/usage/ui/price-editor.ts"));
	({ MemoryTerminal } = await local("../path-links/terminal.ts"));
	({ t: translate, reloadLanguageSettings } = await local("../../mpep/shared/i18n/index.ts"));
});

export const t = (...args) => translate(...args);
let files, state;
beforeEach(() => {
	files = new Map([[file, original]]);
	state = {
		writes: 0, claims: 0, held: false, peers: 0, refreshes: 0,
		selections: [], restores: [], thinking: "high", connections: 0,
		listeners: new Map(), nextPort: 12345, dispatched: 0,
	};
});

function forbidden() { assert.fail("Unexpected host operation"); }
export { forbidden as probeOwner, forbidden as mkdir };
export async function readdir(path) {
	assert.equal(path, join(root, "now"));
	if (!state.headers) forbidden();
	return [...state.headers.keys()].map(path => basename(path));
}

// Loop the production sender and receiver through memory only. In particular,
// a negative acknowledgement must not dispatch a second selection attempt.
export function createServer(accept) {
	const server = new EventEmitter();
	const port = state.nextPort++;
	server.listen = (_port, _host, ready) => {
		assert.ok(!state.listeners.has(port));
		state.listeners.set(port, accept);
		server.listening = true;
		ready();
	};
	server.close = done => {
		state.listeners.delete(port);
		server.listening = false;
		done(state.closeError);
	};
	server.address = () => ({ port });
	server.unref = () => {};
	return server;
}
export function createConnection({ port }) {
	state.connections++;
	const sender = new EventEmitter();
	const receiver = new EventEmitter();
	sender.destroy = () => sender.emit("close");
	receiver.destroy = () => {
		receiver.emit("close");
		sender.emit("close");
	};
	receiver.unref = () => {};
	receiver.end = reply => {
		if (!state.loseReply) sender.emit("data", Buffer.from(reply));
		receiver.destroy();
		state.afterReply?.();
	};
	sender.write = message => {
		state.dispatched++;
		receiver.emit("data", Buffer.from(message));
	};
	queueMicrotask(() => {
		const accept = state.listeners.get(port);
		if (!accept || state.offline?.has(port) || (state.failFirstConnect && state.connections === 1)) {
			state.onRefused?.();
			sender.emit("error", new Error("connection refused"));
			return;
		}
		accept(receiver);
		sender.emit("connect");
	});
	return sender;
}

export const realpath = async path => path;
export const stat = async () => ({ mode: 0o600 });
export const readFile = async path => files.get(path);
export const rm = async path => files.delete(path);
export function tryWriteClaim() {
	assert.ok(!state.held);
	state.claims++;
	state.held = true;
	return {
		release() {
			state.held = false;
			if (state.failRelease) throw new Error("release failed");
		},
	};
}
export async function open(path, flags) {
	if (flags === "r" && state.headers) {
		const data = state.headers.get(path);
		assert.ok(data);
		return {
			async read(buffer) { return { bytesRead: data.copy(buffer) }; },
			async close() {},
		};
	}
	assert.ok(state.held && path.endsWith(".pending"));
	assert.equal(flags, "wx");
	return {
		async writeFile(text) { files.set(path, text); },
		async sync() {},
		async close() {},
	};
}
export async function rename(from, to) {
	assert.ok(state.held && files.has(from));
	if (to === file && state.failWrite) throw new Error("synthetic write failure");
	files.set(to, files.get(from));
	files.delete(from);
	if (to === backup) state.afterBackup?.();
	if (to === file) state.writes++;
}

function fixture(t, locale = "en") {
	process.env.LANGUAGE = locale;
	process.env.LC_ALL = locale;
	reloadLanguageSettings();
	const registry = {
		entry: model(1),
		getError: () => state.error,
		find: (provider, id) => provider === target.provider && id === target.model
			? registry.entry
			: registry.other,
		async refresh(options) {
			assert.deepEqual(options, { allowNetwork: false });
			assert.ok(!state.held);
			state.refreshes++;
			registry.entry = model(1);
			registry.entry.cost = JSON.parse(files.get(file)).providers.fixture.models[0].cost;
			return state.refresh?.(registry) ?? { aborted: false, errors: new Map() };
		},
	};
	const ctx = { modelRegistry: registry, get scopedModels() { return forbidden(); } };
	const pi = {
		getThinkingLevel: () => state.thinking,
		setThinkingLevel(level) {
			state.restores.push(level);
			state.thinking = level;
		},
		async setModel(next) {
			state.selections.push(next);
			if (state.select) return state.select(next, ctx);
			ctx.model = next;
			state.thinking = "low";
			return true;
		},
	};
	const sync = new PriceSync(root, file, () => refreshPrices(pi, ctx));
	sync.notifyPeers = () => { state.peers++; };
	t.after(() => sync.close());
	const actions = priceActions(file, ctx, sync, pi);
	async function submit() {
		const draft = await actions.load(target);
		return actions.save(target, rates(7), draft.revision);
	}
	return { registry, ctx, actions, submit, sync };
}

async function editor(t, locale) {
	const { actions, ctx } = fixture(t, locale);
	const terminal = new MemoryTerminal(90, 24);
	const tui = new TuiAltScreen(terminal, false, undefined, { copyOnSelect: false });
	const attempts = t.mock.method(actions, "save");
	tui.start();
	t.after(() => tui.stop());
	const panel = new PriceEditor({
		target, actions,
		theme: { fg: (_color, text) => text, bold: text => text },
		rows: () => terminal.rows,
		matches: (data, key) => getKeybindings().matches(data, key),
		redraw: () => tui.requestRender(),
		close() { overlay.hide(); panel.dispose(); },
	});
	const overlay = tui.showOverlay(panel, { anchor: "center", width: 68 });
	await panel.settled();
	tui.renderNow();
	return {
		ctx,
		open: () => tui.getFocusedComponent() === panel,
		attempts: () => attempts.mock.callCount(),
		async key(...keys) {
			for (const key of keys) terminal.input(key);
			await panel.settled();
			tui.renderNow();
			return tui.getScreenLines().map(line => stripTerminalSequences(line)).join("\n");
		},
	};
}

for (const [locale, message] of [
	["en", /Prices saved, but this window did not refresh/],
	["zh-CN", /价格已保存，当前窗口未刷新/],
]) {
	test(`published prices survive refresh failure without reusing the draft (${locale})`, async t => {
		const ui = await editor(t, locale);
		state.refresh = () => { throw new Error("https://fixture.invalid/private synthetic-secret"); };
		const screen = await ui.key("7", save);
		assert.match(screen, message);
		assert.doesNotMatch(screen, /fixture\.invalid|synthetic-secret|Could not save|保存失败/);
		assert.equal(files.get(backup), original);
		assert.equal(JSON.parse(files.get(file)).providers.fixture.models[0].cost.input, 17);
		assert.match(await ui.key("9", "\t", save, save), message);
		assert.equal(ui.attempts(), 1);
		assert.deepEqual([state.writes, state.refreshes, state.peers], [1, 1, 1]);
		await ui.key(locale === "en" ? "\x1b" : "\x03");
		assert.ok(!ui.open());
	});
}

test("a failed publication keeps an editable draft; retry uses the corrected price", async t => {
	const ui = await editor(t, "en");
	state.failWrite = true;
	assert.match(await ui.key("7", save), /synthetic write failure/);
	assert.ok(ui.open());
	assert.equal(files.get(file), original);
	assert.deepEqual([state.writes, state.refreshes, state.peers], [0, 0, 0]);
	state.failWrite = false;
	await ui.key("\x7f", "8", save);
	assert.ok(!ui.open());
	assert.equal(JSON.parse(files.get(file)).providers.fixture.models[0].cost.input, 18);
	assert.equal(ui.attempts(), 2);
});

for (const when of ["before save", "during backup"]) {
	test(`a same-API endpoint change ${when} rejects the old draft`, async t => {
		const { registry, actions } = fixture(t);
		const draft = await actions.load(target);
		assert.doesNotMatch(JSON.stringify(draft), /fixture\.invalid|private|synthetic-secret/);
		const change = () => { registry.entry.baseUrl = "https://other.invalid"; };
		if (when === "before save") change();
		else state.afterBackup = change;
		await assert.rejects(actions.save(target, rates(7), draft.revision), {
			message: translate("price.targetChanged"),
		});
		assert.equal(files.get(file), original);
		assert.equal(state.claims, when === "before save" ? 0 : 1);
		assert.ok(!state.held && !Array.from(files.keys()).some(path => path.endsWith(".pending")));
		assert.deepEqual([state.writes, state.refreshes, state.peers], [0, 0, 0]);
	});
}

test("a replacement model can mask the saved price without authorizing a higher-priority override", async t => {
	const { registry, submit } = fixture(t);
	registry.entry = model(9);
	state.refresh = catalog => { catalog.entry = model(9); };
	assert.equal(await submit(), "price.savedCatalogMismatch");
	const provider = JSON.parse(files.get(file)).providers.fixture;
	assert.deepEqual(provider.models[0].cost, rates(7));
	assert.equal(provider.modelOverrides, undefined);
	assert.equal(registry.entry.cost.input, 9);
	assert.equal(state.writes, 1);
});

test("a matching catalog cannot stand in for an unchanged selected model", async t => {
	const { registry, ctx, submit } = fixture(t);
	const inFlight = Object.freeze({ ...model(1), cost: Object.freeze(rates(1)) });
	ctx.model = inFlight;
	state.select = async () => true; // A positive response without a new selection.
	assert.equal(await submit(), "price.savedSelectionMismatch");
	assert.equal(state.selections.length, 1);
	assert.deepEqual(state.restores, []);
	assert.equal(registry.entry.cost.input, 7);
	assert.equal(ctx.model, inFlight);
	assert.deepEqual(inFlight.cost, rates(1));
});

for (const [name, refresh, expected] of [
	["aborted refresh", () => ({ aborted: true, errors: new Map() }), "price.savedRefreshFailed"],
	["registry error", () => { state.error = "synthetic-secret"; }, "price.savedRefreshFailed"],
	["provider error", () => ({ errors: new Map([[target.provider, new Error()]]) }), "price.savedRefreshFailed"],
	["unrelated provider error", () => ({ errors: new Map([["other", new Error()]]) }), undefined],
	["changed endpoint", r => { r.entry.baseUrl = "https://other.invalid"; }, "price.savedUnverified"],
	["missing model", r => { r.entry = undefined; }, "price.savedUnverified"],
	["missing price", r => { delete r.entry.cost.output; }, "price.savedUnverified"],
	["different cache rate", r => { r.entry.cost.cacheWrite++; }, "price.savedCatalogMismatch"],
	["preserved tier", r => { r.entry.cost.tiers = [{ inputTokensAbove: 50 }]; }, undefined],
]) {
	test(`post-save verification: ${name}`, async t => {
		const { submit, ctx } = fixture(t);
		ctx.model = { ...model(1), provider: "other" };
		state.refresh = refresh;
		assert.equal(await submit(), expected);
		assert.deepEqual([state.writes, state.refreshes, state.peers], [1, 1, 1]);
	});
}

// A peer knows the configuration identity, not which model was edited.
async function receive(sync) {
	files.set(file, JSON.stringify({ providers: { fixture: { models: [{ id: "chat", cost: rates(7) }] } } }));
	return sendPriceRefresh(await sync.start());
}

for (const peer of [false, true]) {
	const route = peer ? "peer notification" : "local save";
	test(route + ": refresh the selected model once and restore its thinking level", async t => {
		const { submit, sync, ctx, registry } = fixture(t);
		const original = Object.freeze({ ...model(1), cost: Object.freeze(rates(1)) });
		ctx.model = original;
		if (peer) assert.equal(await receive(sync), true);
		else assert.equal(await submit(), undefined);
		assert.equal(ctx.model, registry.entry);
		assert.equal(ctx.model.cost.input, 7);
		assert.equal(original.cost.input, 1);
		assert.deepEqual(state.selections, [registry.entry]);
		assert.deepEqual(state.restores, ["high"]);
		assert.equal(state.thinking, "high");
	});

	test(route + ": editing another model does not reselect the active model", async t => {
		const { submit, sync, ctx, registry } = fixture(t);
		const other = { ...model(2), id: "another" };
		ctx.model = other;
		registry.other = { ...other };
		if (peer) assert.equal(await receive(sync), true);
		else assert.equal(await submit(), undefined);
		assert.equal(registry.entry.cost.input, 7);
		assert.equal(ctx.model, other);
		assert.deepEqual([state.selections, state.restores], [[], []]);
	});

	for (const reason of ["selection changed", "original endpoint differs", "endpoint changed", "API changed"]) {
		test(route + ": skip reselection when " + reason, async t => {
			const { submit, sync, ctx } = fixture(t);
			ctx.model = model(1);
			if (reason === "original endpoint differs") ctx.model.baseUrl = "https://original.invalid";
			state.refresh = async registry => {
				if (reason === "selection changed") ctx.model = { ...model(2), id: "another" };
				if (reason === "endpoint changed") registry.entry.baseUrl = "https://other.invalid";
				if (reason === "API changed") registry.entry.api = "other";
			};
			if (peer) assert.equal(await receive(sync), false);
			else assert.equal(await submit(), "price.savedUnverified");
			assert.equal(ctx.model.id, reason === "selection changed" ? "another" : "chat");
			assert.equal(state.refreshes, 1);
			assert.deepEqual([state.selections, state.restores], [[], []]);
		});
	}
}

test("a selection made while saving is not undone after the write", async t => {
	const { submit, ctx } = fixture(t);
	ctx.model = model(1);
	const other = { ...model(2), id: "another" };
	state.afterBackup = () => { ctx.model = other; };
	assert.equal(await submit(), "price.savedUnverified");
	assert.equal(ctx.model, other);
	assert.deepEqual([state.writes, state.selections.length, state.restores.length], [1, 0, 0]);
});

test("a peer cannot confirm a catalog that moved while selection was pending", async t => {
	const { ctx, registry, sync } = fixture(t);
	ctx.model = model(1);
	state.select = async next => {
		ctx.model = next;
		registry.entry = { ...next, baseUrl: "https://other.invalid" };
		return true;
	};
	assert.equal(await receive(sync), false);
	assert.equal(state.selections.length, 1);
});

for (const reason of ["denied", "threw", "no effect", "switched away"]) {
	function simulate(next, ctx) {
		if (reason === "denied") return false;
		if (reason === "threw") throw new Error("synthetic-secret");
		if (reason === "switched away") {
			ctx.model = { ...next, id: "another" };
			state.thinking = "low";
		}
		return true;
	}
	test("selected model refresh leaves a read-only receipt: " + reason, async t => {
		const ui = await editor(t, "en");
		ui.ctx.model = model(1);
		state.select = simulate;
		const result = await ui.key("7", save);
		assert.match(result, /Prices saved/);
		assert.doesNotMatch(result, /Could not save|synthetic-secret/);
		await ui.key("9", save);
		assert.equal(ui.attempts(), 1);
		assert.equal(state.writes, 1);
		assert.equal(state.selections.length, 1);
		assert.deepEqual(state.restores, []);
		if (reason === "switched away") assert.equal(ui.ctx.model.id, "another");
		await ui.key("\x1b");
		assert.ok(!ui.open());
	});
	test("peer rejects an unsuccessful switch without replay: " + reason, async t => {
		const { ctx, sync } = fixture(t);
		ctx.model = model(1);
		state.select = simulate;
		assert.equal(await receive(sync), false);
		assert.deepEqual([state.connections, state.refreshes, state.selections.length], [1, 1, 1]);
		assert.deepEqual(state.restores, []);
	});
}

test("retry a failed connection, not a lost acknowledgement after dispatch", async t => {
	const { ctx, sync } = fixture(t);
	ctx.model = model(1);
	state.failFirstConnect = true;
	state.loseReply = true;
	assert.equal(await receive(sync), false);
	assert.deepEqual([state.connections, state.refreshes, state.selections.length], [2, 1, 1]);
});

// Keep every published header, including those of receivers that have closed.
// All windows share the same process identity, not the same transport lifetime.
function windows(t) {
	const owner = { platform: "test", host: "memory", pid: 31415, start: "1" };
	const refreshed = [];
	state.headers = new Map();
	function publish(notify) {
		const id = "source-" + state.headers.size;
		const header = { type: "header", version: 1, id, owner, notify };
		state.headers.set(join(root, "now", id + ".jsonl"), Buffer.from(JSON.stringify(header) + "\n"));
	}
	async function start(name, Type = PriceSync) {
		const sync = new Type(root, file, async () => {
			refreshed.push(name);
			if (state.rejectRefresh) throw new Error("refresh failed");
		}, async identity => {
			assert.deepEqual(identity, owner);
			await state.duringProbe?.();
			return "alive";
		});
		t.after(() => sync.close());
		publish(await sync.start());
		return sync;
	}
	async function broadcast(sender) {
		const { connections, dispatched } = state;
		const failures = [];
		refreshed.length = 0;
		sender.notifyPeers(count => failures.push(count));
		await sender.flush();
		return [state.connections - connections, state.dispatched - dispatched, refreshed.slice(), failures];
	}
	return { publish, start, broadcast };
}

test("reload and new session keep old headers but refresh each live same-PID peer once", async t => {
	assert.notEqual(PriceSync, ReloadedPriceSync);
	const { start, broadcast, publish } = windows(t);
	const first = await start("first");
	const peer = await start("peer");
	const once = [1, 1, ["peer"], []];
	assert.deepEqual(await broadcast(first), once);
	const retired = first.endpoint;
	await first.close();
	const reload = await start("reload", ReloadedPriceSync);
	assert.deepEqual(await broadcast(reload), once);
	await reload.close();
	const next = await start("new");
	assert.equal(state.headers.size, 4);
	assert.deepEqual(await broadcast(next), once);

	// A different ticket on the very same port is a new receiver, not the old one.
	await next.stopReceiver();
	state.nextPort = retired.port;
	publish(await next.start());
	assert.deepEqual(await broadcast(peer), [1, 1, ["new"], []]);
	const before = state.connections;
	assert.equal(await sendPriceRefresh(retired), false);
	assert.equal(state.connections, before);
});

test("a refusal still retries and unreachable live receivers are counted once each", async t => {
	const { start, broadcast, publish } = windows(t);
	const sender = await start("sender");
	const a = await start("a");
	state.failFirstConnect = true;
	assert.deepEqual(await broadcast(sender), [2, 1, ["a"], []]);
	const b = await start("b");
	publish(a.endpoint);
	state.offline = new Set([a.endpoint.port, b.endpoint.port]);
	assert.deepEqual(await broadcast(sender), [4, 0, [], [2]]);
	state.offline.clear();
	assert.deepEqual(await broadcast(sender), [2, 2, ["a", "b"], []]);
});

test("retirement during owner lookup or before a retry skips only undelivered requests", async t => {
	const { start, broadcast } = windows(t);
	const sender = await start("sender");
	const first = await start("first");
	state.duringProbe = () => first.stopReceiver();
	assert.deepEqual(await broadcast(sender), [0, 0, [], []]);
	state.duringProbe = undefined;
	const second = await start("second");
	state.offline = new Set([second.endpoint.port]);
	state.onRefused = () => { void second.stopReceiver(); };
	assert.deepEqual(await broadcast(sender), [1, 0, [], []]);
});

for (const reason of ["negative acknowledgement", "lost acknowledgement"]) {
	test("retirement after dispatch cannot hide a " + reason, async t => {
		const { start, broadcast } = windows(t);
		const sender = await start("sender");
		const peer = await start("peer");
		state.loseReply = reason === "lost acknowledgement";
		state.rejectRefresh = !state.loseReply;
		state.afterReply = () => { void peer.stopReceiver(); };
		assert.deepEqual(await broadcast(sender), [1, 1, ["peer"], [1]]);
		assert.deepEqual(await broadcast(sender), [0, 0, [], []]);
	});
}

test("a retired token alone cannot suppress a different port or configuration", async t => {
	const { start } = windows(t);
	const peer = await start("peer");
	const retired = peer.endpoint;
	await peer.stopReceiver();
	assert.equal(await sendPriceRefresh(retired), false);
	assert.equal(state.connections, 0);
	assert.equal(await sendPriceRefresh({ ...retired, port: retired.port + 1 }), false);
	assert.equal(await sendPriceRefresh({ ...retired, config: "a".repeat(64) }), false);
	assert.equal(state.connections, 4);
});

test("an unconfirmed close does not suppress the normal probe and warning", async t => {
	const { start, broadcast } = windows(t);
	const sender = await start("sender");
	const peer = await start("peer");
	state.closeError = new Error("close not confirmed");
	await peer.stopReceiver();
	state.closeError = undefined;
	assert.deepEqual(await broadcast(sender), [2, 0, [], [1]]);
});

test("only the latest 4096 exact retirements suppress connection attempts", async t => {
	const { start, broadcast, publish } = windows(t);
	const sender = await start("sender");
	const receiver = await start("expiring");
	await receiver.stopReceiver();
	for (let i = 0; i < 4096; i++) {
		const endpoint = await receiver.start();
		if (i === 0 || i === 4095) publish(endpoint);
		await receiver.stopReceiver();
	}
	// The evicted header is unknown again: two attempts, one warning.
	assert.deepEqual(await broadcast(sender), [2, 0, [], [1]]);
});

test("peer refresh still runs after a failed local refresh without replaying the save", async t => {
	const { submit, sync, registry } = fixture(t);
	state.refresh = () => { throw new Error("refresh failed"); };
	assert.equal(await submit(), "price.savedRefreshFailed");
	state.refresh = undefined;
	await sync.refreshLocal();
	assert.equal(registry.entry.cost.input, 7);
	assert.deepEqual([state.writes, state.refreshes, state.peers], [1, 2, 1]);
});

test("a claim release error after publication does not present a retryable write failure", async t => {
	const { submit } = fixture(t);
	state.failRelease = true;
	assert.equal(await submit(), "price.savedReleaseFailed");
	assert.deepEqual([state.writes, state.refreshes, state.peers], [1, 1, 1]);
});
