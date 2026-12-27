import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import type { ChristinaWorkerNoticeEvent } from "../../mpep/christina-mode/protocol.ts";
import type { RpcEvent } from "../../mpep/christina-mode/rpc-client.ts";
import { integration, until } from "./helpers/continuation-integration.ts";

test("unconfirmed delivery / managed Pi bundle, memory archive", { timeout: 35_000 }, async t => {
	const h = await integration(t, true);
	const client = h.worker["client"]!;
	const inbox = h.fleet["reportScope"]!.inbox;
	assert.equal(client.guardAdmission, "registered");
	assert.ok(client["reports"]?.supportsHandoff);

	// The integration helper's unread() intentionally selects only completed
	// handoffs. An extension warning must reach the ordinary unread journal.
	const warnings = () => h.fleet.listUnread("w1")
		.map(row => JSON.parse(row.message) as ChristinaWorkerNoticeEvent)
		.filter(event => event.eventType === "worker_extension_error");
	const wakes = () => h.notices().filter(event => event.eventType === "worker_extension_error");
	const receive = t.mock.method(inbox, "receive");
	const probes = t.mock.method(inbox, "recoveryTarget");

	function mailbox(id: string) {
		const entry = [...h.files].find(([path]) => path.endsWith(".report-" + id + ".pending"));
		assert.ok(entry);
		return entry[1];
	}

	async function delivered(text: string) {
		await until(() => h.outputs().includes(text), "sealed report delivery");
		await h.front.waitForIdle();
		assert.equal(h.outputs().filter(body => body === text).length, 1);
	}

	// Both faults produce the same genuine settlement hint. Intercept only
	// the original producer's decision append to this in-memory descriptor.
	async function interruptAppend(phase: "before" | "after", text: string) {
		const write = fs.writeSync;
		const calls = h.calls.length;
		let id: string | undefined;
		let frame: RpcEvent | undefined;
		let held: { position: number; bytes: Buffer } | undefined;
		const detach = h.peer.subscribe(event => {
			if (event.type === "agent_end") id = client.reportTask ?? undefined;
		});
		const off = client.onEvent(event => {
			if (event.type === "agent_settled") frame = event;
		});
		const fault = t.mock.method(fs, "writeSync", (fd: number, buf: Buffer, offset: number, length: number, position: number) => {
			if (!id || held || fd >= 0 || !(position > 0) || fs.fstatSync(fd).ino !== mailbox(id).ino) {
				return write(fd, buf, offset, length, position);
			}
			held = { position, bytes: Buffer.from(buf.subarray(offset, offset + length)) };
			if (phase === "after") {
				write(fd, buf, offset, length, position);
				throw new Error("synthetic post-write exception");
			}
			throw Object.assign(new Error("synthetic busy mailbox"), { code: "EBUSY" });
		});
		syncBuiltinESMExports();
		try {
			h.replies.push({ text });
			await h.send("report " + phase);
		} finally {
			fault.mock.restore();
			syncBuiltinESMExports();
			detach();
			off();
		}
		assert.ok(id && held && frame);
		assert.deepEqual(frame.report, { state: "unconfirmed", reportId: id });
		assert.equal(frame.aborted, false);
		assert.ok(receive.mock.calls.some(call => call.arguments[0].reportId === id && call.arguments[2] === "settled"));
		await until(() => h.worker.getSnapshot().status === "idle", "transport settled");
		assert.equal(h.calls.length, calls + 1);
		return { id, held, frame };
	}

	await t.test("a parked Ask is not a delivery fault; a normal reply completes it", async () => {
		h.replies.push(
			{ text: "", tools: [{ name: "ask", args: { question: "Choose one?" } }] },
			{ text: "waiting for an answer" },
		);
		await h.send("ask first");
		await until(() => h.worker.getSnapshot().status === "waiting_answer", "parked Ask");
		assert.equal(warnings().length, 0);
		const { questionId } = (h.results.at(-1) as { card: { questionId: string } }).card;
		h.replies.push({ text: "answered" });
		await h.tool(h.front, "ask_reply", { questionId, answer: "one" });
		await delivered("answered");
		assert.equal(warnings().length, 0);
	});

	await t.test("the complete decision wins over a post-write exception", async () => {
		await interruptAppend("after", "already confirmed");
		await delivered("already confirmed");
		assert.equal(warnings().length, 0);
		assert.equal(wakes().length, 0);
	});

	const prior = h.fleet.getLatestOutput("w1");
	const completed = h.unread().length;
	const draft = "private candidate awaiting confirmation";
	const { id, held, frame } = await interruptAppend("before", draft);
	const calls = h.calls.length;
	const file = mailbox(id);
	const rounds = () => probes.mock.calls.filter(call => call.arguments[0] === id).length;
	await until(() => rounds() >= 2, "original recovery path");
	await h.front.waitForIdle();

	await t.test("one EBUSY leaves a verified candidate, not a result or a worker failure", () => {
		assert.equal(client.reportTask, id);
		assert.equal(file.bytes.length, held.position);
		assert.equal(inbox.candidate(inbox.identity(id)!)?.text, draft);
		assert.deepEqual(h.fleet.getLatestOutput("w1"), prior);
		assert.equal(h.unread().length, completed);
		assert.equal(h.worker.getSnapshot().finalOutput, "");
		assert.ok(!h.worker.getSnapshot().lastError);
		assert.ok(!h.notices().some(event => event.eventType === "worker_stopped_with_error"));
		assert.ok(!h.outputs().includes(draft));
	});

	// Replay only the observed settlement, never the instruction or the model.
	const initial = warnings().length;
	client["handleData"](JSON.stringify(frame) + "\n");
	const baseline = rounds();
	await until(() => rounds() > baseline, "recovery after duplicate settlement");
	await h.front.waitForIdle();
	await t.test("warn once about unconfirmed delivery, without content, diagnostics or credentials", () => {
		assert.equal(initial, 1, "missing non-completion warning for the original settlement");
		assert.equal(warnings().length, 1);
		assert.equal(wakes().length, 1);
		const [notice] = warnings();
		assert.equal(notice.workerId, "w1");
		assert.ok(!("outputId" in notice));
		const message = notice.summary + " " + notice.workerError.text;
		assert.match(message, /report.*deliver.*(unconfirmed|not (yet )?confirmed)|报告交付尚未确认/i);
		const payload = JSON.stringify([notice, wakes()[0]]);
		assert.ok(!payload.includes(draft) && !/EBUSY|synthetic busy|[a-f0-9]{64}|\.pending|failed|失败/i.test(payload));
	});

	await t.test("the original late decision delivers once without reissuing the task", async () => {
		const before = warnings().length;
		assert.equal(mailbox(id), file);
		assert.equal(file.bytes.length, held.position);
		// Make only the genuine, previously withheld bytes visible. No new
		// settlement, fabricated decision, direct receive or manual timer tick.
		file.bytes = Buffer.concat([file.bytes, held.bytes]);
		await delivered(draft);
		assert.equal(h.unread().length, completed + 1);
		assert.equal(warnings().length, before);
		assert.equal(h.calls.length, calls);
		assert.deepEqual(h.errors, []);
	});

	await t.test("a throwing warning hook neither retries the wake nor blocks later receipt", async t => {
		const hooks = h.worker["activity"]["port"].hooks;
		const attempts: string[] = [];
		const failing = t.mock.method(hooks, "onWakeup", (event: Parameters<typeof hooks.onWakeup>[0]) => {
			attempts.push(event.eventType);
			throw new Error("synthetic wake failure");
		});
		const next = await interruptAppend("before", "recovered despite wake failure");
		try {
			client["handleData"](JSON.stringify(next.frame) + "\n");
			assert.deepEqual(attempts, ["worker_extension_error"]);
		} finally { failing.mock.restore(); }
		const pending = mailbox(next.id);
		assert.equal(pending.bytes.length, next.held.position);
		pending.bytes = Buffer.concat([pending.bytes, next.held.bytes]);
		await delivered("recovered despite wake failure");
		assert.equal(h.calls.length, calls + 1);
		assert.equal(warnings().length, 1);
	});

	await t.test("a late settlement cannot borrow the new run's unconfirmed candidate", async () => {
		// Pi's extension settlement hook is after agent_end but before publication.
		let observed = false;
		h.state.onSettling = async () => {
			const current = client.reportTask;
			if (!current || current === id || inbox.candidate(inbox.identity(current)!)?.text !== "next result") return;
			observed = true;
			client["handleData"](JSON.stringify(frame) + "\n");
		};
		try {
			h.replies.push({ text: "next result" });
			await h.send("independent task");
		} finally { h.state.onSettling = undefined; }
		assert.ok(observed);
		await delivered("next result");
		assert.equal(warnings().length, 1);
		assert.equal(wakes().length, 1);
		assert.equal(h.calls.length, calls + 2);
		assert.deepEqual(h.errors, []);
	});
});
