import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { askReplyPrompt, askResultDetails, createAskCard, createAskChannel } from "../../mpep/shared/ask.ts";
import { hasUnansweredAsk } from "../../mpep/subagent/rpc/ask-submission.ts";
import { framePrompt, framePromptSeal, observeCommandWork, readCommandWork } from "../../mpep/subagent/rpc/command-work.ts";

test("framed answers keep the original async work and gate; queued is not model consumption", async () => {
	const channel = createAskChannel();
	const token = `guard:${randomUUID()}`;
	const id = randomUUID();
	const card = createAskCard("question");
	const answer = askReplyPrompt("parent", card, "yes").message;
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
			else if (text === "rejected") throw new Error("preflight rejected");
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
	await assert.rejects(steer("rejected"), /preflight rejected/);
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
