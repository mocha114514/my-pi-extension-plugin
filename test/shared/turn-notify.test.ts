import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { SessionManager, type MessageEndEvent } from "@earendil-works/pi-coding-agent";
import { t as translate } from "../../mpep/shared/i18n/index.ts";
import { createTurnNotify } from "../../mpep/turn-notify/index.ts";
import { buildNotificationCommands, dispatchNotification } from "../../mpep/turn-notify/notify.ts";

function setup(t: TestContext) {
	const previous = process.env.PI_CODING_AGENT_DIR;
	const cwd = join(tmpdir(), `mpep-notify-${randomUUID()}`);
	process.env.PI_CODING_AGENT_DIR = cwd;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
	});
	const bodies: string[] = [];
	let clock = 0;
	const handler = createTurnNotify((_title, body) => bodies.push(body), () => clock);
	const end = (stopReason: string) => handler.messageEnd({
		type: "message_end", message: { role: "assistant", stopReason },
	} as MessageEndEvent);
	const sessionManager = SessionManager.inMemory(cwd);
	const request = { sessionManager, sessionId: sessionManager.getSessionId() };
	return { handler, end, request, bodies, advance: (seconds: number) => { clock += seconds * 1000; } };
}

test("MPEP notify: final length is truncated; automatic retry reports only the final outcome", t => {
	const { handler, end, bodies, advance } = setup(t);
	end("length");
	handler.agentSettled();
	handler.agentStart();
	advance(3);
	end("length");
	handler.agentSettled();
	handler.agentStart();
	advance(4);
	end("length");
	handler.agentStart();
	end("error");
	handler.agentStart();
	advance(2);
	end("stop");
	handler.agentSettled();
	handler.agentSettled();
	assert.deepEqual(bodies, [
		translate("turnNotify.truncated"),
		translate("turnNotify.truncatedWithSeconds", { elapsed: "3s" }),
		translate("turnNotify.bodyWithSeconds", { elapsed: "6s" }),
	]);
});

test("MPEP notify: cancellation, swallowed resumes and unrelated inputs do not leak the clock", t => {
	const { handler, request, end, bodies, advance } = setup(t);
	for (const kind of ["cancelled", "intercepted", "aborted"] as const) {
		handler.agentStart();
		advance(40);
		end("toolUse");
		handler.handoff({ kind: "hold", request });
		handler.agentSettled(kind === "aborted");
		if (kind === "cancelled") handler.handoff({ kind, request });
		if (kind === "intercepted") {
			handler.handoff({ kind: "resume", request, text: "resume" });
			handler.input("extension", "resume");
		}
		handler.input("interactive", "resume");
		handler.beforeAgentStart("resume");
		handler.agentStart();
		advance(1);
		end("stop");
		handler.agentSettled();
	}
	assert.deepEqual(bodies, Array(3).fill(translate("turnNotify.bodyWithSeconds", { elapsed: "1s" })));
});

test("MPEP notify: aborted recovery stays silent; native continuation releases the hold", t => {
	const { handler, request, end, bodies } = setup(t);
	handler.agentStart();
	end("length");
	handler.compactionFailed({
		type: "session_compact_failed", reason: "overflow", aborted: true, willRetry: false, fromExtension: false,
	});
	handler.agentSettled();
	handler.agentStart();
	end("aborted");
	handler.agentSettled();
	assert.deepEqual(bodies, []);
	handler.agentStart();
	handler.handoff({ kind: "hold", request });
	handler.handoff({ kind: "continued", request });
	end("error");
	handler.agentSettled();
	assert.deepEqual(bodies, [translate("turnNotify.failedWithSeconds", { elapsed: "0s" })]);
});

test("MPEP notify: nonzero helpers and duplicate failure events fall back at most once", () => {
	const run = (platform: NodeJS.Platform, statuses: Array<number | "throw" | "error">) => {
		const children: EventEmitter[] = [];
		let bells = 0;
		const commands = buildNotificationCommands("test", "silent", "test.wav", platform);
		dispatchNotification(commands, () => {
			const child = new EventEmitter();
			children.push(child);
			if (statuses[children.length - 1] === "throw") throw new Error("missing helper");
			return Object.assign(child, { unref() {} }) as unknown as ChildProcess;
		}, () => { bells++; });
		assert.equal(children.length, statuses.length);
		for (const [i, status] of statuses.entries()) {
			if (status === "throw") continue;
			if (status === "error") children[i].emit("error", new Error("spawn error"));
			children[i].emit("close", status === "error" ? -1 : status);
		}
		return bells;
	};
	assert.equal(run("win32", [1]), 1);
	assert.equal(run("win32", [0]), 0);
	assert.equal(run("linux", [1, 0]), 0);
	assert.equal(run("darwin", [0, 1]), 1);
	assert.equal(run("linux", ["error", "error"]), 1);
	assert.equal(run("darwin", ["throw", "throw"]), 1);
});
