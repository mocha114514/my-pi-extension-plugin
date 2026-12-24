import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { encodeDeleteRequest } from "../../mpep/shared/delete-approval.ts";
import type { RpcEvent, RpcUIRequestHandler, RpcUIResponse } from "../../mpep/subagent/rpc/client.ts";
import { DeleteApprovalBroker } from "../../mpep/subagent/delete-approval/broker.ts";
import extension from "../../mpep/subagent/index.ts";
import { sandbox } from "./helpers/lifecycle-runner.ts";

test("UI rebind keeps the pending request and the same run's next approval channel", async t => {
	const { root } = sandbox(t);
	const tools: Array<{ name: string; parameters: unknown }> = [];
	type Hook = (event: object, ctx: ExtensionContext) => unknown;
	const hooks = new Map<string, Hook[]>();
	extension({
		on(name: string, hook: Hook) { hooks.set(name, [...(hooks.get(name) ?? []), hook]); },
		registerTool(tool: typeof tools[number]) { tools.push(tool); },
		registerCommand() {},
		getActiveTools: () => tools.map(tool => tool.name),
		getAllTools: () => tools,
		sendMessage() {},
	} as unknown as ExtensionAPI);
	let id = randomUUID();
	const sessionManager = { getSessionId: () => id, getSessionFile: () => undefined };
	const emit = async (type: string) => {
		// Each bind replaces the UI facade and context, not the runner or the session manager.
		const ctx = { cwd: root, sessionManager, mode: "rpc", hasUI: true, ui: {}, isIdle: () => true } as unknown as ExtensionContext;
		for (const hook of hooks.get(type) ?? []) await hook({ type, messages: [] }, ctx);
	};
	t.after(() => emit("session_shutdown"));
	await emit("session_start");
	const list = t.mock.method(DeleteApprovalBroker.prototype, "list");
	await emit("context");
	const broker = list.mock.calls[0].this as DeleteApprovalBroker;

	// Attach a simulated run to the actual registered broker. No dispatch or child process.
	let event!: (event: RpcEvent) => void;
	let dialog: RpcUIRequestHandler | undefined;
	broker.openRun({
		agent: "fixture", instanceId: "fixture-test", isCurrent: () => "owned",
		client: {
			alive: true,
			onEvent(listener) { event = listener; return () => {}; },
			onUIRequest(handler) { dialog = handler; return () => { dialog = undefined; }; },
			onExit: () => () => {},
		},
	});
	event({ type: "agent_start" });
	event({ type: "turn_start" });
	const request = (toolCallId: string) => {
		event({ type: "tool_execution_start", toolCallId });
		const replies: RpcUIResponse[] = [];
		assert.equal(dialog?.({
			method: "select", options: ["deny", "approve"],
			title: encodeDeleteRequest({
				toolCallId, toolName: "fixture", cwd: root, command: "fixture", reasons: ["fixture"], arguments: {},
			}),
		}, response => { replies.push(response); return true; }), true);
		return replies;
	};
	const first = request("first");
	const [{ requestId }] = broker.list();
	await emit("session_start");
	assert.deepEqual(first, []);
	assert.equal(broker.list()[0].requestId, requestId);
	broker.decide(requestId, "deny", "fixture");
	assert.deepEqual(first, [{ value: JSON.stringify({ decision: "deny", reason: "fixture" }) }]);
	const next = request("next");
	assert.equal(broker.list()[0].request.toolCallId, "next");
	id = randomUUID();
	await emit("session_start");
	assert.deepEqual(next, [{ cancelled: true }]);
	assert.equal(dialog, undefined);
	assert.deepEqual(broker.list(), []);
});
