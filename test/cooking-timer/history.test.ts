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
