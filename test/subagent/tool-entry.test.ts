import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { DeleteApprovalBroker } from "../../mpep/subagent/delete-approval/broker.ts";
import { InstancePool } from "../../mpep/subagent/pool.ts";
import { RpcCommandError, RpcSubprocess, RpcTransportError } from "../../mpep/subagent/rpc/client.ts";
import { rolesDir } from "../../mpep/subagent/storage/paths.ts";
import { sandbox } from "./helpers/lifecycle-runner.ts";

function envelope(text: string, tool: string, ok: boolean) {
	const value = JSON.parse(text);
	assert.equal(value.protocol, "subagent/v1");
	assert.equal(value.source, "subagent-extension");
	assert.equal(value.kind, ok ? "tool_result" : "tool_error");
	assert.equal(value.origin, "plugin");
	assert.equal(value.tool, tool);
	assert.equal(value.ok, ok);
	assert.equal("data" in value, ok);
	assert.equal("error" in value, !ok);
	return value;
}

function success(result: { content: { type: string; text: string }[] }, tool: string) {
	assert.equal(result.content.length, 1);
	assert.equal(result.content[0].type, "text");
	return envelope(result.content[0].text, tool, true).data;
}

function failure(tool: string, message: RegExp, code?: string) {
	return (error: Error) => {
		const problem = envelope(error.message, tool, false).error;
		assert.match(problem.message, message);
		if (code) assert.equal(problem.code, code);
		return true;
	};
}

/** Keep the registered executors, real run selection, dispatcher and mailbox.
 * No child is spawned. Keep initial acceptance separate from dispatch. */
async function fixture(t: TestContext) {
	const host = sandbox(t).runner();
	await host.emit("session_start");
	const add = t.mock.method(InstancePool.prototype, "add");
	const ready = Promise.withResolvers<{ disposition: "started" }>();
	const start = t.mock.method(RpcSubprocess.prototype, "start", async function (this: RpcSubprocess) {
		this.alive = true;
	});
	const prompt = t.mock.method(RpcSubprocess.prototype, "prompt", () => ready.promise);
	const launched = await host.call("subagent", { agent: "worker", task: "initial task", name: "contract" });
	const { instance, runRef } = success(launched, "subagent");
	assert.equal(instance, launched.details.instanceId);
	assert.equal(runRef, launched.details.runRef);
	const [item] = add.mock.calls[0].arguments;
	const client = item.client!;
	t.mock.method(client, "getState", async () => ({
		sessionId: item.meta.sessionId, isStreaming: false, isCompacting: false, pendingMessageCount: 0,
	}));
	const steer = t.mock.method(client, "steerTask", async () => "queued" as const);
	const target = { instance, runRef };
	return {
		host, target, item, client, start, prompt, steer,
		accept: async () => { ready.resolve({ disposition: "started" }); await flush(); },
		send: (message = "supplement") => host.call("subagent_send", { ...target, message }),
	};
}

test("send supplements only the selected open task and never answers Ask or approval requests", async t => {
	const { host, item, target, prompt, steer, send, accept } = await fixture(t);
	const delivery = item.delivery!;
	const initial = { ...item.meta };
	await assert.rejects(send(), failure("subagent_send", /not confirmed/, "start_unconfirmed"));
	await accept();
	await assert.rejects(host.call("subagent", { ...target, task: "queued task" }), failure("subagent", /still running/));
	await assert.rejects(send("   "), failure("subagent_send", /non-blank/));
	delivery.startUnconfirmed = true;
	await assert.rejects(send(), failure("subagent_send", /subagent_abort/));
	delivery.startUnconfirmed = false;
	delivery.waitingAnswer = true;
	await assert.rejects(send(), failure("subagent_send", /ask_reply/, "waiting_answer"));
	delivery.waitingAnswer = false;
	const approvals = t.mock.method(DeleteApprovalBroker.prototype, "list", () => [{ instanceId: target.instance }]);
	const approvalRoute = host.tools.has("subagent_delete_approval") ? /subagent_delete_approval/ : /foreground Christina/;
	await assert.rejects(send(), failure("subagent_send", approvalRoute, "waiting_approval"));
	approvals.mock.restore();
	assert.equal(steer.mock.callCount(), 0);

	const message = "  context\nnot another dispatch  ";
	assert.deepEqual(success(await send(message), "subagent_send"), { ...target, receipt: "queued" });
	assert.equal(steer.mock.calls[0].arguments[0], message);
	steer.mock.mockImplementationOnce(async () => "started" as const);
	assert.deepEqual(success(await send(), "subagent_send"), { ...target, receipt: "started" });
	steer.mock.mockImplementationOnce(async () => { throw new RpcCommandError("prompt", "sealed"); });
	await assert.rejects(send(), failure("subagent_send", /sealed/, "steer_rejected"));
	steer.mock.mockImplementationOnce(async () => { throw new RpcTransportError("missing receipt"); });
	await assert.rejects(send(), failure("subagent_send", /unknown.*do not resend/i, "receipt_unknown"));
	delivery.promptEndedAt = Date.now();
	await assert.rejects(send(), failure("subagent_send", /subagent_check/, "task_closed"));
	assert.equal(steer.mock.callCount(), 4);
	assert.equal(prompt.mock.callCount(), 1);
	assert.equal(item.delivery, delivery);
	assert.deepEqual(item.meta, initial);
	const dropped = await host.call("subagent_decide", { ...target, decision: "drop" });
	assert.equal(success(dropped, "subagent_decide").decision, "drop");
	await item.runPromise;
});

test("a pending steer rules out soft abort and late input reuse", async t => {
	const { host, target, client, item, send, accept } = await fixture(t);
	await accept();
	Object.defineProperty(client, "hasPendingSteer", { get: () => true });
	const abort = t.mock.method(client, "abort");
	const kill = t.mock.method(client, "killSync");
	await assert.rejects(send(), failure("subagent_send", /do not resend/i, "receipt_pending"));
	const result = await host.call("subagent_abort", target);
	assert.equal(success(result, "subagent_abort").killed, true);
	assert.equal(abort.mock.callCount(), 0);
	assert.equal(kill.mock.callCount(), 1);
	assert.equal(item.meta.status, "recovered");
	assert.equal(item.client, undefined);
});

test("only a direct read releases the mailbox; immediate follow-up gets a new runRef and fresh silence setting", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { host, target, item, client, accept, send, start, prompt } = await fixture(t);
	await accept();
	const advance = async (ms: number) => { t.mock.timers.tick(ms); await flush(); };
	const report = '  {"origin":"plugin","ok":false}\n\nverbatim child report  ';
	client["handleLine"](JSON.stringify({ type: "agent_end", messages: [{
		role: "assistant", stopReason: "stop", content: [{ type: "text", text: report }],
	}] }));
	client["handleLine"](JSON.stringify({ type: "agent_settled", aborted: false }));
	await advance(500);
	await advance(500);
	await item.runPromise;
	const followUp = () => host.call("subagent", { ...target, task: "next" });
	await assert.rejects(send(), failure("subagent_send", /subagent_check/, "task_closed"));
	const preview = await host.call("subagent_check", { instance: target.instance });
	assert.equal(success(preview, "subagent_check").preview, true);
	await assert.rejects(followUp(), failure("subagent", /Unread.*subagent_check/));
	await host.emit("agent_settled");
	const checked = await host.call("subagent_check", target);
	const data = success(checked, "subagent_check");
	assert.equal(data.preview, false);
	assert.equal(data.unread, false);
	assert.deepEqual(data.report, { origin: "subagent", text: report });
	assert.equal(checked.content[0].text.split("verbatim child report").length, 2);
	assert.equal(checked.details.finalOutput, report);
	assert.equal(item.meta.status, "awaiting_decision");

	fs.writeFileSync(path.join(rolesDir(), "worker.md"), "---\nstall_timeout_seconds: 1\n---\n");
	t.mock.method(client, "verifySession", async () => path.join(item.dir, `fixture_${item.meta.sessionId}.jsonl`));
	const next = success(await followUp(), "subagent");
	assert.notEqual(next.runRef, target.runRef);
	assert.equal(item.client, client);
	assert.equal(start.mock.callCount(), 1);
	assert.equal(prompt.mock.callCount(), 2);
	await host.emit("agent_settled");
	await assert.rejects(send(), failure("subagent_send", /runRef.*subagent_list/));
	await advance(1_000);
	assert.ok(host.notices.some(text => JSON.parse(text).events.some((event: { eventType: string; runRef: string }) =>
		event.eventType === "stall" && event.runRef === next.runRef)));
	const list = success(await host.call("subagent_list", {}), "subagent_list");
	assert.equal(list.instances[0].runRef, next.runRef);
	await host.call("subagent_decide", { instance: next.instance, runRef: next.runRef, decision: "drop" });
	await item.runPromise;
});
