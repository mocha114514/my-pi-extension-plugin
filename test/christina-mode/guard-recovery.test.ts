import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { FleetSession } from "../../mpep/christina-mode/foreground/fleet-session.ts";
import { ChristinaRoster, TREE_INSTANCE_PROTOCOL } from "../../mpep/christina-mode/roster/slots.ts";
import { registerChristinaTools, type ChristinaToolsHost } from "../../mpep/christina-mode/tools.ts";
import { ChristinaRpcClient } from "../../mpep/christina-mode/rpc-client.ts";
import { GUARD_NOTICE, WorkerGuardChannel } from "../../mpep/christina-mode/worker/guard-channel.ts";
import { ChristinaWorkerManager } from "../../mpep/christina-mode/worker/manager.ts";
import { RELEASE_CAPABILITY, RELEASE_COMMAND } from "../../mpep/christina-mode/worker/release/guard.ts";
import { ABORT_QUEUE_COMMAND } from "../../mpep/christina-mode/worker/task-queue/withdrawal.ts";
import { askChildEnv, askResultDetails, createAskCard, createAskChannel, getAskBridge } from "../../mpep/shared/ask.ts";
import { encodeDeleteRequest } from "../../mpep/shared/delete-approval.ts";
import { setup as setupAsk } from "../ask/fixture.ts";

const environment = process.env;
test.beforeEach(() => {
	const cwd = join(tmpdir(), `guard-recovery-${randomUUID()}`);
	process.env = { PI_CODING_AGENT_DIR: cwd, HOME: cwd, USERPROFILE: cwd, PI_OFFLINE: "1" };
});
test.afterEach(() => { process.env = environment; });

// Keep the actual RPC parser, interruption fence and idle-release preflight.
// Neither a process nor an archive exists. A live peer either lacks the
// release capability or reports pending work, stopping before archive I/O.
function fixture(t: TestContext, initiallyEnabled = true) {
	const cwd = process.env.PI_CODING_AGENT_DIR!;
	const config = { remindIntervalPercent: 0, stallTimeoutSeconds: 1, christinaPrompt: "", remindPrompt: "", filePath: "" };
	const worker = new ChristinaWorkerManager("owner", "guard-test", cwd, cwd, config, undefined, "off", undefined, true, {
		onStateChange() {}, onWakeup() {},
	});
	const sessionId = worker["meta"].sessionId;
	const idle = { sessionId, isStreaming: false, isCompacting: false, pendingMessageCount: 0 };
	const token = randomUUID();
	const release = { name: RELEASE_COMMAND, source: "extension", description: RELEASE_CAPABILITY };
	const commands: typeof release[] = [];
	let enabled = initiallyEnabled;
	const channel = new WorkerGuardChannel(() => enabled);
	const askChannel = createAskChannel();
	const rpc = new ChristinaRpcClient(cwd, [], askChildEnv(askChannel));
	const parent = setupAsk(t);
	const bridge = getAskBridge(parent.pi, parent.ctx);
	assert.ok(bridge);
	worker["hooks"].askBridge = () => bridge;
	const instructions: string[] = [];
	let disposition = "queued";
	let onWrite: (() => void) | undefined;
	const writes: string[] = [];
	const inject = (frame: object) => rpc["handleData"](JSON.stringify(frame) + "\n");
	const notify = (message: string) => inject({ type: "extension_ui_request", method: "notify", id: randomUUID(), message });
	const queue = (fields: object) => notify("MPEP_CHRISTINA_WITHDRAW:" + JSON.stringify({ token, ...fields }));
	const frame = (generation: number, phase: string, guard?: string) =>
		notify(GUARD_NOTICE + channel.token + ":" + JSON.stringify({ generation, phase, guard }));
	const bind = (generation: number, guard: "registered" | "disabled") => {
		frame(generation, "loading");
		queue({ kind: "bind", sessionId });
		frame(generation, "ready", guard);
	};
	const stdin = {
		writable: true,
		write(line: string, done: () => void) {
			const { id, type, message, streamingBehavior } = JSON.parse(line);
			if (streamingBehavior) {
				instructions.push(streamingBehavior);
				onWrite?.();
			}
			writes.push(type);
			queueMicrotask(() => {
				done();
				if (type === "prompt" && !streamingBehavior) {
					const [command, owner, nonce] = message.split(" ");
					assert.equal(command, `/${ABORT_QUEUE_COMMAND}`);
					assert.equal(owner, token);
					queue({ kind: "removed", nonce, items: [] });
				}
				if (type === "extension_ui_response") return;
				const data = type === "get_state" ? idle
					: type === "get_commands" ? { commands }
					: type === "prompt" ? { disposition: streamingBehavior ? disposition : "handled" } : {};
				inject({ type: "response", command: type, id, success: true, data });
			});
			return true;
		},
	};
	Object.assign(rpc, {
		guardChannel: channel, alive: true, containment: { confirmed: () => false },
		proc: { exitCode: null, signalCode: null, stdin },
	});
	Object.assign(worker, {
		client: rpc, [TREE_INSTANCE_PROTOCOL]: true,
		dirLock: { verifyCurrentOwnership: () => ({ ok: true }) },
		writeMeta: () => true,
		spawnProcess: async () => assert.fail("unexpected launch"),
		disposeAsync: async () => assert.fail("unexpected teardown"),
	});
	t.after(rpc.onEvent(event => worker["handleRpcEvent"](rpc, event)));
	t.after(rpc.onUIRequest((message, respond) => worker["handleUIRequest"](rpc, message, respond)));
	worker["activity"].setStatus("idle");
	t.after(() => worker["activity"].clearTimers());
	bind(1, enabled ? "registered" : "disabled");
	assert.ok(channel.ready);
	return {
		worker, rpc, channel, writes, bind, bridge, instructions, frame, inject,
		queued() {
			commands.push(release);
			idle.pendingMessageCount = 1;
		},
		exit() {
			Object.assign(rpc, { alive: false, processExited: true, containment: { confirmed: () => true } });
			worker["handleRpcExit"](rpc, 0);
		},
		disable: () => { enabled = false; }, enable: () => { enabled = true; },
		onWrite: (callback: () => void) => { onWrite = callback; },
		ack: (next: "started" | "queued") => { disposition = next; },
		ask() {
			const previous = parent.notices.length;
			const card = createAskCard("fixture?");
			inject({ type: "agent_start" });
			worker["activity"].handleTaskBoundary({ kind: "start", sessionId });
			inject({
				type: "tool_execution_end", toolName: "ask", toolCallId: randomUUID(), isError: false,
				result: { details: askResultDetails(askChannel, card) },
			});
			assert.equal(parent.notices.length, previous + 1);
			return (answer: string) => parent.reply(card.questionId, answer);
		},
	};
}

test("guard recovery: verified disabled still admits queue withdrawal and release capability checks", async t => {
	const f = fixture(t);
	f.disable();
	f.bind(2, "disabled");
	assert.ok(f.channel.ready);
	await f.worker.control("abort", undefined, result => assert.equal(result.queueCleared, true));
	await assert.rejects(f.worker.releaseIdle(), /does not expose the idle-release guard/);
	assert.deepEqual(f.writes, ["prompt", "abort", "get_state", "get_commands"]);
});

test("guard recovery: a mismatched rebind cannot certify release or withdrawal via idle state and native abort", async t => {
	const f = fixture(t);
	f.bind(2, "disabled");
	assert.equal(f.channel.ready, false);
	f.bind(3, "registered");
	assert.equal(f.channel.ready, false);
	assert.equal((await f.rpc.getState()).pendingMessageCount, 0);
	await assert.rejects(f.worker.releaseIdle(), /approval chain is not ready/);
	await f.worker.control("abort", undefined, result => {
		assert.equal(result.abortAcknowledged, true);
		assert.equal(result.queueCleared, false);
	});
	await assert.rejects(f.worker.releaseIdle(), /active, queued, or pending work/);
	assert.deepEqual(f.writes, ["get_state", "abort"]);
	assert.ok(f.worker.hasLiveProcess());
});

type Peer = ReturnType<typeof fixture>;

// Model the retained v3 API by removing only the new capabilities. The
// actual manager, question dispatcher and RPC pipe stay live across adoption.
function legacy(f: Peer) {
	Object.defineProperties(f.worker, {
		guardAdmission: { value: undefined },
		setApprovalRequired: { value: undefined },
	});
}

async function foreground(f: Peer, replacement?: Peer) {
	const id = "w1";
	const roster = new ChristinaRoster({ ids: () => [id], allocate: () => assert.fail() }, () => f.worker, () => {});
	await roster.manage("wake", id);
	const fleet: FleetSession = Object.assign(Object.create(FleetSession.prototype), {
		roster, store: {}, notices: [], unreadStorage: () => ({ persist() {} }),
	});
	// Exercise the actual legacy lookup through the currently committed host.
	f.worker["hooks"].askBridge = () => fleet["bindingCommitted"] && roster.owns(id, f.worker)
		? fleet["binding"]?.askBridge?.() : undefined;
	const reload = (approvalRequired: boolean) => {
		fleet.detach();
		FleetSession.adopt(fleet);
		const binding = {
			approvalRequired, askBridge: () => f.bridge,
			make() {
				assert.ok(replacement, "no automatic replacement");
				assert.equal(f.worker.hasLiveProcess(), false, "never overlap writers");
				const { worker, rpc } = replacement;
				worker["client"] = undefined;
				worker["spawnProcess"] = async () => {
					worker["client"] = rpc;
					rpc.setApprovalRequired(worker["approvalRequired"]);
					return true;
				};
				return worker;
			},
			wake() {}, changed() {},
		};
		fleet.bind(binding);
		fleet.commitBinding();
	};
	const tools = new Map<string, Parameters<ExtensionAPI["registerTool"]>[0]>();
	const host: Partial<ChristinaToolsHost> = {
		isActive: () => true,
		getRow: (_, workerId) => roster.row(workerId),
		useWorker: (_, workerId, operation, proof) => roster.useWorker(workerId, operation, proof),
		recover: (_, workerId, action, signal) => roster.recover(workerId, action, signal),
	};
	registerChristinaTools({
		registerTool: (tool: Parameters<ExtensionAPI["registerTool"]>[0]) => { tools.set(tool.name, tool); },
	} as unknown as ExtensionAPI, host as ChristinaToolsHost);
	const call = (name: string, args: object) => tools.get(name)!.execute(
		"fixture", { workerId: id, ...args }, undefined, undefined, {} as ExtensionToolContext,
	);
	return {
		roster, reload,
		send: (mode: string) => call("christina_send", { message: "synthetic", mode }),
		control: (action: string) => call("christina_control", { action }),
	};
}

const modes = ["prompt", "steer", "followUp"] as const;

test("guard dispatch: enabling approval fences three modes and Ask on a disabled resident, not management", async t => {
	const f = fixture(t, false);
	const host = await foreground(f);
	host.reload(false);
	for (const mode of modes) await host.send(mode);
	assert.deepEqual(f.instructions, ["followUp", "steer", "followUp"]);
	host.reload(true);
	for (const mode of modes) await assert.rejects(host.send(mode), /safe restart/i);
	const question = f.ask();
	await assert.rejects(question("no"), /safe restart/i);
	assert.equal(f.worker["activity"].hasPendingAnswers, true);
	assert.equal(await host.roster.useWorker("w1", worker => worker.getSnapshot().alive), true);
	await host.control("abort");
	assert.equal(f.worker["activity"].hasPendingAnswers, false);
	await assert.rejects(question("again"), /No pending direct-child question/);
	assert.deepEqual(f.writes.slice(3), ["prompt", "abort", "get_state"]);
	f.enable();
	f.bind(2, "registered");
	host.reload(true);
	await host.roster.manage("wake", "w1");
	await assert.rejects(host.send("steer"), /safe restart/i);
	assert.equal(f.instructions.length, 3);
});

test("guard dispatch: old v3 has no proof, including new questions after repeated foreground takeovers", async t => {
	const f = fixture(t);
	legacy(f);
	const host = await foreground(f);
	host.reload(false);
	await host.send("prompt");
	host.reload(true);
	host.reload(true);
	for (const mode of modes) await assert.rejects(host.send(mode), /safe restart/i);
	const question = f.ask();
	await assert.rejects(question("no"), /safe restart/i);
	assert.deepEqual(f.writes, ["prompt"]);
	host.reload(false);
	await assert.rejects(question("stale"), /No pending direct-child question/);
	assert.equal(f.instructions.length, 1);
	await f.ask()("explicit new answer");
	assert.deepEqual(f.instructions, ["followUp", "steer"]);
});
test("guard dispatch: ordinary foreground reload retains registered admission; loading revokes only until verified", async t => {
	const f = fixture(t);
	const host = await foreground(f);
	host.reload(true);
	for (const mode of modes) await host.send(mode);
	host.reload(true);
	assert.equal(host.roster.getWorker("w1"), f.worker);
	await host.send("prompt");
	f.frame(2, "loading");
	await assert.rejects(host.send("prompt"), /handshake/i);
	f.frame(2, "ready", "registered");
	await host.send("steer");
	assert.deepEqual(f.instructions, ["followUp", "steer", "followUp", "followUp", "steer"]);
});

for (const disposition of ["queued", "started"] as const) {
	test(`guard dispatch: an admitted ask_reply may be ${disposition}; the same card cannot deliver twice`, async t => {
		const f = fixture(t);
		const host = await foreground(f);
		host.reload(true);
		const question = f.ask();
		if (disposition === "started") {
			f.inject({ type: "agent_end", messages: [] });
			f.inject({ type: "agent_settled", aborted: false });
			await f.worker["activity"].confirmSettled(f.rpc, 0);
		}
		f.ack(disposition);
		const reply = await question("response");
		assert.equal((reply.details as { receipt: string }).receipt, disposition);
		await assert.rejects(question("duplicate"), /No pending direct-child question/);
		assert.deepEqual(f.instructions, ["steer"]);
	});
}

test("guard dispatch: recheck after an asynchronous preflight, never recall a submitted instruction", async t => {
	const f = fixture(t);
	const host = await foreground(f);
	host.reload(true);
	f.worker["syncAskRoute"] = async () => {
		await Promise.resolve();
		f.disable();
		f.bind(2, "disabled");
		f.enable();
		f.bind(3, "registered");
	};
	await assert.rejects(host.send("prompt"), /safe restart/i);
	assert.deepEqual(f.writes, []);

	const sent = fixture(t);
	const current = await foreground(sent);
	current.reload(true);
	sent.onWrite(() => {
		sent.disable();
		sent.bind(2, "disabled");
	});
	await current.send("followUp");
	await assert.rejects(current.send("steer"), /safe restart/i);
	assert.deepEqual(sent.writes, ["prompt"]);
});

test("guard recovery: pending approval remains inspectable and decidable, never bypass its delivery proof", async t => {
	const f = fixture(t);
	legacy(f);
	const host = await foreground(f);
	f.inject({
		type: "extension_ui_request", id: "review", method: "select", options: ["deny", "approve"],
		title: encodeDeleteRequest({
			toolCallId: "synthetic", toolName: "fixture", cwd: ".", command: "fixture", reasons: ["fixture"], arguments: {},
		}),
	});
	host.reload(true);
	const [item] = f.worker.listApprovals();
	assert.ok(item);
	await assert.rejects(host.control("restart"), /approval is pending/i);
	await assert.rejects(host.control("reset"), /approval is pending/i);
	await host.roster.useWorker("w1", async manager => {
		const id = item.requestId;
		await assert.rejects(manager.decideInspectedApproval(id, "deny", "fixture"), /full details/i);
		const detail = manager.readApprovalDetail(id)!;
		assert.ok(detail.recordDelivery(0, detail.text.length));
		await manager.decideInspectedApproval(id, "deny", "fixture");
	}, "approval detail delivery");
	assert.deepEqual(f.writes, ["extension_ui_response"]);
});

test("guard recovery: leases, active work, parked questions and queued messages block replacement", async t => {
	const f = fixture(t);
	const host = await foreground(f);
	f.disable();
	f.bind(2, "disabled");
	host.reload(true);
	await host.roster.useWorker("w1", async () => {
		await assert.rejects(host.control("restart"), /operation in progress/i);
	});
	const question = f.ask();
	await assert.rejects(host.control("restart"), /waiting for an answer/i);
	f.inject({ type: "agent_end", messages: [] });
	f.inject({ type: "agent_settled", aborted: false });
	await f.worker["activity"].confirmSettled(f.rpc, 0);
	assert.equal(f.worker.getSnapshot().status, "waiting_answer");
	await assert.rejects(question("not sent"), /safe restart/i);
	await assert.rejects(host.control("restart"), /waiting for an answer.*abort.*withdrawal/i);
	await host.control("abort");
	assert.equal(f.worker.getSnapshot().status, "idle");
	await assert.rejects(question("stale"), /No pending direct-child question/);
	f.queued();
	await assert.rejects(host.control("restart"), /did not confirm it was idle/i);
	assert.equal(host.roster.getWorker("w1"), f.worker);
	assert.deepEqual(f.writes.slice(-2), ["get_commands", "get_state"]);
	assert.equal(f.instructions.length, 0);
});

test("guard recovery: a permanently invalid live channel remains isolated until confirmed exit and ownership release", async t => {
	const f = fixture(t), next = fixture(t);
	const host = await foreground(f, next);
	host.reload(true);
	f.bind(2, "disabled");
	assert.equal((await f.rpc.getState()).pendingMessageCount, 0);
	for (const action of ["restart", "reset"]) await assert.rejects(host.control(action), /safe restart blocked.*still live/i);
	await assert.rejects(host.send("prompt"), /invalid.*blocked/i);
	assert.deepEqual(f.writes, ["get_state"]);
	assert.equal(host.roster.getWorker("w1"), f.worker);
	f.exit();
	await assert.rejects(host.roster.manage("wake", "w1"), /explicit restart/i);
	const lock = f.worker["dirLock"];
	lock.releaseOwnership = () => false;
	await assert.rejects(host.control("restart"), /ownership/i);
	lock.releaseOwnership = () => true;
	await host.control("restart");
	assert.equal(host.roster.getWorker("w1"), next.worker);
	assert.deepEqual(next.writes, []);
	await host.send("prompt");
	assert.deepEqual(next.writes, ["prompt"]);
});

for (const admitted of [true, false]) {
	test(`guard recovery: legacy replacement holds the slot and verifies the new launch (registered=${admitted})`, async t => {
		const f = fixture(t), next = fixture(t, admitted);
		legacy(f);
		const host = await foreground(f, next);
		host.reload(true);
		await assert.rejects(host.control("restart"), /does not expose the idle-release guard/);
		f.worker.releaseIdle = async () => {};
		await assert.rejects(host.control("restart"), /still running/);
		// Only stand in for the signed release outcome. The real roster owns
		// admission and the real replacement manager owns the new handshake.
		const release = Promise.withResolvers<void>();
		f.worker.releaseIdle = async () => {
			await release.promise;
			f.exit();
		};
		const restart = host.control("restart");
		await assert.rejects(host.control("restart"), /starting/);
		await assert.rejects(host.send("prompt"), /starting/);
		release.resolve();
		if (admitted) await restart;
		else await assert.rejects(restart, /safe restart/i);
		assert.equal(host.roster.getWorker("w1"), next.worker);
		assert.deepEqual(next.writes, []);
		if (admitted) await host.send("steer");
		else await assert.rejects(host.send("steer"), /safe restart/i);
		assert.equal(next.instructions.length, admitted ? 1 : 0);
	});
}
test("guard dispatch: change of proof while ask_reply waits prevents its RPC write", async t => {
	const f = fixture(t);
	const host = await foreground(f);
	host.reload(true);
	const answer = f.ask();
	const queued = answer("not sent");
	f.disable();
	f.bind(2, "disabled");
	await assert.rejects(queued, /safe restart/i);
	assert.deepEqual(f.writes, []);
});

test("guard recovery: restricted release still uses the original checks and never starts a replacement", async t => {
	const f = fixture(t);
	const host = await foreground(f);
	f.disable();
	f.bind(2, "disabled");
	host.reload(true);
	await assert.rejects(host.roster.manage("release", "w1"), /idle-release guard/);
	assert.deepEqual(f.writes, ["get_commands"]);
	f.exit();
	f.worker["dirLock"].releaseOwnership = () => true;
	await host.roster.manage("release", "w1");
	assert.equal(host.roster.row("w1").state, "released");
});

test("guard recovery: earlier protocols retain inspection only, never gain dispatch or managed release", async t => {
	for (const version of [1, 2]) {
		const f = fixture(t);
		legacy(f);
		Object.assign(f.worker, {
			[TREE_INSTANCE_PROTOCOL]: false,
			[Symbol.for(`mpep.christina-mode.tree-instance-protocol.v${version}`)]: true,
		});
		const host = await foreground(f);
		for (const required of [false, true]) {
			host.reload(required);
			await assert.rejects(host.send("prompt"), /previous christina runtime/i);
			await assert.rejects(host.roster.manage("release", "w1"), /cannot prove managed release/i);
			assert.equal(await host.roster.useWorker("w1", m => m, "tree provenance"), f.worker);
		}
		await assert.rejects(host.control("restart"), /safe restart blocked/i);
		assert.deepEqual(f.writes, []);
	}
});