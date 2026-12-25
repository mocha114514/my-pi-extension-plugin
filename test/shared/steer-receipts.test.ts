import assert from "node:assert/strict";
import test from "node:test";
import { SteerReceipts } from "../../mpep/shared/steer-receipts.ts";

test("steer receipts: starting the user head does not acknowledge the hidden ticket", () => {
	const receipts = new SteerReceipts<string>();
	const user = { role: "user", content: "same" };
	const notice = { role: "custom", content: "same", details: {} };
	receipts.track(notice.details, "original");
	receipts.observeQueue([user]);
	receipts.startTurn();
	receipts.observeStart(user);
	assert.deepEqual(receipts.projectMissing(), []);
	receipts.finishProjection("stop");
	assert.equal(receipts.size, 1);

	// The notice is now the head. Clearing it and queuing a deep copy
	// delivers neither the original message nor its private ticket.
	receipts.observeQueue([notice]);
	const copy = structuredClone(notice);
	const later = {};
	receipts.track(later, "after the preview");
	receipts.startTurn();
	receipts.observeStart(copy, copy.details);
	assert.deepEqual(receipts.projectMissing(), ["original"]);
	receipts.finishProjection("stop");
	assert.equal(receipts.size, 1);
	receipts.observeStart({ role: "custom", details: later }, later);
	assert.deepEqual(receipts.projectMissing(), []);
	assert.equal(receipts.size, 0);
});
