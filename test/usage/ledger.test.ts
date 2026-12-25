import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";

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
