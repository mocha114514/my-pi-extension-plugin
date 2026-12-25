import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import test, { type TestContext } from "node:test";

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
		cwd: "/fixture",
		ui: {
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
	registerStatusline(api as unknown as Parameters<typeof registerStatusline>[0], {
		resolveRoot: async () => "/fixture",
		readStatus,
	});
	const settle = async () => {
		await Promise.resolve();
		await Promise.resolve();
	};
	const width = 180;
	const paint = () => [...footer.render(width), ...dock?.render(width) ?? []].join("\n");
	const click = () => footer.handleMouse({ type: "click", button: "left", x: width - 1, y: 0, clickCount: 1 });
	emit("session_start");
	t.after(() => footer.dispose());
	await settle();
	paint();
	updates.mock.resetCalls();
	return {
		updates, list, context, entries, statuses, state, ctx, readStatus, emit, paint, click, settle,
		branchChanged: () => branchChanged?.(),
		marker: translate("status.gitRefreshed"),
	};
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
