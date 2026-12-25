import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import type { BtwRequest, BtwResult, BtwSnapshot } from "../../../mpep/btw/core/contracts.ts";
import { BtwSession } from "../../../mpep/btw/core/session.ts";

/** The fake deliberately ignores abort. Late events must be harmless even if
 * the producer is still unwinding while another question is being answered. */
function adapter() {
	const calls: { request: BtwRequest; result: PromiseWithResolvers<BtwResult> }[] = [];
	let captures = 0;
	let releases = 0;
	const capture = (): BtwSnapshot => {
		captures++;
		return Object.freeze({
			respond(request: BtwRequest) {
				const result = Promise.withResolvers<BtwResult>();
				calls.push({ request, result });
				return result.promise;
			},
			release() { releases++; },
		});
	};
	return { calls, capture, counts: () => [captures, releases] };
}

const unexpected = () => assert.fail("unexpected confirmation");

test("BTW1: only Send submits; literal text and immutable exchanges stay separate from the next draft", async () => {
	const fake = adapter();
	let paints = 0;
	const chat = new BtwSession(() => paints++);
	await chat.toggle(fake.capture);
	chat.setDraft("  \n");
	assert.equal(chat.send(), false);
	const question = "/compact\n  a literal question  ";
	chat.setDraft(question);
	assert.equal(fake.calls.length, 0);
	assert.equal(chat.send(), true);
	const { request, result } = fake.calls[0];
	assert.equal(request.question, question);
	assert.deepEqual(request.history, []);
	assert.deepEqual(Object.keys(request).sort(), ["history", "onDelta", "question", "signal"]);
	assert.equal(chat.state.draft, "");
	request.onDelta("part");
	const firstFrame = chat.state;
	const before = paints;
	request.onDelta("ial");
	assert.equal(paints, before + 1);
	assert.equal(firstFrame.generating?.answer, "part");
	assert.equal(chat.state.generating?.answer, "partial");
	assert.ok(Object.isFrozen(firstFrame) && Object.isFrozen(firstFrame.generating));
	chat.setDraft("next");
	assert.equal(chat.send(), false);
	await chat.toggle(fake.capture);
	assert.equal(chat.state.open, false);
	assert.equal(request.signal.aborted, false);
	request.onDelta(" hidden");
	assert.equal(chat.state.generating?.answer, "partial hidden");
	result.resolve({ kind: "done", text: "full answer" });
	await tick();
	assert.equal(chat.state.open, false);
	assert.equal(fake.calls.length, 1);
	assert.equal(chat.state.draft, "next");
	assert.equal(chat.send(), false);
	await chat.toggle(fake.capture);
	assert.deepEqual(fake.counts(), [1, 0]);
	assert.ok(Object.isFrozen(chat.state.turns) && Object.isFrozen(chat.state.turns[0]));
	assert.deepEqual(chat.state.turns, [{ question, answer: "full answer", outcome: "done" }]);
	chat.send();
	const second = fake.calls[1];
	assert.equal(second.request.question, "next");
	assert.deepEqual(second.request.history, [{ question, answer: "full answer" }]);
	assert.ok(Object.isFrozen(second.request.history) && Object.isFrozen(second.request.history[0]));
	request.onDelta("late");
	assert.equal(chat.state.generating?.answer, "");
	second.result.resolve({ kind: "done", text: "final" });
	await tick();
	chat.escape();
	assert.equal(chat.state.open, false);
	assert.equal(chat.state.turns.length, 2);
	chat.dispose();
	assert.deepEqual(fake.counts(), [1, 1]);
});

test("BTW1: Escape fences synchronous abort output and a late success even for identical questions", async () => {
	const fake = adapter();
	const chat = new BtwSession();
	await chat.toggle(fake.capture);
	chat.setDraft("same");
	chat.send();
	const first = fake.calls[0];
	first.request.onDelta("visible");
	first.request.signal.addEventListener("abort", () => first.request.onDelta("late abort"));
	chat.setDraft("same");
	chat.escape();
	assert.ok(first.request.signal.aborted && chat.state.open);
	assert.equal(chat.state.draft, "same");
	assert.deepEqual(chat.state.turns, [{ question: "same", answer: "visible", outcome: "cancelled" }]);
	assert.equal(chat.send(), true);
	const second = fake.calls[1];
	assert.deepEqual(second.request.history, []);
	second.request.onDelta("new");
	const view = chat.state;
	first.request.onDelta("old");
	first.result.resolve({ kind: "done", text: "late success" });
	await tick();
	assert.equal(chat.state, view);
	assert.equal(second.request.signal.aborted, false);
	chat.dispose();
	assert.equal(second.request.signal.aborted, true);
});

for (const next of ["", "do not replace me"]) {
	test(`BTW1: an oversized question is preserved without trimming or retry (new draft=${!!next})`, async () => {
		const fake = adapter();
		const chat = new BtwSession();
		await chat.toggle(fake.capture);
		const question = "  中文😀\n".repeat(12_000);
		chat.setDraft(question);
		chat.send();
		chat.setDraft(next);
		assert.equal(fake.calls[0].request.question, question);
		fake.calls[0].result.resolve({ kind: "too-long" });
		await tick();
		assert.equal(chat.state.draft, next || question);
		assert.equal(chat.state.turns[0].question, question);
		assert.equal(chat.state.turns[0].outcome, "too-long");
		assert.equal(fake.calls.length, 1);
		chat.setDraft("shorter");
		chat.send();
		assert.deepEqual(fake.calls[1].request.history, []);
		chat.dispose();
	});
}

test("BTW1: failed capture is not retried by toggles; exceptions and private adapter fields stay private", async () => {
	const chat = new BtwSession();
	const marker = "synthetic-private-data";
	const fail = (): never => { throw new Error(marker); };
	await chat.toggle(() => undefined);
	assert.equal(chat.state.background, "unavailable");
	chat.setDraft("ignored");
	assert.equal(chat.send(), false);
	let attempts = 0;
	const retry = () => { attempts++; return undefined; };
	await chat.toggle(retry);
	await chat.toggle(retry);
	assert.equal(attempts, 0);
	assert.equal(await chat.refresh(fail, unexpected), "unavailable");
	let calls = 0;
	const snapshot = {
		privateInput: marker,
		respond(request: BtwRequest) {
			if (++calls === 1) fail();
			request.onDelta("permitted");
			return Promise.reject(new Error(marker));
		},
		release() {},
	};
	assert.equal(await chat.refresh(() => snapshot, unexpected), "updated");
	for (const question of ["first", "second"]) {
		chat.setDraft(question);
		chat.send();
		await tick();
		assert.equal(chat.state.turns.at(-1)?.outcome, "failed");
	}
	assert.equal(calls, 2);
	assert.equal(chat.state.turns[1].answer, "permitted");
	assert.equal(JSON.stringify(chat.state).includes(marker), false);
	assert.deepEqual(Reflect.ownKeys(chat), []);
	chat.dispose();
});

test("BTW1: only a usable replacement can request consent; refusal and errors leave the live answer untouched", async () => {
	const old = adapter();
	const next = adapter();
	const chat = new BtwSession();
	await chat.toggle(old.capture);
	chat.setDraft("active");
	chat.send();
	const first = old.calls[0];
	first.request.onDelta("partial");
	chat.setDraft("next");
	const original = chat.state;
	let prompts = 0;
	const decline = () => { prompts++; return false; };
	assert.equal(await chat.refresh(() => undefined, decline), "unavailable");
	assert.equal(await chat.refresh(async () => { throw new Error("offline"); }, decline), "unavailable");
	assert.equal(prompts, 0);
	assert.equal(await chat.refresh(next.capture, decline), "declined");
	assert.equal(prompts, 1);
	assert.equal(await chat.refresh(next.capture, async () => { throw new Error("dismissed"); }), "declined");
	assert.deepEqual(next.counts(), [2, 2]);
	assert.deepEqual(old.counts(), [1, 0]);
	assert.equal(first.request.signal.aborted, false);
	assert.equal(chat.state, original);
	first.request.onDelta(" continued");
	assert.equal(chat.state.generating?.answer, "partial continued");
	chat.dispose();
});

test("BTW1: blank refresh is direct; draft, history and active answer each require independent consent", async () => {
	const old = adapter();
	const fresh = adapter();
	const chat = new BtwSession();
	await chat.toggle(old.capture);
	assert.equal(await chat.refresh(old.capture, unexpected), "updated");
	assert.deepEqual(old.counts(), [2, 1]);
	chat.setDraft("only draft");
	assert.equal(await chat.refresh(fresh.capture, () => false), "declined");
	chat.send();
	assert.equal(await chat.refresh(fresh.capture, () => false), "declined");
	old.calls[0].result.resolve({ kind: "done", text: "only history" });
	await tick();
	assert.equal(await chat.refresh(fresh.capture, () => false), "declined");
	const pending = Promise.withResolvers<boolean>();
	const refresh = chat.refresh(fresh.capture, () => pending.promise);
	await tick();
	assert.deepEqual(fresh.counts(), [4, 3]);
	pending.resolve(true);
	assert.equal(await refresh, "updated");
	assert.deepEqual(old.counts(), [2, 2]);
	assert.deepEqual(chat.state.turns, []);
	chat.dispose();
	assert.deepEqual(fresh.counts(), [4, 4]);
});

test("BTW1: success replaces the entire generation; stale text and failure cannot affect its successor", async () => {
	const old = adapter();
	const next = adapter();
	const chat = new BtwSession();
	await chat.toggle(old.capture);
	chat.setDraft("previous");
	chat.send();
	const first = old.calls[0];
	first.request.onDelta("previous output");
	chat.setDraft("previous draft");
	assert.equal(await chat.refresh(next.capture, () => true), "updated");
	assert.ok(first.request.signal.aborted);
	assert.deepEqual(old.counts(), [1, 1]);
	assert.equal(chat.state.draft, "");
	assert.equal(chat.state.generating, undefined);
	assert.deepEqual(chat.state.turns, []);
	chat.setDraft("new question");
	chat.send();
	assert.deepEqual(next.calls[0].request.history, []);
	next.calls[0].request.onDelta("new answer");
	const current = chat.state;
	first.request.onDelta("obsolete");
	first.result.reject(new Error("obsolete failure"));
	await tick();
	assert.equal(chat.state, current);
	chat.dispose();
});

test("BTW1: an obsolete confirmation cannot erase a later edit, even when the draft becomes identical", async () => {
	const fake = adapter();
	const chat = new BtwSession();
	await chat.toggle(fake.capture);
	chat.setDraft("A");
	const decision = Promise.withResolvers<boolean>();
	const asked = Promise.withResolvers<AbortSignal>();
	const refresh = chat.refresh(fake.capture, signal => {
		asked.resolve(signal);
		return decision.promise;
	});
	const signal = await asked.promise;
	chat.setDraft("B");
	chat.setDraft("A");
	assert.ok(signal.aborted);
	assert.deepEqual(fake.counts(), [2, 1]);
	decision.resolve(true);
	assert.equal(await refresh, "stale");
	assert.equal(chat.state.draft, "A");
	chat.dispose();
	assert.deepEqual(fake.counts(), [2, 2]);
});

test("BTW1: retiring during the opening notification cannot capture into a dead binding", async () => {
	const fake = adapter();
	const chat = new BtwSession(() => chat.dispose());
	await chat.toggle(fake.capture);
	assert.equal(chat.state.background, "empty");
	assert.deepEqual(fake.counts(), [0, 0]);
});

test("BTW1: a refresh cannot erase an answer that completed while the decision was outstanding", async () => {
	const fake = adapter();
	const chat = new BtwSession();
	await chat.toggle(fake.capture);
	chat.setDraft("active");
	chat.send();
	const decision = Promise.withResolvers<boolean>();
	const refresh = chat.refresh(fake.capture, () => decision.promise);
	await tick();
	fake.calls[0].result.resolve({ kind: "done", text: "finished" });
	await tick();
	assert.deepEqual(fake.counts(), [2, 1]);
	decision.resolve(true);
	assert.equal(await refresh, "stale");
	assert.equal(chat.state.turns[0].answer, "finished");
	chat.dispose();
});

test("BTW1: late samples and confirmations are released exactly once across refresh, reset and disposal", async () => {
	const fake = adapter();
	const chat = new BtwSession();
	const late = Promise.withResolvers<BtwSnapshot>();
	let first!: AbortSignal;
	const opened = chat.toggle(signal => { first = signal; return late.promise; });
	assert.equal(chat.state.background, "loading");
	assert.equal(await chat.refresh(fake.capture, unexpected), "updated");
	assert.ok(first.aborted);
	chat.setDraft("keep");
	late.resolve(fake.capture());
	await opened;
	assert.equal(chat.state.draft, "keep");
	assert.deepEqual(fake.counts(), [2, 1]);

	const decision = Promise.withResolvers<boolean>();
	const refresh = chat.refresh(fake.capture, () => decision.promise);
	await tick();
	chat.reset();
	assert.deepEqual(fake.counts(), [3, 3]);
	assert.equal(chat.state.background, "empty");
	await chat.toggle(fake.capture);
	chat.setDraft("new session");
	decision.resolve(true);
	assert.equal(await refresh, "stale");
	assert.equal(chat.state.draft, "new session");

	const final = Promise.withResolvers<BtwSnapshot>();
	const replacing = chat.refresh(() => final.promise, unexpected);
	chat.dispose();
	chat.dispose();
	final.resolve(fake.capture());
	assert.equal(await replacing, "stale");
	await chat.toggle(fake.capture);
	assert.deepEqual(fake.counts(), [5, 5]);
	assert.equal(chat.state.open, false);
});
