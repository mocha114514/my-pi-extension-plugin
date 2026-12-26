import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import {
	createExtensionRuntime, ExtensionRunner,
	type Extension, type ExtensionAPI, type KeybindingsManager,
	type ModelRegistry, type SessionManager, type Theme,
} from "@earendil-works/pi-coding-agent";
import { getKeybindings, type Component, type OverlayHandle, type TUI } from "@earendil-works/pi-tui";
import deleteGuard from "../../mpep/delete-guard/index.ts";
import { HUMAN_APPROVAL_TIMEOUT_MS } from "../../mpep/delete-guard/approval.ts";

// Real Pi event dispatch only. There is no tool registry, executor, terminal or transport.
// The fake dialog deliberately permits late completions after its signal was aborted.
function extension(): Extension {
	const handlers: Extension["handlers"] = new Map();
	deleteGuard({
		on(name: string, handler: (...args: unknown[]) => Promise<unknown>) {
			handlers.set(name, [...(handlers.get(name) ?? []), handler]);
		},
		getAllTools: () => [],
	} as unknown as ExtensionAPI);
	return { path: "<memory-guard>", handlers } as Extension;
}

const previous = process.env;
test.beforeEach(() => {
	process.env = { ...previous, PI_CODING_AGENT_DIR: join(import.meta.dirname, randomUUID()), MPEP_DELETE_GUARD_CHILD: "" };
});
test.afterEach(() => { process.env = previous; });

const manager = { getSessionId: () => "memory" } as SessionManager;

async function host(t: TestContext, entry = extension()) {
	const runner = new ExtensionRunner([entry], createExtensionRuntime(), "/fixture", manager, {} as ModelRegistry);
	const run = new AbortController();
	runner.bindCore({} as Parameters<ExtensionRunner["bindCore"]>[0], {
		getSignal: () => run.signal, isIdle: () => false,
	} as Parameters<ExtensionRunner["bindCore"]>[1]);
	const dialogs: { title: string; signal: AbortSignal; timeout?: number; answer(approve: boolean): void }[] = [];
	runner.setUIContext({
		...runner.getUIContext(),
		select(title, [deny, allow], options) {
			const reply = Promise.withResolvers<string>();
			dialogs.push({
				title, signal: options!.signal!, timeout: options!.timeout,
				answer: approve => reply.resolve(approve ? allow : deny),
			});
			return reply.promise;
		},
	}, "rpc");
	const shutdown = () => runner.emit({ type: "session_shutdown", reason: "reload" });
	t.after(async () => {
		run.abort();
		await shutdown();
		for (const dialog of dialogs) dialog.answer(false);
	});
	const turn = (turnIndex: number) => runner.emit({ type: "turn_start", turnIndex, timestamp: Date.now() });
	await runner.emit({ type: "session_start", reason: "startup" });
	await runner.emit({ type: "agent_start" });
	await turn(0);

	// Pi validates a clone between start and tool_call. Only the latter's input
	// is shared with tool_result. Keep it to test identity, never text matching.
	async function start(toolCallId: string, parentToolCallId?: string, review = false) {
		const toolName = review ? "delete_file" : "fixture";
		const args = { path: "synthetic" };
		const call = { toolName, toolCallId, parentToolCallId };
		await runner.emit({ type: "tool_execution_start", ...call, args });
		const input = structuredClone(args);
		return {
			input,
			dispatch: () => runner.emitToolCall({ type: "tool_call", ...call, input }),
			result: (value = input) => runner.emitToolResult({
				type: "tool_result", ...call, input: value, content: [], details: {}, isError: false,
			}),
			end: (isError = false) => runner.emit({ type: "tool_execution_end", ...call, result: {}, isError }),
		};
	}
	async function parent(id: string, outer?: string) {
		const call = await start(id, outer);
		assert.equal(await call.dispatch(), undefined);
		return call;
	}
	async function review(id: string, outer?: string) {
		const call = await start(id, outer, true);
		let settled = false;
		const decision = call.dispatch().finally(() => { settled = true; });
		await flush();
		return { decision, end: call.end, settled: () => settled };
	}
	return { runner, run, dialogs, turn, shutdown, start, parent, review };
}

test("local lifetime: an exact ancestor result cancels its visible and queued subtree only", async t => {
	const h = await host(t);
	const outer = await h.parent("outer");
	const branch = await h.parent("branch", "outer");
	const active = await h.review("leaf", "branch");
	const queued = await h.review("also-leaf", "branch");
	const sibling = await h.review("sibling", "outer");
	assert.equal(h.dialogs.length, 1);
	await branch.result(structuredClone(branch.input));
	assert.equal(h.dialogs[0].signal.aborted, false, "equal content is not proof");
	await branch.result();
	await flush();
	assert.equal(h.dialogs[0].signal.aborted, true);
	assert.ok(active.settled() && queued.settled());
	assert.ok((await active.decision)?.block && (await queued.decision)?.block);
	assert.equal(h.dialogs.length, 2);
	h.dialogs[0].answer(true);
	await flush();
	assert.ok(!sibling.settled() && !h.dialogs[1].signal.aborted);
	h.dialogs[1].answer(false);
	assert.ok((await sibling.decision)?.block);
	await outer.result();
});

test("local lifetime: deep queued cancellation does not wait for an unrelated visible dialog", async t => {
	const h = await host(t);
	const first = await h.review("first");
	const root = await h.parent("root");
	await h.parent("child", "root");
	const stale = await h.review("grandchild", "child");
	const next = await h.review("next");
	await root.result();
	await flush();
	assert.ok(stale.settled());
	assert.ok((await stale.decision)?.block);
	assert.ok(!first.settled() && !next.settled());
	assert.equal(h.dialogs.length, 1);
	h.dialogs[0].answer(true);
	assert.equal(await first.decision, undefined);
	await flush();
	assert.equal(h.dialogs.length, 2);
	assert.equal(next.settled(), false);
	h.dialogs[1].answer(false);
	assert.ok((await next.decision)?.block);
});

test("local lifetime: turn retirement and old approvals cannot cross reused invocation IDs", async t => {
	const h = await host(t);
	const oldParent = await h.parent("p");
	const old = await h.review("p/1", "p");
	await h.turn(1);
	await flush();
	assert.ok(old.settled() && (await old.decision)?.block);
	const currentParent = await h.parent("p");
	const current = await h.review("p/1", "p");
	assert.equal(h.dialogs.length, 2);
	await oldParent.result();
	await oldParent.end();
	h.dialogs[0].answer(true);
	await flush();
	assert.ok(!current.settled() && !h.dialogs[1].signal.aborted);
	await currentParent.result();
	await flush();
	assert.ok(current.settled() && (await current.decision)?.block);
});

test("local lifetime: overlapping unclaimed starts cannot assign either child to the new parent", async t => {
	for (const olderFirst of [true, false]) {
		const h = await host(t);
		const oldParent = await h.parent("p");
		const old = await h.start("p/1", "p", true);
		await oldParent.result();
		await h.turn(1);
		const parent = await h.parent("p");
		const fresh = await h.start("p/1", "p", true);
		const [a, b] = olderFirst ? [old, fresh] : [fresh, old];
		const first = a.dispatch();
		const second = b.dispatch();
		await flush();
		await parent.result();
		await flush();
		assert.equal(h.dialogs[0].signal.aborted, false);
		h.dialogs[0].answer(false);
		assert.ok((await first)?.block);
		await flush();
		assert.equal(h.dialogs.length, 2);
		h.dialogs[1].answer(false);
		assert.ok((await second)?.block);
	}
});

test("local lifetime: validation failures and earlier blocks do not poison reused nested IDs", async t => {
	const entry = extension();
	let block = false;
	entry.handlers.get("tool_call")!.unshift(async () => block ? { block: true, reason: "earlier hook" } : undefined);
	const h = await host(t, entry);
	await h.parent("p");
	const invalid = await h.start("p/1", "p", true);
	await invalid.end(true); // Pi never dispatches tool_call on validation failure.
	const rejected = await h.start("p/2", "p", true);
	block = true;
	assert.equal((await rejected.dispatch())?.reason, "earlier hook");
	block = false;
	await rejected.end(true);
	assert.equal(h.dialogs.length, 0);

	await h.turn(1);
	const parent = await h.parent("p");
	const visible = await h.review("p/1", "p");
	const queued = await h.review("p/2", "p");
	await parent.result();
	await flush();
	assert.ok(visible.settled() && queued.settled());
	assert.ok((await visible.decision)?.block && (await queued.decision)?.block);
	assert.equal(h.dialogs.length, 1);
});

for (const olderFirst of [true, false]) {
	test(`local lifetime: only the final nested end releases ambiguity (older first: ${olderFirst})`, async t => {
		const h = await host(t);
		await h.parent("p");
		const earlier = await h.start("p/1", "p", true);
		await h.turn(1);
		await h.parent("p");
		const successful = await h.parent("p/1", "p");
		await successful.result();
		if (olderFirst) await earlier.end(true);
		else await successful.end();

		// An unrelated end must not stand in for the one outstanding execution.
		for (const parentToolCallId of [undefined, "other"]) {
			await h.runner.emit({
				type: "tool_execution_end", toolName: olderFirst ? "fixture" : "delete_file",
				toolCallId: "p/1", parentToolCallId, isError: true, result: {},
			});
		}
		await h.turn(2);
		const parent = await h.parent("p");
		const ambiguous = await h.review("p/1", "p");
		await parent.result();
		await flush();
		assert.ok(!ambiguous.settled() && !h.dialogs[0].signal.aborted);
		h.dialogs[0].answer(false);
		assert.ok((await ambiguous.decision)?.block);
		await ambiguous.end(true);
		if (olderFirst) await successful.end();
		else await earlier.end(true);

		await h.turn(3);
		const fresh = await h.parent("p");
		const linked = await h.review("p/1", "p");
		await fresh.result();
		await flush();
		assert.ok(linked.settled() && (await linked.decision)?.block);
	});
}

test("local lifetime: an old nested result and end cannot cancel the replacement's descendants", async t => {
	const h = await host(t);
	await h.parent("p");
	const old = await h.parent("p/1", "p");
	await h.turn(1);
	await h.parent("p");
	const current = await h.parent("p/1", "p");
	const child = await h.review("p/1/1", "p/1");

	await old.result();
	await old.end();
	await flush();
	assert.ok(!child.settled() && !h.dialogs[0].signal.aborted);
	await current.result();
	await flush();
	assert.ok(child.settled() && (await child.decision)?.block);
	await child.end(true);
	await current.end();
});

test("local lifetime: a late hook cannot claim a replacement after an overlapping rejection", async t => {
	const h = await host(t);
	await h.parent("p");
	const delayed = await h.start("p/1", "p", true);
	await h.turn(1);
	await h.parent("p");
	const rejected = await h.start("p/1", "p", true);
	await rejected.end(true);
	await h.turn(2);
	const parent = await h.parent("p");
	const replacement = await h.start("p/1", "p", true);
	const late = delayed.dispatch();
	await flush();
	await parent.result();
	await flush();
	assert.equal(h.dialogs[0].signal.aborted, false);
	h.dialogs[0].answer(false);
	assert.ok((await late)?.block);
	await delayed.end(true);
	await replacement.end(true);
});

test("local lifetime: shared factory, repeated start, run abort and replacement stay isolated", async t => {
	const entry = extension();
	const a = await host(t, entry);
	const b = await host(t, entry);
	const parent = await a.parent("p");
	await b.parent("p");
	const first = await a.review("child", "p");
	const second = await b.review("child", "p");
	await a.runner.emit({ type: "session_start", reason: "startup" });
	assert.equal(a.dialogs[0].signal.aborted, false);
	await parent.result();
	await flush();
	assert.ok(first.settled() && (await first.decision)?.block);
	assert.ok(!second.settled() && !b.dialogs[0].signal.aborted);
	b.run.abort();
	assert.ok((await second.decision)?.block);
	await a.shutdown();
	const c = await host(t, entry);
	await c.parent("p");
	const third = await c.review("child", "p");
	a.dialogs[0].answer(true);
	await flush();
	assert.ok(!third.settled());
	c.dialogs[0].answer(true);
	assert.equal(await third.decision, undefined);
});

test("local lifetime: an agent ending releases its linked dialog, not an unproven request", async t => {
	const h = await host(t);
	await h.parent("root");
	const linked = await h.review("linked", "root");
	const orphan = await h.review("unlinked", "not-observed");
	await h.runner.emit({ type: "agent_end", messages: [] });
	await flush();
	assert.ok(linked.settled() && (await linked.decision)?.block);
	assert.equal(h.dialogs.length, 2);
	assert.equal(h.dialogs[1].signal.aborted, false);
	h.dialogs[0].answer(true);
	await flush();
	assert.equal(orphan.settled(), false);
	h.dialogs[1].answer(false);
	assert.ok((await orphan.decision)?.block);
});

test("local lifetime: late TUI mount closes only the retired panel", async t => {
	const h = await host(t);
	const tui = { terminal: { rows: 22, columns: 82 }, requestRender() {} } as unknown as TUI;
	const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as Theme;
	// The panel needs only matches(); never load personal keybinding files.
	const keys = getKeybindings() as KeybindingsManager;
	const mounts: Array<() => Component> = [];
	h.runner.setUIContext({
		...h.runner.getUIContext(),
		custom: (factory, options) => new Promise((resolve, reject) => {
			Promise.resolve(factory(tui, theme, keys, resolve)).then(panel => {
				mounts.push(() => {
					options?.onHandle?.({ isFocused: () => true, isHidden: () => false } as OverlayHandle);
					return panel;
				});
			}, reject);
		}),
	}, "tui");
	const parent = await h.parent("outer");
	const first = await h.review("nested", "outer");
	const next = await h.review("other");
	await parent.result();
	await flush();
	assert.ok(first.settled() && (await first.decision)?.block);
	assert.equal(mounts.length, 2);
	const current = mounts[1]();
	assert.ok(current.render(80).length > 0);
	const stale = mounts[0]();
	assert.deepEqual(stale.render(80), []);
	stale.handleInput?.("j");
	stale.handleInput?.("\r");
	await flush();
	assert.equal(next.settled(), false);
	current.handleInput?.("\r");
	assert.ok((await next.decision)?.block);
});

test("local lifetime: every displayed dialog receives its own full deadline", async t => {
	let now = 1000;
	t.mock.method(Date, "now", () => now);
	const h = await host(t);
	const first = await h.review("one");
	const next = await h.review("two");
	now += HUMAN_APPROVAL_TIMEOUT_MS;
	h.dialogs[0].answer(true);
	assert.match((await first.decision)?.reason ?? "", /60 seconds/);
	await flush();
	assert.equal(h.dialogs[1].timeout, HUMAN_APPROVAL_TIMEOUT_MS);
	now += HUMAN_APPROVAL_TIMEOUT_MS - 1;
	h.dialogs[1].answer(true);
	assert.equal(await next.decision, undefined);
});
