import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { AgentSession, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ChristinaRpcClient } from "../../mpep/christina-mode/rpc-client.ts";
import { WorkerGuardChannel } from "../../mpep/christina-mode/worker/guard-channel.ts";
import { RpcSubprocess } from "../../mpep/subagent/rpc/client.ts";
import { notifyRadiusPayg, PI_PAYG_WARNING, radiusPublisher, RadiusReceiver } from "../../mpep/subagent/radius.ts";
import { t } from "../../mpep/shared/i18n/index.ts";

// Only a stub of the synchronous SDK notification and the RPC pipes. No
// account, actual model, response headers from the network, or session storage.
function publisher(token: string) {
	const frames: string[] = [];
	const ordinary: string[] = [];
	const ui = { notify: (message: string, _type?: string) => { ordinary.push(message); } };
	const runner = { getUIContext: () => ui };
	let native = false;
	const session = {
		sessionManager: {}, extensionRunner: runner,
		agent: {
			onResponse() {
				if (!native) return;
				const sdk = runner.getUIContext();
				sdk.notify(PI_PAYG_WARNING, "warning");
				sdk.notify(PI_PAYG_WARNING, "warning");
			},
		},
	} as unknown as AgentSession;
	const before = runner.getUIContext;
	radiusPublisher(token)(session, message => frames.push(message));
	const response = (pool: string, warn = false, id = "physical", provider = "radius", status = 200, api = "pi-messages") => {
		native = warn;
		const model = { id, provider, api } as Parameters<NonNullable<typeof session.agent.onResponse>>[1];
		session.agent.onResponse!({ status, headers: { "x-radius-credit-pool": pool } }, model);
		assert.equal(runner.getUIContext, before);
	};
	return { response, frames, ordinary, ui, ctx: { sessionManager: session.sessionManager } as unknown as ExtensionContext };
}

test("Radius requires the corresponding Pi warning on the same physical plan to payg transition", () => {
	const p = publisher("child");
	p.ui.notify(PI_PAYG_WARNING, "warning");
	p.response("payg", true);
	p.response("plan");
	p.response("payg"); // Headers alone cannot manufacture a notice.
	p.response("plan");
	p.response("payg", true, "other");
	p.response("plan");
	p.response("payg", true, "physical", "other");
	p.response("plan");
	p.response("payg", true, "physical", "radius", 200, "openai-completions");
	p.response("plan");
	p.response("unknown");
	p.response("payg", true);
	assert.equal(p.frames.length, 0);
	p.response("plan");
	p.response("payg", true, "physical", "radius", 503);
	assert.equal(p.frames.length, 0);
	p.response("payg", true);
	p.response("payg", true);
	assert.equal(p.frames.length, 1);
	p.response("plan");
	p.response("payg", true);
	assert.equal(p.frames.length, 2);
	assert.notEqual(p.frames[0], p.frames[1]);
	assert.equal(p.frames.some(message => message.includes(PI_PAYG_WARNING)), false);
});

test("Subagent → managed Worker → foreground forwards only one localized UI warning per private event", () => {
	const inner = publisher("child");
	const worker = new WorkerGuardChannel(() => true);
	const relay = publisher(worker.token);
	const sub = new RpcSubprocess("/fixture", []);
	const rpc = new ChristinaRpcClient("/fixture", []);
	const rpcEvents: unknown[] = [];
	const notices: unknown[] = [];
	const foreground = {
		sessionManager: {}, hasUI: true,
		ui: { notify: (...args: unknown[]) => notices.push(args) },
	} as unknown as ExtensionContext;
	Object.assign(sub, { alive: true, radius: new RadiusReceiver("child") });
	Object.assign(rpc, { alive: true, radius: new RadiusReceiver(worker.token), guardChannel: { ready: true } });
	sub.onEvent(event => rpcEvents.push(event));
	rpc.onEvent(event => rpcEvents.push(event));
	sub.onRadiusPayg = () => notifyRadiusPayg(relay.ctx);
	rpc.onRadiusPayg = () => notifyRadiusPayg(foreground);
	const inject = (client: RpcSubprocess | ChristinaRpcClient, message: string) => {
		const line = JSON.stringify({ type: "extension_ui_request", id: message, method: "notify", notifyType: "warning", message });
		Reflect.get(client, "handleData").call(client, line + "\n");
	};
	const saved = process.env;
	try {
		process.env = { PI_CODING_AGENT_DIR: fileURLToPath(new URL(".", import.meta.url)) };
		inner.response("plan");
		inner.response("payg", true);
		inject(sub, "arbitrary warning");
		inject(sub, PI_PAYG_WARNING);
		inject(sub, inner.frames[0]!.replace(":child:", ":previous:"));
		inject(sub, inner.frames[0]! + "x");
		assert.equal(relay.frames.length, 0);
		inject(sub, inner.frames[0]!);
		inject(sub, inner.frames[0]!);
		assert.equal(relay.frames.length, 1);
		inject(rpc, PI_PAYG_WARNING);
		inject(rpc, inner.frames[0]!);
		inject(rpc, relay.frames[0]!);
		inject(rpc, relay.frames[0]!);
		assert.deepEqual(notices, [[t("subagent.radiusPaygWarning"), "warning"]]);
		assert.deepEqual(rpcEvents, []);
	} finally { process.env = saved; }
});
