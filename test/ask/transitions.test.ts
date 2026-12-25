import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream, getModel } from "@earendil-works/pi-ai/compat";
import {
	createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { installAsk } from "../../mpep/ask/runtime.ts";
import { createAskCard, getAskBridge } from "../../mpep/shared/ask.ts";
import { assistant } from "../shared/compaction-fixture.ts";

// Use Pi's actual controller and custom-turn path. Only the stream, summary,
// and child are synthetic. Neither transition is an ordinary streaming run.
for (const phase of ["manual", "navigation", "cancelled navigation"] as const) {
	test(`Ask: no nested run during ${phase}, then exactly one live notice`, { timeout: 10_000 }, async t => {
		const cwd = mkdtempSync(join(tmpdir(), "ask-transition-"));
		const previous = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = cwd;
		let disposeAsk: (() => void) | undefined;
		let cleanup: (() => Promise<void>) | undefined;
		t.after(async () => {
			try {
				disposeAsk?.();
				await cleanup?.();
			} finally {
				if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
				else process.env.PI_CODING_AGENT_DIR = previous;
				rmSync(cwd, { recursive: true, force: true });
			}
		});

		const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: 1 } });
		const manager = SessionManager.inMemory(cwd);
		manager.appendMessage({ role: "user", content: "initial request", timestamp: 1 });
		const target = manager.appendMessage(assistant());
		manager.appendMessage({ role: "user", content: "a second request", timestamp: 2 });
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let api!: ExtensionAPI;
		const loader = new DefaultResourceLoader({
			cwd, agentDir: cwd, settingsManager, noExtensions: true, noContextFiles: true,
			noSkills: true, noPromptTemplates: true, noThemes: true,
			extensionFactories: [pi => {
				api = pi;
				disposeAsk = installAsk(pi, () => assert.fail("unexpected UI"), {});
				pi.on("session_before_compact", async ({ preparation }) => {
					entered.resolve();
					await release.promise;
					const { firstKeptEntryId, tokensBefore } = preparation;
					return { compaction: { firstKeptEntryId, tokensBefore, summary: "offline" } };
				});
				pi.on("session_before_tree", async () => {
					entered.resolve();
					await release.promise;
					return { cancel: phase === "cancelled navigation" };
				});
			}],
		});
		await loader.reload();
		assert.deepEqual(loader.getExtensions().errors, []);
		const modelRuntime = await ModelRuntime.create({
			authPath: join(cwd, "auth.json"), modelsPath: null,
			modelsStorePath: join(cwd, "store.json"), refreshOnCreate: false,
		});
		cleanup = () => modelRuntime.dispose();
		await modelRuntime.setRuntimeApiKey("openai", "offline-only");
		const { session } = await createAgentSession({
			cwd, agentDir: cwd, settingsManager, sessionManager: manager, resourceLoader: loader,
			modelRuntime, model: getModel("openai", "gpt-4o"), noTools: "builtin",
		});
		cleanup = async () => { session.dispose(); await modelRuntime.dispose(); };
		const errors: string[] = [];
		await session.bindExtensions({ mode: "rpc", onError: error => errors.push(error.error) });
		const bridge = getAskBridge(api);
		assert.ok(bridge);
		const settled = Promise.withResolvers<void>();
		const starts: boolean[] = [];
		session.subscribe(event => {
			if (event.type === "agent_start") starts.push(session.isCompacting);
			if (event.type === "agent_settled") settled.resolve();
		});
		const requests: string[] = [];
		session.agent.streamFunction = (model, context) => {
			requests.push(JSON.stringify(context.messages));
			const stream = createAssistantMessageEventStream();
			stream.push({ type: "done", reason: "stop", message: {
				...assistant(), api: model.api, provider: model.provider, model: model.id,
				content: [{ type: "text", text: "done" }], timestamp: Date.now(),
			} });
			stream.end();
			return stream;
		};

		const transition = phase === "manual" ? session.compact() : session.navigateTree(target);
		void transition.catch(entered.reject);
		const card = createAskCard("Choose a branch?");
		try {
			await entered.promise;
			assert.equal(session.isIdle, false);
			assert.equal(session.isStreaming, false);
			assert.ok(bridge.register({ card, source: "fixture", taskId: "one", deliver: async () => "queued" }));
			assert.equal(session.isStreaming, false, "sendCustomMessage must not enter _startRun here");
		} finally {
			release.resolve();
		}
		await transition;
		// The outbox probe is unref'ed; keep this isolated test alive while waiting for the real settlement.
		const timeout = setTimeout(() => settled.reject(new Error("missing Ask delivery")), 3000);
		try { await settled.promise; } finally { clearTimeout(timeout); }
		assert.deepEqual(errors, []);
		assert.deepEqual(starts, [false]);
		assert.equal(requests.length, 1);
		assert.ok(requests[0].includes(card.questionId));
		assert.equal(manager.getBranch().filter(e => e.type === "custom_message" && e.customType === "mpep-ask-child").length, 1);
	});
}
