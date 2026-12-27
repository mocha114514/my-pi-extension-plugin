import assert from "node:assert/strict";
import test from "node:test";
import { foreground, human, text } from "./interactive-host.mjs";

function assertPair(messages, notice, prompt = human) {
	const users = messages.filter(m => m.role === "user").map(text);
	assert.equal(users.filter(s => s === notice).length, 1);
	assert.equal(users.filter(s => s === prompt).length, 1);
	assert.equal(users.indexOf(notice) + 1, users.indexOf(prompt));
}

test("TUI: a queued Enter shares the first request with the visible completion notice", async t => {
	const { calls, inputs, tail, notice } = await foreground(t);
	assert.equal(calls.length - 1, 1, "no extra model call for the notice");
	assertPair(calls[1], notice);
	assert.deepEqual(calls[1].slice(-2).map(m => [m.role, text(m)]), [["user", notice], ["user", human]]);
	assert.deepEqual(inputs, ["interactive", "interactive"]);
	const entries = tail.filter(e => e.type === "custom_message" || e.message?.role === "user");
	assert.equal(entries.length, 2);
	const [user, completion] = entries;
	assert.deepEqual(user.message.content, [{ type: "text", text: human }]);
	assert.equal(completion.type, "custom_message");
	assert.equal(completion.display, true);
	assert.equal(completion.content, notice);
	assert.equal(completion.details.userId, user.id);
});

for (const scenario of ["empty", "withdraw", "handled", "fail", "replaced"]) {
	test(`TUI: ${scenario} keeps the original wake without an orphan`, async t => {
		const { calls, inputs, tail, notice, failed } = await foreground(t, {
			scenario,
			configure(api, { compacted }) {
				if (scenario !== "replaced") return;
				api.on("input", event => {
					if (compacted() && event.source === "interactive") {
						return { action: "transform", text: event.text, images: [] };
					}
				});
			},
		});
		assert.equal(failed, scenario === "fail");
		assert.equal(inputs.filter(source => source === "extension").length, 1);
		assert.equal(calls.length - 1, scenario === "replaced" ? 2 : 1);
		assert.equal(tail.some(entry => entry.type === "custom_message"), false);
		const users = tail.filter(e => e.message?.role === "user").map(e => text(e.message));
		assert.deepEqual(users, scenario === "replaced" ? [human, notice] : [notice]);
		assert.equal(text(calls.at(-1).at(-1)), notice);
	});
}

for (const scenario of ["slow", "multiple"]) {
	test(`TUI: ${scenario} preserves input order and other start messages`, async t => {
		const { calls, notice, tail } = await foreground(t, {
			scenario,
			configure(api, { compacted }) {
				api.on("before_agent_start", () => {
					if (compacted()) return { message: { customType: "independent", content: "background", display: false } };
				});
			},
		});
		assertPair(calls[1], notice);
		assert.equal(calls.length, 2);
		const users = tail.filter(e => e.message?.role === "user").map(e => text(e.message));
		assert.deepEqual(users, scenario === "multiple" ? [human, "second"] : [human]);
		assert.equal(calls[1].filter(m => text(m) === "background").length, 1);
	});
}

for (const source of ["old preflight", "custom notification"]) {
	test(`TUI: an intercepted user cannot donate the wake: ${source}`, async t => {
		const pending = Promise.withResolvers();
		const old = source === "old preflight";
		const { tail, calls, notice } = await foreground(t, {
			configure(api, { calls, compacted }) {
				// Same text, different submission. Hold the extension's preflight
				// across the cut until the TUI input is explicitly handled.
				api.on("turn_end", () => {
					if (old && calls.length === 1) api.sendUserMessage(human, { deliverAs: "followUp" });
				});
				api.on("input", event => {
					if (old && !compacted() && event.source === "extension") return pending.promise;
					if (!compacted() || event.source !== "interactive") return;
					if (old) pending.resolve();
					else api.sendMessage({ customType: "independent", content: human, display: false },
						{ triggerTurn: true, deliverAs: "steer" });
					return { action: "handled" };
				});
			},
		});
		assert.equal(calls.length, 3);
		assert.equal(text(calls[1].at(-1)), human);
		assert.equal(text(calls[2].at(-1)), notice);
		assert.deepEqual(tail.filter(e => e.message?.role === "user").map(e => text(e.message)),
			old ? [human, notice] : [notice]);
	});
}

test("TUI: a previous handled input cannot disable later merges in this session", async t => {
	const { calls, notice } = await foreground(t, {
		configure(api, { calls }) {
			api.on("turn_end", () => {
				if (calls.length === 1) api.sendUserMessage("unrelated", { deliverAs: "followUp" });
			});
			api.on("input", event => {
				if (event.source === "extension" && calls.length === 1) return { action: "handled" };
			});
		},
	});
	assert.equal(calls.length, 2);
	assertPair(calls[1], notice);
});

test("TUI: reload, user edit, cut at notice and later summaries cannot replay a stranded wake", async t => {
	const { calls, manager, notice, session, preparations, tail } = await foreground(t, {
		keepRecentTokens: 24,
		configure(api, { calls, manager }) {
			api.on("turn_end", () => {
				if (calls.length !== 3) return;
				const entry = manager.getBranch().find(e => e.type === "custom_message");
				return { entries: [{ type: "context_edit", targetId: entry.details.userId, replacement: { content: "edited" } }] };
			});
		},
	});
	const completion = tail.find(e => e.type === "custom_message");
	await session.reload();
	await session.prompt("next");
	assertPair(calls[2], notice);
	await session.prompt("again");
	assertPair(calls[3], notice, "edited");
	assert.equal(calls[3].some(m => text(m) === human), false);
	await session.compact();
	assert.equal(preparations[1].firstKeptEntryId, completion.id);
	assert.deepEqual(preparations[1].messagesToSummarize.slice(-2).map(text), [notice, "edited"]);
	assert.equal(manager.getEntry(completion.details.userId).message.content[0].text, human);
	await session.reload();
	await session.prompt("after cut");
	assert(!calls[4].some(m => text(m) === notice));
	await session.prompt("advance the next cut past the retained plugin notice".repeat(3));
	await session.compact();
	assert(!preparations[2].messagesToSummarize.some(m => text(m) === notice));
	assert(!preparations[2].turnPrefixMessages.some(m => text(m) === notice));
});

test("TUI: a split at the assistant keeps both inputs together in the turn prefix", async t => {
	const { notice, session, preparations } = await foreground(t);
	await session.compact();
	assert(preparations[1].isSplitTurn);
	assert.deepEqual(preparations[1].turnPrefixMessages.map(text), [notice, human]);
	assert(!preparations[1].messagesToSummarize.some(m => [human, notice].includes(text(m))));
});

test("TUI: a whole pair summarized as history is projected in request order", async t => {
	const { notice, session, preparations } = await foreground(t);
	await session.prompt("next");
	await session.compact();
	const history = preparations[1].messagesToSummarize.map(text);
	assert.deepEqual(history.slice(-3), [notice, human, "reply 2"]);
	assert.deepEqual(preparations[1].turnPrefixMessages.map(text), ["next"]);
});

test("TUI: omitting the linked user hides only its own notice, even beside identical prose", async t => {
	const { calls, notice, session } = await foreground(t, {
		configure(api, { calls, manager }) {
			api.on("turn_end", () => {
				if (calls.length !== 3) return;
				const entry = manager.getBranch().find(e => e.type === "custom_message");
				return { entries: [{ type: "context_edit", targetId: entry.details.userId, replacement: null }] };
			});
		},
	});
	await session.prompt(notice);
	assert.equal(calls[2].filter(m => text(m) === notice).length, 2);
	await session.prompt("after omission");
	assert.equal(calls[3].filter(m => text(m) === notice).length, 1);
	assert(!calls[3].some(m => text(m) === human));
});

test("TUI: an earlier attachment transform and a later independent follow-up survive", async t => {
	const attachment = Object.freeze({ type: "image", mimeType: "image/png", data: "AQIDBA==" });
	const { calls, notice, tail } = await foreground(t, {
		attachment,
		configure(api, { compacted }) {
			api.on("before_agent_start", () => {
				if (compacted()) api.sendUserMessage("independent", { deliverAs: "followUp" });
			});
		},
	});
	assert.equal(calls.length, 3);
	assertPair(calls[1], notice);
	assertPair(calls[2], notice);
	assert.equal(text(calls[2].at(-1)), "independent");
	const expected = [{ type: "text", text: human }, attachment];
	assert.deepEqual(calls[1].at(-1).content, expected);
	assert.deepEqual(tail.find(e => e.message?.role === "user").message.content, expected);
});

test("TUI: a steer already processed before compaction cannot replace the wake", async t => {
	const { calls, notice, tail } = await foreground(t, {
		scenario: "empty",
		configure(api, { calls }) {
			api.on("turn_end", () => {
				if (calls.length === 1) api.sendUserMessage("earlier", { deliverAs: "steer" });
			});
		},
	});
	assert.equal(calls.length, 3);
	assert.equal(text(calls[1].at(-1)), "earlier");
	assert.equal(text(calls[2].at(-1)), notice);
	assert.deepEqual(tail.filter(e => e.message?.role === "user").map(e => text(e.message)), [notice]);
});
