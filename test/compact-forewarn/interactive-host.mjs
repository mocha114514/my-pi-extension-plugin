import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setImmediate as yieldTurn } from "node:timers/promises";

const entry = fileURLToPath(new URL("../../mpep/compact-forewarn/index.ts", import.meta.url));
const sdk = "@earendil-works/pi-coding-agent";
const bundle = new URL("./bundle/index.js", import.meta.resolve(sdk));
const { devDependencies } = JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
export const human = "inspect X:/offline/example.png";

// Test workers are isolated by node:test. Install the synthetic environment *before*
// loading the CLI bundle: InteractiveMode.init also looks for managed tools and git.
function isolate(t) {
	const previous = process.env;
	const home = join(tmpdir(), `forewarn-${randomUUID()}`);
	process.env = {
		HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TEMP: home, TMPDIR: home,
		PI_CODING_AGENT_DIR: join(home, "agent"), PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1",
		JITI_FS_CACHE: "false", JITI_INTEROP_DEFAULT: "false",
	};
	const mock = t.mock;
	const exists = fs.existsSync;
	const cwd = join(home, "work");
	// Stop Pi's ancestor skill discovery at the synthetic project, not the drive root.
	const gitBoundary = join(cwd, ".git");
	mock.method(fs, "existsSync", path => {
		if (path === gitBoundary) return true;
		if (typeof path === "string" && (path.startsWith(home) || path.endsWith(".git"))) return false;
		return exists(path);
	});
	mock.method(childProcess, "spawnSync", () => ({ status: 1, stdout: "", stderr: "" }));
	mock.method(globalThis, "fetch", async () => { throw new Error("Offline fixture"); });
	syncBuiltinESMExports();
	return {
		cwd, agentDir: process.env.PI_CODING_AGENT_DIR,
		restore() {
			mock.restoreAll();
			syncBuiltinESMExports();
			process.env = previous;
		},
	};
}

function virtualTerminal() {
	const noop = () => {};
	let input;
	return {
		columns: 128, rows: 40, kittyProtocolActive: false,
		start(callback) { input = callback; },
		stop: noop, write: noop, drainInput: async () => {}, moveBy: noop,
		hideCursor: noop, showCursor: noop, clearLine: noop, clearFromCursor: noop,
		clearScreen: noop, setTitle: noop, setProgress: noop, setProgramStatus: noop,
		submit(text) {
			for (const char of text) input(char);
			input("\r");
		},
		withdraw() { input(process.platform === "win32" ? "\x1bq" : "\x1b[1;3A"); },
	};
}

export function text(message) {
	return typeof message.content === "string" ? message.content : message.content[0]?.text;
}

// Pi owns loading, the editor, both queues, start-up, projection, and the journal.
// The observer never claims the handoff or substitutes a prompt for the queued keypress.
export async function foreground(t, { scenario = "ordinary", keepRecentTokens = 1, configure, attachment } = {}) {
	const { cwd, agentDir, restore } = isolate(t);
	let mode, session, runtime;
	t.after(async () => {
		try {
			mode?.stop();
			session?.dispose();
			await runtime?.dispose();
		} finally {
			restore();
		}
	});
	const pi = await import(bundle.href);
	const { InMemoryCredentialStore, InMemoryModelsStore, createAssistantMessageEventStream } =
		await import("@earendil-works/pi-ai");
	assert.equal(pi.VERSION, devDependencies[sdk]);
	const terminal = virtualTerminal();
	const manager = pi.SessionManager.inMemory(cwd);
	const settingsManager = pi.SettingsManager.inMemory({
		theme: "dark", quietStartup: true, lastChangelogVersion: pi.VERSION, radiusIntroShown: true,
		compaction: { enabled: true, reserveTokens: 4096, keepRecentTokens },
		images: { autoResize: false }, retry: { enabled: false },
	});
	const calls = [], inputs = [], phases = [], preparations = [];
	const settled = Promise.withResolvers();
	let cut = false, notice, starts = 0, failed = false;
	const observer = api => {
		api.events.on("mpep:compaction-handoff:v1", signal => {
			phases.push(signal.kind);
			if (signal.kind === "resume") notice = signal.text;
		});
		api.on("input", event => {
			inputs.push(event.source);
			if (cut && event.source === "interactive" && scenario === "handled") return { action: "handled" };
		});
		api.on("session_before_compact", ({ preparation, customInstructions }) => {
			preparations.push(structuredClone(preparation));
			if (customInstructions && session.isCompacting && scenario !== "empty") {
				terminal.submit(human);
				if (scenario === "withdraw") terminal.withdraw();
				if (scenario === "multiple") terminal.submit("second");
			}
			return {
				compaction: {
					summary: `offline summary ${preparations.length}`,
					tokensBefore: preparation.tokensBefore, firstKeptEntryId: preparation.firstKeptEntryId,
				},
			};
		});
		api.on("session_compact", () => { cut = true; });
		api.on("session_compact_failed", () => settled.reject(new Error("Unexpected compaction failure")));
		api.on("before_agent_start", async event => {
			if (!cut || failed || (scenario !== "fail" && scenario !== "slow")) return;
			await yieldTurn();
			await yieldTurn();
			if (scenario === "fail") {
				// Pi validates reserved section names *after* collecting start messages.
				failed = true;
				event.systemPromptOptions.sections.preamble = "";
			}
		});
		configure?.(api, { calls, manager, compacted: () => cut });
	};
	// An earlier input transform is the public way to attach a synthetic
	// image to the TUI's text-only compaction queue without a clipboard.
	const attach = api => {
		api.on("input", event => {
			if (cut && event.source === "interactive") return { action: "transform", text: event.text, images: [attachment] };
		});
	};
	const resourceLoader = new pi.DefaultResourceLoader({
		cwd, agentDir, settingsManager, additionalExtensionPaths: [entry],
		extensionFactories: attachment ? [observer, attach] : [observer],
		extensionsOverride: attachment ? loaded => {
			const extensions = loaded.extensions.slice();
			extensions.unshift(extensions.pop());
			return { ...loaded, extensions };
		} : undefined,
		noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, noThemes: true,
	});
	await resourceLoader.reload();
	const loaded = resourceLoader.getExtensions();
	assert.deepEqual(loaded.errors, []);
	assert(loaded.extensions.some(ext => resolve(ext.resolvedPath) === entry && ext.tools.has("request_compaction")));
	runtime = await pi.ModelRuntime.create({
		credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(),
		modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
	});
	await runtime.setRuntimeApiKey("openai", "offline");
	const services = { cwd, agentDir, settingsManager, resourceLoader, modelRuntime: runtime, diagnostics: [] };
	({ session } = await pi.createAgentSession({
		...services, sessionManager: manager, model: runtime.getModel("openai", "gpt-4o"), noTools: "builtin",
	}));
	session.agent.streamFunction = (model, context) => {
		calls.push(structuredClone(context.messages));
		const tool = calls.length === 1;
		const reason = tool ? "toolUse" : "stop";
		const message = {
			role: "assistant", api: model.api, provider: model.provider, model: model.id,
			stopReason: reason, timestamp: Date.now(),
			content: tool
				? [{ type: "toolCall", id: "cut", name: "request_compaction", arguments: { next_steps: "resume" } }]
				: [{ type: "text", text: `reply ${calls.length}` }],
			usage: {
				input: 45, output: 15, cacheRead: 0, cacheWrite: 0, totalTokens: 60,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
		const stream = createAssistantMessageEventStream();
		stream.push({ type: "done", reason, message });
		stream.end();
		return stream;
	};
	session.subscribe(event => {
		if (event.type === "agent_start") starts++;
		if (event.type === "agent_settled" && cut && starts >= 2) settled.resolve();
	});
	const host = new pi.AgentSessionRuntime(session, services, () => assert.fail("Unexpected session switch"));
	mode = new pi.InteractiveMode(host, { terminal });
	await mode.init();
	const first = mode.getUserInput();
	terminal.submit("start");
	const watch = setTimeout(() => settled.reject(new Error(`No resume: ${JSON.stringify({ inputs, phases, starts })}`)), 7000);
	try {
		await Promise.all([session.prompt(await first), settled.promise]);
	} finally {
		clearTimeout(watch);
	}
	assert(session.isIdle);
	assert.deepEqual(phases, ["hold", "resume"]);
	assert.match(notice, /^\[System Notice: Context compaction has completed successfully at /);
	const branch = manager.getBranch();
	const tail = branch.slice(branch.findLastIndex(e => e.type === "compaction") + 1);
	return { manager, session, notice, inputs, calls, preparations, tail, failed };
}
