import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import {
	createFauxCore, fauxAssistantMessage, InMemoryCredentialStore, InMemoryModelsStore,
} from "@earendil-works/pi-ai";
import {
	createAgentSession, createEventBus, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
	type ExtensionAPI, type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { CHILD_NOTICE } from "../../mpep/ask/delivery.ts";
import { installAsk } from "../../mpep/ask/runtime.ts";
import { createAskCard, getAskBridge } from "../../mpep/shared/ask.ts";

type Transition = "compact" | "navigate" | "cancel navigation";

/** Use Pi's real transition controllers, runner invalidation and wake-up path.
 * The inline hook registers a question after Ask has observed the transition. */
async function host(t: TestContext, eventBus = createEventBus(), id = randomUUID()) {
	const cwd = join(tmpdir(), `ask-deferred-${randomUUID()}`);
	const manager = SessionManager.inMemory(cwd, { id });
	manager.appendMessage({ role: "user", content: "first task", timestamp: 1 });
	const target = manager.appendMessage(fauxAssistantMessage("first result"));
	manager.appendMessage({ role: "user", content: "next task", timestamp: 2 });
	manager.appendMessage(fauxAssistantMessage("next result"));
	const settingsManager = SettingsManager.inMemory({
		compaction: { enabled: false, keepRecentTokens: 1 }, retry: { enabled: false },
	});
	let caller!: ExtensionAPI;
	let hold!: () => void;
	let cancelNavigation = false;
	const resourceLoader = new DefaultResourceLoader({
		cwd, agentDir: cwd, settingsManager, eventBus, noExtensions: true, noContextFiles: true,
		noPromptTemplates: true, noSkills: true, noThemes: true,
		extensionFactories: [pi => {
			installAsk(pi, () => ({ changed() {}, dispose() {} }), {});
		}, pi => {
			caller = pi;
			pi.on("session_before_compact", ({ preparation }) => {
				hold();
				const { firstKeptEntryId, tokensBefore } = preparation;
				return { compaction: { firstKeptEntryId, tokensBefore, summary: "offline" } };
			});
			pi.on("session_before_tree", () => {
				hold();
				return { cancel: cancelNavigation };
			});
		}],
	});
	const extensions = resourceLoader.getExtensions();
	const inline = await resourceLoader["loadExtensionFactories"](extensions.runtime);
	assert.deepEqual(inline.errors, []);
	extensions.extensions.push(...inline.extensions);
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(), modelsPath: null,
		refreshOnCreate: false, allowModelNetwork: false,
	});
	const faux = createFauxCore({});
	const requests: string[] = [];
	faux.setResponses([context => {
		requests.push(JSON.stringify(context.messages));
		return fauxAssistantMessage("received");
	}]);
	t.mock.method(modelRuntime, "hasConfiguredAuth", (provider: string) => provider === faux.provider);
	t.mock.method(modelRuntime, "streamSimple", faux.streamSimple);
	const { session } = await createAgentSession({
		cwd, agentDir: cwd, sessionManager: manager, settingsManager, resourceLoader,
		modelRuntime, model: faux.getModel(), noTools: "builtin",
	});
	let disposed = false;
	function dispose() {
		if (!disposed) session.dispose(); // No session_shutdown on direct SDK disposal.
		disposed = true;
	}
	t.after(async () => {
		dispose();
		await modelRuntime.dispose();
	});
	const errors: string[] = [];
	const bind = () => session.bindExtensions({
		mode: "tui", uiContext: {} as ExtensionUIContext, onError: error => errors.push(error.error),
	});
	await bind();
	const bridge = () => getAskBridge(caller, session.extensionRunner.createContext());
	const card = createAskCard("Which route?");
	const notices = () => manager.getEntries().filter(e => e.type === "custom_message" && e.customType === CHILD_NOTICE);
	let starts = 0;
	session.subscribe(event => { if (event.type === "agent_start") starts++; });
	async function defer(transition: Transition) {
		const owner = bridge();
		assert.ok(owner);
		let cancel: (() => void) | undefined;
		hold = () => {
			assert.equal(session.isIdle, false);
			cancel = owner.register({ card, source: "worker", taskId: "task", deliver: async () => "queued" });
			assert.equal(session.isStreaming, false);
		};
		cancelNavigation = transition === "cancel navigation";
		if (transition === "compact") await session.compact();
		else assert.equal((await session.navigateTree(target, { summarize: false })).cancelled, cancelNavigation);
		assert.deepEqual(errors, []);
		assert.ok(cancel);
		// Successful navigation releases its controller before session_tree,
		// so only compaction and cancelled navigation still need the timer.
		if (transition !== "navigate") {
			assert.equal(session.isIdle, true);
			assert.equal(starts, 0);
			assert.equal(notices().length, 0);
		}
		return cancel;
	}
	async function check(delivered: boolean) {
		await nextTurn();
		if (!disposed) await session.waitForIdle();
		assert.deepEqual(errors, []);
		assert.equal(starts, Number(delivered));
		assert.equal(notices().length, Number(delivered));
		assert.deepEqual(requests.map(text => text.split(card.questionId).length - 1), delivered ? [1] : []);
	}
	return { defer, dispose, bind, bridge, check };
}

for (const transition of ["compact", "cancel navigation"] as const) {
	test(`Ask: direct disposal before the ${transition} probe leaves a same-ID peer live`, async t => {
		const bus = createEventBus();
		const id = randomUUID();
		const stale = await host(t, bus, id);
		const live = await host(t, bus, id);
		t.mock.timers.enable({ apis: ["setTimeout"] });
		await stale.defer(transition);
		await live.defer(transition);
		stale.dispose();
		// Run the actual callbacks synchronously: an uncaught stale getter fails this test.
		t.mock.timers.tick(200);
		await stale.check(false);
		await live.check(true);
	});
}

test("Ask: successful navigation delivers once at session_tree without a second wake", async t => {
	const h = await host(t);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	await h.defer("navigate");
	await h.check(true);
	t.mock.timers.tick(200);
	await h.check(true);
});

test("Ask: rebinding the same UI runner preserves its deferred question exactly once", async t => {
	const h = await host(t);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const original = h.bridge();
	await h.defer("compact");
	await h.bind();
	assert.equal(h.bridge(), original);
	t.mock.timers.tick(200);
	await h.check(true);
	t.mock.timers.tick(500);
	await h.check(true);
});

test("Ask: withdrawing a held question before the probe does not wake the session", async t => {
	const h = await host(t);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const cancel = await h.defer("compact");
	cancel();
	t.mock.timers.tick(200);
	await h.check(false);
});
