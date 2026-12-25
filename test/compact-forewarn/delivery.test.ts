import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createAssistantMessageEventStream, getModel } from "@earendil-works/pi-ai/compat";
import {
	createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
	type ExtensionAPI, type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import forewarn from "../../mpep/compact-forewarn/index.ts";
import { WARNING_HEADER, WARNING_TYPE } from "../../mpep/compact-forewarn/warnings.ts";
import { assistant } from "../shared/compaction-fixture.ts";

// Pi owns the run, clearable queues, boundary previews, journal and reload.
// Only the provider is synthetic. Count warnings after conversion to LLM messages.
async function fixture(t: TestContext, configure?: (pi: ExtensionAPI) => void) {
	let terminate = false;
	const cwd = mkdtempSync(join(tmpdir(), "forewarn-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = cwd;
	let dispose: (() => Promise<void>) | undefined;
	t.after(async () => {
		try {
			await dispose?.();
		} finally {
			if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previous;
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	const manager = SessionManager.inMemory(cwd);
	const settingsManager = SettingsManager.inMemory({
		compaction: { enabled: true, reserveTokens: 4096, keepRecentTokens: 1 }, steeringMode: "one-at-a-time",
	});
	const loader = new DefaultResourceLoader({
		cwd, agentDir: cwd, settingsManager, noExtensions: true, noContextFiles: true,
		noSkills: true, noPromptTemplates: true, noThemes: true,
		extensionFactories: [forewarn, pi => {
			configure?.(pi);
			pi.registerTool({
				name: "step", label: "Step", description: "Offline step", parameters: Type.Object({}),
				async execute() {
					return { content: [{ type: "text", text: "result" }], details: {}, terminate };
				},
			});
			pi.on("session_before_compact", ({ preparation }) => ({
				compaction: {
					summary: "offline", tokensBefore: preparation.tokensBefore,
					firstKeptEntryId: preparation.firstKeptEntryId,
				},
			}));
		}],
	});
	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, []);
	const runtime = await ModelRuntime.create({
		authPath: join(cwd, "auth.json"), modelsPath: null, modelsStorePath: join(cwd, "store.json"),
		refreshOnCreate: false, allowModelNetwork: false,
	});
	dispose = () => runtime.dispose();
	await runtime.setRuntimeApiKey("openai", "offline-only");
	const { session } = await createAgentSession({
		cwd, agentDir: cwd, settingsManager, sessionManager: manager, resourceLoader: loader,
		modelRuntime: runtime, model: getModel("openai", "gpt-4o"), noTools: "builtin",
	});
	dispose = async () => { session.dispose(); await runtime.dispose(); };
	const errors: string[] = [];
	const bind = () => session.bindExtensions({
		mode: "tui", uiContext: {} as ExtensionUIContext, onError: error => errors.push(error.error),
	});
	await bind();
	const requests: string[][] = [];
	let starts = 0;
	let useTool = false;
	session.subscribe(event => { if (event.type === "agent_start") starts++; });
	session.agent.streamFunction = (model, context) => {
		const text: string[] = [];
		for (const message of context.messages) {
			if (message.role !== "user") continue;
			if (typeof message.content === "string") text.push(message.content);
			else for (const part of message.content) if (part.type === "text") text.push(part.text);
		}
		requests.push(text);
		const reason = useTool ? "toolUse" : "stop";
		useTool = false;
		const message = assistant(reason);
		message.usage.input = message.usage.totalTokens = model.contextWindow - 24_000;
		message.content = reason === "stop" ? [{ type: "text", text: "done" }] : [
			{ type: "toolCall", id: "step-" + requests.length, name: "step", arguments: {} },
		];
		const stream = createAssistantMessageEventStream();
		stream.push({ type: "done", reason, message: {
			...message, api: model.api, provider: model.provider, model: model.id, timestamp: Date.now() + requests.length,
		} });
		stream.end();
		return stream;
	};
	const prompt = async (tool: boolean | "terminate" = false) => {
		useTool = !!tool;
		terminate = tool === "terminate";
		await session.prompt("work");
		assert.deepEqual(errors, []);
	};
	const warnings = () => manager.getBranch().filter(entry =>
		entry.type === "custom_message" && entry.customType === WARNING_TYPE,
	);
	const markers = () => manager.getBranch().filter(entry =>
		entry.type === "custom" && entry.customType === "compact-forewarn",
	);
	const counts = () => requests.map(text => text.filter(value => value.includes(WARNING_HEADER)).length);
	return { session, bind, prompt, requests, counts, warnings, markers, starts: () => starts };
}

test("C06: clearing a queued warning cannot silently lose it on the tool continuation", async t => {
	const h = await fixture(t);
	let original: string | undefined;
	h.session.subscribe(event => {
		if (event.type !== "turn_end" || !event.toolResults.length) return;
		const [head] = h.session.agent.peekQueuedMessages();
		if (head?.role !== "custom" || head.customType !== WARNING_TYPE) return;
		original = String(head.content);
		h.session.clearQueue();
	});
	await h.prompt(true);
	assert.ok(original && original.includes(WARNING_HEADER));
	assert.equal(h.starts(), 1);
	assert.deepEqual(h.counts(), [0, 1]);
	assert.ok(h.requests[1].includes(original));
	assert.equal(h.markers().length, 1);
	await h.session.reload();
	await h.prompt();
	assert.deepEqual(h.counts(), [0, 1, 1]);
	assert.equal(h.markers().length, 1);
	assert.equal(h.warnings().length, 1);
});

test("C06: a cleared steer at termination waits for the next natural request", async t => {
	const h = await fixture(t, pi => {
		pi.on("turn_end", event => {
			if (event.toolResults.length) h.session.clearQueue();
		});
	});
	await h.prompt("terminate");
	assert.equal(h.starts(), 1);
	assert.deepEqual(h.counts(), [0]);
	assert.equal(h.session.agent.hasQueuedMessages(), false);
	await h.prompt();
	assert.deepEqual(h.counts(), [0, 1]);
	assert.equal(h.requests[1].at(-1), "work");
	assert.equal(h.starts(), 2);
	assert.equal(h.markers().length, 1);
	assert.equal(h.warnings().length, 1);
});

test("C06: a user ahead of the steer retains the first turn across a live UI rebind", async t => {
	const h = await fixture(t, pi => {
		pi.on("tool_execution_end", async () => { await h.session.steer("user head"); });
		pi.on("turn_end", async event => {
			if (event.toolResults.length) await h.bind();
		});
	});
	await h.prompt(true);
	assert.deepEqual(h.counts(), [0, 0, 1]);
	assert.equal(h.requests[1].at(-1), "user head");
	assert.equal(h.markers().length, 1);
	assert.equal(h.warnings().length, 1);
	assert.equal(h.starts(), 1);
});

test("C06: replacing the queue with a user steer preserves the user's last word", async t => {
	const h = await fixture(t, pi => {
		pi.on("turn_end", async event => {
			if (!event.toolResults.length) return;
			h.session.clearQueue();
			await h.session.steer("replacement");
		});
	});
	await h.prompt(true);
	assert.deepEqual(h.counts(), [0, 1]);
	assert.equal(h.requests[1].at(-1), "replacement");
	assert.equal(h.starts(), 1);
});

test("C06: an identical custom message with a different ticket cannot acknowledge the original", async t => {
	const h = await fixture(t);
	let ticket: unknown;
	h.session.subscribe(event => {
		if (event.type !== "turn_end" || !event.toolResults.length) return;
		const [head] = h.session.agent.peekQueuedMessages();
		if (head?.role !== "custom" || head.customType !== WARNING_TYPE) return;
		ticket = head.details;
		h.session.clearQueue();
		h.session.agent.steer(structuredClone(head));
	});
	await h.prompt(true);
	assert.ok(ticket);
	// The foreign copy stays untouched; only one entry has our actual ticket.
	assert.equal(h.warnings().length, 2);
	assert.equal(h.warnings().filter(entry => entry.type === "custom_message" && entry.details === ticket).length, 1);
	assert.equal(h.markers().length, 1);
	assert.equal(h.starts(), 1);
});

test("C06: a committed boundary cut retires a lost steer before recovery", async t => {
	const h = await fixture(t, pi => {
		pi.on("turn_end", event => {
			if (!event.toolResults.length) return;
			h.session.clearQueue();
			return { entries: [...event.entries, { type: "compaction", summary: "cut", firstKeptEntryId: null }] };
		});
	});
	await h.prompt(true);
	assert.deepEqual(h.counts(), [0, 0]);
	assert.equal(h.markers().length, 2);
	assert.equal(h.warnings().length, 1, "only the new cycle has a durable warning");
	assert.equal(h.starts(), 1);
});

for (const mode of ["rebind", "reload"] as const) {
	test(`C06: ${mode} keeps the delivered warning until a real compaction`, async t => {
		const h = await fixture(t);
		await h.prompt(mode === "rebind");
		assert.equal(h.warnings().length, 1);
		if (mode === "rebind") await h.bind();
		else await h.session.reload();
		await h.prompt();
		assert.equal(h.requests.at(-1)?.filter(value => value.includes(WARNING_HEADER)).length, 1);
		assert.equal(h.markers().length, 1, "the active cycle already has a warning");
		assert.equal(h.warnings().length, 1);
		await h.session.compact();
		await h.prompt();
		assert.equal(h.counts().at(-1), 0);
		assert.equal(h.markers().length, 2);
		assert.equal(h.warnings().length, 2);
		assert.equal(h.starts(), 3);
	});
}
