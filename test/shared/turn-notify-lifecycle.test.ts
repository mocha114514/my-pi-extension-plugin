import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { resolve } from "import-meta-resolve";
import { InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import {
	createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
	type AgentSession, type EventBus, type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { COMPACTION_HANDOFF, compactionIdentity, type CompactionHandoff } from "../../mpep/shared/compaction-request.ts";
import { t as translate } from "../../mpep/shared/i18n/index.ts";
import { registerTurnNotifications } from "../../mpep/turn-notify/index.ts";
import { assistant } from "./compaction-fixture.ts";

// Exercise Pi's real factory wrappers, rebinds and disposal without discovery,
// provider calls, desktop helpers or sound. The shared bus exposes listener leaks.
async function fixture(t: TestContext) {
	const previous = process.env;
	const cwd = join(process.cwd(), "vb-test", "turn-notify", randomUUID());
	process.env = { PI_OFFLINE: "1", PI_CODING_AGENT_DIR: cwd, HOME: cwd, USERPROFILE: cwd };
	t.after(() => { process.env = previous; });
	const entry = resolve("@earendil-works/pi-coding-agent", import.meta.url);
	const { loadExtensionFromFactory } = await import(new URL("./core/extensions/loader.js", entry).href);
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(),
		modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
	});
	const sessions = new Set<AgentSession>();
	const errors: string[] = [];
	const events = new EventEmitter();
	const bus: EventBus = {
		emit: (name, value) => events.emit(name, value),
		on(name, listener) {
			events.on(name, listener);
			return () => events.off(name, listener);
		},
	};
	const listeners = () => events.listenerCount(COMPACTION_HANDOFF);
	t.after(async () => {
		for (const session of sessions) session.dispose();
		await modelRuntime.dispose();
		assert.deepEqual(errors, []);
		assert.equal(listeners(), 0);
	});

	let clock = 0;
	const id = randomUUID();
	const create = async (copies = 1, manager = SessionManager.inMemory(cwd, { id })) => {
		const bodies: string[] = [];
		const settingsManager = SettingsManager.inMemory({});
		const loader = new DefaultResourceLoader({ cwd, agentDir: cwd, settingsManager });
		const loaded = loader.getExtensions();
		const install = (pi: ExtensionAPI) => registerTurnNotifications(pi, (_title, body) => bodies.push(body), () => clock);
		for (let i = 0; i < copies; i++) {
			loaded.extensions.push(await loadExtensionFromFactory(install, cwd, bus, loaded.runtime));
		}
		const { session } = await createAgentSession({
			cwd, agentDir: cwd, settingsManager, sessionManager: manager, resourceLoader: loader,
			modelRuntime, model: modelRuntime.getModels("openai")[0], noTools: "all",
		});
		sessions.add(session);
		const runner = session.extensionRunner;
		const bind = (mode: "print" | "rpc" = "print") => session.bindExtensions({
			mode, onError: error => errors.push(error.error),
		});
		const dispose = () => {
			sessions.delete(session);
			session.dispose();
		};
		return {
			manager, runner, bodies, bind, dispose,
			start: () => runner.emit({ type: "agent_start" }),
			end: (reason?: Parameters<typeof assistant>[0]) => runner.emitMessageEnd({
				type: "message_end", message: assistant(reason),
			}),
			settle: () => runner.emit({ type: "agent_settled", aborted: false }),
		};
	};
	return {
		create, listeners, cwd,
		advance: (seconds: number) => { clock += seconds * 1000; },
		handoff: (signal: CompactionHandoff) => bus.emit(COMPACTION_HANDOFF, signal),
	};
}

const completed = (elapsed: string) => translate("turnNotify.bodyWithSeconds", { elapsed });

test("notify SDK: a rebind during retry keeps the original clock and the final outcome", async t => {
	const { create, advance } = await fixture(t);
	const a = await create();
	await a.bind();
	await a.start();
	advance(4);
	await a.end("error");
	await a.runner.emit({ type: "agent_end", messages: [] });
	await a.bind("rpc");
	await a.start();
	advance(2);
	await a.end();
	await a.bind();
	assert.deepEqual(a.bodies, []);
	await a.settle();
	assert.deepEqual(a.bodies, [completed("6s")]);
});

test("notify SDK: hold, resume and matching extension input survive same-runner rebinds", async t => {
	const { create, advance, handoff, cwd } = await fixture(t);
	const a = await create();
	const request = { sessionManager: a.manager, sessionId: a.manager.getSessionId() };
	await a.bind();
	await a.start();
	advance(5);
	handoff({ kind: "hold", request });
	await a.bind();
	await a.end("toolUse");
	await a.settle();
	assert.deepEqual(a.bodies, []);
	const prompt = "synthetic continuation";
	handoff({ kind: "resume", request, text: prompt });
	await a.runner.emitInput(prompt, undefined, "extension");
	await a.bind();
	await a.runner.emitBeforeAgentStart({ messageType: "user", prompt }, { cwd });
	await a.start();
	advance(3);
	await a.end();
	await a.settle();
	assert.deepEqual(a.bodies, [completed("8s")]);
});

test("C12: a hold on a shared manager only silences the requesting runner", async t => {
	const { create, advance, handoff } = await fixture(t);
	const a = await create();
	const b = await create(1, a.manager);
	await a.bind();
	await b.bind();
	await a.start();
	await b.start();
	advance(1);
	const request = compactionIdentity(a.runner.createContext());
	handoff({ kind: "hold", request });
	await a.end();
	await b.end();
	await a.settle();
	await b.settle();
	assert.deepEqual(a.bodies, []);
	assert.deepEqual(b.bodies, [completed("1s")]);
});

test("notify SDK: two factories on one runner settle once and retire the single listener", async t => {
	const { create, advance, listeners } = await fixture(t);
	const a = await create(2);
	await a.bind();
	await a.bind();
	await a.start();
	advance(1);
	await a.end();
	await a.settle();
	assert.deepEqual(a.bodies, [completed("1s")]);
	assert.equal(listeners(), 1);
	await a.runner.emit({ type: "session_shutdown", reason: "quit" });
	assert.equal(listeners(), 0);
	await a.end();
	await a.settle();
	assert.equal(a.bodies.length, 1);
});

test("notify SDK: namesakes, replacement runners and archive switches do not share or retire each other's work", async t => {
	const { create, advance, handoff, listeners } = await fixture(t);
	const a = await create(), b = await create();
	await a.bind();
	await b.bind();
	await a.start();
	await b.start();
	advance(2);
	const request = { sessionManager: a.manager, sessionId: a.manager.getSessionId() };
	handoff({ kind: "hold", request });
	await a.end();
	await a.settle();
	assert.deepEqual(a.bodies, []);
	await b.end();
	await b.settle();
	assert.deepEqual(b.bodies, [completed("2s")]);

	const replacement = await create(1, a.manager);
	await replacement.bind();
	await replacement.start();
	await a.runner.emit({ type: "session_shutdown", reason: "reload" });
	a.dispose();
	assert.equal(listeners(), 2);
	await b.start();
	await b.end();
	b.dispose();
	assert.equal(listeners(), 1);
	await b.settle();
	assert.equal(b.bodies.length, 1);
	advance(3);
	await replacement.end();
	await replacement.settle();
	assert.deepEqual(replacement.bodies, [completed("3s")]);

	await replacement.start();
	advance(7);
	await replacement.end();
	replacement.manager.newSession();
	await replacement.bind();
	await replacement.settle();
	handoff({ kind: "hold", request });
	await replacement.start();
	advance(1);
	await replacement.end();
	await replacement.settle();
	assert.deepEqual(replacement.bodies, [completed("3s"), completed("1s")]);
});
