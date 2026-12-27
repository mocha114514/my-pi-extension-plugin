import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import type { BtwCapture, BtwRequest, BtwResult, BtwSnapshot } from "../../../mpep/btw/core/contracts.ts";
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
	assert.equal(fake.calls.length, 1);
	assert.equal(chat.state.draft, "next");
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

test("BTW1: rewind targets the exact turn, never an active reply, a draft or a stale generation", async () => {
	const fake = adapter();
	const chat = new BtwSession();
	await chat.toggle(fake.capture);
	for (const answer of ["one", "two"]) {
		chat.setDraft("same");
		chat.send();
		fake.calls.at(-1)!.result.resolve({ kind: "done", text: answer });
		await tick();
	}
	const [first, second] = chat.state.turns;
	chat.setDraft(" ");
	assert.equal(chat.rewind(first), false);
	assert.equal(chat.state.draft, " ");
	chat.setDraft("");
	assert.equal(chat.rewind(second), true);
	assert.deepEqual(chat.state.turns, [first]);
	assert.ok(Object.isFrozen(chat.state.turns));
	assert.equal(chat.state.draft, "same");
	chat.send();
	assert.equal(chat.rewind(first), false);
	assert.deepEqual(fake.calls[2].request.history, [{ question: "same", answer: "one" }]);
	chat.escape();
	assert.equal(chat.rewind(second), false);
	assert.deepEqual(fake.counts(), [1, 0]);

	await chat.refresh(fake.capture, () => true);
	chat.setDraft("same");
	chat.send();
	chat.escape();
	assert.equal(chat.rewind(first), false);
	assert.equal(chat.state.turns.length, 1);
	chat.dispose();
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

test("BTW1: reopening retries an unavailable background without duplicating a pending capture", async () => {
	const fake = adapter();
	const chat = new BtwSession();
	await chat.toggle(() => undefined);
	assert.equal(chat.state.background, "unavailable");

	await chat.toggle(fake.capture);
	assert.equal(chat.state.open, false);
	const retry = Promise.withResolvers<BtwSnapshot>();
	const reopening = chat.toggle(() => retry.promise);
	assert.equal(chat.state.open, true);
	assert.equal(chat.state.background, "loading");

	await chat.toggle(fake.capture);
	await chat.toggle(fake.capture);
	assert.deepEqual(fake.counts(), [0, 0]);
	retry.resolve(fake.capture());
	await reopening;
	assert.equal(chat.state.open, true);
	assert.equal(chat.state.background, "ready");
	assert.deepEqual(fake.counts(), [1, 0]);
	assert.equal(fake.calls.length, 0);
	chat.dispose();
});

test("BTW1: exceptions and private adapter fields stay private", async () => {
	const chat = new BtwSession();
	const marker = "synthetic-private-data";
	const fail = (): never => { throw new Error(marker); };
	await chat.toggle(() => undefined);
	assert.equal(chat.state.background, "unavailable");
	chat.setDraft("ignored");
	assert.equal(chat.send(), false);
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

// Wait for the actual confirmation callback, not merely the start of capture.
async function pendingRefresh(chat: BtwSession, capture: BtwCapture) {
	const asked = Promise.withResolvers<AbortSignal>();
	const decision = Promise.withResolvers<boolean>();
	const refresh = chat.refresh(capture, signal => {
		asked.resolve(signal);
		return decision.promise;
	});
	return { signal: await asked.promise, decide: decision.resolve, refresh };
}

for (const count of [0, 1, 4]) {
	for (const approve of [true, false]) {
		test(`BTW1: refresh during the same answer (deltas=${count}, approve=${approve})`, async () => {
			const old = adapter();
			const next = adapter();
			let renders = 0;
			const chat = new BtwSession(() => renders++);
			await chat.toggle(old.capture);
			chat.setDraft("question");
			chat.send();
			const first = old.calls[0];
			first.request.onDelta("visible");
			chat.setDraft("next draft");
			const prompt = await pendingRefresh(chat, next.capture);
			const before = renders;
			for (let i = 1; i <= count; i++) {
				first.request.onDelta("+");
				await tick();
				assert.equal(chat.state.generating?.answer, "visible" + "+".repeat(i));
				assert.equal(renders, before + i);
			}
			assert.equal(prompt.signal.aborted, false);
			assert.equal(first.request.signal.aborted, false);
			assert.deepEqual(next.counts(), [1, 0]);
			prompt.decide(approve);
			assert.equal(await prompt.refresh, approve ? "updated" : "declined");
			assert.equal(first.request.signal.aborted, approve);
			assert.deepEqual(old.counts(), [1, Number(approve)]);
			assert.deepEqual(next.counts(), [1, Number(!approve)]);
			if (approve) {
				assert.equal(chat.state.generating, undefined);
				assert.equal(chat.state.draft, "");
				assert.deepEqual(chat.state.turns, []);
			} else {
				first.request.onDelta("!");
				assert.equal(chat.state.generating?.answer, "visible" + "+".repeat(count) + "!");
				assert.equal(chat.state.draft, "next draft");
			}
			chat.dispose();
		});
	}
}

for (const change of ["stop", "send", "collapse", "refresh"] as const) {
	test(`BTW1: a late approval cannot cross ${change} into a new decision or answer`, async () => {
		const fake = adapter();
		const chat = new BtwSession();
		await chat.toggle(fake.capture);
		chat.setDraft("same");
		if (change !== "send") chat.send();
		const old = await pendingRefresh(chat, fake.capture);
		if (change === "stop") chat.escape();
		if (change === "send") chat.send();
		if (change === "collapse") chat.collapse();
		if (change !== "refresh") assert.ok(old.signal.aborted);

		// Restore the same appearance without restoring the old authority.
		if (change === "stop") {
			chat.setDraft("same");
			chat.send();
		}
		if (change === "collapse") await chat.toggle(fake.capture);
		const current = await pendingRefresh(chat, fake.capture);
		assert.ok(old.signal.aborted);
		fake.calls.at(-1)!.request.onDelta("live");
		const view = chat.state;
		old.decide(true);
		assert.equal(await old.refresh, "stale");
		assert.equal(chat.state, view);
		assert.equal(current.signal.aborted, false);
		assert.equal(fake.calls.at(-1)!.request.signal.aborted, false);
		current.decide(false);
		assert.equal(await current.refresh, "declined");
		chat.dispose();
		assert.deepEqual(fake.counts(), [3, 3]);
	});
}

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
