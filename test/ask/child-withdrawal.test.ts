import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
	createFauxCore, fauxAssistantMessage, InMemoryCredentialStore, InMemoryModelsStore,
} from "@earendil-works/pi-ai";
import {
	createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { CHILD_NOTICE } from "../../mpep/ask/delivery.ts";
import { installAsk } from "../../mpep/ask/runtime.ts";
import { createAskCard, getAskBridge, type ChildAsk } from "../../mpep/shared/ask.ts";

/** Pi owns the FIFO, message callbacks, persistence and reload. Only inline
 * extensions are loaded; the synthetic working directory is never created. */
async function host(t: TestContext) {
	const cwd = join(tmpdir(), `ask-withdrawal-${randomUUID()}`);
	const manager = SessionManager.inMemory(cwd);
	const settingsManager = SettingsManager.inMemory({
		steeringMode: "one-at-a-time", compaction: { enabled: false }, retry: { enabled: false },
	});
	let api!: ExtensionAPI;
	const options = {
		cwd, agentDir: cwd, settingsManager, noExtensions: true, noContextFiles: true,
		noSkills: true, noThemes: true, noPromptTemplates: true,
		extensionFactories: [(pi: ExtensionAPI) => {
			api = pi;
			installAsk(pi, () => assert.fail("unexpected UI"), {});
		}],
	};
	class MemoryLoader extends DefaultResourceLoader {
		private inlineExtensions!: ReturnType<DefaultResourceLoader["getExtensions"]>;

		override async reload() {
			const loader = new DefaultResourceLoader(options);
			this.inlineExtensions = loader.getExtensions();
			const inline = await loader["loadExtensionFactories"](this.inlineExtensions.runtime);
			assert.deepEqual(inline.errors, []);
			this.inlineExtensions.extensions.push(...inline.extensions);
		}

		override getExtensions() { return this.inlineExtensions; }
	}
	const resourceLoader = new MemoryLoader(options);
	await resourceLoader.reload();
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(), modelsPath: null,
		refreshOnCreate: false, allowModelNetwork: false,
	});
	const faux = createFauxCore({});
	t.mock.method(modelRuntime, "hasConfiguredAuth", (provider: string) => provider === faux.provider);
	t.mock.method(modelRuntime, "streamSimple", faux.streamSimple);
	const { session } = await createAgentSession({
		cwd, agentDir: cwd, sessionManager: manager, settingsManager, resourceLoader,
		modelRuntime, model: faux.getModel(), noTools: "builtin",
	});
	t.after(async () => {
		session.dispose();
		await modelRuntime.dispose();
	});
	const errors: string[] = [];
	await session.bindExtensions({ mode: "rpc", onError: error => errors.push(error.error) });
	const bridge = () => getAskBridge(api, session.extensionRunner.createContext())!;
	const reply = (questionId: string) => session.getToolDefinition("ask_reply")!.execute(
		"reply", { questionId, answer: "choice" }, undefined, undefined,
		session.extensionRunner.createToolContext("reply", undefined),
	);
	const requests: string[] = [];
	const started: unknown[] = [];
	session.subscribe(event => {
		if (event.type === "message_start" && event.message.role === "custom") started.push(event.message.details);
	});
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	for (let i = 0; i < 8; i++) {
		faux.appendResponses([async context => {
			requests.push(JSON.stringify(context.messages));
			if (i === 0) {
				entered.resolve();
				await release.promise;
			}
			return fauxAssistantMessage("noted");
		}]);
	}
	async function duringRun(enqueue: () => void | Promise<void>) {
		const run = session.prompt("seed");
		void run.catch(entered.reject);
		try {
			await entered.promise;
			await enqueue();
		} finally {
			release.resolve();
			await run;
		}
	}
	return { manager, session, bridge, reply, requests, started, errors, duringRun };
}

function question(answers: string[]): ChildAsk {
	return {
		card: createAskCard("Which route?"), source: "synthetic child", taskId: "task",
		async deliver(answer) { answers.push(answer); return "queued"; },
	};
}

for (const phase of ["before delivery", "after delivery", "not withdrawn"]) {
	test(`Ask: child question ${phase}, including a real reload`, async t => {
		const h = await host(t);
		const answers: string[] = [];
		const request = question(answers);
		const id = request.card.questionId;
		const bridge = h.bridge();
		let cancel!: () => void;
		await h.duringRun(() => {
			cancel = bridge.register(request)!;
			const [queued] = h.session.agent.peekQueuedMessages();
			assert.ok(queued?.role === "custom" && queued.customType === CHILD_NOTICE);
			assert.deepEqual(h.started, []);
			if (phase === "before delivery") cancel();
		});
		const delivered = phase !== "before delivery";
		assert.deepEqual(h.requests.map(text => text.includes(id)), [false, delivered]);
		const original = structuredClone(h.manager.getBranch());
		if (phase === "after delivery") cancel();
		if (phase === "not withdrawn") await h.reply(id);
		else await assert.rejects(h.reply(id), /No pending/);
		await h.session.prompt("same runner");
		await h.session.reload();
		assert.ok(bridge.signal.aborted);
		assert.notEqual(h.bridge(), bridge);
		await h.session.prompt("fresh runner");
		await assert.rejects(h.reply(id), /No pending/);
		assert.deepEqual(h.errors, []);
		assert.deepEqual(answers, phase === "not withdrawn" ? ["choice"] : []);
		assert.deepEqual(h.manager.getBranch().slice(0, original.length), original);
		assert.deepEqual({
			requests: h.requests.map(text => text.split(id).length - 1),
			stored: original.filter(e => e.type === "custom_message" && e.customType === CHILD_NOTICE).length,
		}, { requests: delivered ? [0, 1, 1, 1] : [0, 0, 0, 0], stored: Number(delivered) });
		if (!delivered) {
			const raw = JSON.stringify(h.manager.getEntries());
			assert.ok(!raw.includes(id) && !raw.includes(request.card.question));
		}
	});
}

test("Ask: a revoked FIFO ticket does not suppress prior history, a peer card or identical user text", async t => {
	const h = await host(t);
	const answers: string[] = [];
	const withdrawn = question(answers);
	const live = question(answers);
	const { card, source, taskId } = withdrawn;
	// Even the same routing tuple in an older entry is not the current FIFO ticket.
	await h.session.sendCustomMessage({
		customType: CHILD_NOTICE, display: false, content: "earlier delivery", details: { ...card, source, taskId },
	}, { triggerTurn: false });
	await h.duringRun(async () => {
		await h.session.steer(card.question);
		const cancel = h.bridge().register(withdrawn)!;
		assert.ok(h.bridge().register(live));
		cancel();
	});
	await assert.rejects(h.reply(card.questionId), /No pending/);
	await h.reply(live.card.questionId);
	await h.session.reload();
	await h.session.prompt("inspect");
	assert.deepEqual(h.errors, []);
	assert.deepEqual(answers, ["choice"]);
	const raw = h.manager.getBranch();
	const copies = (value: string) => h.requests.map(text => text.split(value).length - 1);
	assert.deepEqual({
		prior: copies("earlier delivery"),
		withdrawn: copies(card.questionId),
		live: copies(live.card.questionId),
		stored: raw.filter(e => e.type === "custom_message" && e.customType === CHILD_NOTICE).length,
	}, {
		prior: [1, 1, 1, 1, 1],
		withdrawn: [0, 0, 0, 0, 0],
		live: [0, 0, 0, 1, 1],
		stored: 2,
	});
	assert.equal(raw.filter(e => e.type === "message" && e.message.role === "user" &&
		JSON.stringify(e.message.content).includes(card.question)).length, 1);
});
