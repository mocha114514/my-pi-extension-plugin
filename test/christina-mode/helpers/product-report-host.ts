import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { ChristinaRpcClient } from "../../../mpep/christina-mode/rpc-client.ts";
import type { ChristinaWorkerNoticeEvent } from "../../../mpep/christina-mode/protocol.ts";
import { managedHost, original, root, type SDK } from "./managed-report-host.ts";
import { assertReportSdk, dist, load } from "./report-sdk.ts";

export async function until(check: () => boolean, label: string) {
	const deadline = Date.now() + 5000;
	while (!check()) {
		if (Date.now() >= deadline) assert.fail("Timed out: " + label);
		await sleep(20);
	}
}

/** Real TUI extension binding. The only mode selection is the user's saved
 * enabled state. No synthesized owner, report opt-in, or direct settlement. */
async function foreground(sdk: SDK, cwd: string, persistent: boolean, archive?: string) {
	const ai = await import("@earendil-works/pi-ai");
	const { default: christina } = await import("../../../mpep/christina-mode/index.ts");
	const { getSharedLifecycle } = await import("../../../mpep/christina-mode/foreground/lifecycle.ts");
	const manager = archive ? sdk.SessionManager.open(archive, cwd) : persistent
		? sdk.SessionManager.create(cwd, cwd) : sdk.SessionManager.inMemory(cwd);
	if (!archive) {
		manager.appendCustomEntry("mpep-christina-mode-state", { enabled: true });
	}
	const settingsManager = sdk.SettingsManager.inMemory({
		cacheWarming: "off", compaction: { enabled: false }, retry: { enabled: false },
	});
	const resourceLoader = new sdk.DefaultResourceLoader({
		cwd, agentDir: root, settingsManager, noExtensions: true, noSkills: true,
		noPromptTemplates: true, noThemes: true, noContextFiles: true,
		systemPrompt: "Offline supervisor", extensionFactories: [christina],
	});
	// Restrict discovery to this one factory, including during Pi's reload.
	resourceLoader.reload = async () => {
		const extensions = await resourceLoader["loadFinalExtensionSet"]([], undefined);
		assert.deepEqual(extensions.errors, []);
		resourceLoader["extensionsResult"] = extensions;
	};
	await resourceLoader.reload();
	const modelRuntime = await sdk.ModelRuntime.create({
		credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
		modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
	});
	const faux = ai.fauxProvider();
	modelRuntime.registerNativeProvider(faux.provider);
	const { session } = await sdk.createAgentSession({
		cwd, agentDir: root, resourceLoader, sessionManager: manager, settingsManager, modelRuntime,
		model: faux.getModel(), noTools: "builtin",
	});
	const requests: string[] = [];
	session.agent.streamFunction = async (model, context) => {
		requests.push(JSON.stringify(context));
		const message = ai.fauxAssistantMessage("supervisor");
		Object.assign(message, { api: model.api, model: model.id, provider: model.provider });
		const stream = ai.createAssistantMessageEventStream();
		stream.push({ type: "done", reason: "stop", message });
		stream.end();
		return stream;
	};
	const errors: string[] = [];
	await session.bindExtensions({
		mode: "tui",
		uiContext: { setWidget() {}, notify(message: string, level: string) {
			if (level === "error") errors.push(message);
		} } as unknown as ExtensionUIContext,
		onError: error => errors.push(error.error),
	});
	const shared = getSharedLifecycle();
	const fleet = shared.fleet;
	assert.ok(fleet, errors.join("\n"));
	assert.equal(shared.owner?.sessionManager, manager);
	const inbox = fleet["reportScope"]?.inbox;
	assert.ok(inbox && fleet.reportDelivery, "normal TUI activation must own both recovery and delivery");
	const entries = () => manager.getEntries().flatMap(entry => entry.type === "custom_message" &&
		entry.customType === "mpep-christina-notice" ? [entry] : []);
	const notices = () => entries().flatMap(entry => JSON.parse(String(entry.content)).events as ChristinaWorkerNoticeEvent[]);
	const reports = () => notices().filter(notice => notice.eventType === "worker_finished");
	const unread = () => fleet.listUnread("w1").filter(event => event.id.startsWith("handoff-"));
	let closed = false;
	async function close() {
		if (closed) return;
		closed = true;
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
		await Promise.all(shared.retiringFleets.values());
		await modelRuntime.dispose();
		assert.ok(!shared.fleet, "quit retires the original roster");
		assert.equal(Object.hasOwn(manager, "_appendEntry"), false);
	}
	return { manager, fleet, shared, inbox, session, entries, reports, notices, unread, errors, requests, close };
}

export function closePipe(client: ChristinaRpcClient, dead: boolean) {
	if (dead) {
		if (client["proc"]) Object.assign(client["proc"], { exitCode: 1 });
		Object.assign(client, { containment: { confirmed: () => true } });
	}
	client["handleClose"](dead ? 1 : null);
}

export async function fixture(t: TestContext, bundle: boolean, persistent: boolean) {
	const sdk: SDK = await load(bundle ? "bundle/index.js" : "index.js");
	assertReportSdk(sdk);
	const cwd = fs.mkdtempSync(join(root, "product-"));
	const project = process.cwd();
	process.chdir(root);
	process.argv = [process.execPath, join(dist, bundle ? "bundle/cli.js" : "cli.js"), ...(persistent ? [] : ["--no-session"])];
	Object.defineProperty(process, "stdin", { configurable: true, value: new PassThrough() });
	const { ChristinaRpcClient } = await import("../../../mpep/christina-mode/rpc-client.ts");
	let peer!: Awaited<ReturnType<typeof managedHost>>;
	const start = t.mock.method(ChristinaRpcClient.prototype, "start", async function (
		this: ChristinaRpcClient, publish?: (pid: number) => void,
	) {
		const { argv, env, stdin } = process;
		try {
			publish?.(process.pid);
			peer = await managedHost(t, this, bundle);
		} finally {
			process.argv = argv;
			process.env = env;
			Object.defineProperty(process, "stdin", { configurable: true, value: stdin });
		}
	});
	t.mock.method(ChristinaRpcClient.prototype, "killSync", function (this: ChristinaRpcClient) { closePipe(this, true); });
	t.mock.method(ChristinaRpcClient.prototype, "gracefulStop", async function (this: ChristinaRpcClient) { closePipe(this, true); });
	const fronts: Awaited<ReturnType<typeof foreground>>[] = [];
	t.after(async () => {
		try { for (const front of fronts) await front.close(); }
		finally {
			process.chdir(project);
			process.argv = original.argv;
			Object.defineProperty(process, "stdin", original.stdin);
		}
	});
	async function open(file?: string) {
		const front = await foreground(sdk, cwd, persistent, file);
		fronts.push(front);
		return front;
	}
	const front = await open();
	assert.equal(start.mock.callCount(), 0);
	await front.fleet.roster.manage("create", undefined, undefined, undefined, "Synthetic");
	const worker = front.fleet.roster.getWorker("w1");
	assert.equal(peer.client.reportTask, null);
	async function send(text: string) {
		const done = Promise.withResolvers<void>();
		const off = peer.session.subscribe(event => { if (event.type === "agent_settled") done.resolve(); });
		try {
			await worker.sendInstruction(text, "prompt");
			await done.promise;
			await peer.session.waitForIdle();
		} finally { off(); }
	}
	return { ...front, open, start, peer, worker, send };
}

export type Fixture = Awaited<ReturnType<typeof fixture>>;

export function holdModel(session: Fixture["session"]) {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const previous = session.agent.streamFunction!;
	session.agent.streamFunction = async (...args) => {
		entered.resolve();
		await release.promise;
		return previous(...args);
	};
	return {
		entered: entered.promise,
		finish() {
			session.agent.streamFunction = previous;
			release.resolve();
		},
	};
}
