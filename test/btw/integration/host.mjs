import assert from "node:assert/strict";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import * as ai from "@earendil-works/pi-ai";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { endpoint, manifest, MemoryTerminal, offlineWire } from "./wire.mjs";

// Use the same public SDK entry as Pi's Node bundle. In particular, let
// Pi itself supply every virtual module to extensions, including pi-ai.
const entry = import.meta.resolve("@earendil-works/pi-coding-agent");
const bundled = process.argv[2].startsWith("bundle-");
const pi = await import(bundled ? new URL("./bundle/index.js", entry) : entry);
const root = fileURLToPath(new URL("../../../", import.meta.url));
const cwd = process.cwd();
const agentDir = join(cwd, "agent");
const id = "gpt-5.4";
const { createChatViewport } = await import(new URL(
	"./modes/interactive/chat-viewport.js", entry,
));

async function resources(settingsManager) {
	const loader = new pi.DefaultResourceLoader({ cwd, agentDir, settingsManager });
	const { packages, files } = manifest(root);
	const expected = files.map(file => realpathSync(join(packages[0], file)));
	// Restrict resource discovery to the real package. No project files, global
	// settings or injected factories, including on AgentSession.reload().
	loader.reload = async () => {
		const loaded = await pi.discoverAndLoadExtensions(packages, cwd, agentDir);
		assert.deepEqual(loaded.errors, []);
		assert.deepEqual(loaded.extensions.map(ext => realpathSync(ext.resolvedPath)), expected);
		Object.assign(loader.getExtensions(), loaded);
	};
	await loader.reload();
	return loader;
}

/** Mount the same fullscreen tree as InteractiveMode.init, without the CLI
 * signal handlers, changelog, update checks or a process terminal. */
function fullscreen(session, services) {
	pi.initTheme("dark");
	const terminal = new MemoryTerminal(112, 36);
	const owner = new pi.AgentSessionRuntime(session, services, () => { throw new Error("Unexpected session replacement"); });
	const mode = new pi.InteractiveMode(owner, { terminal, tuiMode: "fullscreen" });
	const copied = [];
	mode.renderer.copySelection = async text => { copied.push(text); return true; };
	mode.renderWidgets();
	const components = {
		document: mode.documentContainer, pendingMessages: mode.pendingMessagesContainer,
		status: mode.statusContainer, widgetsAbove: mode.widgetContainerAbove,
		editor: mode.editorContainer, widgetsBelow: mode.widgetContainerBelow, footer: mode.footerContainer,
	};
	const viewport = createChatViewport(components);
	mode.transcriptScrollView = viewport.transcript;
	mode.fullscreenLayoutRoot = viewport.root;
	mode.mountInteractiveTui(mode.renderer, Object.values(components));
	mode.ui.setFocus(mode.editor);
	mode.ui.start();
	mode.isInitialized = true;
	mode.subscribeToAgent();
	const lines = () => {
		mode.ui.renderNow();
		return mode.renderer.getScreenLines().map(stripTerminalSequences);
	};
	const screen = () => lines().join("\n");
	const click = (label, offset = 0) => {
		const rows = lines();
		const y = rows.findIndex(row => row.includes(label));
		assert.ok(y >= 0, `Missing ${label}:\n${rows.join("\n")}`);
		const x = visibleWidth(rows[y].slice(0, rows[y].indexOf(label)));
		terminal.click(x + offset, y);
	};
	async function shown(label) {
		for (let i = 0; i < 100; i++) {
			if (screen().includes(label)) return;
			await wait(10);
		}
		assert.fail(`Missing ${label}:\n${screen()}`);
	}
	return {
		mode, owner, copied, screen, click, shown,
		key: data => terminal.input(data),
		button: name => click(`── ${name}`, 3),
		input: text => { for (const char of text) terminal.input(char); },
		focus: () => mode.renderer.getFocusedComponent(),
	};
}

export async function host(ws, headless = false) {
	assert.ok(process.execArgv.includes("--permission"));
	assert.equal(process.env.HOME, cwd);
	assert.equal(pi.VERSION, "1.11.0");
	assert.equal(pi.getAgentDir(), agentDir);
	// Stop the real footer from walking past the synthetic worktree.
	mkdirSync(join(cwd, ".git"));
	mkdirSync(agentDir, { recursive: true });
	const wire = offlineWire();
	const modelsPath = join(agentDir, "models.json");
	const configure = options => writeFileSync(modelsPath, JSON.stringify({
		providers: { openai: { baseUrl: endpoint, ...options } },
	}));
	configure({});
	const modelRuntime = await pi.ModelRuntime.create({
		credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
		modelsPath, refreshOnCreate: false, allowModelNetwork: false,
	});
	await modelRuntime.setRuntimeApiKey("openai", "sk-synthetic");
	const model = modelRuntime.getModel("openai", id);
	assert.equal(model?.baseUrl, endpoint);
	configure({ models: [{ id, ws, "openai-hosted-tools": { web_search: true, image_generation: true } }] });
	const settingsManager = pi.SettingsManager.inMemory({
		compaction: { enabled: false }, cacheWarming: "off",
		retry: { enabled: false, provider: { maxRetries: 0 } },
	});
	const loader = await resources(settingsManager);
	const services = { cwd, agentDir, settingsManager, resourceLoader: loader, modelRuntime, diagnostics: [] };
	const manager = pi.SessionManager.inMemory(cwd);
	const { session } = await pi.createAgentSession({ ...services, sessionManager: manager, model, thinkingLevel: "off" });
	const ui = headless ? undefined : fullscreen(session, services);
	const errors = [];
	const notices = [];
	const onError = error => errors.push(error);
	const bind = async () => {
		if (!ui) {
			await session.bindExtensions({ mode: "print", onError });
			assert.equal(session.extensionRunner.createContext().hasUI, false);
			return;
		}
		const context = ui.mode.createExtensionUIContext();
		// No downloads or affirmative answers. Keep startup notices out of
		// the viewport without replacing any widget, input or render methods.
		context.confirm = async () => false;
		context.notify = (message, level) => notices.push({ message, level });
		await session.bindExtensions({
			mode: "tui", uiContext: context, onError,
		});
		assert.deepEqual(errors, []);
	};
	await bind();
	return {
		...ui, wire, manager, session, notices, settings: settingsManager, bind,
		btw: () => loader.getExtensions().extensions.find(ext => ext.resolvedPath === realpathSync(join(root, "mpep/btw/index.ts"))),
		overlays: () => globalThis[Symbol.for("mpep.request-dispatch.v3")]?.get(modelRuntime)?.overlays.size ?? 0,
		async close() {
			if (ui) {
				await ui.owner.dispose();
				ui.mode.unsubscribe();
				ui.mode.ui.stop();
				ui.mode.footerDataProvider.dispose();
			} else {
				await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
				session.dispose();
			}
			await modelRuntime.dispose();
			assert.deepEqual(errors, []);
			// Node's permission sandbox denies fsync even for scratch files.
			// Only that specific ledger diagnostic is expected; fail on any
			// extension handler error or unrelated UI error.
			for (const { message, level } of notices) {
				if (level === "error") assert.match(message, /^Usage .*failed: .*ERR_ACCESS_DENIED.*fsync/);
			}
			wire.verify();
		},
	};
}
