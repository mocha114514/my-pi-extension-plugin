import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	DELETE_CANCEL_PREFIX, DELETE_RELAY_END_PREFIX, decodeDeleteDecision, decodeDeleteRelay, encodeDeleteRequest,
	type DeleteRelayRequest,
} from "../../mpep/shared/delete-approval.ts";
import type { RpcEvent, RpcUIRequestHandler, RpcUIResponse } from "../../mpep/subagent/rpc/client.ts";
import {
	DeleteApprovalRelay, isChristinaApprovalWorker, type ApprovalContext,
} from "../../mpep/subagent/delete-approval/relay.ts";
import {
	DeleteApprovalBroker, registerDeleteApprovalTool, type DeleteApprovalOwnership,
} from "../../mpep/subagent/delete-approval/broker.ts";

// No process, model, command or filesystem. The fake UI deliberately allows a
// response *after* abort, so stale grants cannot hide behind Pi's own cleanup.
function dialogs() {
	const pending: Array<{
		data: DeleteRelayRequest;
		signal?: AbortSignal;
		resolve(value?: string): void;
	}> = [];
	const notices: string[] = [];
	const context: ApprovalContext = {
		mode: "rpc", hasUI: true,
		ui: {
			select(title, options, opts) {
				assert.deepEqual(options, ["deny", "approve"]);
				assert.equal(opts?.timeout, undefined);
				const data = decodeDeleteRelay(title);
				assert.ok(data);
				return new Promise<string | undefined>(resolve => pending.push({ data, signal: opts?.signal, resolve }));
			},
			notify(message) { notices.push(message); },
		},
	};
	function answer(index: number, decision: "approve" | "deny" = "approve") {
		const { data, resolve } = pending[index]!;
		resolve(JSON.stringify({ relayId: data.relayId, decision, reason: "fixture" }));
	}
	return { context, pending, notices, answer };
}

function child(broker: DeleteApprovalBroker, instanceId = "fixture-1") {
	let ownership: DeleteApprovalOwnership = "owned";
	let event: ((event: RpcEvent) => void) | undefined;
	let exit: (() => void) | undefined;
	let handle: RpcUIRequestHandler | undefined;
	const client = {
		alive: true,
		onEvent(fn: (event: RpcEvent) => void) { event = fn; return () => { event = undefined; }; },
		onExit(fn: (code: number | null) => void) { exit = () => fn(0); return () => { exit = undefined; }; },
		onUIRequest(fn: RpcUIRequestHandler) { handle = fn; return () => { handle = undefined; }; },
	};
	function start() {
		const caller = { client, instanceId, agent: "fixture", isCurrent: () => ownership };
		const run = broker.openRun(caller);
		event?.({ type: "agent_start" });
		event?.({ type: "turn_start" });
		return { run, caller };
	}
	function request(repeat = false) {
		if (!repeat) {
			event?.({ type: "tool_execution_start", toolCallId: "parent" });
			event?.({ type: "tool_execution_start", toolCallId: "same", parentToolCallId: "parent" });
		}
		const title = encodeDeleteRequest({
			toolCallId: "same", parentToolCallId: "parent", toolName: "fixture", cwd: "/fixture",
			command: "simulated", reasons: ["fixture"], arguments: { original: ["😀", { nested: 1 }] },
		});
		const responses: RpcUIResponse[] = [];
		const accepted = handle?.({ method: "select", title, options: ["deny", "approve"] }, response => {
			responses.push(response);
			return true;
		});
		if (!accepted) responses.push({ cancelled: true });
		return responses;
	}
	return {
		...start(), start, request,
		setOwnership(value: DeleteApprovalOwnership) { ownership = value; },
		end(type: string, toolCallId?: string) { event?.({ type, toolCallId }); },
		cancel() { handle?.({ method: "notify", message: DELETE_CANCEL_PREFIX + "same" }, () => false); },
		exit() { client.alive = false; exit?.(); },
	};
}

function setup() {
	const ui = dialogs();
	let current: ApprovalContext | undefined = ui.context;
	let wakes = 0;
	const broker = new DeleteApprovalBroker(() => { wakes++; }, () => false, new DeleteApprovalRelay(() => current));
	return { ui, broker, wakes: () => wakes, bind(next?: ApprovalContext) { current = next; } };
}

test("only the paired worker sentinels choose relay mode; employees have no local approval API or context projection", () => {
	assert.equal(isChristinaApprovalWorker({ MPEP_CHRISTINA_WORKER: "1" }), false);
	assert.equal(isChristinaApprovalWorker({ MPEP_DELETE_GUARD_CHILD: "1" }), false);
	assert.equal(isChristinaApprovalWorker({ MPEP_CHRISTINA_WORKER: "1", MPEP_DELETE_GUARD_CHILD: "/child/final.ts" }), false);
	const flags = ["MPEP_CHRISTINA_WORKER", "MPEP_DELETE_GUARD_CHILD"];
	const before = flags.map(key => process.env[key]);
	try {
		for (const key of flags) process.env[key] = "1";
		const api = { registerTool: assert.fail, on: assert.fail } as unknown as ExtensionAPI;
		const broker = registerDeleteApprovalTool(api, () => assert.fail(), () => assert.fail(), () => undefined);
		assert.equal(broker.isRelaying, true);
		assert.deepEqual(child(broker).request(), [{ cancelled: true }]);
	} finally {
		flags.forEach((key, index) => {
			if (before[index] === undefined) delete process.env[key];
			else process.env[key] = before[index];
		});
	}
});

test("one live relay across retry edges, UI rebinding and equal child call IDs; only the original response can settle it", async () => {
	const { broker, ui, bind, wakes } = setup();
	const one = child(broker);
	one.setOwnership("retry");
	const first = one.request();
	assert.equal(ui.pending.length, 0);
	one.setOwnership("owned");
	assert.equal(one.run.hasPending(), true);
	const { data } = ui.pending[0]!;
	assert.equal(data.instanceId, "fixture-1");
	assert.equal(data.request.parentToolCallId, "parent");
	assert.deepEqual(data.request.arguments, { original: ["😀", { nested: 1 }] });
	assert.throws(() => broker.decide(data.relayId, "approve", "employee"), /foreground/);
	assert.deepEqual(one.request(true), [{ cancelled: true }]);
	const rebound = dialogs();
	bind(rebound.context);
	const two = child(broker, "fixture-2");
	const second = two.request();
	one.setOwnership("retry");
	ui.answer(0);
	rebound.answer(0, "deny");
	await tick();
	assert.equal(first.length, 0);
	assert.deepEqual(second, [{ value: JSON.stringify({ decision: "deny", reason: "fixture" }) }]);
	assert.ok(one.run.hasPending());
	assert.equal(ui.pending[0]!.signal?.aborted, false);
	one.setOwnership("owned");
	assert.equal(one.run.hasPending(), false);
	assert.equal(one.run.hasPending(), false);
	assert.equal(first.length, 1);
	assert.ok("value" in first[0]!);
	assert.equal(decodeDeleteDecision(first[0].value)?.decision, "approve");
	assert.deepEqual(ui.notices, [DELETE_RELAY_END_PREFIX + data.relayId]);
	assert.equal(ui.pending.length, 1);
	assert.equal(rebound.pending.length, 1);
	assert.equal(wakes(), 0);
});

test("revocation discards a retained decision and closes the exact dialog, never a successor with reused IDs", async () => {
	for (const reason of ["lost", "cancel", "parent", "turn_end", "agent_end", "exit", "replace", "identity", "shutdown"]) {
		const { broker, ui } = setup();
		const c = child(broker);
		const replies = c.request();
		c.setOwnership("retry");
		ui.answer(0);
		await tick();
		assert.deepEqual(replies, []);
		switch (reason) {
			case "lost": c.setOwnership("lost"); c.run.hasPending(); break;
			case "cancel": c.cancel(); break;
			case "parent": c.end("tool_execution_end", "parent"); break;
			case "exit": c.exit(); break;
			case "replace": c.start(); break;
			case "identity": c.caller.instanceId = "other"; break;
			case "shutdown": broker.closeAll("fixture"); break;
			default: c.end(reason);
		}
		c.setOwnership("owned");
		assert.equal(c.run.hasPending(), false, reason);
		assert.deepEqual(replies, [{ cancelled: true }], reason);
		assert.equal(ui.pending[0]!.signal?.aborted, true);
		assert.equal(ui.notices.length, 1);
		assert.equal(ui.pending.length, 1);
	}
});

test("a late answer after retirement cannot attach to a reused client, turn or raw tool ID", async () => {
	const { broker, ui } = setup();
	const c = child(broker);
	const old = c.request();
	c.start();
	const fresh = c.request();
	ui.answer(0);
	await tick();
	assert.deepEqual(old, [{ cancelled: true }]);
	assert.deepEqual(fresh, []);
	ui.answer(1, "deny");
	await tick();
	assert.deepEqual(fresh, [{ value: JSON.stringify({ decision: "deny", reason: "fixture" }) }]);
});

test("no local fallback or automatic resubmission on unsupported, cancelled, malformed, mismatched or broken RPC", async () => {
	for (const mode of ["legacy", "bad-json", "mismatch", "throw", "non-rpc", "no-ui"]) {
		const { broker, ui } = setup();
		if (mode === "throw") ui.context.ui.select = async () => { throw new Error("connection closed"); };
		if (mode === "non-rpc") ui.context.mode = "tui";
		if (mode === "no-ui") ui.context.hasUI = false;
		const c = child(broker);
		const replies = c.request();
		c.setOwnership("retry");
		ui.pending[0]?.resolve(mode === "legacy" ? undefined : mode === "bad-json" ? "{" :
			JSON.stringify({ relayId: "another", decision: "approve", reason: "wrong answer" }));
		await tick();
		assert.deepEqual(replies, [{ cancelled: true }], mode);
		c.setOwnership("owned");
		assert.equal(c.run.hasPending(), false);
		assert.ok(ui.pending.length <= 1);
	}
});
