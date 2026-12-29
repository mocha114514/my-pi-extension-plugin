import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { askReplyPrompt, askResultDetails, createAskCard, createAskChannel } from "../../mpep/shared/ask.ts";
import { hasUnansweredAsk } from "../../mpep/subagent/rpc/ask-submission.ts";
import { framePrompt, framePromptSeal, frameTaskSteer, observeCommandWork, readCommandWork } from "../../mpep/subagent/rpc/command-work.ts";

type Receipt = "started" | "queued" | "handled";
type PromptOptions = {
	source: string;
	streamingBehavior?: string;
	expandPromptTemplates?: boolean;
	preflightResult?(value: Receipt): void;
};

/** Exercise the child wrapper at the actual Pi prompt boundary, with no RPC process. */
function replyFixture() {
	const token = `guard:${randomUUID()}`;
	const channel = createAskChannel();
	const manager = {};
	const calls: { text: string; options: PromptOptions }[] = [];
	const notices: string[] = [];
	let emit!: (event: object) => void;
	let action: (options: PromptOptions) => Promise<void> = async () => {};
	const session = {
		isIdle: true, pendingMessageCount: 0, sessionManager: manager,
		agent: { hasQueuedMessages: () => false },
		subscribe(listener: typeof emit) { emit = listener; },
		async prompt(text: string, options: PromptOptions) {
			if (text === "root") return;
			calls.push({ text, options });
			await action(options);
		},
		async sendCustomMessage() {},
	};
	observeCommandWork(session as unknown as AgentSession, token, message => notices.push(message), channel);
	let id = randomUUID();
	return {
		calls, notices, manager, session,
		setAction(next: typeof action) { action = next; },
		async begin() {
			id = randomUUID();
			await session.prompt(framePrompt(token, id, "root"), { source: "rpc", streamingBehavior: "followUp" });
			return id;
		},
		ask(card: ReturnType<typeof createAskCard>, route = channel) {
			emit({ type: "tool_execution_end", toolName: "ask", isError: false, result: { details: askResultDetails(route, card) } });
		},
		consume(text: string) { emit({ type: "message_start", message: { role: "user", content: text } }); },
		async steer(text: string, promptId = id, frame = framePrompt) {
			let receipt: Receipt | undefined;
			await session.prompt(frame(token, promptId, text), {
				source: "rpc", streamingBehavior: "steer", preflightResult: value => { receipt = value; },
			});
			return receipt;
		},
		async seal() {
			let receipt: Receipt | undefined;
			await session.prompt(framePromptSeal(token, id), { source: "rpc", preflightResult: value => { receipt = value; } });
			return receipt;
		},
	};
}

for (const disposition of ["queued", "started"] as const) {
	test(`parallel and late retries reuse one real ${disposition} receipt without extra work or consumption`, async () => {
		const run = replyFixture();
		await run.begin();
		const first = createAskCard("private question");
		const second = createAskCard("another question");
		const answer = askReplyPrompt("subagent supervisor", first, "private answer").message;
		const conflict = askReplyPrompt("subagent supervisor", first, "different").message;
		run.ask(first);
		run.ask(second);
		const gate = Promise.withResolvers<void>();
		run.setAction(async options => {
			await gate.promise;
			options.preflightResult?.(disposition);
		});
		const sending = run.steer(answer);
		const before = run.notices.length;
		await assert.rejects(run.steer(answer), /awaiting confirmation/);
		await assert.rejects(run.steer(conflict), /different answer/);
		assert.equal(run.notices.length, before);
		assert.equal(run.calls.length, 1);
		gate.resolve();
		assert.equal(await sending, disposition);
		run.ask(first); // A repeated tool result cannot erase the receipt.
		const accepted = run.notices.length;
		assert.equal(await run.steer(answer), disposition);
		await assert.rejects(run.steer(conflict), /different answer/);
		assert.equal(run.notices.length, accepted);
		assert.equal(run.calls.length, 1);
		run.consume(answer);
		assert.equal(await run.steer(answer), disposition);
		run.consume(answer);
		assert.equal(hasUnansweredAsk(run.manager), true, "one question must not consume another's credit");
		const other = askReplyPrompt("subagent supervisor", second, "private answer").message;
		assert.equal(await run.steer(other), disposition);
		assert.equal(run.calls.length, 2);
		run.consume(other);
		assert.equal(hasUnansweredAsk(run.manager), false);
		assert.equal(await run.seal(), "handled");
		await assert.rejects(run.steer(answer), /sealed/);
		assert.doesNotMatch(run.notices.join(""), /private answer|private question/);
	});
}

test("only an authenticated, canonical parent reply to an observed question can claim it", async () => {
	const run = replyFixture();
	await run.begin();
	const card = createAskCard("what?\nwith punctuation");
	const answer = askReplyPrompt("subagent supervisor", card, "yes").message;
	run.ask(card, createAskChannel());
	await assert.rejects(run.steer(answer), /observed question/);
	run.ask(card);
	await assert.rejects(run.steer(askReplyPrompt("elsewhere", card, "yes").message), /observed question/);
	await assert.rejects(run.steer(askReplyPrompt("subagent supervisor", { ...card, question: "changed" }, "yes").message), /observed question/);
	assert.equal(run.calls.length, 0);
	await run.session.prompt(answer, { source: "rpc", streamingBehavior: "steer" });
	await run.session.prompt(answer, { source: "extension", streamingBehavior: "steer" });
	await run.steer("ordinary text" + answer.slice(answer.indexOf("\n")), undefined, frameTaskSteer);
	const broken = answer.slice(0, -1);
	await assert.rejects(run.steer(broken), /^Error: Malformed Ask reply[.]$/);
	run.consume(answer);
	assert.equal(hasUnansweredAsk(run.manager), true);
	run.setAction(async options => { options.preflightResult?.("started"); });
	assert.equal(await run.steer(answer), "started");
	assert.equal(run.calls.length, 4);
});

test("quoting an exact reply as a supplement cannot reserve or consume an Ask", async () => {
	const run = replyFixture();
	await run.begin();
	const card = createAskCard("decision");
	const answer = askReplyPrompt("subagent supervisor", card, "choice").message;
	run.ask(card);
	run.setAction(async options => { options.preflightResult?.("queued"); });
	assert.equal(await run.steer(answer, undefined, frameTaskSteer), "queued");
	assert.equal(await run.steer(answer), "queued");
	assert.equal(run.calls.length, 2, "only the real reply can claim the question");
	const [supplement, reply] = run.calls;
	assert.notEqual(supplement.text, reply.text);
	assert.ok(supplement.text.endsWith(answer));
	run.consume(supplement.text);
	assert.equal(hasUnansweredAsk(run.manager), true);
	run.consume(reply.text);
	assert.equal(hasUnansweredAsk(run.manager), false);
	assert.equal(await run.steer(answer), "queued");
	assert.equal(run.calls.length, 2, "a retry reuses the real receipt");
});

test("a rejected Ask preflight can be replaced but an error after acceptance cannot unlock it", async () => {
	const run = replyFixture();
	await run.begin();
	const card = createAskCard("choice");
	run.ask(card);
	const first = askReplyPrompt("subagent supervisor", card, "private first").message;
	const second = askReplyPrompt("subagent supervisor", card, "private second").message;
	run.setAction(async () => { throw new Error(first); });
	await assert.rejects(run.steer(first), /^Error: Ask reply preflight rejected[.]$/);
	run.setAction(async options => { options.preflightResult?.("handled"); });
	assert.equal(await run.steer(first), "handled");
	run.consume(first);
	assert.equal(hasUnansweredAsk(run.manager), true);
	run.setAction(async options => { options.preflightResult?.("started"); throw new Error(second); });
	await assert.rejects(run.steer(second), /^Error: Ask reply failed after acceptance[.]$/);
	assert.equal(await run.steer(second), "started");
	await assert.rejects(run.steer(first), /different answer/);
	assert.equal(run.calls.length, 3);
	assert.doesNotMatch(run.notices.join(""), /private|choice/);
});

test("an old async rejection and its user event cannot revoke or consume the new root's identical answer", async () => {
	const run = replyFixture();
	await run.begin();
	const card = createAskCard("same question");
	const answer = askReplyPrompt("subagent supervisor", card, "same answer").message;
	run.ask(card);
	const releaseOld = Promise.withResolvers<void>();
	run.setAction(async () => {
		await releaseOld.promise;
		run.consume(answer);
		throw new Error(answer);
	});
	const old = assert.rejects(run.steer(answer), /^Error: Ask reply preflight rejected[.]$/);
	await run.begin();
	run.ask(card);
	run.setAction(async options => { options.preflightResult?.("queued"); });
	assert.equal(await run.steer(answer), "queued");
	releaseOld.resolve();
	await old;
	assert.equal(hasUnansweredAsk(run.manager), true);
	assert.equal(await run.steer(answer), "queued");
	run.consume(answer);
	assert.equal(hasUnansweredAsk(run.manager), false);
	assert.equal(run.calls.length, 2);
});

test("a deferred preflight stays unknown and its old callbacks cannot claim the next root", async () => {
	const run = replyFixture();
	const old = await run.begin();
	const card = createAskCard("shared ID");
	const answer = askReplyPrompt("subagent supervisor", card, "yes").message;
	run.ask(card);
	assert.equal(await run.steer(answer), undefined);
	await assert.rejects(run.steer(answer), /awaiting confirmation/);
	const deferred = run.calls[0]!.options;
	await run.begin();
	run.ask(card);
	await assert.rejects(run.steer(answer, old), /different or sealed/);
	assert.equal(await run.steer(answer), undefined);
	deferred.preflightResult?.("started");
	await run.session.prompt(answer, deferred);
	await assert.rejects(run.steer(answer), /awaiting confirmation/);
	run.calls[1]!.options.preflightResult?.("queued");
	assert.equal(await run.steer(answer), "queued");
	assert.equal(run.calls.length, 2);
	run.consume(answer);
	assert.equal(hasUnansweredAsk(run.manager), false);
});

test("framed answers keep the original async work and gate; queued is not model consumption", async () => {
	const channel = createAskChannel();
	const token = `guard:${randomUUID()}`;
	const id = randomUUID();
	const card = createAskCard("question");
	const answer = askReplyPrompt("subagent supervisor", card, "yes").message;
	const manager = {};
	const finishRoot = Promise.withResolvers<void>();
	const finishExtension = Promise.withResolvers<void>();
	const notices: string[] = [];
	let emit!: (event: object) => void;
	let startDerived!: () => Promise<void>;
	const session = {
		isIdle: true, pendingMessageCount: 0, sessionManager: manager,
		agent: { hasQueuedMessages: () => false },
		subscribe(listener: typeof emit) { emit = listener; },
		async prompt(text: string, options: { source: string; streamingBehavior?: string; preflightResult?(value: string): void }) {
			if (text === "original") {
				const trigger = Promise.withResolvers<void>();
				const work = trigger.promise.then(() => session.prompt("derived", { source: "extension" }));
				startDerived = () => { trigger.resolve(); return work; };
				await finishRoot.promise;
			} else if (text === "derived") await finishExtension.promise;
			else {
				assert.equal(text, answer);
				assert.equal(options.streamingBehavior, "steer");
				options.preflightResult?.("queued");
			}
		},
		async sendCustomMessage() {},
	};
	observeCommandWork(session as unknown as AgentSession, token, text => notices.push(text), channel);
	const root = session.prompt(framePrompt(token, id, "original"), { source: "rpc", streamingBehavior: "followUp" });
	const steer = (text: string, promptId = id) => session.prompt(framePrompt(token, promptId, text), {
		source: "rpc", streamingBehavior: "steer",
	});
	const seal = async () => {
		let disposition: string | undefined;
		await session.prompt(framePromptSeal(token, id), { source: "rpc", preflightResult: value => { disposition = value; } });
		return disposition;
	};
	emit({ type: "tool_execution_end", toolName: "ask", isError: false, result: { details: askResultDetails(channel, card) } });
	assert.equal(hasUnansweredAsk(manager), true);
	await assert.rejects(steer(answer, randomUUID()), /different or sealed/);
	await assert.rejects(steer("rejected"), /Malformed Ask reply/);
	await steer(answer);
	assert.deepEqual(readCommandWork(token, notices.at(-1)), { promptId: id, open: true, pending: 0, error: undefined });
	assert.equal(hasUnansweredAsk(manager), true);
	emit({ type: "message_start", message: { role: "user", content: [{ type: "text", text: answer }] } });
	assert.equal(hasUnansweredAsk(manager), false);
	finishRoot.resolve();
	await root;
	const derived = startDerived();
	await Promise.resolve();
	assert.equal(await seal(), "queued", "the steer did not orphan an earlier callback");
	finishExtension.resolve();
	await derived;
	const late = createAskCard("a late question");
	emit({ type: "tool_execution_end", toolName: "ask", isError: false, result: { details: askResultDetails(channel, late) } });
	assert.equal(await seal(), "queued", "a late tool event wins a race with the parent's idle probe");
	assert.equal(await seal(), "handled", "a cancelled registration cannot keep an idle prompt open forever");
	await assert.rejects(steer(answer), /different or sealed/);
});
