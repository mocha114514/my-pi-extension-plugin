import assert from "node:assert/strict";
import { queryRunRef } from "./helpers/run-ref.ts";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
// Use ESM resolution from this file without jiti rewriting import.meta.resolve.
import { resolve as resolveModule } from "import-meta-resolve";

const piRoot = fileURLToPath(new URL("../", resolveModule("@earendil-works/pi-coding-agent", import.meta.url)));

// This investigation measured 17.25 s in isolation and 41.24 s / 43.59 s in
// the full parallel suite. The 135 s budget leaves more than twice the slowest
// observed runtime as headroom for slower runs.
test("Pi 1.8 handles a command in the supervised child, then continues the same warm session", { timeout: 135_000 }, async t => {
	const { sandbox } = await import("./helpers/lifecycle-runner.ts");
	const { RpcSubprocess } = await import("../../mpep/subagent/rpc/client.ts");
	const { InstancePool } = await import("../../mpep/subagent/pool.ts");
	const { getPiInvocation } = await import("../../mpep/subagent/startup/pi-invocation.ts");
	const { root, runner } = sandbox(t);
	const r = runner();
	const launch = getPiInvocation([]);
	assert.ok(launch.args.includes(path.join(piRoot, "dist", "bundle", "rpc-entry.js")));
	const add = t.mock.method(InstancePool.prototype, "add");
	const extensionFile = path.join(root, "local-command.mjs");
	fs.writeFileSync(extensionFile, `export default pi => {
		pi.registerCommand("local-only", { description: "test", handler: async () => {} });
		pi.registerCommand("local-error", { description: "test", handler: async () => { throw new Error("command failed in child"); } });
	};`);
	// Inject just this fixture command at the RPC boundary. Production role
	// settings cannot add extensions, and the managed guard must remain last.
	const start = RpcSubprocess.prototype.start;
	t.mock.method(RpcSubprocess.prototype, "start", function (this: InstanceType<typeof RpcSubprocess>, ...args: Parameters<typeof start>) {
		const argv = this["args"];
		const guard = argv.lastIndexOf("--extension");
		assert.ok(guard >= 0);
		argv.splice(guard, 0, "--extension", extensionFile);
		return start.apply(this, args);
	});
	const id = "worker-real";
	await r.emit("session_start");
	try {
		const launched = await r.call("subagent", { agent: "worker", name: "real", task: "/local-only" });
		const instance = add.mock.calls.at(-1)?.arguments[0];
		assert.ok(instance, launched.content[0].text);
		const writer = instance.client;
		assert.ok(writer, "dispatch must have a live child to reuse");
		let runRef = launched.details.runRef;
		assert.ok(runRef);
		for (let round = 0; round < 2; round++) {
			if (round) {
				const next = await r.call("subagent", { instance: id, runRef, task: "/local-only" });
				assert.notEqual(next.details.runRef, runRef);
				runRef = next.details.runRef;
			}
			await instance.runPromise;
			assert.equal(instance.client, writer);
			const checked = await r.call("subagent_check", { instance: id, runRef });
			const { data } = JSON.parse(checked.content[0].text);
			assert.match(data.localNotice, /no model turn started/);
			assert.equal(data.report, undefined);
			assert.equal(data.unread, false);
			// Exercise both immediate continuation and explicit retention.
			if (round) await r.call("subagent_decide", { instance: id, runRef, decision: "keep" });
		}
		runRef = (await r.call("subagent", { instance: id, runRef, task: "/local-error" })).details.runRef;
		await instance.runPromise;
		const failure = await r.call("subagent_check", { instance: id, runRef });
		assert.match(JSON.parse(failure.content[0].text).data.lastError, /command failed in child/);
		assert.doesNotMatch(failure.content[0].text, /no model turn started/);
	} finally {
		if (add.mock.calls.length && fs.existsSync(add.mock.calls[0].arguments[0].dir)) {
			await r.call("subagent_decide", { instance: id, runRef: await queryRunRef(r, id), decision: "drop" });
		}
	}
});
