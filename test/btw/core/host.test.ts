import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream, getModel } from "@earendil-works/pi-ai/compat";
import {
	createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { BtwCapture, BtwRequest, BtwResult } from "../../../mpep/btw/core/contracts.ts";
import { BtwSession } from "../../../mpep/btw/core/session.ts";
import { assistant } from "../../shared/compaction-fixture.ts";

/** Test-only host wiring. The adapter records opaque markers, not a copy or
 * reconstruction of Pi's input. No background text is needed by the core. */
async function host(t: TestContext) {
	const cwd = mkdtempSync(join(tmpdir(), "btw-memory-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = cwd;
	const errors: string[] = [];
	let close: (() => void) | undefined;
	let runtime: ModelRuntime | undefined;
	t.after(async () => {
		try {
			close?.();
			await runtime?.dispose();
		} finally {
			if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previous;
			rmSync(cwd, { recursive: true, force: true });
		}
		assert.deepEqual(errors, []);
	});
	t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected network"); });
	const manager = SessionManager.inMemory(cwd, { id: "synthetic" });
	const seed = manager.appendMessage({ role: "user", content: "synthetic history", timestamp: 1 });
	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: 1 } });
	let chat!: BtwSession;
	let veto = false;
	const loader = new DefaultResourceLoader({
		cwd, agentDir: cwd, settingsManager,
		noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, noThemes: true,
		extensionFactories: [pi => {
			const owner = new BtwSession();
			chat = owner;
			let header = manager.getHeader();
			pi.on("session_start", () => {
				if (header !== manager.getHeader()) owner.reset();
				header = manager.getHeader();
			});
			pi.on("session_before_tree", () => ({ cancel: veto }));
			pi.on("session_tree", () => owner.reset());
			pi.on("session_shutdown", () => owner.dispose());
			pi.on("session_before_compact", ({ preparation }) => {
				const { firstKeptEntryId, tokensBefore } = preparation;
				return { compaction: { summary: "synthetic summary", firstKeptEntryId, tokensBefore } };
			});
		}],
	});
	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, []);
	runtime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(),
		modelsPath: null, refreshOnCreate: false, allowModelNetwork: false,
	});
	await runtime.setRuntimeApiKey("openai", "offline-only");
	const { session } = await createAgentSession({
		cwd, agentDir: cwd, settingsManager, sessionManager: manager, resourceLoader: loader,
		modelRuntime: runtime, model: getModel("openai", "gpt-4o"), noTools: "all",
	});
	close = () => { chat.dispose(); session.dispose(); };
	let mainRequests = 0;
	session.agent.streamFunction = model => {
		mainRequests++;
		const stream = createAssistantMessageEventStream();
		stream.push({ type: "done", reason: "stop", message: {
			...assistant(), api: model.api, provider: model.provider, model: model.id,
			content: [{ type: "text", text: "synthetic reply" }], timestamp: Date.now(),
		} });
		stream.end();
		return stream;
	};
	const bind = () => session.bindExtensions({ mode: "rpc", onError: error => errors.push(error.error) });
	await bind();

	const released: number[] = [];
	const samples: { leaf: string | null; model: string | undefined }[] = [];
	const calls: { index: number; request: BtwRequest; reply: PromiseWithResolvers<BtwResult> }[] = [];
	const capture: BtwCapture = () => {
		const index = samples.length;
		samples.push(Object.freeze({ leaf: manager.getLeafId(), model: session.model?.id }));
		return {
			respond(request) {
				const reply = Promise.withResolvers<BtwResult>();
				calls.push({ index, request, reply });
				return reply.promise;
			},
			release() { released.push(index); },
		};
	};
	return {
		manager, session, bind, capture, samples, calls, released,
		chat: () => chat,
		navigate(cancel: boolean) {
			veto = cancel;
			return session.navigateTree(seed);
		},
		main() {
			return {
				entries: structuredClone(manager.getEntries()), leaf: manager.getLeafId(), mainRequests,
				pending: session.pendingMessageCount, queued: session.agent.hasQueuedMessages(),
			};
		},
	};
}

test("BTW1: Pi continues, changes model, compacts and rebinds without replacing the side snapshot", async t => {
	const h = await host(t);
	const chat = h.chat();
	const initial = h.main();
	await chat.toggle(h.capture);
	chat.setDraft("/new");
	chat.send();
	chat.setDraft("follow-up");
	h.calls[0].request.onDelta("visible");
	chat.collapse();
	const before = chat.state;
	assert.deepEqual(h.main(), initial);
	await h.session.prompt("synthetic main input");
	await h.session.setModel(getModel("openai", "gpt-4o-mini"));
	await h.session.compact();
	await h.bind();
	assert.equal(chat.state, before);
	assert.deepEqual(h.samples, [{ leaf: initial.leaf, model: "gpt-4o" }]);
	assert.equal(h.calls[0].request.signal.aborted, false);
	assert.deepEqual(h.released, []);
	const after = h.main();
	assert.equal(after.mainRequests, 1);
	assert.notEqual(after.leaf, initial.leaf);
	h.calls[0].reply.resolve({ kind: "done", text: "answer" });
	await tick();
	await chat.toggle(h.capture);
	assert.equal(await chat.refresh(() => undefined, () => true), "unavailable");
	assert.equal(chat.state.draft, "follow-up");
	chat.send();
	assert.equal(h.calls[1].index, 0);
	assert.deepEqual(h.calls[1].request.history, [{ question: "/new", answer: "answer" }]);
	assert.equal(await chat.refresh(h.capture, () => true), "updated");
	assert.deepEqual(h.samples[1], { leaf: after.leaf, model: "gpt-4o-mini" });
	assert.deepEqual(h.released, [0]);
	assert.ok(h.calls[1].request.signal.aborted);
	chat.setDraft("new generation");
	chat.send();
	assert.equal(h.calls[2].index, 1);
	chat.escape();
	assert.deepEqual(h.main(), after);
});

test("BTW1: only committed Pi navigation resets a live conversation; same-ID replacement also clears it", async t => {
	const h = await host(t);
	const chat = h.chat();
	await chat.toggle(h.capture);
	chat.setDraft("active");
	chat.send();
	chat.setDraft("draft");
	const original = chat.state;
	assert.equal((await h.navigate(true)).cancelled, true);
	assert.equal(chat.state, original);
	assert.equal((await h.navigate(false)).cancelled, false);
	assert.ok(h.calls[0].request.signal.aborted);
	assert.equal(chat.state.open, false);
	assert.equal(chat.state.draft, "");
	assert.deepEqual(h.released, [0]);
	await chat.toggle(h.capture);
	chat.setDraft("new branch");
	const branch = chat.state;
	h.calls[0].request.onDelta("late text");
	h.calls[0].reply.reject(new Error("obsolete"));
	await tick();
	assert.equal(chat.state, branch);
	h.manager.newSession({ id: h.manager.getSessionId() });
	await h.bind();
	assert.equal(chat.state.background, "empty");
	assert.equal(chat.state.draft, "");
	assert.deepEqual(h.released, [0, 1]);
});

test("BTW1: Pi reload retires old callbacks permanently and exit drops the replacement lease", async t => {
	const h = await host(t);
	const old = h.chat();
	await old.toggle(h.capture);
	old.setDraft("active");
	old.send();
	await h.session.reload();
	assert.notEqual(h.chat(), old);
	assert.deepEqual(h.released, [0]);
	assert.ok(h.calls[0].request.signal.aborted);
	await old.toggle(h.capture);
	assert.equal(h.samples.length, 1);
	await h.chat().toggle(h.capture);
	h.chat().setDraft("unsubmitted");
	h.calls[0].reply.resolve({ kind: "done", text: "late" });
	await tick();
	assert.equal(old.state.background, "empty");
	assert.equal(h.chat().state.draft, "unsubmitted");
	await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	assert.deepEqual(h.released, [0, 1]);
	assert.equal(h.chat().state.draft, "");
	assert.equal(h.main().mainRequests, 0);
});
