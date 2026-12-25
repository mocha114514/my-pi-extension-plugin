import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFile, type FileHandle, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import type { UsageLedger } from "../../mpep/usage/ledger/manager.ts" with { "resolution-mode": "import" };

const owner = { platform: "fixture", host: "offline", pid: 1, start: "synthetic" };

async function isolatedRoot(t: TestContext) {
	const root = resolve("vb-test/usage", randomUUID());
	const previous = process.env.PI_CODING_AGENT_DIR;
	await mkdir(root, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = root;
	t.after(async () => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		await rm(root, { recursive: true, force: true });
	});
	return root;
}

for (const rollback of ["confirmed", "truncate failed", "sync failed"]) {
	test(`usage retirement after a failed write sync: ${rollback}`, async t => {
		const root = await isolatedRoot(t);
		const { Recorder, UncertainUsageWrite } = await import("../../mpep/usage/ledger/recorder.ts");
		const { SessionUsageRecorder } = await import("../../mpep/usage/session-usage.ts");
		const source = new Recorder(root, owner, "fault");
		await source.start();
		const header = await readFile(source.path, "utf8");
		const handle = Reflect.get(source, "handle") as FileHandle;
		const sync = handle.sync.bind(handle);
		let syncs = 0;
		t.mock.method(handle, "sync", async () => {
			if (++syncs === 1) throw new Error("write sync failed");
			if (syncs === 2 && rollback === "sync failed") throw new Error("rollback sync failed");
			await sync();
		});
		if (rollback === "truncate failed") {
			t.mock.method(handle, "truncate", async () => { throw new Error("truncate failed"); });
		}

		const samples = new SessionUsageRecorder();
		const entry = {
			type: "usage", id: "first", timestamp: "2026-04-01T00:00:00Z",
			kind: "warm", provider: "p", model: "m", usage: { input: 10 },
		};
		const entries = [entry];
		const manager = {
			getSessionId: () => "fixture",
			getSessionFile: () => undefined,
			getEntries: () => entries.slice(),
			getLeafEntry: () => entries.at(-1),
		} as unknown as Parameters<typeof samples.record>[0];
		let queued: Promise<void> | undefined;
		const append = t.mock.fn((row: Parameters<typeof source.append>[0]) => {
			const first = source.append(row);
			if (rollback !== "confirmed" && !queued) {
				// Already queued before the failing append learns that rollback failed.
				queued = assert.rejects(source.append(row), /quarantined/);
			}
			return first;
		});
		try {
			const final = samples.record(manager, append, true);
			if (rollback === "confirmed") {
				await final;
				await source.flush();
				assert.equal(append.mock.callCount(), 2);
				const tail = (await readFile(source.path, "utf8")).slice(header.length);
				assert.equal(JSON.parse(tail).input, 10, "one complete row at the original byte offset");
				return;
			}
			await assert.rejects(final, (error: unknown) => {
				assert.ok(error instanceof UncertainUsageWrite);
				assert.match(error.message, /write sync failed/);
				assert.match(error.message, /truncate failed|rollback sync failed/);
				return true;
			});
			await queued;
			assert.equal(append.mock.callCount(), 1);
			await assert.rejects(source.flush(), UncertainUsageWrite);
		} finally {
			await source.close();
		}

		const original = await readFile(source.path, "utf8");
		assert.equal(original.slice(header.length).trimEnd().split("\n").filter(Boolean).length,
			rollback === "truncate failed" ? 1 : 0);
		// A reload may write new charges but cannot replay or certify the ambiguous one.
		const next = new SessionUsageRecorder();
		next.observe(manager);
		entries.push({ ...entry, id: "second", kind: "new" });
		const saved: string[] = [];
		await next.record(manager, async row => { saved.push(row.kind); }, true);
		assert.deepEqual(saved, ["session:new"]);
		assert.throws(() => next.assertComplete(manager), UncertainUsageWrite);

		const { UsageLedger } = await import("../../mpep/usage/ledger/manager.ts");
		const { cleanup } = await import("../../mpep/usage/ledger/cleanup.ts");
		const store = new UsageLedger(root, { probe: async () => "gone" });
		await store.initialize();
		await store.scan();
		await cleanup(store);
		assert.equal(store.progress.removed, 0);
		assert.ok(store.progress.warnings.some(warning => warning.includes(source.id)));
		assert.equal(await readFile(source.path, "utf8"), original);
	});
}

for (const detection of ["scan", "final inspection"]) {
	test(`invalid source detected during ${detection} survives cleanup and recovery without rebilling`, async t => {
		const root = await isolatedRoot(t);
		const { UsageLedger } = await import("../../mpep/usage/ledger/manager.ts");
		const { cleanup, sweep } = await import("../../mpep/usage/ledger/cleanup.ts");
		const { Recorder } = await import("../../mpep/usage/ledger/recorder.ts");
		const { emptyTotals } = await import("../../mpep/usage/data.ts");
		// Exercise the ledger stages directly: no lock acquisition or process inspection.
		const open = async () => {
			const ledger = new UsageLedger(root, { probe: async () => "gone" });
			await ledger.initialize();
			return ledger;
		};
		const store = await open();
		const source = new Recorder(root, owner, "fixture");
		const row = {
			...emptyTotals(),
			type: "usage" as const,
			timestamp: Date.UTC(2026, 3, 1),
			kind: "assistant",
			provider: "p",
			model: "m",
			calls: 1,
			input: 10,
		};
		await source.start();
		try {
			await source.append(row);
		} finally {
			await source.close();
		}
		await store.scan();
		const original = await store.baseline(source.id);
		assert.ok(original);
		const trusted = store.ledger.daily;
		assert.equal(trusted[0].input, 10);

		// A valid suffix before the damaged line is not a trustworthy new boundary.
		await appendFile(source.path, `${JSON.stringify(row)}\ninvalid-json\n`);
		const damaged = await readFile(source.path, "utf8");
		if (detection === "scan") await store.scan();
		await cleanup(store);
		const marked = await store.baseline(source.id);
		assert.ok(marked?.invalid);
		assert.deepEqual(marked, { ...original, invalid: marked.invalid });
		assert.ok(store.progress.warnings.some(warning => warning.includes(source.id)));
		const markerId = store.ledger.lastLogId;
		assert.equal(markerId, 2);

		const recovered = await open();
		await recovered.scan();
		await cleanup(recovered);
		await sweep(recovered);
		assert.equal(recovered.ledger.lastLogId, markerId);
		assert.deepEqual(recovered.ledger.daily, trusted);
		assert.deepEqual(await recovered.baseline(source.id), marked);
		assert.equal(recovered.progress.removed, 0);
		assert.equal(recovered.progress.warnings.length, 1);
		assert.equal(await readFile(source.path, "utf8"), damaged);
	});
}

function failJournalRead(t: TestContext, store: UsageLedger, target: number) {
	const read = store.readJournal.bind(store);
	return t.mock.method(store, "readJournal", async (id: number) => {
		if (id === target) throw Object.assign(new Error("synthetic read error"), { code: "EIO" });
		return read(id);
	});
}

// Use the production journal/ledger stages with synthetic sources and no process probes.
async function baselineFixture(t: TestContext, increment = 0) {
	const root = await isolatedRoot(t);
	const { UsageLedger } = await import("../../mpep/usage/ledger/manager.ts");
	const { Recorder } = await import("../../mpep/usage/ledger/recorder.ts");
	const { emptyTotals } = await import("../../mpep/usage/data.ts");
	const open = () => new UsageLedger(root, { probe: async () => "alive" });
	const store = open();
	await store.initialize();
	const charge = (input: number) => ({
		...emptyTotals(),
		type: "usage" as const,
		timestamp: Date.UTC(2026, 3, 1),
		kind: "assistant",
		provider: "p",
		model: "m",
		calls: 1,
		input,
		cost: input / 100,
	});
	for (const [id, amount] of [["A", 100], ["B", 50]] as const) {
		const source = new Recorder(root, owner, id);
		await source.start();
		try {
			await source.append(charge(amount));
			await store.scan();
			if (id === "A" && increment) {
				await source.append(charge(increment));
				await store.scan();
			}
		} finally {
			await source.close();
		}
	}
	assert.equal(store.ledger.daily[0].input, 150 + increment);
	return {
		open, charge, store,
		queue: join(root, "record", "fail_delete.jsonl"),
		source: join(root, "now", "A.jsonl"),
	};
}

for (const damage of ["missing", "empty", "missing A"]) {
	test(`usage recovery restores an older source before scanning: ${damage}`, async t => {
		const { open, charge, store, queue, source } = await baselineFixture(t);
		if (damage === "missing") await rm(queue);
		else if (damage === "empty") await writeFile(queue, "");
		else await writeFile(queue, JSON.stringify(store.pending.get("B")) + "\n");

		const recovered = open();
		const inventory = await recovered.initialize();
		await recovered.scan(inventory);
		assert.equal(recovered.ledger.daily[0].input, 150);
		assert.equal(recovered.ledger.lastLogId, 2);
		await appendFile(source, JSON.stringify(charge(25)) + "\n");
		const next = open();
		await next.initialize();
		await next.scan();
		assert.equal(next.ledger.daily[0].input, 175);
		assert.equal(next.ledger.daily[0].cost, 1.75);
	});
}

test("ordinary recovery skips superseded journals and a rotated gap does not hide an older baseline", async t => {
	const { open, charge, queue, store } = await baselineFixture(t);
	const { sweep } = await import("../../mpep/usage/ledger/cleanup.ts");
	const b = join(store.root, "now", "B.jsonl");
	await appendFile(b, JSON.stringify(charge(25)) + "\n");
	await store.scan();

	// Journals 1 and 3 hold current baselines; journal 2 is obsolete.
	const regular = open();
	const reads = t.mock.method(regular, "readJournal");
	const inventory = await regular.initialize();
	assert.deepEqual(reads.mock.calls.map(call => call.arguments[0]), [3]);
	await regular.scan(inventory);
	assert.ok(!reads.mock.calls.some(call => call.arguments[0] === 2));
	await sweep(regular);
	await assert.rejects(readFile(regular.journalPath(2)), { code: "ENOENT" });
	await rm(queue);
	const restored = open();
	await restored.scan(await restored.initialize());
	assert.equal(restored.ledger.daily[0].input, 175);
	assert.equal(restored.pending.get("A")?.logId, 1);
	assert.equal(restored.pending.get("B")?.logId, 3);

	// A different writer can legitimately appear with no index entry.
	const { Recorder } = await import("../../mpep/usage/ledger/recorder.ts");
	const writer = new Recorder(store.root, owner, "C");
	await writer.start();
	try {
		await writer.append(charge(10));
	} finally {
		await writer.close();
	}
	for (let attempt = 0; attempt < 2; attempt++) {
		const next = open();
		await next.scan(await next.initialize());
		assert.equal(next.ledger.daily[0].input, 185);
		assert.equal(next.ledger.lastLogId, 4);
	}
});

test("an unreadable baseline stops index recovery before any partial queue is saved", async t => {
	const { open, queue, store } = await baselineFixture(t, 25);
	const partial = JSON.stringify(store.pending.get("B")) + "\n";
	await writeFile(queue, partial);
	const recovering = open();
	const fault = failJournalRead(t, recovering, 2);
	await assert.rejects(recovering.initialize(), { code: "EIO" });
	assert.equal(await readFile(queue, "utf8"), partial);
	fault.mock.restore();
	const retry = open();
	await retry.scan(await retry.initialize());
	assert.equal(retry.pending.get("A")?.logId, 2);
	assert.equal(retry.ledger.daily[0].input, 175);
});

test("an unreadable unapplied journal cannot be skipped or overtaken by a later scan", async t => {
	const { open, store, source, charge } = await baselineFixture(t);
	const { UsageLedger } = await import("../../mpep/usage/ledger/manager.ts");
	const interrupted = new UsageLedger(store.root, {
		fault(point) {
			if (point === "journal") throw new Error("interrupted");
		},
	});
	await appendFile(source, JSON.stringify(charge(25)) + "\n");
	await interrupted.initialize();
	await assert.rejects(interrupted.scan(), /interrupted/);
	const recovering = open();
	failJournalRead(t, recovering, 3);
	await assert.rejects(recovering.initialize(), { code: "EIO" });
	assert.equal(recovering.ledger.lastLogId, 2);
	const retry = open();
	await retry.scan(await retry.initialize());
	assert.equal(retry.ledger.lastLogId, 3);
	assert.equal(retry.ledger.daily[0].input, 175);
});

for (const failure of ["EIO", "checksum", "missing"]) {
	test(`a sweep must not regress the most recent source baseline on ${failure}`, async t => {
		const { open, queue } = await baselineFixture(t, 25);
		const { sweep } = await import("../../mpep/usage/ledger/cleanup.ts");
		const store = open();
		await store.initialize();
		const path = store.journalPath(2);
		const valid = await readFile(path, "utf8");
		if (failure === "checksum") await writeFile(path, valid.replace('"checksum":"', '"checksum":"0'));
		const original = await readFile(path, "utf8");
		if (failure === "missing") await rm(path);
		const pending = await readFile(queue, "utf8");
		const fault = failure === "EIO" ? failJournalRead(t, store, 2) : undefined;
		await sweep(store);
		fault?.mock.restore();
		assert.equal(store.ledger.daily[0].input, 175);
		assert.equal(store.pending.get("A")?.logId, 2);
		if (failure !== "missing") assert.equal(await readFile(path, "utf8"), original);
		assert.equal(await readFile(queue, "utf8"), pending);
		assert.equal(store.progress.warnings.length, 1);
		const { t: translate } = await import("../../mpep/shared/i18n/index.ts");
		const diagnosis = translate("usage.corruptJournal", {
			name: "000000000002.log", error: "Error: Journal checksum mismatch",
		});
		assert.equal(store.progress.warnings[0].includes(diagnosis), failure === "checksum");
		assert.equal(store.ledger.lastSweepAt, null);

		if (failure !== "EIO") await writeFile(path, valid);
		const retry = open();
		await retry.initialize();
		await sweep(retry);
		assert.equal(retry.ledger.daily[0].input, 175);
		assert.ok(retry.ledger.lastSweepAt);
	});
}

test("recorder startup rolls back the receiver before a retry and tolerates a missing receiver", async t => {
	const root = await isolatedRoot(t);
	const { startUsageRecorder } = await import("../../mpep/usage/index.ts");
	const blocked = join(root, "not-a-directory");
	await writeFile(blocked, "fixture");
	let listening = false;
	let failures = 0;
	const receiver = {
		async start() {
			assert.equal(listening, false);
			listening = true;
			return { port: 1, token: "synthetic", config: "fixture" };
		},
		async stopReceiver() {
			await Promise.resolve();
			listening = false;
		},
	};
	const warn = () => { failures++; };
	await assert.rejects(startUsageRecorder(blocked, owner, receiver, warn));
	assert.equal(listening, false);
	assert.equal(failures, 0);

	const recorder = await startUsageRecorder(root, owner, receiver, warn);
	await recorder.close();
	assert.equal(listening, true);
	await receiver.stopReceiver();
	const unavailable = { ...receiver, async start() { throw new Error("offline"); } };
	const fallback = await startUsageRecorder(root, owner, unavailable, warn);
	await fallback.close();
	assert.equal(failures, 1);
	assert.equal(listening, false);
});
