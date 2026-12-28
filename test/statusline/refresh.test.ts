import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";

async function setup(t: TestContext) {
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = resolve("vb-test/statusline", randomUUID());
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
	});
	const { registerStatusline } = await import("../../mpep/statusline/index.ts");
	const { parseGitStatus } = await import("../../mpep/shared/git/status.ts");
	const { t: translate } = await import("../../mpep/shared/i18n/index.ts");
	t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 100_000 });
	const updates = t.mock.fn();
	const tui = { requestRender: updates };
	const entries: object[] = [];
	const statuses = new Map<string, string>();
	const model = { provider: "radius", id: "one", api: "pi-messages", reasoning: true, contextWindow: 4000 };
	const state = { providers: 1, title: "initial", branch: "main" };
	const list = t.mock.fn(() => entries.slice());
	const context = t.mock.fn(() => ({ tokens: 1000, contextWindow: model.contextWindow, percent: 25 }));
	let branchChanged: (() => void) | undefined;
	const data = {
		getAvailableProviderCount: () => state.providers,
		getExtensionStatuses: () => statuses,
		onBranchChange(callback: () => void) {
			branchChanged = callback;
			return () => { branchChanged = undefined; };
		},
	};
	type Row = { render(width: number): string[] };
	type Footer = Row & { dispose(): void; handleMouse(event: object): unknown };
	let footer!: Footer;
	let dock: Row | undefined;
	const ctx = {
		cwd: "/fixture/nested",
		ui: {
			onTerminalInput: () => () => {},
			setFooter(factory: (target: object, theme: object, provider: object) => Footer) {
				footer = factory(tui, {}, data);
			},
			setWidget(_key: string, factory?: (target: object) => Row) { dock = factory?.(tui); },
		},
		model, thinkingLevel: "medium", getContextUsage: context,
		sessionManager: {
			getSessionName: () => state.title,
			getSessionId: () => "offline",
			getLeafEntry: () => entries.at(-1),
			getEntries: list,
		},
	};
	type Listener = (event: object, context: object) => void;
	const listeners = new Map<string, Set<Listener>>();
	const api = {
		on(name: string, listener: Listener) {
			const handlers = listeners.get(name) ?? new Set<Listener>();
			listeners.set(name, handlers);
			handlers.add(listener);
			return () => handlers.delete(listener);
		},
	};
	const emit = (name: string, event = {}) => {
		for (const handler of [...listeners.get(name) ?? []]) handler(event, ctx);
	};
	// The tracker only sees synthetic snapshots. No git process, terminal or provider.
	const readStatus = t.mock.fn(async () => parseGitStatus(`# branch.head ${state.branch}\n`));
	const resolveRoot = t.mock.fn(async (): Promise<string | null> => "/fixture");
	const opened: string[] = [];
	let close: (() => void) | undefined;
	const hide = t.mock.fn(() => close?.());
	registerStatusline(api as unknown as Parameters<typeof registerStatusline>[0], {
		resolveRoot,
		readStatus,
	}, ({ root, onClose }) => {
		assert.ok(root, "double-clicks wait for a verified root");
		opened.push(root);
		close = onClose;
		return hide;
	});
	const settle = async () => {
		await Promise.resolve();
		await Promise.resolve();
	};
	const width = 180;
	const paint = () => [...footer.render(width), ...dock?.render(width) ?? []].join("\n");
	const click = (clickCount = 1) => footer.handleMouse({ type: "click", button: "left", x: width - 1, y: 0, clickCount });
	emit("session_start");
	t.after(() => footer.dispose());
	await settle();
	paint();
	updates.mock.resetCalls();
	return {
		tui, updates, list, context, entries, statuses, state, ctx, readStatus, resolveRoot, opened, hide, emit, paint, click, settle,
		branchChanged: () => branchChanged?.(),
		marker: translate("status.gitRefreshed"),
	};
}

test("direct disposal retires the rebound footer, not a live runner with the same ID", async t => {
	const f = await setup(t);
	const { cleanupSessionResources } = await import("@earendil-works/pi-ai");
	f.emit("session_start");
	await f.settle();
	f.paint();
	cleanupSessionResources("offline");
	f.click();
	f.click(2);
	await setImmediate();
	assert.deepEqual(f.opened, ["/fixture"]);

	const stale = () => { throw new Error("This extension ctx is stale after session replacement or reload."); };
	Object.defineProperties(f.ctx, {
		modelRegistry: { get: stale },
		sessionManager: { get: stale },
		cwd: { get: stale },
	});
	cleanupSessionResources("offline");
	assert.equal(f.hide.mock.callCount(), 1);
	const probes = f.readStatus.mock.callCount();
	const renders = f.updates.mock.callCount();
	f.branchChanged();
	t.mock.timers.tick(11_000);
	await f.settle();
	assert.equal(f.readStatus.mock.callCount(), probes);
	assert.equal(f.updates.mock.callCount(), renders);
	assert.equal(f.paint(), "");
});

test("a double click waits behind background work and opens the newly resolved repository once", async t => {
	const f = await setup(t);
	const { parseGitStatus } = await import("../../mpep/shared/git/status.ts");
	const snapshot = parseGitStatus("# branch.head main\n");
	const background = Promise.withResolvers<typeof snapshot>();
	const root = Promise.withResolvers<string>();
	const status = Promise.withResolvers<typeof snapshot>();
	f.readStatus.mock.mockImplementationOnce(() => background.promise);
	f.branchChanged();
	f.resolveRoot.mock.mockImplementationOnce(() => root.promise);
	f.click();
	f.click(2);
	f.click(2);
	assert.deepEqual(f.opened, []);
	assert.equal(f.resolveRoot.mock.callCount(), 1);

	background.resolve(snapshot);
	await setImmediate();
	assert.deepEqual(f.opened, [], "the previous repository is not a preview fallback");
	assert.equal(f.resolveRoot.mock.callCount(), 2);
	f.readStatus.mock.mockImplementationOnce(() => status.promise);
	root.resolve("/fixture/nested");
	await setImmediate();
	assert.deepEqual(f.opened, [], "root resolution alone is not a successful status probe");
	assert.ok(!f.paint().includes(f.marker));
	status.resolve(snapshot);
	await setImmediate();
	assert.deepEqual(f.opened, ["/fixture/nested"]);
	assert.ok(f.paint().includes(f.marker));
	f.click();
	assert.equal(f.hide.mock.callCount(), 0, "a single click only refreshes");
	f.click(2);
	assert.equal(f.hide.mock.callCount(), 1, "a second double click closes the preview");
	assert.equal(f.opened.length, 1);

	// The next pair can arrive with the opposite timing: completion before click two.
	f.click();
	await setImmediate();
	assert.equal(f.opened.length, 1);
	f.click(2);
	assert.deepEqual(f.opened, ["/fixture/nested", "/fixture"]);
	f.emit("session_shutdown");
	assert.equal(f.hide.mock.callCount(), 2);
});

test("a late Git probe cannot replace a newer popup, even after it closes", async t => {
	const f = await setup(t);
	const { claimPopup } = await import("../../mpep/shared/exclusive-popup.ts");
	const root = Promise.withResolvers<string>();
	f.resolveRoot.mock.mockImplementationOnce(() => root.promise);
	f.click();
	f.click(2);
	const surface = { render: () => [], invalidate() {} };
	const tui = f.tui as unknown as Parameters<typeof claimPopup>[0];
	const visit = claimPopup(tui, surface, () => {});
	visit.release();
	root.resolve("/fixture");
	await setImmediate();
	assert.deepEqual(f.opened, []);
});

test("a background refresh between clicks must confirm the same root or cancel the preview", async t => {
	const f = await setup(t);
	const { parseGitStatus } = await import("../../mpep/shared/git/status.ts");
	for (const success of [false, true]) {
		f.click();
		await setImmediate();
		const status = Promise.withResolvers<ReturnType<typeof parseGitStatus>>();
		f.readStatus.mock.mockImplementationOnce(() => status.promise);
		f.branchChanged();
		f.click(2);
		assert.equal(f.opened.length, 0);
		if (success) status.resolve(parseGitStatus("# branch.head newer\n"));
		else status.reject(new Error("offline"));
		await setImmediate();
		if (!success) {
			f.branchChanged();
			await setImmediate();
			assert.equal(f.opened.length, 0, "recovery cannot revive a failed gesture");
		}
	}
	assert.deepEqual(f.opened, ["/fixture"]);
});

for (const reason of ["missing root", "status error", "cwd change", "shutdown"]) {
	test(`a pending preview is discarded on ${reason}, including after recovery`, async t => {
		const f = await setup(t);
		const root = Promise.withResolvers<string | null>();
		f.resolveRoot.mock.mockImplementationOnce(() => root.promise);
		f.click();
		f.click(2);
		if (reason === "shutdown") f.emit("session_shutdown");
		if (reason === "cwd change") f.ctx.cwd = "/elsewhere";
		if (reason === "status error") {
			f.readStatus.mock.mockImplementationOnce(async () => { throw new Error("offline"); });
		}
		root.resolve(reason === "missing root" ? null : "/old");
		await setImmediate();
		// The previous hit region may still be on screen until the next paint.
		f.click(2);
		f.branchChanged();
		await setImmediate();
		assert.deepEqual(f.opened, []);
		assert.ok(!f.paint().includes(f.marker));
	});
}

test("unchanged probes and idle ticks do not repaint or scan history; asynchronous changes do", async t => {
	const f = await setup(t);
	for (let i = 0; i < 12; i++) {
		t.mock.timers.tick(1000);
		await f.settle();
	}
	assert.ok(f.readStatus.mock.callCount() >= 2);
	assert.equal(f.updates.mock.callCount(), 0);
	assert.equal(f.list.mock.callCount(), 1);
	assert.equal(f.context.mock.callCount(), 1);
	const changed = (pattern: RegExp) => {
		const before = f.updates.mock.callCount();
		t.mock.timers.tick(1000);
		assert.equal(f.updates.mock.callCount(), before + 1);
		assert.match(f.paint(), pattern);
	};
	f.emit("after_provider_response", { status: 200, headers: { "x-radius-credit-pool": "plan" } });
	f.emit("provider_stream_event", { provider: "radius", api: "pi-messages", model: "one", data: { type: "start" } });
	changed(/\(sub\)/);
	f.ctx.model.id = "two";
	changed(/two/);
	assert.doesNotMatch(f.paint(), /\(sub\)/);
	f.ctx.thinkingLevel = "high";
	changed(/high/);
	f.state.providers = 2;
	changed(/\(radius\)/);
	f.ctx.model.contextWindow = 8000;
	changed(/8k tokens/);
	f.state.title = "renamed";
	changed(/renamed/);
	f.statuses.set("other", "first");
	changed(/first/);
	f.statuses.set("other", "second");
	changed(/second/);
	assert.equal(f.list.mock.callCount(), 1);
	f.entries.push({ type: "usage", usage: { input: 37, cost: { total: 1 } } });
	changed(/↑37/);
	assert.equal(f.list.mock.callCount(), 2);
});

test("branch changes repaint, repeated manual refresh renews the marker, shutdown retires both clocks", async t => {
	const f = await setup(t);
	f.state.branch = "next";
	f.branchChanged();
	await f.settle();
	assert.equal(f.updates.mock.callCount(), 1);
	assert.match(f.paint(), /next/);
	f.click();
	await f.settle();
	assert.ok(f.paint().includes(f.marker));
	t.mock.timers.tick(1000);
	f.click();
	await f.settle();
	const before = f.updates.mock.callCount();
	t.mock.timers.tick(1499);
	assert.equal(f.updates.mock.callCount(), before);
	assert.ok(f.paint().includes(f.marker));
	t.mock.timers.tick(1);
	assert.equal(f.updates.mock.callCount(), before + 1);
	assert.ok(!f.paint().includes(f.marker));
	f.click();
	await f.settle();
	f.emit("session_shutdown");
	const retired = f.updates.mock.callCount();
	const probes = f.readStatus.mock.callCount();
	f.state.title = "retired";
	f.branchChanged();
	t.mock.timers.tick(11_000);
	await f.settle();
	assert.equal(f.updates.mock.callCount(), retired);
	assert.equal(f.readStatus.mock.callCount(), probes);
});
