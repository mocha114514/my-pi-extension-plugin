import assert from "node:assert/strict";
import test from "node:test";
import { integration, until } from "./helpers/continuation-integration.ts";

test("parked Ask recovery / managed Pi bundle, memory archive", { timeout: 45_000 }, async t => {
	const h = await integration(t, true);
	const inbox = h.fleet["reportScope"]!.inbox;
	const client = h.worker["client"]!;
	const reports = client["reports"]!;
	assert.ok(reports.supportsOrigins && reports.supportsHandoff);
	const probes = t.mock.method(inbox, "recoveryTarget");
	const checked = (id: string) => probes.mock.calls.filter(call => call.arguments[0] === id).length;

	function file(id: string, extension: string) {
		const found = [...h.files].find(([name]) => name.endsWith(`.report-${id}.${extension}`));
		assert.ok(found);
		return found[1];
	}

	async function ask(label: string, child?: string) {
		h.replies.push(
			{ text: "", tools: [{ name: "ask", args: { question: "Choose " + label + "?" } }] },
			{ text: "Waiting for " + label },
		);
		if (child) h.children.get(child)!.finish();
		else await h.send(label);
		await until(() => h.worker.getSnapshot().status === "waiting_answer", label);
		await h.peer.waitForIdle();
		await h.front.waitForIdle();
		const id = client.reportTask;
		assert.ok(id && h.registeredIds().includes(id));
		const { questionId } = (h.results.at(-1) as { card: { questionId: string } }).card;
		assert.ok(questionId);
		const registration = Buffer.from(file(id, "json").bytes);
		const candidate = Buffer.from(file(id, "pending").bytes);
		return {
			id, questionId,
			unchanged() {
				assert.ok(h.registeredIds().includes(id));
				assert.ok(file(id, "json").bytes.equals(registration));
				assert.ok(file(id, "pending").bytes.equals(candidate));
			},
		};
	}

	async function ordinary(label: string) {
		const before = h.reports().length;
		h.replies.push({ text: label });
		await h.send(label);
		await until(() => h.reports().length === before + 1, label);
		await h.front.waitForIdle();
		assert.equal(h.outputs().at(-1), label);
	}

	// Observe real timer rounds using a second, still eligible ticket. Merely
	// clearing the timer or retiring the old registration must not pass.
	async function checkRounds(live: string, ...displaced: string[]) {
		probes.mock.resetCalls();
		await until(() => checked(live) >= 2, "live recovery rounds");
		for (const id of displaced) assert.equal(checked(id), 0, "displaced Ask still polled");
	}

	const first = await ask("first");
	await ordinary("replacement");
	const stopped = await ask("abort only");
	const result = await h.tool(h.front, "christina_control", { workerId: "w1", action: "abort" });
	const abort = JSON.parse((result.content[0] as { text: string }).text);
	assert.ok(abort.ok && abort.data.queueCleared);
	await t.test("a real take stops only the displaced wait; abort alone does not", async () => {
		await checkRounds(stopped.id, first.id);
		first.unchanged();
		stopped.unchanged();
	});

	await ordinary("after abort");
	await h.detach();
	await h.attach();
	await t.test("the same fleet retains the decision; a real reply still delivers", async () => {
		const active = await ask("answer me");
		await checkRounds(active.id, first.id, stopped.id);
		first.unchanged();
		stopped.unchanged();
		h.replies.push({ text: "answered" });
		await h.tool(h.front, "ask_reply", { questionId: active.questionId, answer: "yes" });
		await until(() => h.outputs().includes("answered"), "answer delivery");
		await h.front.waitForIdle();
		assert.ok(!h.registeredIds().includes(active.id));
	});

	await t.test("a child continuation parks R2, not its already delivered first report", async () => {
		const count = h.reports().length;
		const name = "follow-on";
		h.replies.push(
			{ text: "", tools: [{ name: "subagent", args: { agent: "memory", task: name, name } }] },
			{ text: "first report" },
		);
		await h.send("delegate");
		await until(() => h.reports().length === count + 1, "first report");
		await h.front.waitForIdle();
		const r1 = h.reports()[count].outputId!;
		const r2 = await ask("follow-on question", name);
		assert.ok(!r1.endsWith(r2.id));
		await ordinary("after R2");
		const active = await ask("before reload");
		await h.detach();
		await h.attach();
		await checkRounds(active.id, r2.id);
		assert.equal(h.fleet.getOutput("w1", r1)?.text, "first report");
		r2.unchanged();
		active.unchanged();
	});

	await t.test("a torn decision ending in LF cannot masquerade as a waiting candidate", async () => {
		const old = await ask("torn");
		const mailbox = file(old.id, "pending");
		mailbox.bytes = Buffer.concat([mailbox.bytes, Buffer.from("a".repeat(64) + "\n")]);
		assert.ok(inbox.candidate(inbox.identity(old.id)!));
		assert.equal(inbox.recoveryTarget(old.id), null);
		await ordinary("after torn decision");
		await checkRounds(old.id, first.id, stopped.id);
	});

	await t.test("a lost take leaves the wait polled even after B's started ACK and output", async t => {
		const old = await ask("lost take");
		// Pi invokes onStarted before agent.prompt. Hold that exact gap, then
		// lose only the take and let the genuine mailbox recover B's result.
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const prompt = h.peer.agent.prompt.bind(h.peer.agent);
		t.mock.method(h.peer.agent, "prompt", async (...args: Parameters<typeof prompt>) => {
			entered.resolve();
			await release.promise;
			return prompt(...args);
		});
		const drop = t.mock.method(reports, "receive", () => {});
		const next = ordinary("B without receipt");
		try {
			await entered.promise;
			assert.equal(client.reportTask, null);
			assert.equal(drop.mock.callCount(), 0);
			await checkRounds(old.id, first.id);
		} finally { release.resolve(); }
		try {
			await next;
			assert.equal(drop.mock.callCount(), 1);
			assert.equal(client.reportTask, null);
		} finally { drop.mock.restore(); }
		await checkRounds(old.id, first.id);
		old.unchanged();
	});

	await t.test("an answer submitted behind B's preflight keeps the original poll", async t => {
		const old = await ask("send race");
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const runner = h.peer.extensionRunner;
		const input = runner.emitInput.bind(runner);
		t.mock.method(runner, "emitInput", async (...args: Parameters<typeof input>) => {
			entered.resolve();
			await release.promise;
			return input(...args);
		});
		const next = ordinary("racing B");
		await entered.promise;
		const reply = h.tool(h.front, "ask_reply", { questionId: old.questionId, answer: "late" });
		const rejected = assert.rejects(reply, /no longer active|expired|cancelled/i);
		try { await checkRounds(old.id, first.id); }
		finally { release.resolve(); }
		await Promise.all([next, rejected]);
		await checkRounds(old.id, first.id);
		old.unchanged();
	});

	await t.test("a sealed answer still recovers once after a transient collection failure and a new take", async t => {
		const old = await ask("sealed");
		const receive = inbox.receive.bind(inbox);
		const busy = t.mock.method(inbox, "receive", (...args: Parameters<typeof receive>) => {
			if (args[0].reportId === old.id) throw new Error("synthetic busy inbox");
			return receive(...args);
		});
		try {
			h.replies.push({ text: "late delivery" });
			await h.tool(h.front, "ask_reply", { questionId: old.questionId, answer: "yes" });
			await h.peer.waitForIdle();
			assert.equal(inbox.recoveryTarget(old.id)?.state, "waiting");
			await ordinary("newer report");
			assert.ok(!h.outputs().includes("late delivery"));
		} finally { busy.mock.restore(); }
		await until(() => h.outputs().includes("late delivery"), "original sealed result");
		await h.front.waitForIdle();
		assert.equal(h.outputs().filter(text => text === "late delivery").length, 1);
		const latest = h.fleet.getLatestOutput("w1")!;
		assert.equal(h.fleet.getOutput("w1", latest.outputId)?.text, "newer report");
	});

	const expected = new Set(["worker_finished", "roster_ready"]);
	assert.deepEqual(h.notices().filter(n => !expected.has(n.eventType)), []);
	assert.deepEqual(h.errors, []);
});
