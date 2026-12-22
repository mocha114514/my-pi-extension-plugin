import assert from "node:assert/strict";
import test from "node:test";
import { ChristinaRpcClient } from "../../mpep/christina-mode/rpc-client.ts";
import { GUARD_NOTICE, WorkerGuardChannel } from "../../mpep/christina-mode/worker/guard-channel.ts";

function frame(channel: WorkerGuardChannel, generation: number, phase: string, guard?: string) {
	return GUARD_NOTICE + channel.token + ":" + JSON.stringify({ generation, phase, guard });
}

test("Worker admission is tied to this launch, the current generation and the explicit guard preference", () => {
	let enabled = true;
	const current = new WorkerGuardChannel(() => enabled);
	const other = new WorkerGuardChannel(() => enabled);
	current.receive(frame(current, 1, "loading"));
	current.receive(frame(other, 1, "ready", "registered"));
	assert.equal(current.ready, false);
	current.receive(frame(current, 1, "ready", "registered"));
	assert.equal(current.ready, true);
	current.receive(frame(current, 2, "loading"));
	assert.equal(current.ready, false);
	enabled = false;
	current.receive(frame(current, 2, "ready", "disabled"));
	assert.equal(current.ready, true);
	current.receive(frame(current, 1, "ready", "registered"));
	assert.equal(current.ready, false);
	other.receive(frame(other, 1, "loading"));
	other.receive(frame(other, 1, "ready", "disabled"));
	assert.equal(other.ready, false, "an enabled launch cannot fall back to disabled");
	other.receive(frame(other, 1, "ready", "registered"));
	assert.equal(other.ready, false, "malformed or mismatched frames retire that proof");
	const disabled = new WorkerGuardChannel(() => false);
	disabled.receive(frame(disabled, 1, "loading"));
	disabled.receive(frame(disabled, 1, "ready", "disabled"));
	assert.equal(disabled.ready, true);
});

test("get_state is not a substitute for a ready guard, including during reload", async () => {
	const guardChannel = new WorkerGuardChannel(() => true);
	const rpc = new ChristinaRpcClient("/fixture", []);
	const writes: string[] = [];
	const inject = (value: object) => Reflect.get(rpc, "handleData").call(rpc, JSON.stringify(value) + "\n");
	const proc = {
		exitCode: null, signalCode: null,
		stdin: {
			writable: true,
			write(line: string, done: () => void) {
				const { id, type } = JSON.parse(line);
				writes.push(type);
				queueMicrotask(() => {
					done();
					inject({ type: "response", id, command: type, success: true, data: {} });
				});
				return true;
			},
		},
	};
	Object.assign(rpc, { guardChannel, proc, alive: true });
	const notice = (message: string) => inject({ type: "extension_ui_request", method: "notify", id: "private", message });
	const prompt = () => rpc.send({ type: "prompt", message: "fixture" });
	await rpc.send({ type: "get_state" });
	await assert.rejects(prompt(), /approval chain/);
	notice(frame(guardChannel, 1, "loading"));
	notice(frame(guardChannel, 1, "ready", "registered"));
	await prompt();
	notice(frame(guardChannel, 2, "loading"));
	await assert.rejects(prompt(), /approval chain/);
	assert.deepEqual(writes, ["get_state", "prompt"]);
});
