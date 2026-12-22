import assert from "node:assert/strict";
import test from "node:test";
import forewarn from "../../mpep/compact-forewarn/index.ts";
import { t as translate } from "../../mpep/shared/i18n/index.ts";
import { registerTurnNotifications } from "../../mpep/turn-notify/index.ts";
import { assistant, harness } from "./compaction-fixture.ts";

test("MPEP lifecycle: forewarning uses committed occupancy and re-arms on a boundary compaction", t => {
	const h = harness(t, forewarn);
	h.emit("session_start");
	const finish = () => h.emit("turn_end", { message: assistant(), toolResults: [] });
	h.usage.tokens = 80_000;
	finish();
	h.usage.tokens = 10_000;
	h.emit("agent_end");
	assert.equal(h.queue.length, 0);
	h.usage.tokens = 80_000;
	finish();
	h.emit("agent_end");
	assert.equal(h.queue.length, 1);
	h.flush();
	h.manager.appendCompaction("handoff", null, 500);
	h.project();
	finish();
	h.emit("agent_end");
	assert.equal(h.queue.length, 1);
});

test("MPEP lifecycle: equal summaries have distinct IDs; no premature notification for native length wakes", t => {
	const notifications: string[] = [];
	let clock = 0;
	const h = harness(t, pi => registerTurnNotifications(pi, (_title, body) => notifications.push(body), () => clock), forewarn);
	h.emit("session_start");
	const first = h.manager.appendCompaction("same", null, 500);
	for (let i = 0; i < 2; i++) {
		if (i) h.manager.appendCompaction("same", null, 500);
		h.emit("agent_start");
		h.emit("message_end", { message: assistant("length") });
		h.emit("turn_end", { message: assistant("length"), toolResults: [] });
		// Pi finds the first identical summary, even for the second compaction.
		const event = { compactionEntry: h.manager.getEntry(first), reason: "threshold", willRetry: false };
		h.emit("session_compact", event);
		h.emit("session_compact", event);
		h.emit("agent_settled", { aborted: false });
		assert.equal(h.prompts.length, i + 1);
		assert.equal(notifications.length, i);
		clock += 3000;
		const prompt = h.prompts[i];
		h.emit("input", { source: "extension", text: prompt });
		h.emit("before_agent_start", { messageType: "user", prompt });
		h.emit("agent_start");
		clock += 2000;
		h.emit("message_end", { message: assistant() });
		h.emit("agent_settled", { aborted: false });
		assert.equal(notifications[i], translate("turnNotify.bodyWithSeconds", { elapsed: "5s" }));
	}
});
