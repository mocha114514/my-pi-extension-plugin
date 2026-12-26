import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import forewarn from "../../mpep/compact-forewarn/index.ts";
import { WARNING_HEADER, WARNING_TYPE } from "../../mpep/compact-forewarn/warnings.ts";
import { assistant, harness } from "../shared/compaction-fixture.ts";

test("forewarn: a marker, matching prose or a different cycle is not proof of delivery on reload", t => {
	const h = harness(t, forewarn);
	const content = `<system-reminder>\n${WARNING_HEADER}\nfixture\n</system-reminder>`;
	h.manager.appendCustomEntry("compact-forewarn", { tokens: 80_000, contextWindow: 100_000 });
	h.manager.appendMessage({ role: "user", content, timestamp: 1 });
	h.manager.appendCustomMessageEntry(WARNING_TYPE, content, false);
	h.manager.appendCustomMessageEntry(WARNING_TYPE, content, false, { forewarnVersion: 1, compactionId: "other" });
	h.manager.appendCustomMessageEntry("other", content, false, { forewarnVersion: 1, compactionId: null });
	h.emit("session_start", { reason: "reload" });
	h.usage.tokens = 80_000;
	h.emit("turn_end", { message: assistant(), toolResults: [] });
	h.emit("agent_end");
	assert.equal(h.queue.length, 1);
	assert.deepEqual(h.queue[0].details, { forewarnVersion: 1, compactionId: null, triggerTurn: false });
	assert.deepEqual(h.prompts, []);
});

for (const reason of ["manual", "threshold", "overflow", "boundary"] as const) {
	test(`forewarn: ${reason} expires only provably older warnings without rewriting the log`, t => {
		const h = harness(t, forewarn);
		h.emit("session_start");
		const warn = () => {
			h.usage.tokens = 80_000;
			h.emit("turn_end", { message: assistant(), toolResults: [] });
			h.emit("agent_end");
			assert.equal(h.queue.length, 1);
		};
		warn();
		const issued = h.queue[0];
		const first = h.manager.appendCustomMessageEntry(WARNING_TYPE, issued.content, false);
		h.flush();
		h.manager.appendCustomMessageEntry("another-plugin", issued.content, false, issued.details);
		h.manager.appendCustomMessageEntry(WARNING_TYPE, "unrelated", false);
		h.manager.appendMessage({ role: "user", content: String(issued.content), timestamp: 1 });
		const id = h.manager.appendCompaction("cut", first, 80_000);
		if (reason !== "boundary") {
			h.emit("session_compact", { compactionEntry: h.manager.getEntry(id), reason, willRetry: reason === "overflow" });
		}
		// A steer from the old cycle can be committed only after the cut.
		h.manager.appendCustomMessageEntry(WARNING_TYPE, issued.content, false, {
			forewarnVersion: 1, compactionId: null,
		});
		h.manager.appendCustomMessageEntry(WARNING_TYPE, issued.content, false, {
			forewarnVersion: 1, compactionId: "unknown-cycle",
		});
		const raw = structuredClone(h.manager.getEntries());
		const visible = h.project();
		assert.deepEqual(visible.map(m => m.role === "custom" ? m.customType : m.role), [
			"compactionSummary", "another-plugin", WARNING_TYPE, "user", WARNING_TYPE,
		]);
		assert.deepEqual(h.manager.getEntries(), raw);
		assert.deepEqual(h.prompts, []);

		warn();
		assert.deepEqual(h.queue[0].details, { forewarnVersion: 1, compactionId: id, triggerTurn: false });
		h.flush();
		h.emit("session_start", { reason: "resume" });
		assert.equal(h.project().length, visible.length + 1);
		h.emit("turn_end", { message: assistant(), toolResults: [] });
		h.emit("agent_end");
		assert.equal(h.queue.length, 0, "the tagged warning still arms its cycle on resume");
		h.manager.branch(first);
		h.emit("session_tree");
		assert.equal(h.project().length, 1, "the original branch has no superseding compaction");
	});
}

test("forewarn: a later summary excludes expired warnings from history and a split turn only", t => {
	const h = harness(t, forewarn);
	h.emit("session_start");
	const { manager } = h;
	const content = `<system-reminder>\n${WARNING_HEADER}\nfixture\n</system-reminder>`;
	const previous = { forewarnVersion: 1, compactionId: null };
	const first = manager.appendCustomMessageEntry(WARNING_TYPE, content, false);
	manager.appendCustomMessageEntry(WARNING_TYPE, content, false, previous);
	manager.appendMessage({ role: "user", content, timestamp: 1 });
	manager.appendCustomMessageEntry("other", content, false, previous);

	// A boundary cut can already exist before the next context hook observes it.
	const cut = manager.appendCompaction("prior summary", first, 80_000);
	manager.appendCustomMessageEntry(WARNING_TYPE, content, false, { ...previous, compactionId: cut });
	manager.appendCustomMessageEntry(WARNING_TYPE, content, false, { ...previous, compactionId: "unknown" });
	// A delayed steer retains the cycle in which it was issued.
	manager.appendCustomMessageEntry(WARNING_TYPE, content, false, previous);
	const kept = manager.appendMessage(assistant());
	const archive = structuredClone(manager.getEntries());
	const messages = manager.buildSessionProjection().messages;
	const [summary, legacy, tagged, user, other, current, unknown, delayed, tail] = messages;
	const priorEdit = { ...assistant(), content: [{ type: "text" as const, text: "Earlier handler's edit" }] };
	const history = [legacy, tagged, user, other, current, unknown];
	const prefix = [delayed, priorEdit];
	const preparation = {
		messagesToSummarize: history,
		turnPrefixMessages: prefix,
		firstKeptEntryId: kept,
		previousSummary: "prior summary",
		isSplitTurn: true,
	};
	h.emit("session_before_compact", { preparation, branchEntries: manager.getBranch(), reason: "manual" });

	assert.deepEqual(preparation.messagesToSummarize, [user, other, current, unknown]);
	assert.deepEqual(preparation.turnPrefixMessages, [priorEdit]);
	assert.equal(preparation.firstKeptEntryId, kept);
	assert.equal(preparation.previousSummary, "prior summary");
	assert.equal(preparation.isSplitTurn, true);
	assert.deepEqual(h.project(), [summary, user, other, current, unknown, tail]);
	assert.deepEqual(manager.getEntries(), archive);
	assert.deepEqual(h.queue, []);
	assert.deepEqual(h.prompts, []);
});

// Keep the window constant across model switches. Only Pi's real resolution
// of the synthetic per-model reserve changes the available token budget.
function thresholds(t: TestContext) {
	const model = { provider: "offline", id: "small" };
	const compaction = {
		enabled: true,
		reserveTokens: 4_000,
		modelOverrides: { "offline/small": { reserveTokens: 12_000 } },
	};
	let commandContext!: ExtensionCommandContext;
	let setMargin!: (tokens: number) => Promise<void>;
	const h = harness(t, pi => {
		pi.getSettings = () => ({ compaction });
		pi.on("session_start", (_event, ctx) => {
			Object.assign(ctx, { model });
			ctx.ui.notify = () => {};
			commandContext = ctx as ExtensionCommandContext;
		});
		pi.registerCommand = (name, { handler }) => {
			if (name === "m-ask") {
				setMargin = tokens => handler(String(tokens), commandContext);
			}
		};
		forewarn(pi);
	});
	h.usage.contextWindow = 32_000;
	h.emit("session_start");
	function check(tokens: number | null) {
		h.usage.tokens = tokens;
		h.emit("turn_end", { message: assistant(), toolResults: [] });
		h.emit("agent_end");
		assert.deepEqual(h.prompts, []);
		return h.queue.length;
	}
	return { ...h, check, model, compaction, setMargin };
}

test("C13: a 30k margin on a 20k budget warns only inside the last 5k", t => {
	const h = thresholds(t);
	assert.equal(h.check(15_000), 0);
	assert.equal(h.check(15_001), 1);
	assert.match(String(h.queue[0].content), /approximately 5,000 tokens remaining/);
	assert.equal(h.check(20_000), 1, "no second warning in the same cycle");
});

test("C13: a zero warning point falls back too, including the exact auto threshold", t => {
	const h = thresholds(t);
	h.usage.contextWindow = 42_000;
	assert.equal(h.check(22_500), 0);
	assert.equal(h.check(30_000), 1);
	assert.match(String(h.queue[0].content), /approximately 7,500 tokens remaining/);
});

test("C13: switching back restores an explicit, usable margin even above one quarter", async t => {
	const h = thresholds(t);
	await h.setMargin(23_000);
	assert.equal(h.check(15_001), 1);
	assert.match(String(h.queue[0].content), /approximately 5,000 tokens remaining/);
	h.flush();
	h.manager.appendCompaction("cut", null, 15_001);
	h.project();
	h.model.id = "regular";
	// T = 28,000. A usable 23,000-token margin is not capped at 7,000.
	assert.equal(h.check(5_000), 0);
	assert.equal(h.check(5_001), 1);
	assert.match(String(h.queue[0].content), /approximately 23,000 tokens remaining/);
});

test("C13: disabled, unknown, invalid, sub-token and over-limit cases stay silent", t => {
	const h = thresholds(t);
	h.compaction.enabled = false;
	assert.equal(h.check(18_000), 0);
	h.compaction.enabled = true;
	assert.equal(h.check(null), 0);
	assert.equal(h.check(Number.NaN), 0);
	assert.equal(h.check(20_001), 0);
	for (const budget of [-1, 0, 1, 2, 3, Number.NaN]) {
		h.usage.contextWindow = 12_000 + budget;
		assert.equal(h.check(budget > 0 ? budget : 0), 0);
	}
});
