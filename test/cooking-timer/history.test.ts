import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";

const hidden = (customType: string) => ({ customType, display: false, content: "fixture" });

test("cooking history: passive context must not charge idle time to the next custom wake", async t => {
	const previous = process.env;
	const cwd = join(process.cwd(), "vb-test", "cooking-timer", randomUUID());
	process.env = { PI_OFFLINE: "1", PI_CODING_AGENT_DIR: cwd, HOME: cwd, USERPROFILE: cwd };
	t.after(() => { process.env = previous; });
	const network = t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected network request"));
	const sdk = await import("@earendil-works/pi-coding-agent");
	const ai = await import("@earendil-works/pi-ai");
	const { assistant } = await import("../shared/compaction-fixture.ts");
	const { collectTurns, timingForTurn } = await import("../../mpep/cooking-timer/history.ts");
	const modelRuntime = await sdk.ModelRuntime.create({
		credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
		modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
	});
	t.after(async () => {
		await modelRuntime.dispose();
		assert.equal(network.mock.callCount(), 0);
	});
	const model = modelRuntime.getModels("openai")[0];
	await modelRuntime.setRuntimeApiKey(model.provider, "synthetic-stream-only");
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
