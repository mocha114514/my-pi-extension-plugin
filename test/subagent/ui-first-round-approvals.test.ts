import assert from "node:assert/strict";
import test from "node:test";
import {
	DELETE_CANCEL_PREFIX,
	decodeDeleteDecision,
	encodeDeleteRequest,
} from "../../mpep/shared/delete-approval.ts";
import type { RpcEvent, RpcUIRequestHandler, RpcUIResponse } from "../../mpep/subagent/rpc/client.ts";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { DeleteApprovalBroker, registerDeleteApprovalTool, type DeleteApprovalOwnership } from "../../mpep/subagent/delete-approval/broker.ts";

class FakeClient {
	alive = true;
	responseResult = true;
	private events = new Set<(event: RpcEvent) => void>();
	private handler?: RpcUIRequestHandler;

	onEvent(listener: (event: RpcEvent) => void): () => void {
		this.events.add(listener);
		return () => this.events.delete(listener);
	}

	onExit(): () => void {
		return () => {};
	}

	onUIRequest(handler: RpcUIRequestHandler): () => void {
		this.handler = handler;
		return () => { this.handler = undefined; };
	}

	event(type: string, toolCallId?: string, parentToolCallId?: string): void {
		for (const listener of this.events) listener({ type, toolCallId, parentToolCallId });
	}

	request(toolCallId: string, parentToolCallId?: string): RpcUIResponse[] {
		const replies: RpcUIResponse[] = [];
		const handled = this.handler?.({
			method: "select",
			title: encodeDeleteRequest({
				toolCallId, parentToolCallId, toolName: "bash", cwd: ".",
				command: "fixture command", reasons: ["fixture"], arguments: {},
			}),
			options: ["deny", "approve"],
		}, response => {
			replies.push(response);
			return this.responseResult;
		});
		if (!handled) replies.push({ cancelled: true }); // Match the RPC client's fallback.
		return replies;
	}

	cancel(toolCallId: string): void {
		this.handler?.({ method: "notify", message: DELETE_CANCEL_PREFIX + toolCallId }, () => false);
	}
}

const cancelled = [{ cancelled: true }];

function setup() {
	let ownership: DeleteApprovalOwnership = "owned";
	let available = true;
	const client = new FakeClient();
	const broker = new DeleteApprovalBroker(() => {}, () => available);
	const run = broker.openRun({ instanceId: "child", agent: "fixture", client, isCurrent: () => ownership });
	client.event("agent_start");
	client.event("turn_start");
	return {
		broker, client, run,
		setOwnership: (state: DeleteApprovalOwnership) => { ownership = state; },
		setAvailable: (state: boolean) => { available = state; },
	};
}

function decision(replies: RpcUIResponse[]) {
	assert.equal(replies.length, 1);
	const [reply] = replies;
	return "value" in reply ? decodeDeleteDecision(reply.value)?.decision : undefined;
}

test("retry retains old and new requests without delivering approve or deny, then resumes", () => {
	const { broker, client, run, setOwnership } = setup();
	client.event("tool_execution_start", "first");
	const first = client.request("first");
	const [{ requestId }] = broker.list();

	setOwnership("retry");
	client.event("tool_execution_start", "second");
	const second = client.request("second");
	assert.deepEqual(client.request("unobserved"), cancelled);
	assert.equal(run.hasPending(), true);
	assert.equal(broker.list(requestId)[0].ownership, "retry");
	assert.deepEqual(broker.list().map(item => item.ownership), ["retry", "retry"]);
	for (const action of ["approve", "deny"] as const) {
		assert.throws(() => broker.decide(requestId, action, "fixture"), /remains pending/);
	}
	assert.deepEqual(first, []);
	assert.deepEqual(second, []);

	setOwnership("owned");
	const [, next] = broker.list();
	assert.equal(broker.decide(requestId, "approve", "fixture").ownership, "owned");
	assert.equal(decision(first), "approve");
	assert.throws(() => broker.decide(requestId, "deny", "again"), /retired/);
	broker.decide(next.requestId, "deny", "fixture");
	assert.equal(decision(second), "deny");
	assert.equal(run.hasPending(), false);
});

test("retry preserves lifecycle revocation; confirmed loss on an event or new request closes the run", () => {
	for (const discoverLoss of ["event", "request"] as const) {
		const { broker, client, run, setOwnership } = setup();
		setOwnership("retry");
		client.event("tool_execution_start", "parent");
		client.event("tool_execution_start", "nested", "parent");
		const nested = client.request("nested", "parent");
		client.event("tool_execution_end", "parent");
		assert.deepEqual(nested, cancelled);

		client.event("tool_execution_start", "aborted");
		const aborted = client.request("aborted");
		client.cancel("aborted");
		assert.deepEqual(aborted, cancelled);

		client.event("tool_execution_start", "existing");
		client.event("tool_execution_start", "new");
		const existing = client.request("existing");
		const [{ requestId }] = broker.list();
		setOwnership("lost");
		if (discoverLoss === "event") client.event("turn_end");
		else assert.deepEqual(client.request("new"), cancelled);
		assert.deepEqual(existing, cancelled);
		assert.equal(run.hasPending(), false);
		assert.throws(() => broker.decide(requestId, "approve", "fixture"), /retired/);

		setOwnership("owned");
		client.event("agent_start");
		client.event("turn_start");
		client.event("tool_execution_start", "new");
		assert.deepEqual(client.request("new"), cancelled);
	}
});

test("a disabled supervisor tool only consumes verified requests and does not reopen that invocation", () => {
	const { broker, client, run, setAvailable, setOwnership } = setup();
	setAvailable(false);
	setOwnership("retry");
	client.event("tool_execution_start", "call");
	const request = client.request("call");
	assert.equal(run.hasPending(), true);
	assert.deepEqual(request, []);

	setOwnership("owned");
	assert.deepEqual(broker.list(), []);
	assert.equal(decision(request), "deny");
	setAvailable(true);
	assert.deepEqual(client.request("call"), cancelled);
});

test("only the active winner for this runner can receive deletion approvals", () => {
	let active = true;
	let winner: { name: string; parameters: object };
	const host = {
		registerTool(tool: typeof winner) { winner = tool; },
		on() {},
		getActiveTools: () => active ? [winner.name] : [],
		getAllTools: () => [winner],
	} as unknown as ExtensionAPI;
	const broker = registerDeleteApprovalTool(host, () => {}, () => {});
	const client = new FakeClient();
	const run = broker.openRun({ instanceId: "child", agent: "fixture", client, isCurrent: () => "owned" });
	client.event("agent_start");
	client.event("turn_start");
	client.event("tool_execution_start", "pending");
	const pending = client.request("pending");
	assert.equal(run.hasPending(), true);
	active = false;
	assert.equal(run.hasPending(), false);
	assert.equal(decision(pending), "deny");

	active = true;
	// Another runner registers the same name and the same schema shape, but
	// decisions sent to it cannot answer this runner's child.
	registerDeleteApprovalTool(host, () => {}, () => {});
	client.event("tool_execution_start", "shadowed");
	assert.equal(decision(client.request("shadowed")), "deny");
	assert.deepEqual(broker.list(), []);
});

function receiptFixture() {
	type Tool = Parameters<ExtensionAPI["registerTool"]>[0];
	let tool!: Tool;
	const host = {
		registerTool(value: Tool) { tool = value; },
		on() {},
		getActiveTools: () => [tool.name],
		getAllTools: () => [tool],
	} as unknown as ExtensionAPI;
	const broker = registerDeleteApprovalTool(host, () => {}, () => {});
	const client = new FakeClient();
	broker.openRun({ instanceId: "child", agent: "fixture", client, isCurrent: () => "owned" });
	client.event("agent_start");
	client.event("turn_start");
	client.event("tool_execution_start", "call");
	const replies = client.request("call");
	const [{ requestId }] = broker.list();
	const submit = (action: "approve" | "deny", signal?: AbortSignal) => tool.execute(
		"supervisor-call", { action, requestId, reason: "fixture" }, signal, undefined, {} as ExtensionToolContext,
	);
	return { broker, client, replies, requestId, submit };
}

for (const action of ["approve", "deny"] as const) {
	test(`ordinary approval receipt: ${action} distinguishes local submission from confirmed receipt`, async () => {
		for (const accepted of [true, false]) {
			const { broker, client, replies, requestId, submit } = receiptFixture();
			client.responseResult = accepted;
			const prefix = `Deletion request ${requestId} for "child": ${action}. `;
			if (accepted) {
				const result = await submit(action);
				assert.deepEqual(result.content, [{
					type: "text",
					text: prefix + "The decision was submitted to the local transport. Receipt by the child is unconfirmed. " +
						"It applies only to that unchanged tool call and cannot be resubmitted.",
				}]);
				assert.deepEqual(result.details, { requestId, instanceId: "child", decision: action, reason: "fixture" });
			} else {
				await assert.rejects(submit(action), {
					message: prefix + "The decision was consumed, but delivery could not be confirmed. " +
						"It applies only to that unchanged tool call. Do not resubmit.",
				});
			}
			assert.deepEqual(broker.list(), []);
			await assert.rejects(submit(action), /Unknown or retired/);
			assert.equal(decision(replies), action, "exactly one response attempt, not evidence of delivery");
		}
	});
}

test("ordinary approval receipt: cancellation before submission leaves the request pending", async () => {
	const { broker, replies, requestId, submit } = receiptFixture();
	await assert.rejects(submit("deny", AbortSignal.abort()), {
		message: "Supervisor approval call was cancelled; no decision was submitted.",
	});
	assert.deepEqual(replies, []);
	assert.equal(broker.list()[0].requestId, requestId);
});

test("fresh turns can reuse raw IDs without reusing approvals or parent lineage", () => {
	const { broker, client } = setup();
	client.event("tool_execution_start", "parent");
	client.event("tool_execution_start", "same-id", "parent");
	assert.deepEqual(client.request("same-id"), cancelled); // Cannot masquerade as top-level.
	const original = client.request("same-id", "parent");
	const [{ requestId: oldId }] = broker.list();
	broker.decide(oldId, "approve", "fixture");
	assert.equal(decision(original), "approve");
	assert.deepEqual(client.request("same-id", "parent"), cancelled);

	client.event("tool_execution_end", "same-id");
	client.event("tool_execution_start", "same-id", "parent");
	assert.deepEqual(client.request("same-id", "parent"), cancelled);
	client.event("tool_execution_start", "unfinished");
	const unfinished = client.request("unfinished");
	client.event("turn_end");
	assert.deepEqual(unfinished, cancelled);
	assert.deepEqual(client.request("same-id", "parent"), cancelled);

	client.event("turn_start");
	client.event("tool_execution_start", "orphan", "parent");
	assert.deepEqual(client.request("orphan", "parent"), cancelled); // Parent never started this turn.
	client.event("tool_execution_start", "parent");
	client.event("tool_execution_start", "same-id", "parent");
	const current = client.request("same-id", "parent");
	const [{ requestId: newId }] = broker.list();
	assert.notEqual(newId, oldId);
	assert.throws(() => broker.decide(oldId, "approve", "fixture"), /retired/);
	assert.deepEqual(current, []);
	broker.decide(newId, "deny", "fixture");
	assert.equal(decision(current), "deny");
});
