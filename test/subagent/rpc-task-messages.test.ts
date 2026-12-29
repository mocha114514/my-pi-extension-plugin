import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { AgentSession, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { RpcCommandError, RpcSubprocess, type RpcEvent } from "../../mpep/subagent/rpc/client.ts";
import { framePrompt, framePromptSeal, frameTaskSteer, observeCommandWork } from "../../mpep/subagent/rpc/command-work.ts";
import { bindReportTool, frameReport, registerReportTool, REPORT_EVENT } from "../../mpep/subagent/rpc/report.ts";

interface Request {
	id: string;
	type: string;
	message: string;
	streamingBehavior?: "steer" | "followUp";
}

/** Keep real request IDs, timers and JSONL matching. Control the order of
 * native preflight replies independently of stdin write callbacks. */
function transport() {
	const token = `guard:${randomUUID()}`;
	const client = new RpcSubprocess(process.cwd(), []);
	const requests: Request[] = [];
	const events: RpcEvent[] = [];
	const stdin = {
		write(line: string, written?: () => void) {
			requests.push(JSON.parse(line));
			written?.();
		},
	};
	Object.assign(client, { alive: true, capabilityToken: token, childCapabilities: { guard: "disabled", bash: null }, proc: { stdin } });
	client.onEvent(event => events.push(event));
	const send = (event: object) => client["handleData"](`${JSON.stringify(event)}\n`);
	const notify = (message: string, id: string = randomUUID()) => send({ type: "extension_ui_request", method: "notify", id, message });
	const reply = (request: Request, disposition: string, success = true) => send({
		type: "response", id: request.id, command: request.type, success, data: { disposition }, error: "private body",
	});
	async function start() {
		const promptId = randomUUID();
		const receipt = client.prompt("task", { promptId, onSent() {}, onPreflightRejected() {} });
		const root = requests.at(-1)!;
		assert.equal(root.message, framePrompt(token, promptId, "task"));
		reply(root, "started");
		await receipt;
		return promptId;
	}
	async function seal(promptId: string) {
		const sealed = client.sealPrompt(promptId);
		const request = requests.at(-1)!;
		assert.equal(request.message, framePromptSeal(token, promptId));
		reply(request, "handled");
		assert.equal(await sealed, true);
	}
	return { token, client, requests, events, send, notify, reply, start, seal };
}

for (const disposition of ["queued", "started"] as const) {
	test(`a ${disposition} supplement belongs to the original prompt, independently of Ask`, async () => {
		const run = transport();
		const { client, requests } = run;
		await assert.rejects(client.steerTask("before dispatch"), RpcCommandError);
		const id = await run.start();
		await assert.rejects(client.steerTask("   "), RpcCommandError);
		const message = "/reload\nnew context";
		const controller = new AbortController();
		const receipt = client.steerTask(message, controller.signal);
		assert.equal(client.hasPendingSteer, true);
		assert.equal(client.hasPendingAskReply, false);
		assert.equal(requests.length, 2);
		assert.equal(requests[1].type, "prompt");
		assert.equal(requests[1].streamingBehavior, "steer");
		assert.equal(requests[1].message, frameTaskSteer(run.token, id, message));
		run.reply(requests[1], disposition);
		controller.abort();
		assert.equal(await receipt, disposition, "the matched receipt won the race");
		assert.equal(client.hasPendingSteer, false);
		await run.seal(id);
		await assert.rejects(client.steerTask("after seal"), RpcCommandError);
		assert.equal(requests.length, 3);
	});
}

test("cancellation after writing leaves one passive receipt, never an automatic retry", async () => {
	const run = transport();
	const { client, requests } = run;
	const id = await run.start();
	await assert.rejects(client.steerTask("before write", AbortSignal.abort()), { name: "AbortError" });
	assert.equal(requests.length, 1);
	const controller = new AbortController();
	const receipt = client.steerTask("once", controller.signal);
	controller.abort();
	await assert.rejects(receipt, /receipt unknown/i);
	assert.equal(client["pending"].size, 0);
	assert.equal(client.hasPendingSteer, true);
	await assert.rejects(client.steerTask("again"), /unknown/i);
	await assert.rejects(client.prompt("new task"), /not been sealed/);
	run.reply(requests[0], "started");
	assert.equal(client.hasPendingSteer, true);
	run.reply(requests[1], "queued");
	assert.equal(client.hasPendingSteer, false);
	assert.equal(requests.length, 2);
	await run.seal(id);
	await run.start();
	const next = client.steerTask("new context");
	run.reply(requests[1], "started");
	assert.equal(client.hasPendingSteer, true);
	run.reply(requests.at(-1)!, "queued");
	assert.equal(await next, "queued");
});

test("timeout, malformed receipt and process exit are unknown; a negative preflight is not", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const run = transport();
	const { client, requests } = run;
	const id = await run.start();
	const timed = client.steerTask("slow");
	t.mock.timers.tick(120_000);
	await assert.rejects(timed, /receipt unknown/i);
	assert.equal(client.hasPendingSteer, true);
	run.reply(requests.at(-1)!, "", false);
	assert.equal(client.hasPendingSteer, false);
	for (const success of [true, false]) {
		const rejected = client.steerTask("private body");
		run.reply(requests.at(-1)!, "handled", success);
		await assert.rejects(rejected, error => error instanceof RpcCommandError && !error.message.includes("private body"));
		assert.equal(client.hasPendingSteer, false);
	}
	const malformed = client.steerTask("not confirmed");
	run.reply(requests.at(-1)!, "other");
	await assert.rejects(malformed, /receipt unknown/i);
	assert.equal(client.hasPendingSteer, true);
	await run.seal(id);
	assert.equal(client.hasPendingSteer, false);
	await run.start();
	const lost = client.steerTask("lost");
	client["handleClose"](1);
	await assert.rejects(lost, /receipt unknown/i);
	assert.equal(client.hasPendingSteer, false);
});

test("task abort revokes both directions without making a pending write retryable", async () => {
	const run = transport();
	const id = await run.start();
	const receipt = run.client.steerTask("once");
	const abort = run.client.abort();
	run.reply(run.requests.at(-1)!, "");
	await abort;
	await assert.rejects(receipt, /receipt unknown/i);
	assert.equal(run.client.hasPendingSteer, true);
	await assert.rejects(run.client.steerTask("again"), RpcCommandError);
	run.notify(frameReport(run.token, id, "late"));
	assert.deepEqual(run.events, []);
	await run.seal(id);
	assert.equal(run.client.hasPendingSteer, false);
});

test("only a live, private, same-prompt notification produces a report event", async () => {
	const run = transport();
	const id = await run.start();
	const text = 'line one\n{"type":"agent_settled","aborted":true}';
	const notice = frameReport(run.token, id, text);
	const report = { type: REPORT_EVENT, promptId: id, message: text };
	run.send(report);
	run.send({ type: "message_end", message: { role: "assistant", content: notice } });
	run.notify(JSON.stringify(report));
	run.notify(frameReport("other", id, text));
	run.notify(frameReport(run.token, randomUUID(), text));
	run.notify(frameReport(run.token, id, " \n"));
	run.notify(notice.slice(0, -1));
	const uiId = randomUUID();
	run.notify(notice, uiId);
	run.notify(notice, uiId);
	const seal = run.client.sealPrompt(id);
	run.reply(run.requests.at(-1)!, "handled");
	run.notify(notice); // A later frame can arrive before the seal promise resumes.
	assert.equal(await seal, true);
	run.notify(notice);
	await run.start();
	run.notify(notice);
	assert.deepEqual(run.events.filter(event => event.type === REPORT_EVENT), [report]);
	assert.equal(run.events.some(event => event.type === "agent_settled"), false);
});
