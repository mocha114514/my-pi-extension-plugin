import assert from "node:assert/strict";
import test from "node:test";
import forewarn from "../../mpep/compact-forewarn/index.ts";
import { WARNING_TYPE } from "../../mpep/compact-forewarn/warnings.ts";
import { assistant, harness } from "../shared/compaction-fixture.ts";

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
		h.manager.appendCustomMessageEntry(WARNING_TYPE, issued.content, false, issued.details);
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
		assert.deepEqual(h.queue[0].details, { forewarnVersion: 1, compactionId: id });
		h.flush();
		h.emit("session_start", { reason: "resume" });
		assert.equal(h.project().length, visible.length + 1);
		h.manager.branch(first);
		h.emit("session_tree");
		assert.equal(h.project().length, 1, "the original branch has no superseding compaction");
	});
}
