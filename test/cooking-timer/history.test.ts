import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI, ExtensionUIContext, SessionEntry } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };

const hidden = (customType: string) => ({ customType, display: false, content: "fixture" });

async function offlineRuntime(t: TestContext) {
	const previous = process.env;
	const cwd = join(process.cwd(), "vb-test", "cooking-timer", randomUUID());
	process.env = { PI_OFFLINE: "1", PI_CODING_AGENT_DIR: cwd, HOME: cwd, USERPROFILE: cwd };
	t.after(() => { process.env = previous; });
	const network = t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected network request"));
	const sdk = await import("@earendil-works/pi-coding-agent");
	const ai = await import("@earendil-works/pi-ai");
	const modelRuntime = await sdk.ModelRuntime.create({
		credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
		modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
	});
	t.after(async () => {
		await modelRuntime.dispose();
		assert.equal(network.mock.callCount(), 0);
	});
	await modelRuntime.setRuntimeApiKey("openai", "synthetic-stream-only");
	return { sdk, ai, cwd, modelRuntime };
}

test("cooking history: passive context must not charge idle time to the next custom wake", async t => {
	const { sdk, ai, cwd, modelRuntime } = await offlineRuntime(t);
	const { assistant } = await import("../shared/compaction-fixture.ts");
	const { collectTurns, timingForTurn } = await import("../../mpep/cooking-timer/history.ts");
	const model = modelRuntime.getModels("openai")[0];
	const settingsManager = sdk.SettingsManager.inMemory({ compaction: { enabled: false } });
	const sessionManager = sdk.SessionManager.inMemory(cwd);
	const { session } = await sdk.createAgentSession({
		cwd, agentDir: cwd, settingsManager, sessionManager, modelRuntime, model, noTools: "all",
		resourceLoader: new sdk.DefaultResourceLoader({ cwd, agentDir: cwd, settingsManager }),
	});
	t.after(() => session.dispose());
	await session.bindExtensions({ mode: "print" });
	t.mock.timers.enable({ apis: ["Date"], now: 10_000 });
	// Pi writes the outer entry at message_end, not at the inner message timestamp.
	session.agent.streamFunction = () => {
		const stream = ai.createAssistantMessageEventStream();
		const message = { ...assistant(), timestamp: Date.now(), content: [{ type: "text" as const, text: "done" }] };
		t.mock.timers.tick(3000);
		stream.push({ type: "done", reason: "stop", message });
		stream.end();
		return stream;
	};

	await session.prompt("initial");
	const cases = [
		["tips-reminder", "mpep-subagent-notice"],
		["mpep-list-compaction-snapshot", "mpep-ask-answers"],
		["mpep-christina-remind", "mpep-christina-notice"],
	];
	for (const [passive, wake] of cases) {
		await session.sendCustomMessage(hidden(passive), { triggerTurn: false });
		t.mock.timers.tick(60_000);
		// The first possible trigger wins, not the last custom entry before the reply.
		await session.sendCustomMessage(hidden("other-context"), { deliverAs: "nextTurn" });
		await session.sendCustomMessage(hidden(wake), { triggerTurn: true });
	}
	const turns = collectTurns(sessionManager.getBranch());
	assert.deepEqual(turns.map(turn => timingForTurn(turn)?.elapsedMs), [3000, 3000, 3000, 3000]);
	assert.deepEqual(turns.slice(1).map(({ start }) => start.type === "custom_message" && start.customType),
		cases.map(([, wake]) => wake));
});

for (const delivery of ["passive", "steer"] as const) {
	test(`cooking history: delayed Ask wake after a real ${delivery} forewarning`, async t => {
		const { sdk, ai, cwd, modelRuntime } = await offlineRuntime(t);
		const { assistant } = await import("../shared/compaction-fixture.ts");
		const { installAsk } = await import("../../mpep/ask/runtime.ts");
		const { default: forewarn } = await import("../../mpep/compact-forewarn/index.ts");
		const { WARNING_TYPE } = await import("../../mpep/compact-forewarn/warnings.ts");
		const { collectTurns, timingForTurn } = await import("../../mpep/cooking-timer/history.ts");
		const { resolve } = await import("import-meta-resolve");
		const root = pathToFileURL(join(process.cwd(), "package.json")).href;
		const entry = resolve("@earendil-works/pi-coding-agent", root);
		const { loadExtensionFromFactory } = await import(new URL("./core/extensions/loader.js", entry).href);

		// Pi owns the tool call, delivery queue and journal. Only the Ask view and model are synthetic.
		let read!: () => readonly { questionId: string }[];
		let confirm!: (id: string, answer: string) => void;
		const starts: string[] = [];
		let steers = 0;
		const ask = (pi: ExtensionAPI) => {
			installAsk(pi, (_ctx, pending, answer) => {
				read = pending;
				confirm = answer;
				return { changed() {}, dispose() {} };
			}, {});
			pi.on("before_agent_start", event => {
				starts.push(event.messageType === "user" ? "user" : event.message.customType);
			});
			pi.on("message_start", ({ message }) => {
				if (message.role === "custom" && message.customType === WARNING_TYPE) steers++;
			});
		};
		const manager = sdk.SessionManager.inMemory(cwd);
		const settingsManager = sdk.SettingsManager.inMemory({
			compaction: { enabled: true, reserveTokens: 4096, keepRecentTokens: 1 }, retry: { enabled: false },
		});
		const loader = new sdk.DefaultResourceLoader({ cwd, agentDir: cwd, settingsManager });
		const loaded = loader.getExtensions();
		const bus = sdk.createEventBus();
		for (const factory of [ask, forewarn]) {
			loaded.extensions.push(await loadExtensionFromFactory(factory, cwd, bus, loaded.runtime, factory.name));
		}
		const { session } = await sdk.createAgentSession({
			cwd, agentDir: cwd, settingsManager, sessionManager: manager, modelRuntime, resourceLoader: loader,
			model: modelRuntime.getModels("openai").find(model => model.id === "gpt-4o"), noTools: "builtin",
		});
		const errors: string[] = [];
		t.after(async () => {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
			assert.deepEqual(errors, []);
		});
		await session.bindExtensions({ mode: "tui", uiContext: {} as ExtensionUIContext, onError: e => errors.push(e.error) });
		t.mock.timers.enable({ apis: ["Date"], now: 10_000 });
		let step = 0;
		session.agent.streamFunction = model => {
			const stream = ai.createAssistantMessageEventStream();
			const reason = ++step === 1 ? "toolUse" : "stop";
			const message = { ...assistant(reason), api: model.api, provider: model.provider, model: model.id, timestamp: Date.now() };
			// Cross the threshold either on the tool step or on the final reply, never both.
			const high = step === (delivery === "steer" ? 1 : 2);
			message.usage.totalTokens = high ? model.contextWindow - 24_000 : 200;
			message.usage.input = message.usage.totalTokens - message.usage.output;
			message.content = reason === "toolUse"
				? [{ type: "toolCall", id: "ask-1", name: "ask", arguments: { question: "Continue?" } }]
				: [{ type: "text", text: "done" }];
			t.mock.timers.tick(step * 1000);
			stream.push({ type: "done", reason, message });
			stream.end();
			return stream;
		};

		await session.prompt("initial");
		assert.equal(session.isIdle, true);
		assert.equal(step, 2);
		assert.equal(read().length, 1);
		t.mock.timers.tick(60_000);
		confirm(read()[0].questionId, "yes");
		await session.waitForIdle();
		assert.equal(step, 3);
		assert.deepEqual(starts, ["user", "mpep-ask-answers"]);
		assert.equal(steers, delivery === "steer" ? 1 : 0);

		const branch = manager.getBranch();
		const saved = JSON.stringify([manager.getHeader(), ...branch]);
		const replay = sdk.SessionManager.inMemory(cwd, undefined, JSON.parse(saved));
		const timings = (entries: SessionEntry[]) => collectTurns(entries).map(turn => [
			turn.start.type === "message" ? "user" : turn.start.customType, timingForTurn(turn)?.elapsedMs,
		]);
		const expected = [["user", 3000], ["mpep-ask-answers", 3000]];
		assert.deepEqual(timings(branch), expected);
		assert.deepEqual(timings(replay.getBranch()), expected);
		const warnings = branch.filter(e => e.type === "custom_message" && e.customType === WARNING_TYPE);
		assert.equal(warnings.length, 1);
		const [warning] = warnings;
		assert.ok(warning.type === "custom_message");
		const cycle = { forewarnVersion: 1, compactionId: null };
		if (delivery === "steer") {
			assert.deepEqual(warning.details, cycle);
			return;
		}
		assert.deepEqual(warning.details, { ...cycle, triggerTurn: false });
		// Matching text and timestamps alone are not evidence. Preserve the old
		// candidate for legacy records and incomplete or contradictory metadata.
		for (const details of [undefined, cycle, { triggerTurn: false }, { ...cycle, triggerTurn: true }]) {
			const legacy: SessionEntry[] = branch.map((record): SessionEntry =>
				record === warning ? { ...warning, details } : record);
			assert.deepEqual(timings(legacy), [["user", 3000], [WARNING_TYPE, 63_000]]);
		}
	});
}

test("cooking history: keep ambiguous triggers, user resets and retries across passive reminders", async t => {
	const { SessionManager } = await import("@earendil-works/pi-coding-agent");
	const { assistant } = await import("../shared/compaction-fixture.ts");
	const { collectTurns, timingForTurn } = await import("../../mpep/cooking-timer/history.ts");
	const manager = SessionManager.inMemory(join(process.cwd(), "vb-test", "cooking-timer", randomUUID()));
	t.mock.timers.enable({ apis: ["Date"], now: 10_000 });
	const custom = (type: string) => manager.appendCustomMessageEntry(type, "fixture", false);
	const starts = [];
	for (const type of ["compact-forewarn-reminder", "unknown-reminder"]) {
		starts.push(custom(type));
		t.mock.timers.tick(1000);
		custom("tips-reminder");
		manager.appendMessage(assistant());
	}
	custom("ambiguous");
	t.mock.timers.tick(60_000);
	starts.push(manager.appendMessage({ role: "user", content: "new", timestamp: Date.now() }));
	t.mock.timers.tick(2000);
	manager.appendMessage(assistant("error"));
	custom("tips-reminder");
	t.mock.timers.tick(3000);
	manager.appendMessage(assistant());
	const turns = collectTurns(manager.getBranch());
	assert.deepEqual(turns.map(turn => turn.start.id), starts);
	assert.deepEqual(timingForTurn(turns.at(-1)), { outcome: "completed", elapsedMs: 5000 });
});

// Round-trip through JSON so undefined represents an absent field, not an own property.
function legacyMessage<T extends { content: unknown }>(message: T, content: null | undefined): T {
	const raw: T = JSON.parse(JSON.stringify({ ...message, content }));
	return Object.freeze(raw);
}

for (const [reason, label] of [
	["stop", "timer.cooked"],
	["length", "turnNotify.truncatedWithSeconds"],
	["error", "timer.failed"],
] as const) {
	test(`cooking history: keep the ${reason} duration and label with null or missing content`, async t => {
		const previous = process.env;
		const cwd = join(process.cwd(), "vb-test", "cooking-timer", randomUUID());
		process.env = { PI_OFFLINE: "1", PI_CODING_AGENT_DIR: cwd, HOME: cwd, USERPROFILE: cwd, LC_ALL: "en" };
		t.after(() => { process.env = previous; });
		const { SessionManager } = await import("@earendil-works/pi-coding-agent");
		const { assistant } = await import("../shared/compaction-fixture.ts");
		const { collectTurns, timingForTurn } = await import("../../mpep/cooking-timer/history.ts");
		const { createCookedWidget } = await import("../../mpep/cooking-timer/widget.ts");
		const { t: translate } = await import("../../mpep/shared/i18n/index.ts");
		const manager = SessionManager.inMemory(cwd);
		t.mock.timers.enable({ apis: ["Date"], now: 10_000 });
		type Host = Parameters<typeof createCookedWidget>;
		const tui = { mode: "regular", requestRender() {} } as unknown as Host[0];
		const ctx = {
			sessionManager: manager,
			ui: { theme: { fg: (_color: string, text: string) => text } },
		} as unknown as Host[1];
		const widget = createCookedWidget(tui, ctx, () => false);
		t.after(() => widget.dispose());

		for (const [content, seconds] of [[null, 4], [undefined, 7]] as const) {
			manager.appendMessage({ role: "user", content: "prompt", timestamp: Date.now() });
			t.mock.timers.tick(seconds * 1000);
			manager.appendMessage(legacyMessage(assistant(reason), content));
			const projected = manager.buildSessionContext().messages.at(-1);
			assert.ok(projected?.role === "assistant");
			assert.deepEqual(projected.content, []);
			const turn = collectTurns(manager.getBranch()).at(-1);
			assert.equal(timingForTurn(turn)?.elapsedMs, seconds * 1000);
			widget.render(120);
			await Promise.resolve(); // Let the widget measure the settled branch.
			assert.equal(widget.render(120).join("").trim(), translate(label, { elapsed: `${seconds}s` }));
		}
	});
}

test("cooking history: a custom wake starts a new turn after a reply without content", async t => {
	const { SessionManager } = await import("@earendil-works/pi-coding-agent");
	const { assistant } = await import("../shared/compaction-fixture.ts");
	const { collectTurns, timingForTurn } = await import("../../mpep/cooking-timer/history.ts");
	const manager = SessionManager.inMemory(join(process.cwd(), "vb-test", "cooking-timer", randomUUID()));
	t.mock.timers.enable({ apis: ["Date"], now: 10_000 });
	manager.appendMessage({ role: "user", content: "prompt", timestamp: Date.now() });
	t.mock.timers.tick(4000);
	manager.appendMessage(legacyMessage(assistant(), undefined));
	t.mock.timers.tick(60_000);
	const wake = manager.appendCustomMessageEntry("wake", "fixture", false);
	t.mock.timers.tick(2000);
	manager.appendMessage(assistant());
	const turns = collectTurns(manager.getBranch());
	assert.equal(turns[1]?.start.id, wake);
	assert.deepEqual(turns.map(turn => timingForTurn(turn)?.elapsedMs), [4000, 2000]);
});

test("cooking history: scrolling matches a visible prompt past users without content", async t => {
	const previous = process.env;
	process.env = { ...previous };
	t.after(() => { process.env = previous; });
	const { transcriptFixture } = await import("../shared/transcript-fixture.ts");
	const { Spacer } = await import("@earendil-works/pi-tui");
	const { collectTurns, timingForTurn } = await import("../../mpep/cooking-timer/history.ts");
	const { selectViewportTurn } = await import("../../mpep/cooking-timer/viewport.ts");
	const f = transcriptFixture();
	t.after(() => f.tui.stop());
	// Leave only the first prompt as a painted anchor. Matching it requires
	// scanning backwards past the later user entry that Pi did not paint.
	const [prompt, reply, pending] = f.entries;
	assert.ok(pending.type === "message" && pending.message.role === "user");
	const [visible] = f.chat.children;
	f.chat.clear();
	f.chat.addChild(visible);
	f.chat.addChild(new Spacer(30));
	f.tui.renderNow();
	f.tui.scrollToTop();
	f.tui.renderNow();
	for (const content of [null, undefined]) {
		const entries = [prompt, reply, { ...pending, message: legacyMessage(pending.message, content) }];
		const selected = selectViewportTurn(f.tui, entries, collectTurns(entries));
		assert.equal(selected?.start.id, prompt.id);
		assert.equal(timingForTurn(selected)?.elapsedMs, 7000);
	}
});
