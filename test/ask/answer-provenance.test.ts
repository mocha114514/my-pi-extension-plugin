import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
	createFauxCore, fauxAssistantMessage, fauxToolCall, InMemoryCredentialStore, InMemoryModelsStore,
} from "@earendil-works/pi-ai";
import {
	createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
	type ExtensionUIContext, type SessionBoundaryDraft,
} from "@earendil-works/pi-coding-agent";
import { ANSWERS } from "../../mpep/ask/history.ts";
import { installAsk } from "../../mpep/ask/runtime.ts";
import type { AskCard } from "../../mpep/shared/ask.ts";
import { setup } from "./fixture.ts";

const questions = ["First?", "Middle?", "Last?"];
const answers = ["choice-alpha", "choice-bravo", "choice-charlie"];
const selected = (request: string) => request.match(/choice-(?:alpha|bravo|charlie)/g) ?? [];

type Edit = "queued" | "delivered" | "closing source" | "ordinary cut";

/** Use Pi's own tool execution, boundary drafts, tree and FIFO. The only
 * synthetic inputs are local confirmations and the in-memory model replies. */
async function collect(t: TestContext, edit: Edit | "none" | "formal", keepRecentTokens?: number) {
	const cwd = tmpdir();
	const agentDir = join(cwd, `ask-provenance-${randomUUID()}`);
	const manager = SessionManager.inMemory(cwd);
	const settingsManager = SettingsManager.inMemory({
		compaction: { enabled: false, keepRecentTokens }, retry: { enabled: false },
	});
	const errors: string[] = [];
	const requests: string[] = [];
	let view!: { read(): readonly AskCard[]; confirm(id: string, answer: string): void };
	let disposeAsk: (() => void) | undefined;
	let source: string | undefined;
	let edited = false;
	const formal = () => manager.getBranch().find(e => e.type === "custom_message" && e.customType === ANSWERS);
	const resourceLoader = new DefaultResourceLoader({
		cwd, agentDir, settingsManager, noExtensions: true, noContextFiles: true,
		noSkills: true, noThemes: true, noPromptTemplates: true,
		extensionFactories: [pi => {
			disposeAsk = installAsk(pi, (_ctx, read, confirm) => {
				view = { read, confirm };
				return { changed() {}, dispose() {} };
			}, {});
			pi.on("turn_end", event => {
				if (edited) return;
				if (event.toolResultEntryIds.length) {
					const cards = view.read();
					assert.deepEqual(cards.map(c => c.question), questions);
					// Deliberately confirm out of order. The last click closes the batch.
					for (const i of [2, 1, 0]) view.confirm(cards[i].questionId, answers[i]);
					source = event.toolResultEntryIds[edit === "closing source" ? 0 : 1];
					if (edit !== "queued") return;
				}
				if (!source) return; // The optional turn preceding a split compaction.
				edited = true;
				if (edit === "none") return;
				const draft: SessionBoundaryDraft = edit === "ordinary cut"
					? { type: "compaction", summary: "ordinary context cut", firstKeptEntryId: formal()!.id }
					: { type: "context_edit", targetId: edit === "formal" ? formal()!.id : source, replacement: null };
				return { entries: [...event.entries, draft] };
			});
		}],
	});
	const extensions = resourceLoader.getExtensions();
	const inline = await resourceLoader["loadExtensionFactories"](extensions.runtime);
	assert.deepEqual(inline.errors, []);
	extensions.extensions.push(...inline.extensions);
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(), modelsPath: null,
		refreshOnCreate: false, allowModelNetwork: false,
	});
	const faux = createFauxCore({});
	t.mock.method(modelRuntime, "hasConfiguredAuth", (provider: string) => provider === faux.provider);
	t.mock.method(modelRuntime, "streamSimple", faux.streamSimple);
	const { session } = await createAgentSession({
		cwd, agentDir, settingsManager, resourceLoader, sessionManager: manager,
		model: faux.getModel(), modelRuntime, noTools: "builtin",
	});
	t.after(async () => {
		disposeAsk?.();
		session.dispose();
		await modelRuntime.dispose();
	});
	await session.bindExtensions({ mode: "tui", uiContext: {} as ExtensionUIContext, onError: e => errors.push(e.error) });
	let starts = 0;
	session.subscribe(event => { if (event.type === "agent_start") starts++; });
	if (keepRecentTokens !== undefined) {
		faux.setResponses([fauxAssistantMessage("prior answer")]);
		await session.prompt("prior user text");
	}
	faux.setResponses([fauxAssistantMessage(questions.map(question => fauxToolCall("ask", { question })), { stopReason: "toolUse" })]);
	for (let i = 0; i < 6; i++) {
		faux.appendResponses([ctx => {
			requests.push(JSON.stringify(ctx.messages));
			return fauxAssistantMessage("noted");
		}]);
	}
	await session.prompt("ask for three choices");
	assert.deepEqual(errors, []);
	assert.ok(edited && source);
	assert.equal(requests.length, 1);
	return { session, manager, requests, errors, source, formal, starts: () => starts };
}

async function exercise(t: TestContext, edit: Edit) {
	const { session, manager, requests, errors, source, formal } = await collect(t, edit);
	const path = manager.getBranch();
	const receipt = manager.getEntry(source);
	assert.ok(receipt?.type === "message" && receipt.message.role === "toolResult" && receipt.message.toolName === "ask");
	assert.equal(path.filter(e => e.type === "custom" && e.customType === "mpep.ask.local-confirmation.v1").length, 3);
	assert.equal(path.some(e => e.type === "context_edit" && e.targetId === source && e.replacement === null), edit !== "ordinary cut");
	assert.ok(!manager.buildSessionProjection().entries.some(e => e.sourceEntry.id === source && e.messages.length));
	const saved = structuredClone(formal());
	await session.prompt("inspect the active branch");
	await session.prompt("continue on the same branch");
	assert.deepEqual(errors, []);
	assert.deepEqual(formal(), saved, "a request must not rewrite the answer log");
	assert.equal(manager.getBranch().some(e => e.type === "custom" && e.customType.startsWith("mpep.ask.local-projection")),
		false, "a formal delivery is not a new request-only recovery");
	return { session, manager, requests, saved, errors };
}

for (const stage of ["queued", "delivered", "closing source", "ordinary cut"] as const) {
	test(`Ask provenance: actual Pi boundary, ${stage}`, async t => {
		const { session, manager, requests, saved, errors } = await exercise(t, stage);
		const valid = stage === "ordinary cut" ? answers : stage === "closing source" ? answers.slice(1) : [answers[0], answers[2]];
		const first = stage === "queued" ? valid : answers;
		assert.deepEqual(requests.map(selected), [first, valid, valid]);
		assert.ok(saved?.type === "custom_message");
		assert.deepEqual(selected(String(saved.content)), first);
		assert.deepEqual(selected(JSON.stringify(saved.details)), first);

		if (stage === "delivered") {
			const edit = manager.getBranch().find(e => e.type === "context_edit");
			assert.ok(edit?.parentId);
			await session.navigateTree(edit.parentId, { summarize: false });
			assert.equal(requests.length, 3, "selecting a branch must not wake the agent");
			await session.prompt("continue before the edit");
			assert.deepEqual(selected(requests[3]), answers);
			assert.deepEqual(errors, []);
		}
	});
}

async function localBatch(t: TestContext, stage: "formal" | "held" | "queued") {
	const h = setup(t);
	const sources: string[] = [];
	for (const question of questions) {
		await h.ask(question);
		sources.push(h.manager.getLeafId()!);
	}
	h.setIdle(stage === "formal");
	if (stage === "held") h.emit("session_before_tree");
	const cards = h.view().read();
	for (const i of [2, 1, 0]) h.view().confirm(cards[i].questionId, answers[i]);
	return { h, sources };
}

const survivors = [answers[0], answers[2]];

for (const side of ["history", "prefix", "tail"] as const) {
	const edits = ["none", "delivered", "formal"] as const;
	for (const edit of side === "history" ? [...edits, "ordinary cut"] as const : edits) {
		test(`Ask provenance: compact ${side}, ${edit}`, async t => {
			const keepRecentTokens = side === "prefix" ? 1 : 10;
			const { session, manager, requests, errors, source, formal, starts } = await collect(t, edit, keepRecentTokens);
			const saved = structuredClone(formal());
			assert.ok(saved?.type === "custom_message");
			assert.deepEqual(selected(requests[0]), answers);
			assert.deepEqual(selected(String(saved.content)), answers);
			const expected = edit === "formal" ? [] : edit === "delivered" ? survivors : answers;
			if (edit === "delivered" || edit === "formal") {
				const target = edit === "formal" ? saved.id : source;
				assert.ok(manager.getBranch().some(e => e.type === "context_edit" && e.targetId === target && e.replacement === null));
			}
			if (edit === "ordinary cut") {
				// The prior cut kept the answer but excluded all its tool results.
				const { messages } = manager.buildSessionProjection();
				assert.ok(!messages.some(m => m.role === "toolResult" && m.toolName === "ask"));
			}
			if (side === "history") {
				// Keep the final task, not the answer turn.
				await session.prompt("neutral separator");
				await session.prompt("retained new task. ".repeat(6));
				assert.deepEqual(selected(requests.at(-1)!), expected);
			}

			const branch = structuredClone(manager.getBranch());
			const offset = requests.length;
			const before = starts();
			await session.compact();
			assert.equal(starts(), before);
			assert.deepEqual(manager.getBranch().slice(0, branch.length), branch);
			// Inspect the actual serialized model inputs, not the preparation arrays.
			const summaries = requests.slice(offset);
			assert.ok(summaries.length);
			for (const input of summaries) {
				const kind = input.includes("# Conversation") ? "prefix" : "history";
				if (kind === "history") assert.match(input, /<conversation>/);
				const rows = side === kind ? expected : [];
				assert.deepEqual(selected(input), rows, kind);
				assert.equal(input.includes("[User]: Answers from the local user"), rows.length > 0);
			}
			if (side !== "tail" && expected.length) assert.deepEqual(summaries.flatMap(selected), expected);
			await session.prompt("continue");
			assert.deepEqual(selected(requests.at(-1)!), side === "tail" ? expected : []);
			assert.equal(starts(), before + 1);
			assert.deepEqual(formal(), saved);
			const extra = manager.getBranch().slice(branch.length);
			assert.ok(!extra.some(e => e.type === "custom" || e.type === "custom_message"));
			assert.deepEqual(errors, []);
		});
	}
}

test("Ask provenance: a held batch is checked before release, not merely on replay", async t => {
	const { h, sources } = await localBatch(t, "held");
	assert.equal(h.notices.length, 0);
	h.manager.appendContextEdit(sources[1], null);
	h.setIdle(true);
	h.emit("before_agent_start", { messageType: "user" });
	assert.equal(h.notices.length, 1);
	assert.deepEqual(selected(String(h.notices[0].content)), survivors);
	assert.deepEqual(selected(JSON.stringify(h.notices[0].details)), survivors);
	h.emit("session_tree");
	assert.deepEqual(h.context(), [], "no recovery of an already delivered subset");
});

test("Ask provenance: a cleared steer retries only valid rows and needs exact projection evidence", async t => {
	const { h, sources } = await localBatch(t, "queued");
	h.manager.appendContextEdit(sources[1], null);
	h.emit("turn_end", { context: { pendingMessages: [] } });
	const messages = h.context();
	assert.equal(messages.length, 1);
	assert.deepEqual(selected(String(messages[0].content)), survivors);
	assert.deepEqual(selected(JSON.stringify(messages[0].details)), survivors);
	// A later handler retained the text and closing ID but put the old rows back.
	const stale = { ...messages[0], details: h.notices[0].details };
	h.emit("context_with_system", { messages: [stale] });
	h.finish("stop");
	h.emit("agent_settled", { aborted: false });
	assert.ok(!h.manager.getBranch().some(e => e.type === "custom" && e.customType.startsWith("mpep.ask.local-projection")));

	for (const aborted of [true, false]) {
		const retry = h.context();
		assert.deepEqual(retry.map(m => m.content), [messages[0].content]);
		h.emit("context_with_system", { messages: retry });
		h.finish("stop");
		h.emit("agent_settled", { aborted });
	}
	h.manager.appendCompaction("cut after successful retry", null, 200);
	h.emit("session_tree");
	assert.deepEqual(h.context(), []);
	assert.equal(h.notices.length, 1, "no extra steer or wake");
});

test("Ask provenance: changing one answer cannot authorize it or rewrite it from the log", async t => {
	const { h } = await localBatch(t, "formal");
	const original = { ...h.notices[0], role: "custom" as const, timestamp: 1 };
	const changed = structuredClone(original);
	const details = changed.details as { answers: { answer: string }[] };
	details.answers[1].answer = "other-choice";
	changed.content = String(changed.content).replace(answers[1], "other-choice");
	const visible = h.context([changed]);
	assert.equal(visible.length, 1);
	assert.deepEqual(selected(String(visible[0].content)), survivors);
	assert.ok(!JSON.stringify(visible).includes("other-choice"));
	assert.deepEqual(h.context([changed, original]), [original], "a partial copy cannot hide a complete delivery");
	assert.deepEqual(h.context([original, structuredClone(original)]), [original]);
	assert.deepEqual(h.context(), []);
});

test("Ask provenance: hiding the formal answer does not turn its survivors into new mail", async t => {
	const { h, sources } = await localBatch(t, "formal");
	const formal = h.manager.getLeafId()!;
	h.manager.appendContextEdit(sources[1], null);
	h.manager.appendContextEdit(formal, null);
	h.emit("session_tree");
	assert.deepEqual(h.context(), []);
	assert.deepEqual(h.view().read(), []);
	assert.equal(h.notices.length, 1);
});

test("Ask provenance: withdrawing every source leaves neither an answer nor a recovery", async t => {
	const { h, sources } = await localBatch(t, "formal");
	const original = { ...h.notices[0], role: "custom" as const, timestamp: 1 };
	for (const source of sources) h.manager.appendContextEdit(source, null);
	assert.deepEqual(h.context([original]), []);
	h.emit("session_tree");
	assert.deepEqual(h.view().read(), []);
	assert.deepEqual(h.context(), []);
	assert.deepEqual(selected(String(original.content)), answers);
});
