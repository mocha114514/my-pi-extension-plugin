import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import test from "node:test";

const forbidden = () => assert.fail("Unexpected process, network, write RPC or navigation mutation");

// Install before loading the TS modules. Exercise both real codecs, including
// the hello and MACs, with fragmented buffers and no listening OS socket.
function memoryWire(t) {
	const wire = { exchanges: [], accept: undefined, changeReply: undefined, changeRequest: undefined };
	t.mock.method(globalThis, "fetch", forbidden);
	for (const api of ["spawn", "spawnSync", "fork", "exec", "execSync", "execFile", "execFileSync"]) {
		t.mock.method(childProcess, api, forbidden);
	}
	t.mock.method(net.Socket.prototype, "connect", forbidden);
	t.mock.method(net.Server.prototype, "listen", forbidden);
	t.mock.method(net, "createServer", accept => {
		const listener = new EventEmitter();
		listener.unref = () => {};
		listener.close = () => { if (wire.accept === accept) wire.accept = undefined; };
		listener.listen = options => {
			assert.equal(options.host, "127.0.0.1");
			wire.accept = accept;
			queueMicrotask(() => listener.emit("listening"));
		};
		listener.address = () => ({ port: 41234 });
		return listener;
	});
	t.mock.method(net, "createConnection", options => {
		assert.deepEqual(options, { host: "127.0.0.1", port: 41234 });
		const exchange = { request: 0, response: 0 };
		wire.exchanges.push(exchange);
		const chunks = [];
		const peer = new EventEmitter();
		peer.setTimeout = () => {};
		peer.destroy = () => { peer.destroyed = true; peer.emit("close"); };
		peer.write = part => {
			const bytes = Buffer.from(part);
			chunks.push(bytes);
			exchange.response += bytes.length;
			return true;
		};
		peer.end = part => {
			if (part) peer.write(part);
			peer.destroy();
		};
		wire.accept(peer);
		return {
			write(buf) {
				exchange.request += buf.length;
				const request = wire.changeRequest ? wire.changeRequest(buf) : buf;
				for (const chunk of [request.subarray(0, 7), request.subarray(7, 85), request.subarray(85)]) {
					if (chunk.length) peer.emit("data", chunk);
				}
				return true;
			},
			destroy() {},
			async *[Symbol.asyncIterator]() {
				assert.ok(peer.destroyed);
				const response = Buffer.concat(chunks);
				if (exchange.request > 64 && !wire.syntheticPeer) {
					assert.ok(!response.includes("E07SENTINEL"));
					assert.ok(!response.includes('"nextAction"'));
				}
				const bytes = wire.changeReply ? await wire.changeReply(response) : response;
				yield bytes.subarray(0, 17);
				yield bytes.subarray(17);
			},
		};
	});
	syncBuiltinESMExports();
	t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
	return wire;
}

const load = name => import(`../../mpep/christina-mode/${name}.ts`).then(mod => mod.default ?? mod);

// Use a real Pi in-memory session, never an agent process, archive or prompt.
test("negotiated read-only inspection pages", { timeout: 30_000 }, async t => {
	const wire = memoryWire(t);
	const { SessionManager } = await import("@earendil-works/pi-coding-agent");
	const { ChristinaRpcClient } = await load("rpc-client");
	const { ChristinaWorkerManager } = await load("worker/manager");
	const { registerChristinaTools } = await load("tools");
	const { NavigationReceiptStore } = await load("worker/navigation/receipts");
	const { registerWorkerNavigation, encodeNavigationCommand, decodeNavigationReceipt } = await load("worker/navigation/commands");
	const { openTreeChannel, TREE_CHANNEL_PREFIX, parseTreeChannel } = await load("worker/navigation/tree-protocol");
	const { PAGE_OFFER, offerPages, requestPage } = await load("worker/navigation/page-transport");
	const { serveInspection } = await load("tool-pages/inspection");

	function foreground(name) {
		const rpc = new ChristinaRpcClient(tmpdir(), []);
		rpc.alive = true;
		rpc.proc = { exitCode: null, signalCode: null };
		rpc.prompt = rpc.getTree = rpc.getState = rpc.send = rpc.sendWithTimeout = forbidden;
		const notices = [];
		rpc.onUIRequest(message => { notices.push(message); return true; });
		const announce = message => rpc.handleLine(JSON.stringify({
			type: "extension_ui_request", method: "notify", id: "inspection", message,
		}));
		const receipts = new NavigationReceiptStore();
		const manager = Object.assign(Object.create(ChristinaWorkerManager.prototype), {
			generation: 1, activeRequests: 0, client: rpc, navigationReceipts: receipts,
		});
		let status;
		registerChristinaTools({ registerTool(tool) { if (tool.name === "christina_status") status = tool; } }, {
			isActive: () => true,
			getRow: () => ({ workerId: "w1", state: "live", name }),
			useWorker: (_ctx, id, job, gate) => {
				assert.equal(id, "w1");
				assert.equal(gate, "tree provenance");
				return job(manager);
			},
			manage: forbidden, recover: forbidden,
		});
		const read = async (args, signal) => {
			const result = await status.execute("probe", { workerId: "w1", ...args }, signal, undefined, {});
			const text = result.content[0].text;
			assert.ok(!text.includes("E07SENTINEL"));
			return { text, details: result.details, data: JSON.parse(text).data };
		};
		return { rpc, announce, manager, receipts, read, notices };
	}

	async function start(t, name) {
		const f = foreground(name);
		const session = SessionManager.inMemory(tmpdir());
		const handlers = {};
		let navigate;
		registerWorkerNavigation({
			on(type, fn) { handlers[type] = fn; },
			registerCommand(_name, command) { navigate = command.handler; },
		});
		const messages = [];
		const ctx = {
			sessionManager: session, ui: { notify: message => messages.push(message) },
			isIdle: () => true, hasPendingMessages: () => false, navigateTree: forbidden,
		};
		const bind = async () => {
			await handlers.session_start({}, ctx);
			const [offer, legacy] = messages.splice(0);
			assert.ok(offer.startsWith(PAGE_OFFER));
			assert.equal(parseTreeChannel(offer), undefined);
			assert.ok(parseTreeChannel(legacy));
			f.announce(offer);
			f.announce(legacy);
			assert.deepEqual(f.notices, []);
			return { offer, legacy };
		};
		const preflight = async ({ sessionId, instanceId, leafId }) => {
			const cmd = encodeNavigationCommand("nonce", { targetId: leafId }, sessionId, instanceId);
			await navigate(cmd.split(" ")[1], ctx);
			return decodeNavigationReceipt(messages.pop()).result;
		};
		t.after(() => {
			wire.changeReply = wire.changeRequest = undefined;
			handlers.session_shutdown();
		});
		return { ...f, session, ctx, bind, preflight, ...await bind() };
	}

	const tree = { view: "tree", limit: 1 };
	const node = entryId => ({ view: "node", entryId });
	const append = (session, content) => session.appendMessage({ role: "user", content, timestamp: 1700000000000 });

	await t.test("same public bytes and cursors; only one page crosses the channel, even for repeats and attachments", async t => {
		const f = await start(t);
		const old = foreground();
		old.announce(f.legacy);
		let encoded = 0;
		const ids = Array.from({ length: 128 }, (_, i) => {
			const id = append(f.session, "x".repeat(i === 0 ? 16384 : i === 1 ? 1024 : 4096));
			Object.defineProperty(f.session.getEntry(id), "toJSON", { value() { encoded++; return this; } });
			return id;
		});
		const all = t.mock.method(f.session, "getTree");
		const compare = async (label, args) => {
			const count = wire.exchanges.length;
			const legacy = await old.read(args);
			const before = wire.exchanges.at(-1);
			const reads = all.mock.callCount();
			encoded = 0;
			const page = await f.read(args);
			const after = wire.exchanges.at(-1);
			assert.equal(wire.exchanges.length, count + 2);
			assert.equal(before.request, 64);
			assert.ok(after.request > 64 && after.response < 9000);
			assert.deepEqual(page, legacy);
			assert.equal(all.mock.callCount() - reads, args.view === "tree" ? 1 : 0);
			assert.equal(encoded, args.view === "tree" ? 128 : 1);
			t.diagnostic(`${label} request/response bytes: ${before.request}/${before.response} -> ${after.request}/${after.response}`);
			return page.data;
		};
		const first = await compare("tree1", tree);
		assert.equal(first.totalEntries, 128);
		// Prove the same provenance reaches the user-target preflight. Stop
		// before navigation: this test must not dispatch any mutation.
		f.ctx.isIdle = () => false;
		assert.equal((await f.preflight(first)).outcome, "busy");
		assert.equal(f.session.getLeafId(), ids.at(-1));
		assert.equal(first.entries.length, 1);
		assert.equal(first.leafEntry.entryId, ids.at(-1));
		assert.deepEqual(await compare("tree-repeat", tree), first);
		const second = await compare("tree2", first.pagination.nextAction.args);
		assert.equal(second.entries[0].entryId, ids[1]);
		const small = await compare("node", node(ids[1]));
		assert.deepEqual(await compare("node-repeat", node(ids[1])), small);
		const long = await compare("long1", node(ids[0]));
		const next = await compare("long2", long.page.nextAction.args);
		assert.equal(next.nodeRevision, long.nodeRevision);
		assert.equal(next.page.offset, long.page.end);
		const entry = f.session.getEntry(ids[3]);
		entry.message.content = [
			{ type: "text", text: entry.message.content },
			{ type: "image", mimeType: "image/png", data: "E07SENTINEL" + "A".repeat(65536 - 11) },
		];
		await assert.rejects(f.read(first.pagination.nextAction.args), /tree revision changed/);
		await compare("tree+attachment", tree);
		const image = await compare("image", node(ids[3]));
		assert.match(image.content, /Image omitted/);
		assert.deepEqual((await f.read(node("missing"))).data, (await old.read(node("missing"))).data);
	});

	await t.test("v1-only employee, v1 reader, retained manager and digest reuse", async t => {
		const session = SessionManager.inMemory(tmpdir());
		const id = append(session, "fixture");
		const snapshot = { sessionId: session.getSessionId(), instanceId: "original", leafId: id, tree: session.getTree() };
		const channel = await openTreeChannel(() => snapshot);
		t.after(() => channel.close());
		const f = foreground();
		f.announce(`${TREE_CHANNEL_PREFIX}${channel.port}:${channel.token}`);
		const page = await f.read(tree);
		assert.equal(wire.exchanges.at(-1).request, 64);
		assert.equal((await f.read(node(id))).data.entryId, id);
		const original = await f.rpc.getVerifiedTree();
		assert.deepEqual(original.tree[0].entry, snapshot.tree[0].entry);
		let repeated = 0;
		Object.defineProperty(original.tree[0].entry, "toJSON", { value() { repeated++; return this; } });
		f.rpc.getVerifiedTree = async () => original;
		f.rpc.getInspectionPage = undefined;
		assert.deepEqual(await f.read(tree), page);
		f.manager.fetchInspectionPage = undefined;
		assert.deepEqual(await f.read(tree), page);
		assert.equal(repeated, 0);
	});

	await t.test("projection preserves v1 JSON semantics without revisiting getters or toJSON replacements", async t => {
		const f = await start(t);
		const old = foreground();
		old.announce(f.legacy);
		const id = append(f.session, "original");
		const entry = f.session.getEntry(id);
		const calls = [];
		const replacement = {
			id, parentId: null, type: "custom", timestamp: entry.timestamp,
			toJSON() { forbidden(); },
			get details() {
				calls.push("details");
				return {
					["__proto__"]: { safe: "ordinary data" },
					items: [undefined, NaN, -0, true, Symbol(), { toJSON: key => key }],
					omit: { toJSON: () => undefined },
					date: new Date(0),
				};
			},
		};
		entry.toJSON = key => { calls.push(key); return replacement; };
		for (const args of [tree, node(id)]) {
			const legacy = await old.read(args);
			assert.deepEqual(calls.splice(0), ["entry", "details"]);
			const current = await f.read(args);
			assert.deepEqual(calls.splice(0), ["entry", "details"]);
			assert.deepEqual(current, legacy);
			if (args.view === "node") assert.match(current.data.content, /ordinary data/);
		}
	});

	await t.test("filter, labels, hidden data, branch changes, UTF-16 offsets and stale instance navigation", async t => {
		const f = await start(t, "Mei");
		const { session, read } = f;
		assert.equal((await read(tree)).data.beforeRoot, true);
		const id = append(session, "😀" + "\u0000".repeat(2000));
		const tool = session.appendMessage({ role: "toolResult", toolName: "sample", content: [], timestamp: 1 });
		const last = session.appendMessage({ role: "assistant", content: [{ type: "text", text: "done" }], timestamp: 2 });
		const first = await read(tree);
		const cursor = first.data.pagination.nextAction.args;
		assert.equal(first.details.name, "Mei");
		assert.equal(first.data.totalEntries, 2);
		assert.equal(first.details.leafId, last);
		assert.equal((await f.preflight(first.data)).outcome, "noop");
		const shown = await read({ view: "tree", includeTools: true });
		assert.deepEqual(shown.data.entries.map(row => row.entryId), [id, tool, last]);
		await assert.rejects(read({ ...cursor, includeTools: true }), /tree revision changed/);
		await assert.rejects(read({ ...cursor, offset: 3 }), /past the end/);
		await assert.rejects(read({ ...tree, offset: 1 }), /requires an exact offset/);
		const detail = (await read(node(id))).data;
		const continuation = detail.page.nextAction.args;
		await assert.rejects(read({ ...continuation, offset: detail.content.indexOf("😀") + 1 }), /surrogate pair/);
		const end = await read({ ...continuation, offset: detail.page.totalLength });
		assert.equal(end.data.content, "");
		session.branch(id);
		await assert.rejects(read(cursor), /tree revision changed/);
		session.branch(last);
		assert.equal((await read(cursor)).data.treeRevision, first.data.treeRevision);
		await f.bind();
		const rebound = await read(tree);
		assert.notEqual(rebound.data.instanceId, first.data.instanceId);
		assert.match((await f.preflight(first.data)).message, /tree instance changed/);
		assert.equal((await f.preflight(rebound.data)).outcome, "noop");
		await assert.rejects(read(cursor), /tree revision changed/);
		assert.equal((await read(continuation)).data.nodeRevision, detail.nodeRevision);
		session.appendLabelChange(id, "marker");
		await assert.rejects(read(continuation), /node revision changed/);
		await assert.rejects(read(rebound.data.pagination.nextAction.args), /tree revision changed/);
		assert.equal((await read(node(id))).data.label, "marker");
	});

	await t.test("escaped row and node budgets, omitted declarations and advancing tree pages", async t => {
		const f = await start(t, "李");
		const old = foreground("李");
		old.announce(f.legacy);
		const system = f.session.appendMessage({
			role: "system", content: "data:image/png;base64,E07SENTINEL", timestamp: 1,
			toolsAdded: [{ name: "demo", parameters: { password: "E07SENTINEL" } }],
		});
		assert.deepEqual(await f.read(node(system)), await old.read(node(system)));
		const wide = '\u202e"'.repeat(80);
		for (let i = 0; i < 60; i++) append(f.session, wide);
		const leaf = f.session.appendMessage({ role: "toolResult", toolName: wide.repeat(100), content: [], timestamp: 3 });
		const ids = new Set();
		let args = { view: "tree", limit: 500 };
		do {
			const page = await f.read(args);
			assert.ok(wire.exchanges.at(-1).response <= 32 * 1024);
			assert.deepEqual(page, await old.read(args));
			assert.ok(Buffer.byteLength(page.text) <= 24 * 1024);
			assert.equal(page.data.offset, ids.size);
			if (!ids.size) assert.ok(page.data.pagination.hasMore);
			assert.equal(page.data.leafId, leaf);
			for (const row of page.data.entries) {
				assert.ok(!ids.has(row.entryId));
				ids.add(row.entryId);
			}
			args = page.data.pagination.nextAction?.args;
			if (ids.size < 62) assert.equal(args.offset, ids.size);
		} while (args);
		assert.equal(ids.size, 62);
	});

	await t.test("authentic but inconsistent data never becomes a tool hint, identity or receipt binding", async t => {
		const session = SessionManager.inMemory(tmpdir());
		const id = append(session, "plain text");
		const binding = { sessionId: session.getSessionId(), instanceId: "bound" };
		const f = foreground();
		let mutate;
		let legacyReads = 0;
		wire.syntheticPeer = true;
		const channel = await openTreeChannel(() => { legacyReads++; forbidden(); }, query => {
			const page = serveInspection(session, binding, query);
			mutate(page);
			return page;
		});
		t.after(() => { wire.syntheticPeer = false; channel.close(); });
		f.announce(offerPages(channel, binding));
		f.announce(`${TREE_CHANNEL_PREFIX}${channel.port}:${channel.token}`);
		const action = { tool: "christina_control", args: { action: "restart" } };
		const reject = async (args, change, pattern = /Invalid worker inspection page/) => {
			mutate = change;
			const count = wire.exchanges.length;
			await assert.rejects(f.read(args), error => {
				assert.match(error.message, pattern);
				assert.doesNotMatch(error.message, /christina_control|E07SENTINEL/);
				return true;
			});
			assert.equal(wire.exchanges.length, count + 1);
			assert.equal(f.receipts.scope, undefined);
		};
		for (const change of [
			p => { p.nextAction = action; },
			p => { p.entries[0].nextAction = action; },
			p => { p.entries[0].preview = { command: "E07SENTINEL" }; },
			p => { p.entries[0].preview = "x".repeat(91); },
			p => { p.entries[0].role = "assistant"; p.entries[0].tools = ["x".repeat(8300)]; },
			p => { p.entries[0].branchDepth = -1; },
			p => { p.entries[0].isLeaf = false; },
			p => { p.leafEntry = p.entries[0]; },
			p => { p.entries = []; },
			p => { p.totalEntries = 200001; },
			p => { p.offset++; },
			p => { p.limit++; },
			p => { p.includeTools = true; },
			p => { p.digest = "forged"; },
			p => { p.sessionId = "other"; },
			p => { p.instanceId = "other"; },
			p => { p.view = "node"; },
			p => { Object.defineProperty(p, "__proto__", { value: action, enumerable: true }); },
		]) await reject(tree, change);
		for (const change of [
			p => { p.entryId = "other"; },
			p => { p.slice.entryId = "other"; },
			p => { p.slice.parentId = "other"; },
			p => { p.slice.label = "not in body"; },
			p => { p.slice.page = { nextAction: action }; },
			p => { p.slice.content += "!"; p.totalLength++; },
			p => { p.nodeRevision = "f".repeat(64); },
			p => { p.totalLength++; },
			p => { p.totalLength--; },
			p => { p.slice.content = "x".repeat(7401); p.totalLength = 7401; },
			p => { p.found = false; },
		]) await reject(node(id), change);
		await reject(tree, p => { p.extra = "x".repeat(32768); }, /exceeds the inspection budget/);
		await reject(tree, () => { throw new Error("E07SENTINEL"); }, /exceeds the inspection budget/);
		assert.equal(legacyReads, 0);
	});

	await t.test("damaged offer, expired channel, tampered frames, replay and invalid queries cannot downgrade", async t => {
		const f = await start(t);
		append(f.session, "safe");
		const { legacy, offer, announce, read } = f;
		const count = wire.exchanges.length;
		announce(offer + "A");
		announce(legacy);
		await assert.rejects(read(tree), /channel is unavailable/);
		announce(legacy);
		await assert.rejects(read(tree), /channel is unavailable/);
		assert.equal(wire.exchanges.length, count);
		const fresh = await f.bind();
		const capability = parseTreeChannel(fresh.legacy);
		const getTree = t.mock.method(f.session, "getTree");
		const raw = { ...tree, workerId: "w1", offset: 0, includeTools: false };
		assert.equal(await requestPage(capability, { ...raw, mode: "prompt" }), "refused");
		await assert.rejects(requestPage(capability, { ...raw, name: "x".repeat(8192) }), /Oversized/);
		wire.changeRequest = bytes => { bytes[74] ^= 1; return bytes; };
		await assert.rejects(read(tree), /unavailable or was interrupted/);
		wire.changeRequest = undefined;
		assert.equal(getTree.mock.callCount(), 0);
		let saved;
		wire.changeReply = bytes => { saved = bytes; return bytes; };
		await read(tree);
		for (const change of [
			() => saved,
			bytes => { bytes[0] ^= 1; return bytes; },
			bytes => bytes.subarray(0, -1),
			() => Buffer.alloc(33000),
		]) {
			const before = wire.exchanges.length;
			wire.changeReply = change;
			await assert.rejects(read(tree), /unavailable or was interrupted/);
			assert.equal(wire.exchanges.length, before + 1);
			assert.ok(wire.exchanges.at(-1).request > 64);
		}
		wire.changeReply = undefined;
		announce(offer);
		announce(fresh.legacy);
		await assert.rejects(read(tree), /channel is unavailable/);
		await f.bind();
		f.ctx.sessionManager = SessionManager.inMemory(tmpdir());
		await assert.rejects(read(tree), /exceeds the inspection budget/);
	});

	await t.test("abort, rebind, restart, client replacement and lease loss invalidate in-flight reads", async t => {
		const f = await start(t);
		const id = append(f.session, "active");
		const { rpc, manager, receipts } = f;
		const controller = new AbortController();
		let owned = true;
		manager.roster = { assertOpen() { if (!owned) throw new Error("lease lost"); } };
		for (const [change, pattern] of [
			[() => controller.abort(), /aborted|cancelled/],
			[() => f.bind(), /channel changed/],
			[() => { manager.generation++; }, /restarted/],
			[() => { manager.client = { alive: true }; }, /Worker changed/],
			[() => { owned = false; }, /lease lost/],
			[() => { rpc.proc = { ...rpc.proc }; }, /channel changed/],
		]) {
			const before = wire.exchanges.length;
			wire.changeReply = async bytes => { await change(); return bytes; };
			await assert.rejects(f.read(node(id), controller.signal.aborted ? undefined : controller.signal), pattern);
			assert.equal(manager.activeRequests, 0);
			assert.equal(receipts.scope, undefined);
			assert.equal(wire.exchanges.length, before + 1);
			manager.client = rpc;
			owned = true;
		}
	});
});
