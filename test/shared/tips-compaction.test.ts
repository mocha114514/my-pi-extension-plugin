import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream, getModel } from "@earendil-works/pi-ai/compat";
import {
	createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
	type ExtensionUIContext, type KeybindingsManager, type Theme,
} from "@earendil-works/pi-coding-agent";
import { getKeybindings, TuiAltScreen } from "@earendil-works/pi-tui";
import { MemoryTerminal } from "../path-links/terminal.ts";
import list from "../../mpep/list/index.ts";
import { LIST_SNAPSHOT_ENTRY, LIST_SNAPSHOT_MESSAGE } from "../../mpep/list/compaction.ts";
import { createList } from "../../mpep/list/model.ts";
import { LIST_STATE_ENTRY } from "../../mpep/list/store.ts";
import tips from "../../mpep/tips/index.ts";
import { addTip, emptyState } from "../../mpep/tips/model.ts";
import { assistant, harness } from "./compaction-fixture.ts";

const tipsEntry = "mpep.tips.state.v1";

for (const path of ["threshold", "overflow", "boundary"] as const) {
	test(`MPEP lifecycle: ${path} delivers one fresh tips and checklist snapshot before the first request`, t => {
		const h = harness(t, list, tips);
		h.manager.appendCustomEntry(tipsEntry, addTip(emptyState(), "Keep this reminder"));
		h.manager.appendCustomEntry(LIST_STATE_ENTRY, createList("L", "Plan", "My goal", [{ id: "1", title: "Work" }]));
		h.emit("session_start");
		const id = h.manager.appendCompaction("summary", null, 500);
		if (path !== "boundary") {
			h.emit("session_compact", { compactionEntry: h.manager.getEntry(id), reason: path, willRetry: path === "overflow" });
		}
		const verify = () => {
			const messages = h.project().filter(message => message.role === "custom");
			assert.deepEqual(messages.map(message => message.customType).sort(), [LIST_SNAPSHOT_MESSAGE, "tips-reminder"]);
			assert.match(JSON.stringify(messages), /Keep this reminder/);
			assert.match(JSON.stringify(messages), /My goal/);
		};
		verify();
		verify();
		assert.equal(h.queue.length, 2);
		h.flush();
		verify();
		h.emit("agent_settled");
		assert.equal(h.queue.length, 0);
		assert.deepEqual(h.prompts, []);
	});
}

test("MPEP lifecycle: reload recovers pending edits, retained withdrawals and context edits", t => {
	const h = harness(t, tips);
	h.manager.appendCustomEntry(tipsEntry, addTip(emptyState(), "first"));
	h.emit("session_start");
	h.emit("input");
	h.flush();
	const retained = h.manager.getLeafId()!;
	h.manager.appendCompaction("summary", retained, 500);
	h.emit("session_start", { reason: "reload" });
	h.emit("input");
	assert.equal(h.queue.length, 0, "the retained reminder already matches");
	h.manager.appendCustomEntry(tipsEntry, emptyState());
	h.emit("session_start", { reason: "reload" });
	h.emit("input");
	assert.match(String(h.queue[0].content), /All tips in earlier notices are withdrawn/);
	h.flush();
	h.manager.appendCustomEntry(tipsEntry, addTip(emptyState(), "newer"));
	h.emit("session_start", { reason: "reload" });
	h.emit("input");
	assert.match(String(h.queue[0].content), /newer/);
	h.flush();
	h.manager.appendContextEdit(h.manager.getLeafId()!, null);
	h.emit("session_tree");
	h.emit("input");
	assert.match(String(h.queue[0].content), /newer/);
});

test("MPEP lifecycle: milestones observe whole tool batches and text turns; idle boundary resets them", t => {
	const h = harness(t, tips);
	h.manager.appendCustomEntry(tipsEntry, addTip(emptyState(), "note"));
	h.emit("session_start");
	h.usage.tokens = 26_000;
	h.emit("tool_execution_end");
	assert.equal(h.queue.length, 0);
	h.usage.tokens = 51_000;
	h.emit("turn_end", { message: assistant("toolUse"), outcome: "completed", toolResults: [{}] });
	assert.equal(h.queue.length, 0, "the boundary is not committed yet");
	const first = h.project();
	assert.match(String(h.queue[0].content), /50%/);
	assert.deepEqual(h.project(), first, "bridge the same reminder while delivery is pending");
	assert.equal(first.filter(m => m.role === "custom" && m.customType === "tips-reminder").length, 1);
	h.flush();
	h.usage.tokens = 76_000;
	h.emit("turn_end", { message: assistant("error"), outcome: "error" });
	h.emit("agent_settled");
	assert.equal(h.queue.length, 0);
	h.emit("turn_end", { message: assistant(), outcome: "completed", toolResults: [] });
	h.emit("agent_settled");
	h.emit("turn_end", { message: assistant(), outcome: "completed", toolResults: [] });
	h.emit("agent_settled");
	assert.equal(h.queue.length, 1);
	assert.match(String(h.queue[0].content), /75%/);
	h.flush();
	h.manager.appendCompaction("handoff", null, 500);
	h.emit("agent_settled");
	h.flush();
	h.usage.tokens = 26_000;
	h.emit("turn_end", { message: assistant(), outcome: "completed", toolResults: [] });
	h.emit("agent_settled");
	assert.match(String(h.queue[0].content), /25%/);
});

for (const boundary of ["context", "agent_settled"] as const) {
	test(`tips: ${boundary} observes committed edits and supersedes pre-compaction milestones`, t => {
		const h = harness(t, tips);
		h.manager.appendCustomEntry(tipsEntry, addTip(emptyState(), "note"));
		h.emit("session_start");
		const finish = () => h.emit("turn_end", { message: assistant(), outcome: "completed", toolResults: [] });
		const commit = () => boundary === "context" ? h.project() : h.emit("agent_settled");
		h.usage.tokens = 26_000;
		finish();
		commit();
		h.flush();

		const id = h.manager.appendMessage(assistant());
		h.usage.tokens = 51_000;
		finish();
		h.manager.appendContextEdit(id, null);
		h.usage.tokens = 48_000;
		commit();
		assert.equal(h.queue.length, 0, "an omitted response did not spend the 50% milestone");
		h.usage.tokens = 51_000;
		finish();
		commit();
		assert.match(String(h.queue[0].content), /50%/);
		h.flush();

		h.usage.tokens = 76_000;
		finish();
		h.manager.appendCompaction("same boundary", null, 76_000);
		commit();
		assert.equal(h.queue.length, 1);
		assert.match(String(h.queue[0].content), /post-compaction/);
		assert.deepEqual(h.prompts, []);
	});
}

test("tips: pending model changes coalesce with milestones, compaction and deferred delivery", t => {
	const h = harness(t, tips);
	const cwd = h.manager.getCwd();
	mkdirSync(cwd);
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const templates = join(cwd, "mpep-cache", "tips");
	mkdirSync(templates, { recursive: true });
	writeFileSync(join(templates, "tips-model-a.md"), "---\nmodel: [local/a]\n---\n- only-a\n");
	const select = (id: string) => h.emit("model_select", { model: { provider: "local", id } });
	h.emit("session_start");
	select("a");
	h.usage.tokens = 26_000;
	h.emit("turn_end", { message: assistant("toolUse"), outcome: "completed" });
	const first = h.project();
	assert.deepEqual(h.project(), first);
	assert.equal(h.queue.length, 1);
	assert.match(String(h.queue[0].content), /25%[\s\S]*only-a/);
	h.flush();
	h.emit("agent_settled");

	select("b");
	select("a");
	h.manager.appendCompaction("cut", null, 500);
	h.emit("session_compact");
	assert.equal(h.queue.length, 1);
	assert.match(String(h.queue[0].content), /post-compaction[\s\S]*only-a/);
	// The older notice is already queued, but the cut removed all durable
	// reminders. Switching to an empty model must still withdraw that notice.
	select("b");
	const next = h.project();
	assert.deepEqual(h.project(), next);
	assert.equal(h.queue.length, 2);
	assert.match(String(h.queue[1].content), /withdrawn/);
	assert.doesNotMatch(JSON.stringify(next), /only-a/);
	assert.match(JSON.stringify(next.at(-1)), /withdrawn/);
	h.flush();
	h.emit("agent_settled");
	h.emit("input");
	assert.match(JSON.stringify(h.project().at(-1)), /withdrawn/);
	assert.equal(h.queue.length, 0);
	assert.deepEqual(h.prompts, []);
});

// The offline stream is downstream of Pi's context hooks and convertToLlm.
// One run crosses several tool boundaries without another before_agent_start.
test("tips: running edits, withdrawal and model switches reach the next Pi request once", async t => {
	const cwd = mkdtempSync(join(tmpdir(), "tips-running-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = cwd;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(cwd, { recursive: true, force: true });
	});
	const templates = join(cwd, "mpep-cache", "tips");
	mkdirSync(templates, { recursive: true });
	writeFileSync(join(templates, "tips-model-mini.md"), "---\nmodel: [openai/gpt-4o-mini]\n---\n- mini-only\n");
	const manager = SessionManager.inMemory(cwd);
	manager.appendCustomEntry(tipsEntry, addTip(emptyState(), "original-tip"));
	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false } });
	let duringTool: () => Promise<void>;
	const loader = new DefaultResourceLoader({
		cwd, agentDir: cwd, settingsManager, noExtensions: true, noContextFiles: true,
		noSkills: true, noPromptTemplates: true, noThemes: true,
		extensionFactories: [tips, pi => {
			pi.on("tool_execution_end", event => {
				if (event.toolName === "tips") return duringTool();
			});
		}],
	});
	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, []);
	const runtime = await ModelRuntime.create({
		authPath: join(cwd, "auth.json"), modelsPath: null, modelsStorePath: join(cwd, "store.json"),
		refreshOnCreate: false, allowModelNetwork: false,
	});
	await runtime.setRuntimeApiKey("openai", "offline-only");
	const original = getModel("openai", "gpt-4o");
	const mini = getModel("openai", "gpt-4o-mini");
	const { session } = await createAgentSession({
		cwd, agentDir: cwd, settingsManager, sessionManager: manager, resourceLoader: loader,
		modelRuntime: runtime, model: original, noTools: "builtin",
	});
	const errors: string[] = [];
	const tui = new TuiAltScreen(new MemoryTerminal(90, 25));
	const theme = {
		fg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	} as Theme;
	let keys: string[] = [];
	const ui = {
		notify: (text: string) => errors.push(text),
		async custom(factory: Parameters<ExtensionUIContext["custom"]>[0]) {
			const panel = await factory(tui, theme, getKeybindings() as KeybindingsManager, () => {});
			try {
				for (const key of keys) {
					panel.render(88);
					panel.handleInput!(key);
				}
			} finally {
				panel.dispose?.();
			}
		},
	};
	const panelInput = async (...input: string[]) => {
		keys = input;
		await session.prompt("/m-tips", { streamingBehavior: "steer" });
	};
	const requests: string[][] = [];
	const models: string[] = [];
	let starts = 0;
	let turn = 0;
	try {
		await session.bindExtensions({
			mode: "tui", uiContext: ui as unknown as ExtensionUIContext, onError: error => errors.push(error.error),
		});
		session.subscribe(event => { if (event.type === "agent_start") starts++; });
		// Inject interactive changes while a real tool batch is still running.
		const steps = [
			async () => {
				// Enter, End, clear line, type, Ctrl+S, close. Only the final edit should be sent.
				for (const text of ["intermediate-tip", "updated-tip"]) {
					await panelInput("\r", "\x05", "\x15", ...text, "\x13", "\x1b");
				}
			},
			// Open the only tip, tab to Delete, then move from Cancel to Confirm.
			() => panelInput("\r", "\t", "\t", "\t", "\r", "\x1b[A", "\r", "\x1b"),
			() => session.setModel(mini),
			() => session.setModel(original),
			async () => {}, // The preceding passive copy has now reached the log.
		];
		duringTool = () => steps[turn++]();
		session.agent.streamFunction = (model, context) => {
			models.push(model.id);
			const notices: string[] = [];
			for (const message of context.messages) {
				if (message.role !== "user" || typeof message.content === "string") continue;
				for (const part of message.content) {
					if (part.type === "text" && part.text.includes("Session reminders (tips):")) notices.push(part.text);
				}
			}
			requests.push(notices);
			const stream = createAssistantMessageEventStream();
			const reason = requests.length <= steps.length ? "toolUse" : "stop";
			stream.push({ type: "done", reason, message: {
				...assistant(reason), api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
				content: reason === "stop" ? [{ type: "text", text: "done" }] : [
					{ type: "toolCall", id: "step-" + requests.length, name: "tips", arguments: { action: "list" } },
				],
			} });
			stream.end();
			return stream;
		};
		await session.prompt("Read reminders");
		assert.deepEqual(errors, []);
		assert.equal(starts, 1);
		assert.equal(turn, steps.length);
		assert.deepEqual(models, [original.id, original.id, original.id, mini.id, original.id, original.id]);
		assert.deepEqual(requests.map(messages => messages.length), [1, 2, 3, 4, 5, 5]);
		const expected = [/original-tip/, /updated-tip/, /withdrawn/, /mini-only/, /withdrawn/];
		for (const [index, pattern] of expected.entries()) assert.match(requests[index].at(-1)!, pattern);
		assert.doesNotMatch(JSON.stringify(requests), /intermediate-tip/);
		const saved = manager.getBranch().flatMap(entry =>
			entry.type === "custom_message" && entry.customType === "tips-reminder" ? [entry.content] : [],
		);
		assert.deepEqual(saved, requests.at(-1));
		for (const [index, notices] of requests.entries()) {
			assert.deepEqual(notices, saved.slice(0, notices.length), "append-only request " + index);
		}
	} finally {
		session.dispose();
		await runtime.dispose();
	}
});
