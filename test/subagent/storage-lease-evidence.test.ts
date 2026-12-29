import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { claimInstanceLease } from "../../mpep/subagent/storage/lease.ts";

/** Exercise the election with a dead synthetic owner, never a real writer. */
function abandonedLease(t: TestContext) {
	const root = fs.mkdtempSync(path.join(tmpdir(), "mpep-lease-evidence-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const rolling = path.join(root, ".rolling");
	const generation = path.join(rolling, "0");
	fs.mkdirSync(generation, { recursive: true });
	const slot = path.join(generation, "owner.json");
	const pid = 2_147_483_500;
	fs.writeFileSync(slot, JSON.stringify({ pid, host: hostname(), token: randomUUID() }));
	const kill = process.kill;
	t.mock.method(process, "kill", (...args: Parameters<typeof process.kill>) => {
		if (args[0] === pid) throw Object.assign(new Error("Owner exited"), { code: "ESRCH" });
		return kill(...args);
	});
	return { root, rolling, slot };
}

test("a stopped RPC writer cannot prove an unknown lease journal safe to take over or prune", t => {
	const { root, rolling, slot } = abandonedLease(t);
	fs.writeFileSync(`${slot}.writer`, JSON.stringify({ state: "stopped" }));
	const unknown = `${slot}.other-${randomUUID()}.json`;
	fs.writeFileSync(unknown, "unrecognized evidence");
	const blocked = claimInstanceLease(root);
	assert.ok("foreignOwner" in blocked && blocked.foreignOwner.unconfirmedReap);
	assert.equal(fs.existsSync(path.join(rolling, "1")), false);

	// A published release authorizes a successor, not deletion of unknown files.
	fs.writeFileSync(`${slot}.released`, "");
	const next = claimInstanceLease(root);
	assert.ok("lease" in next);
	next.lease.release();
	assert.equal(fs.readFileSync(unknown, "utf8"), "unrecognized evidence");
});

test("owner death still requires writer confirmation and a normal stopped generation can retire", t => {
	const { root, slot } = abandonedLease(t);
	const writer = `${slot}.writer`;
	fs.writeFileSync(writer, JSON.stringify({ state: "starting" }));
	const blocked = claimInstanceLease(root);
	assert.ok("foreignOwner" in blocked && blocked.foreignOwner.unconfirmedReap);

	fs.writeFileSync(writer, JSON.stringify({ state: "stopped" }));
	const next = claimInstanceLease(root);
	assert.ok("lease" in next);
	next.lease.release();
	assert.equal(fs.existsSync(path.dirname(slot)), false);
});
