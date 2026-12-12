import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test, { after } from "node:test";
import { resolve as resolveModule } from "import-meta-resolve";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import type { ContextEvent, Extension, ExtensionFactory, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { CitationCollector, type MpepWebSearchTextContent } from "../../mpep/responses-OpenAI-offical-search/citations.ts";

// Point preference lookups at a nonexistent profile before loading Pi. Neither the
// runner nor the extension needs a session_start, a models.json, or a provider.
const previousDir = process.env.PI_CODING_AGENT_DIR;
const agentDir = join(process.cwd(), "vb-test", "responses-search-context", randomUUID());
process.env.PI_CODING_AGENT_DIR = agentDir;
after(() => {
	if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousDir;
});

const { createEventBus, createExtensionRuntime, ExtensionRunner, getAgentDir, SessionManager, convertToLlm } =
	await import("@earendil-works/pi-coding-agent");
assert.equal(getAgentDir(), agentDir);
const { fauxAssistantMessage, fauxToolCall, getCurrentSystemMessage, normalizeContext, resolveTranscript } =
	await import("@earendil-works/pi-ai");
const { default: search } = await import("../../mpep/responses-OpenAI-offical-search/index.ts");

// Pi's inline factory loader is internal. Resolve it next to the installed SDK
// so registration and both event phases run without discovery of local extensions.
const { loadExtensionFromFactory } = await import(new URL(
	"./core/extensions/loader.js",
	resolveModule("@earendil-works/pi-coding-agent", import.meta.url),
).href);

async function project(history: Message[], ...factories: ExtensionFactory[]) {
	const runtime = createExtensionRuntime();
	const bus = createEventBus();
	const cwd = process.cwd();
	const extensions: Extension[] = [];
	for (const factory of factories) {
		extensions.push(await loadExtensionFromFactory(factory, cwd, bus, runtime));
	}
	const runner = new ExtensionRunner(extensions, runtime, cwd, SessionManager.inMemory(cwd), {} as ModelRegistry);
	runner.onError(({ event, error }) => assert.fail(`${event}: ${error}`));
	return runner.emitContext(history);
}

function citedAnswer() {
	const id = "msg_docs";
	const text = "See docs";
	const url = "https://example.test/docs";
	const source: AssistantMessage = {
		...fauxAssistantMessage([
			{ type: "text", text, textSignature: JSON.stringify({ v: 1, id, phase: "commentary" }) },
			{ type: "text", text: "Unrelated text" },
			fauxToolCall("lookup", {}, { id: "call_1" }),
		], { timestamp: 2, responseId: "resp_docs", stopReason: "toolUse" }),
		api: "openai-responses",
	};
	const collector = new CitationCollector();
	collector.observe({
		type: "response.output_item.done",
		response_id: source.responseId,
		item: {
			type: "message", id,
			content: [{
				type: "output_text", text,
				annotations: [{ type: "url_citation", url, text: "docs", start_index: 4, end_index: 8 }],
			}],
		},
	});
	const displayed = collector.apply(source);
	assert.ok(displayed);
	const block = displayed.content[0] as MpepWebSearchTextContent;
	assert.equal(block.text, `See [docs](${url})`);
	assert.equal(block.mpepWebSearch?.sourceText, text);
	return { displayed, source };
}

function transcript(answer: AssistantMessage): Message[] {
	return [
		{
			role: "system", timestamp: 0, content: "Base", sections: { mode: "initial" },
			toolsAdded: [{ name: "lookup", description: "Look up", parameters: { type: "object" } }],
		},
		{ role: "user", timestamp: 1, content: "Question" },
		answer,
		{
			role: "toolResult", timestamp: 3, toolCallId: "call_1", toolName: "lookup", isError: false,
			content: [{ type: "text", text: "Result" }],
		},
		{ role: "system", timestamp: 4, content: [{ type: "text", text: "Later" }], sections: { mode: "later" } },
		fauxAssistantMessage("Done", { timestamp: 5 }),
		{
			role: "system", timestamp: 6, content: "", toolsRemoved: [{ name: "lookup" }],
			toolsAdded: [{ name: "check", description: "Check", parameters: { type: "object" } }],
		},
		{ role: "user", timestamp: 7, content: "Follow-up" },
	];
}

test("search context: restore signed text only for the request, preserving prompt and tool updates in place", async () => {
	const { displayed, source } = citedAnswer();
	const history = transcript(displayed);
	const snapshot = structuredClone(history);
	const projected = await project(history, search);
	assert.deepEqual(history, snapshot);
	assert.deepEqual(projected.find(message => message.role === "assistant"), source);
	assert.deepEqual(projected, transcript(source));
});

test("search context: normal citation replay does not add a system message or alter a lone prompt", async () => {
	const { displayed, source } = citedAnswer();
	const history = transcript(displayed).slice(0, 4);
	const expected = transcript(source).slice(0, 4);
	assert.deepEqual(await project(history, search), expected);
	assert.deepEqual(await project(history.slice(1), search), expected.slice(1));
});

test("search context: no citation leaves Pi's request array and all messages unchanged", async () => {
	const history = transcript(citedAnswer().source);
	let before: ContextEvent["messages"] | undefined;
	const projected = await project(history, pi => {
		pi.on("context_with_system", event => { before = event.messages; });
	}, search);
	assert.equal(projected, before);
	assert.deepEqual(projected, history);
});

test("search context: ordinary hooks see the display copy, and a shallow list copy preserves the system timeline", async () => {
	const { displayed, source } = citedAnswer();
	const history = transcript(displayed);
	let seen: ContextEvent["messages"] | undefined;
	const projected = await project(history, search, pi => {
		pi.on("context", event => {
			seen = structuredClone(event.messages);
			return { messages: event.messages.slice() };
		});
	});
	assert.deepEqual(seen, history.filter(message => message.role !== "system"));
	assert.deepEqual(projected, transcript(source));
});

test("search context: a separate context edit or an unsupported transport can still fold system messages", async () => {
	const { displayed, source } = citedAnswer();
	const history = transcript(displayed);
	const baseline = await project(history);
	assert.deepEqual(baseline, history);
	const request = normalizeContext({ messages: convertToLlm(baseline) });
	assert.deepEqual(resolveTranscript(request, true).messages, history);
	const head = getCurrentSystemMessage(history);
	assert.deepEqual(resolveTranscript(request, false).messages, [head, ...history.filter(m => m.role !== "system")]);

	const extra: Message = { role: "user", timestamp: 8, content: "Added by another extension" };
	const append: ExtensionFactory = pi => {
		pi.on("context", event => ({ messages: [...event.messages, extra] }));
	};
	const edited = await project(history, append);
	assert.deepEqual(edited, [...resolveTranscript(request, false).messages, extra]);
	const projected = await project(history, search, append);
	assert.deepEqual(projected, [head, ...transcript(source).filter(m => m.role !== "system"), extra]);
});
