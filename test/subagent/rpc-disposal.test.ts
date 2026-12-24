import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { RpcSubprocess } from "../../mpep/subagent/rpc/client.ts";

function transport(authorized: boolean, mode: "exits" | "stuck" | "broken") {
	const steps: string[] = [];
	const stdin = Object.assign(new EventEmitter(), {
		write(line: string) { steps.push(JSON.parse(line).type); },
		end() {
			steps.push("EOF");
			if (mode === "broken") throw new Error("closed pipe");
			if (mode === "exits") queueMicrotask(() => proc.emit("exit", 0));
		},
	});
	const proc = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, stdin });
	const client = new RpcSubprocess("/fixture", []);
	const reaper = {
		capture: () => steps.push("capture"),
		async stop(elapsed: number) {
			assert.ok(elapsed >= 0 && elapsed <= 400);
			steps.push("confirm");
			if (mode === "stuck") throw new Error("unconfirmed tree");
		},
	};
	Object.assign(client, { proc, reaper, alive: true, rpcInputReleased: authorized });
	return { client, steps, proc };
}

test("EOF precedes tree confirmation even on a broken pipe, and stop is single-flight", async () => {
	for (const mode of ["exits", "broken"] as const) {
		const { client, steps, proc } = transport(true, mode);
		const stopping = client.stopAndConfirm();
		assert.equal(client.alive, false);
		await Promise.all([stopping, client.stopAndConfirm()]);
		assert.deepEqual(steps, ["capture", "abort", "EOF", "confirm"]);
		assert.equal(proc.listenerCount("exit"), 0);
		assert.equal(proc.stdin.listenerCount("error"), 0);
	}
	const gated = transport(false, "exits");
	await gated.client.stopAndConfirm();
	assert.deepEqual(gated.steps, ["capture", "confirm"], "never write RPC bytes into the supervisor gate");
});

test("an unresponsive writer still reaches the reaper and preserves its diagnostic", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { client, steps } = transport(true, "stuck");
	const stopped = client.stopAndConfirm();
	await Promise.resolve();
	assert.deepEqual(steps, ["capture", "abort", "EOF"]);
	t.mock.timers.tick(400);
	await assert.rejects(stopped, /unconfirmed tree/);
	assert.equal(steps.at(-1), "confirm");
	assert.match(client.stderrText(), /unconfirmed tree/);
});
