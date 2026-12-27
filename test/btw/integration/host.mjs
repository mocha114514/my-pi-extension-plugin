import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import * as ai from "@earendil-works/pi-ai";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { assertReviewedPiVersion } from "./reviewed-pi.ts";
import { endpoint, manifest, MemoryTerminal, offlineWire, promptMarker } from "./wire.mjs";

// Use the same public SDK entry as Pi's Node bundle. In particular, let
// Pi itself supply every virtual module to extensions, including pi-ai.
const entry = import.meta.resolve("@earendil-works/pi-coding-agent");
const bundled = process.argv[2].startsWith("bundle-");
const local = process.argv[2].startsWith("bundle-local-");
const pi = await import(bundled ? new URL("./bundle/index.js", entry) : entry);
const root = fileURLToPath(new URL("../../../", import.meta.url));
const cwd = process.cwd();
const agentDir = join(cwd, "agent");
const id = "gpt-5.4";
const { createChatViewport } = await import(new URL(
	"./modes/interactive/chat-viewport.js", entry,
));

async function resources(settingsManager) {
	const { packages, files } = manifest(root);
	const expected = files.map(file => realpathSync(join(packages[0], file)));
	// Use Pi's normal loader, including on reload. Only the synthetic profile
	// and the manifest's own extensions are available inside the sandbox.
	const loader = new pi.DefaultResourceLoader({
		cwd, agentDir, settingsManager, additionalExtensionPaths: packages,
		noSkills: true, noContextFiles: true, noPromptTemplates: true, noThemes: true,
		appendSystemPrompt: [promptMarker],
		extensionFactories: local ? [
			{ name: "codemode", builtin: true, factory: pi.createCodemodeExtension() },
			{ name: "tool-search", builtin: true, factory: pi.createToolSearchExtension() },
		] : [],
	});
	await loader.reload();
	const { extensions, errors } = loader.getExtensions();
	assert.deepEqual(errors, []);
	const plugins = extensions.filter(ext => !ext.path.startsWith("builtin:"));
	assert.deepEqual(plugins.map(ext => realpathSync(ext.resolvedPath)), expected);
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

// Both roots are inside this child's fake profile. A side session must not
// add its own journal, even when Pi is persisting the main conversation.
function journals() {
	return [join(cwd, "sessions"), join(agentDir, "sessions")].flatMap(dir => {
		if (!existsSync(dir)) return [];
		return readdirSync(dir, { recursive: true }).filter(file => file.endsWith(".jsonl"));
	}).sort();
}

export async function host(ws, headless = false, customTools = []) {
	assert.ok(process.execArgv.includes("--permission"));
	assert.equal(process.env.HOME, cwd);
	assertReviewedPiVersion(root, pi.VERSION);
	assert.equal(pi.getAgentDir(), agentDir);
	// Stop the real footer from walking past the synthetic worktree.
	mkdirSync(join(cwd, ".git"));
	mkdirSync(agentDir, { recursive: true });
	const wire = offlineWire();
	const modelsPath = join(agentDir, "models.json");
	const provider = local ? "local-openai" : "openai";
	const configure = options => writeFileSync(modelsPath, JSON.stringify({
		providers: { [provider]: { baseUrl: endpoint, ...options } },
	}));
	configure(local ? {
		api: "openai-responses", apiKey: "sk-synthetic",
		models: [{
			id, reasoning: true, input: ["text", "image"], contextWindow: 200000, maxTokens: 16384,
			"openai-hosted-tools": process.argv[2] === "bundle-local-grep-hosted" ? { web_search: true } : undefined,
		}],
	} : {});
	const modelRuntime = await pi.ModelRuntime.create({
		credentials: new ai.InMemoryCredentialStore(), modelsStore: new ai.InMemoryModelsStore(),
		modelsPath, refreshOnCreate: false, allowModelNetwork: false,
	});
	await modelRuntime.setRuntimeApiKey(provider, "sk-synthetic");
	const model = modelRuntime.getModel(provider, id);
	assert.equal(model?.baseUrl, endpoint);
	if (!local) configure({ models: [{ id, ws, "openai-hosted-tools": { web_search: true, image_generation: true } }] });
	const settingsManager = pi.SettingsManager.inMemory({
		...(local ? { codemode: { mode: "on" }, defaultTools: ["+codemode", "+tool_search"] } : {}),
		compaction: { enabled: false }, cacheWarming: "off",
		retry: { enabled: false, provider: { maxRetries: 0 } },
	});
	const loader = await resources(settingsManager);
	const services = { cwd, agentDir, settingsManager, resourceLoader: loader, modelRuntime, diagnostics: [] };
	const manager = local ? pi.SessionManager.create(cwd, join(cwd, "sessions")) : pi.SessionManager.inMemory(cwd);
	const { session } = await pi.createAgentSession({
		...services, sessionManager: manager, model, customTools, thinkingLevel: local ? "high" : "off",
	});
	const executions = [];
	session.subscribe(event => {
		if (event.type === "tool_execution_start") executions.push(event.toolName);
	});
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
	const entryPath = realpathSync(join(root, "mpep/btw/index.ts"));
	const btw = () => loader.getExtensions().extensions.find(ext => ext.resolvedPath === entryPath);
	// Ordinary lifecycle handlers are fine. Sampling must not need a hook
	// on the main prompt or the outgoing provider request.
	for (const event of ["context", "context_with_system", "before_provider_request"]) {
		assert.equal(btw().handlers.get(event)?.length ?? 0, 0, event);
	}
	return {
		...ui, wire, manager, session, notices, settings: settingsManager, bind, btw,
		executions,
		mainState() {
			return JSON.stringify({
				branch: manager.getBranch(), leaf: manager.getLeafId(), messages: session.messages,
				steering: session.getSteeringMessages(), followUp: session.getFollowUpMessages(),
				tools: session.getActiveToolNames(), streaming: session.isStreaming, executions, journals: journals(),
			});
		},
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
			if (!customTools.length) assert.deepEqual(executions, []);
		},
	};
}
