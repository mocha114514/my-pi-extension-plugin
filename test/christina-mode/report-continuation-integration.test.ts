import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { join } from "node:path";
import { setImmediate as tick, setTimeout as delay } from "node:timers/promises";
import type { Message } from "@earendil-works/pi-ai";
import { askReplyPrompt, type AskCard } from "../../mpep/shared/ask.ts";
import { child, integration, until } from "./helpers/continuation-integration.ts";

const instanceId = (name: string) => "worker-" + name;

function batchDeliveries(text: string, name: string): number {
	let batch;
	try { batch = JSON.parse(text); }
	catch { return 0; } // Ordinary instructions need not be JSON.
	if (batch?.protocol !== "subagent/v1" || batch.kind !== "wakeup_batch") return 0;
	assert.equal(batch.source, "subagent-extension");
	assert.equal(batch.origin, "plugin");
	assert.ok(Array.isArray(batch.events));
	const instance = instanceId(name);
	let count = 0;
	for (const event of batch.events) {
		if (event.eventType !== "completion" || event.instance !== instance) continue;
		assert.equal(event.agent, "worker");
		assert.match(event.runRef, /^run_[A-Za-z0-9_-]+$/);
		const check = JSON.stringify({ instance, runRef: event.runRef });
		assert.ok(event.summary.startsWith(`Subagent "${instance}" (agent: worker) has completed. Call subagent_check(${check})`));
		count++;
	}
	return count;
}

// Pi projects custom notices into user text blocks. Only inspect those blocks
// at the provider boundary, never an assistant call, tool receipt or details.
function userTexts(request: string) {
	const messages = JSON.parse(request) as Message[];
	return messages.flatMap(message => {
		if (message.role !== "user") return [];
		if (typeof message.content === "string") return [message.content];
		return message.content.flatMap(block => block.type === "text" ? [block.text] : []);
	});
}

function deliveries(request: string, name: string) {
	return userTexts(request).reduce((count, text) => count + batchDeliveries(text, name), 0);
}

type Host = Awaited<ReturnType<typeof integration>>;

function continuation(bundle: boolean, run: (t: TestContext, host: Host) => Promise<void>) {
	test("production continuation: " + (bundle ? "bundle" : "dist"), async layout => {
		// One managed host per SDK layout. Bound cold extension loading separately
		// so it cannot consume the budget for the 19 sequential scenarios.
		let host: Host;
		layout.before(async () => {
			host = await integration(layout, bundle);
		}, { timeout: 20_000 });
		await layout.test("managed worker scenarios", { timeout: 60_000 }, t => run(t, host));
	});
}

for (const bundle of [true, false]) {
	continuation(bundle, async (t, h) => {
		function mailbox(name: string) {
			const suffix = join(instanceId(name), "meta.json");
			for (const [path, file] of h.files) {
				if (path.endsWith(suffix)) return JSON.parse(file.bytes.toString()) as { unread?: boolean };
			}
		}

		async function checkChild(name: string, runRef?: string) {
			const instance = instanceId(name);
			const result = await h.tool(h.peer, "subagent_check", runRef ? { instance, runRef } : { instance });
			const [block] = result.content;
			assert.equal(block.type, "text");
			const { data, ...envelope } = JSON.parse(block.text);
			assert.deepEqual(envelope, {
				protocol: "subagent/v1", source: "subagent-extension", kind: "tool_result",
				origin: "plugin", tool: "subagent_check", ok: true,
			});
			assert.equal(data.instance, instance);
			assert.equal(data.preview, !runRef);
			assert.equal(data.unread, !runRef);
			if (runRef) assert.equal(data.runRef, runRef);
			assert.deepEqual(data.report, { origin: "subagent", text: "private child output" });
		}

		const counts = () => [h.calls.length, h.registered(), h.unread().length, h.reports().length, h.frontCalls.length];
		async function received(total: number) {
			await until(() => h.reports().length >= total, "report " + total);
			await h.front.waitForIdle();
			await tick();
			assert.equal(h.reports().length, total);
			assert.deepEqual(h.errors, []);
		}
		async function first(...names: string[]) {
			const at = h.reports().length;
			h.replies.push({ text: "", tools: names.map(child) }, { text: names[0] + " first" });
			await h.send("A: " + names.join(","));
			await received(at + 1);
			return at;
		}

		await t.test("a late child wakes its worker, not the supervisor; both employee outputs survive", async () => {
			await first("late");
			assert.deepEqual(counts(), [2, 1, 1, 1, 1]);
			h.replies.push({ text: "employee final" });
			h.children.get("late")!.finish();
			await received(2);
			assert.deepEqual(counts(), [3, 2, 2, 2, 2]);
			assert.equal(h.starts.length, 1);
			assert.deepEqual([h.controls.up, h.controls.down], [3, 3]);
			assert.deepEqual(h.outputs(), ["late first", "employee final"]);
			assert.equal(deliveries(h.calls.at(-1)!, "late"), 1);
			assert.ok(!h.frontCalls.some(text => text.includes("private child output") || deliveries(text, "late")));
		});

		await t.test("idle inside agent_settled does not admit a child before the actual settlement", async () => {
			const at = h.reports().length;
			const calls = h.calls.length;
			const { up } = h.controls;
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			h.state.onSettling = () => {
				entered.resolve();
				return release.promise;
			};
			h.replies.push({ text: "", tools: [child("hook")] }, { text: "hook first" });
			const sending = h.send("hook");
			try {
				await entered.promise;
				assert.ok(h.peer.isIdle);
				h.children.get("hook")!.finish();
				await until(() => mailbox("hook")?.unread === true, "child inside settled hook");
				await tick();
				assert.equal(h.controls.up, up);
				assert.equal(h.registered(), at + 1);
				assert.equal(h.calls.length, calls + 2);
				h.replies.push({ text: "after hook" });
			} finally {
				h.state.onSettling = undefined;
				release.resolve();
			}
			await sending;
			await received(at + 2);
			assert.deepEqual(h.outputs().slice(at), ["hook first", "after hook"]);
			assert.equal(h.controls.up, up + 3);
		});

		await t.test("a held settlement probe releases one original request, without another child or timer", async () => {
			const at = h.reports().length;
			const before = h.controls.up;
			const release = Promise.withResolvers<void>();
			const entered = Promise.withResolvers<void>();
			h.state.probe = entered.resolve;
			h.state.settlement = release;
			try {
				h.replies.push({ text: "", tools: [child("early")] }, { text: "early first" });
				await h.send("early");
				h.children.get("early")!.finish();
				await entered.promise;
				await until(() => h.controls.up === before + 1, "waiting during settlement");
				assert.equal(h.registered(), at + 1);
				h.replies.push({ text: "early final" });
			} finally {
				h.state.probe = h.state.settlement = undefined;
				release.resolve();
			}
			await received(at + 2);
			assert.deepEqual(h.outputs().slice(at), ["early first", "early final"]);
			assert.equal(h.controls.up, before + 3);
		});

		await t.test("original owner reattaches after more than five seconds: one passive request and one take", async () => {
			const at = await first("away");
			const { up, down } = h.controls;
			const calls = h.calls.length;
			await h.detach();
			try {
				h.children.get("away")!.finish();
				await until(() => h.controls.up === up + 1, "passive request");
				await delay(5150);
				assert.equal(h.controls.up, up + 1);
				assert.equal(h.controls.down, down);
				assert.equal(h.registered(), at + 1);
				assert.equal(h.calls.length, calls);
				assert.ok(h.peer.isIdle);
				h.replies.push({ text: "after reattachment" });
			} finally { await h.attach(); }
			await received(at + 2);
			assert.deepEqual(h.outputs().slice(at), ["away first", "after reattachment"]);
			assert.equal(h.registered(), at + 2);
			assert.equal(h.calls.length, calls + 1);
			assert.equal(h.controls.up, up + 3);
			assert.equal(h.controls.down, down + 3);
		});

		await t.test("two late completions and one arriving mid-integration share a single R2", async () => {
			const at = await first("one", "two", "three");
			const calls = h.calls.length;
			const ready = Promise.withResolvers<void>();
			const proceed = Promise.withResolvers<void>();
			const { up, down } = h.controls;
			h.replies.push({ text: "draft", before: () => { ready.resolve(); return proceed.promise; } }, { text: "integrated" });
			finishTogether(["one", "two"]);
			try {
				await ready.promise;
				assert.equal(deliveries(h.calls[calls], "one"), 1);
				assert.equal(deliveries(h.calls[calls], "two"), 1);
				assert.equal(h.registered(), at + 2);
				h.children.get("three")!.finish();
				await until(() => h.peer.agent.hasQueuedMessages(), "active R2 steer");
			} finally { proceed.resolve(); }
			await received(at + 2);
			assert.equal(h.registered(), at + 2);
			assert.equal(h.calls.length, calls + 2);
			for (const name of ["one", "two", "three"]) {
				assert.equal(deliveries(h.calls.at(-1)!, name), 1, name);
			}
			assert.deepEqual(h.outputs().slice(at), ["one first", "integrated"]);
			assert.deepEqual([h.controls.up - up, h.controls.down - down], [3, 3]);
		});

		await t.test("already running A uses steering without a second registration", async () => {
			const at = h.reports().length;
			const { up } = h.controls;
			const calls = h.calls.length;
			h.replies.push({ text: "", tools: [child("active")] }, {
				text: "draft", before: async () => {
					h.children.get("active")!.finish();
					await until(() => h.peer.agent.hasQueuedMessages(), "active R1 steer");
				},
			}, { text: "in original run" });
			await h.send("active");
			await received(at + 1);
			assert.equal(h.registered(), at + 1);
			assert.equal(h.controls.up, up);
			assert.equal(h.calls.length, calls + 3);
			assert.equal(deliveries(h.calls.at(-1)!, "active"), 1);
			assert.equal(h.outputs().at(-1), "in original run");
		});

		await t.test("a new question is answered via the real foreground Ask tool on R2", async () => {
			const at = await first("question");
			const calls = h.calls.length;
			h.replies.push({ text: "", tools: [{ name: "ask", args: { question: "Choose the final wording?" } }] },
				{ text: "waiting on R2" });
			h.children.get("question")!.finish();
			assert.ok(h.peer.getActiveToolNames().includes("ask"));
			await until(() => h.worker.getSnapshot().status === "waiting_answer" || !!h.errors.length, "R2 question");
			assert.deepEqual(h.errors, []);
			await h.peer.waitForIdle();
			await h.front.waitForIdle();
			const last = h.results.at(-1) as { card: AskCard };
			assert.ok(last.card.questionId);
			assert.equal(h.reports().length, at + 1);
			assert.equal(h.unread().length, at + 1);
			assert.equal(h.registered(), at + 2);
			h.replies.push({ text: "answered R2" });
			await h.tool(h.front, "ask_reply", { questionId: last.card.questionId, answer: "exact reply" });
			await received(at + 2);
			assert.equal(h.calls.length, calls + 3);
			const answer = askReplyPrompt("Christina", last.card, "exact reply").message;
			assert.equal(userTexts(h.calls.at(-1)!).filter(text => text === answer).length, 1);
			assert.equal(h.registered(), at + 2);
			assert.deepEqual(h.outputs().slice(at), ["question first", "answered R2"]);
		});

		await t.test("B takes priority in preflight, but an unused B cannot displace A", async () => {
			const at = await first("withdraw");
			const gates = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
			const { up } = h.controls;
			const calls = h.calls.length;
			// An input extension handles B locally after a real authenticated
			// preflight. Pi itself supplies the handled disposition and unused receipt.
			const runner = h.peer.extensionRunner;
			const original = runner.emitInput.bind(runner);
			const input = t.mock.method(runner, "emitInput", async (...args: Parameters<typeof original>) => {
				if (args[0] !== "B handled") return original(...args);
				gates.entered.resolve();
				await gates.release.promise;
				return { action: "handled" as const };
			});
			const b = h.worker.sendInstruction("B handled", "followUp");
			try {
				await gates.entered.promise;
				h.children.get("withdraw")!.finish();
				await until(() => mailbox("withdraw")?.unread === true, "A arrived during B");
				assert.equal(h.controls.up, up);
				assert.equal(h.calls.length, calls);
				h.replies.push({ text: "A after unused B" });
			} finally {
				gates.release.resolve();
				input.mock.restore();
			}
			await b;
			await received(at + 2);
			assert.equal(h.calls.length, calls + 1);
			assert.equal(h.registered(), at + 3); // A, unused B, R2
			assert.equal(h.outputs().at(-1), "A after unused B");
		});

		await t.test("a real B take leaves late A mail available without a new call", async () => {
			const reg = h.registered();
			const at = await first("old");
			const { up } = h.controls;
			const calls = h.calls.length;
			h.replies.push({ text: "B only" });
			await h.send("B starts");
			await received(at + 2);
			h.children.get("old")!.finish();
			await until(() => mailbox("old")?.unread === true, "old A mailbox");
			await tick();
			assert.equal(h.calls.length, calls + 1);
			assert.equal(h.registered(), reg + 2);
			assert.equal(h.controls.up, up);
			await checkChild("old");
			assert.ok(mailbox("old")?.unread);
		});

		await t.test("a lost real take confirmation is never retried or promoted by reattachment", async () => {
			const reg = h.registered();
			const at = await first("missing");
			const { up, down } = h.controls;
			const calls = h.calls.length;
			h.controls.drop = down + 3;
			h.children.get("missing")!.finish();
			await until(() => !!h.controls.late, "lost confirmation");
			await h.peer.waitForIdle();
			await h.detach();
			await h.attach();
			h.input.write(h.controls.late);
			await tick();
			assert.equal(h.registered(), reg + 2);
			assert.equal(h.reports().length, at + 1);
			assert.equal(h.calls.length, calls);
			assert.deepEqual([h.controls.up - up, h.controls.down - down], [3, 3]);
			h.replies.push({ text: "ordinary after unknown" });
			await h.send("ordinary");
			await received(at + 2);
			assert.equal(h.calls.length, calls + 1);
			assert.equal(h.outputs().at(-1), "ordinary after unknown");
		});

		await t.test("a queued B gets the next take without any of A's late mail", async () => {
			const at = h.reports().length;
			const reg = h.registered();
			const { up } = h.controls;
			const calls = h.calls.length;
			const starts = h.starts.length;
			let receipt: string | undefined;
			h.replies.push({ text: "", tools: [child("queued")] }, {
				text: "A original",
				async before() {
					receipt = await h.worker.sendInstruction("B queued", "followUp");
					h.children.get("queued")!.finish();
					await until(() => mailbox("queued")?.unread === true, "late mail with queued B");
				},
			}, { text: "B queued final" });
			await h.send("queue after A");
			await received(at + 2);
			assert.match(receipt ?? "", /queued a followUp/);
			assert.equal(h.registered(), reg + 2);
			assert.equal(h.controls.up, up);
			assert.equal(h.calls.length, calls + 3);
			assert.ok(mailbox("queued")?.unread);
			assert.deepEqual(h.outputs().slice(at), ["A original", "B queued final"]);
			assert.equal(h.starts.length, starts);
			assert.equal(deliveries(h.calls.at(-1)!, "queued"), 0);
		});

		await t.test("withdrawal of an acknowledged B leaves the settled A eligible", async () => {
			const at = h.reports().length;
			const reg = h.registered();
			const { up } = h.controls;
			const calls = h.calls.length;
			let queued: string | undefined;
			let stop: Promise<string> | undefined;
			// The queue control reaches Pi first. Let A finish naturally before
			// the subsequent native abort reaches the now-idle worker.
			h.state.holdAbort = true;
			h.replies.push({ text: "", tools: [child("removed")] }, {
				text: "finished before abort",
				async before() {
					queued = await h.worker.sendInstruction("B to withdraw", "followUp");
					stop = h.worker.control("abort");
					await until(() => !h.peer.agent.hasQueuedMessages(), "B removed by Pi");
				},
			});
			try {
				await h.send("A before queue withdrawal");
				assert.match(queued ?? "", /queued a followUp/);
				assert.ok(h.peer.isIdle);
				h.children.get("removed")!.finish();
				await until(() => h.controls.up === up + 1, "waiting for real interrupt confirmation");
				assert.equal(h.calls.length, calls + 2);
				assert.equal(h.registered(), reg + 2);
				h.replies.push({ text: "A after withdrawal" });
			} finally { h.releaseAbort(); }
			assert.match(await stop ?? "", /Withdrew 1 queued/);
			await received(at + 2);
			assert.deepEqual(h.outputs().slice(at), ["finished before abort", "A after withdrawal"]);
			assert.equal(h.registered(), reg + 3);
			assert.equal(h.calls.length, calls + 3);
			assert.equal(h.controls.up, up + 3);
			assert.equal(deliveries(h.calls.at(-1)!, "removed"), 1);
		});

		await t.test("unnegotiated RPC session still receives ordinary subagent notifications", async () => {
			const ordinary = await h.ordinary();
			const reg = h.registered();
			const { up, down } = h.controls;
			const calls = h.calls.length;
			h.replies.push({ text: "", tools: [child("plain")] }, { text: "plain first" }, { text: "plain final" });
			await ordinary.prompt("ordinary child");
			await ordinary.waitForIdle();
			assert.equal(h.calls.length, calls + 2);
			h.children.get("plain")!.finish();
			await until(() => h.calls.length > calls + 2, "ordinary completion");
			await ordinary.waitForIdle();
			assert.equal(h.calls.length, calls + 3);
			assert.equal(deliveries(h.calls.at(-1)!, "plain"), 1);
			assert.equal(h.registered(), reg);
			assert.deepEqual([h.controls.up, h.controls.down], [up, down]);
			assert.deepEqual(h.errors, []);
		});

		function replaceLease(name: string) {
			const suffix = join(instanceId(name), ".rolling", "0", "owner.json");
			const owners = [...h.files].filter(([name]) => name.endsWith(suffix));
			assert.equal(owners.length, 1);
			const owner = owners[0][1];
			const next = { ...JSON.parse(owner.bytes.toString()), token: crypto.randomUUID() };
			owner.bytes = Buffer.from(JSON.stringify(next));
		}

		await t.test("a new lease owner invalidates a passive request before reattachment", async () => {
			const at = await first("lease");
			const { up, down } = h.controls;
			const reg = h.registered();
			const calls = h.calls.length;
			await h.detach();
			try {
				h.children.get("lease")!.finish();
				await until(() => h.controls.up === up + 1, "owner away");
				replaceLease("lease");
			} finally { await h.attach(); }
			await until(() => h.controls.down === down + 1, "fresh challenge");
			await tick();
			assert.equal(h.controls.up, up + 1);
			assert.equal(h.registered(), reg);
			assert.equal(h.calls.length, calls);
			assert.equal(h.reports().length, at + 1);
			assert.ok(mailbox("lease")?.unread);
		});

		await t.test("a read during detachment cannot revive a stale membership", async () => {
			const at = await first("read");
			const { up } = h.controls;
			const calls = h.calls.length;
			const reg = h.registered();
			const { runRef } = h.results.at(-1) as { runRef: string };
			assert.ok(runRef);
			await h.detach();
			try {
				h.children.get("read")!.finish();
				await until(() => h.controls.up === up + 1, "held read");
				await checkChild("read", runRef);
				assert.equal(mailbox("read")?.unread, false);
			} finally { await h.attach(); }
			await tick();
			assert.equal(h.registered(), reg);
			assert.equal(h.calls.length, calls);
			assert.equal(h.reports().length, at + 1);
			assert.deepEqual(h.errors, []);
		});

		// Synchronize the fake children's idle replies, not the production queue.
		// Both terminal writes then finish before the same setImmediate flush.
		function finishTogether(names: string[]) {
			const idle = Promise.withResolvers<void>();
			let ready = 0;
			for (const name of names) {
				const client = h.children.get(name)!;
				const getState = client.getState.bind(client);
				let samples = 0;
				t.mock.method(client, "getState", async () => {
					if (++samples === 2) {
						if (++ready === names.length) idle.resolve();
						await idle.promise;
					}
					return getState();
				});
				client.finish();
			}
		}

		// The grant is live, but Pi has not taken the custom message. Keep
		// preparation suspended through the mailbox change's scheduled flush.
		async function prepare(initial: string[], change: () => Promise<void>) {
			const previous = new Set(h.registeredIds());
			const { up, down } = h.controls;
			const starts = h.starts.length;
			const calls = h.calls.length;
			const release = Promise.withResolvers<void>();
			let preparing: string | undefined;
			h.state.beforeCustom = content => {
				preparing = content;
				return release.promise;
			};
			let old: string;
			try {
				if (initial.length > 1) {
					await h.detach();
					try {
						finishTogether(initial);
						await until(() => h.controls.up === up + 1, "original batch request");
						assert.ok(initial.every(name => mailbox(name)?.unread));
					} finally { await h.attach(); }
				} else h.children.get(initial[0])!.finish();
				await until(() => !!preparing, "custom preparation");
				for (const name of initial) assert.equal(batchDeliveries(preparing!, name), 1);
				const issued = h.registeredIds().filter(id => !previous.has(id));
				assert.equal(issued.length, 1);
				old = issued[0];
				await change();
				// markRead emits synchronously, ahead of this immediate. No sleep
				// or later completion is needed to advance the notice queue.
				await tick();
				assert.deepEqual([h.controls.up - up, h.controls.down - down], [2, 2]);
				assert.deepEqual([h.calls.length, h.starts.length], [calls, starts]);
			} finally {
				h.state.beforeCustom = undefined;
				release.resolve();
			}
			await h.peer.waitForIdle();
			await until(() => !h.registeredIds().includes(old), "unused grant retired");
			return old;
		}

		async function readResult(name: string) {
			const instance = instanceId(name);
			const items = h.results as { instanceId?: string; runRef?: string }[];
			const runRef = items.find(item => item?.instanceId === instance)?.runRef;
			assert.ok(runRef);
			await checkChild(name, runRef);
			assert.equal(mailbox(name)?.unread, false);
		}

		for (const { label, stale, live, arriving } of [
			{ label: "reading one member preserves its unread sibling", stale: "jade", live: "slate", arriving: false },
			{ label: "losing the whole batch preserves a new arrival", stale: "opal", live: "onyx", arriving: true },
		]) {
			await t.test("custom preparation: " + label, async () => {
				const at = await first(stale, live);
				const [calls, reg, unread] = counts();
				const starts = h.starts.length;
				const { up, down } = h.controls;
				let front = h.frontCalls.length;
				const old = await prepare(arriving ? [stale] : [stale, live], async () => {
					if (arriving) {
						h.children.get(live)!.finish();
						await until(() => !!mailbox(live)?.unread, "new arrival during preparation");
						replaceLease(stale);
					} else await readResult(stale);
					assert.ok(mailbox(live)?.unread);
					front = h.frontCalls.length;
					h.replies.push({ text: live + " integrated" });
				});
				await received(at + 2);
				assert.deepEqual(counts(), [calls + 1, reg + 2, unread + 1, at + 2, front + 1]);
				assert.deepEqual(h.outputs().slice(at), [stale + " first", live + " integrated"]);
				assert.ok(!h.reports().at(-1)?.outputId?.endsWith(old));
				assert.equal(h.starts.length, starts + 1);
				assert.equal(deliveries(h.calls.at(-1)!, stale), 0);
				assert.equal(deliveries(h.calls.at(-1)!, live), 1);
				assert.deepEqual([h.controls.up - up, h.controls.down - down], [6, 5]);
			});
		}

		for (const name of ["empty", "unchanged"]) {
			await t.test("custom preparation: no automatic retry for " + name + " membership", async () => {
				const at = await first(name);
				const [calls, reg, unread, , front] = counts();
				const starts = h.starts.length;
				const { up, down } = h.controls;
				let abort: Promise<void> | undefined;
				await prepare([name], async () => {
					if (name === "empty") await readResult(name);
					else abort = h.peer.abort(); // Resolves after the hook is released.
				});
				await abort;
				await tick();
				await tick();
				assert.equal(mailbox(name)?.unread, name === "unchanged");
				assert.ok(h.peer.isIdle);
				assert.deepEqual(counts(), [calls, reg + 1, unread, at + 1, front]);
				assert.equal(h.starts.length, starts);
				assert.deepEqual([h.controls.up - up, h.controls.down - down], [3, 2]);
				assert.deepEqual(h.errors, []);
			});
		}
	});
}
