import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { FleetSession } from "../../mpep/christina-mode/foreground/fleet-session.ts";
import { ChristinaRosterStore } from "../../mpep/christina-mode/roster/store.ts";
import { ChristinaOutputStore } from "../../mpep/christina-mode/storage/output-store.ts";
import { ChristinaUnreadEvents } from "../../mpep/christina-mode/storage/unread-events.ts";
import { registerChristinaTools } from "../../mpep/christina-mode/tools.ts";
import type { WorkerSnapshot } from "../../mpep/christina-mode/worker/index.ts";

// Real roster lease, archive, fleet readers and tool executor. Only the live
// snapshot is synthetic; a status read must not create or lease a worker.
function fixture(t: TestContext) {
	const root = fs.mkdtempSync(join(tmpdir(), "christina-output-status-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	let current: FleetSession | undefined;
	t.after(async () => {
		try {
			if (current) await current.waitForRelease(current.retire());
		} finally {
			if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previous;
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
	const seed = ChristinaRosterStore.open("reports", root, { cwd: root });
	const w1 = seed.allocate("First");
	const w2 = seed.allocate("Second");
	assert.ok(seed.close());
	const fleet = FleetSession.open("reports", false, root, { cwd: root }, {
		make: () => assert.fail("unexpected worker"), wake: () => assert.fail("unexpected wakeup"), changed() {},
	});
	current = fleet;
	const store = new ChristinaOutputStore(fleet.store.archiveDirectory);
	const older = store.persist(w1, { text: "older report", completedAt: 50 });
	const other = store.persist(w2, { text: "other report", completedAt: 51 });
	const unread = ChristinaUnreadEvents.open(fleet.store);
	unread.record(w1, "retained event");
	const saved = unread.list(w1);
	const snapshot: WorkerSnapshot = {
		status: "idle", alive: true, sessionId: "synthetic", cwd: root, contextTokens: null,
		turns: 3, silenceSeconds: 0, stallTimeoutSeconds: 0, finalOutput: "", recentItems: [], pendingApprovals: [],
		navigation: "pending",
		lateNavigation: {
			receiptId: "late", receivedAt: 42,
			result: { outcome: "navigated", sessionId: "synthetic", targetId: "node", editorText: "draft" },
		},
	};
	type RegisteredTool = Parameters<ExtensionAPI["registerTool"]>[0];
	let tool!: RegisteredTool;
	const registerTool = (definition: RegisteredTool) => {
		if (definition.name === "christina_status") tool = definition;
	};
	registerChristinaTools({ registerTool } as unknown as ExtensionAPI, {
		isActive: () => true,
		getRow: (_, id) => {
			const row = fleet.roster.row(id);
			return id === w1 ? { ...row, state: "live", snapshot } : row;
		},
		getLatestOutput: (_, id) => fleet.getLatestOutput(id),
		getOutput: (_, id, outputId) => fleet.getOutput(id, outputId),
		listUnreadPage: (_, id, options) => fleet.listUnreadPage(id, options),
		useWorker: () => assert.fail("unexpected lease"),
		manage: () => assert.fail("unexpected roster change"),
		recover: () => assert.fail("unexpected restart"),
	});
	const status = async (workerId: string, args: Record<string, unknown> = {}) => {
		const result = await tool.execute("status", { workerId, ...args }, undefined, undefined, {} as ExtensionToolContext);
		const block = result.content[0];
		assert.equal(block.type, "text");
		const envelope = JSON.parse(block.text);
		assert.equal(envelope.ok, true);
		return envelope.data;
	};
	const output = (workerId: string, outputId: string) => status(workerId, { view: "output", outputId });
	const checkSiblings = async () => {
		assert.equal((await output(w1, older.outputId)).workerOutput.text, "older report");
		assert.equal((await output(w2, other.outputId)).workerOutput.text, "other report");
		assert.equal((await status(w2)).latestOutput.outputId, other.outputId);
		await assert.rejects(output(w2, older.outputId), /No persisted report/);
		assert.equal((await status(w1, { view: "unread" })).events[0].id, saved[0].id);
		assert.deepEqual(unread.list(w1), saved);
	};
	const file = (id: string) => join(fleet.store.archiveDirectory, "workers", w1, "outputs", `${id}.jsonl`);
	return { store, w1, older, file, status, output, checkSiblings };
}

// Target only this report. The optional slot loss is visible *after* the
// failed operation, so an early return that skips revalidation is detectable.
function injectFailure(t: TestContext, path: string, phase: "open" | "read", loseSlot = false) {
	const { openSync, readSync, lstatSync } = fs;
	const slot = dirname(dirname(path));
	let failed = false;
	let targetFd: number | undefined;
	const fail = (): never => {
		failed = true;
		throw Object.assign(new Error(`injected ${phase}`), { code: phase === "open" ? "EACCES" : "EIO" });
	};
	t.mock.method(fs, "openSync", (name: fs.PathLike, ...args: unknown[]) => {
		if (name === path && phase === "open") fail();
		const fd = Reflect.apply(openSync, fs, [name, ...args]);
		if (name === path) targetFd = fd;
		return fd;
	});
	t.mock.method(fs, "readSync", (fd: number, ...args: unknown[]) => {
		if (fd === targetFd) {
			targetFd = undefined;
			fail();
		}
		return Reflect.apply(readSync, fs, [fd, ...args]);
	});
	if (loseSlot) {
		t.mock.method(fs, "lstatSync", (name: fs.PathLike, ...args: unknown[]) =>
			failed && name === slot ? undefined : Reflect.apply(lstatSync, fs, [name, ...args]));
	}
	syncBuiltinESMExports();
	return () => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	};
}

for (const phase of ["open", "read"] as const) {
	test(`a failed summary ${phase} cannot conceal a changed worker slot`, async t => {
		const { w1, older, file, status } = fixture(t);
		const restore = injectFailure(t, file(older.outputId), phase, true);
		try { await assert.rejects(status(w1), /worker slot changed/i); }
		finally { restore(); }
		assert.equal((await status(w1)).latestOutput.outputId, older.outputId);
	});
}

const candidate = "0000000000000002-00000000-0000-4000-8000-000000000002";
const header = JSON.stringify({ outputId: candidate, totalLength: 6, completedAt: 20 });

for (const fault of ["bad header", "missing body", "absent file", "open", "read"] as const) {
	test(`status isolates a single report: ${fault}`, async t => {
		const { w1, file, older, status, output, checkSiblings } = fixture(t);
		const path = file(candidate);
		const firstLine = fault === "bad header" ? "not-json" : header;
		const body = fault === "missing body" ? "" : JSON.stringify("report");
		const bytes = `${firstLine}\n${body}`;
		if (fault !== "absent file") fs.writeFileSync(path, bytes, { flag: "wx" });
		const restore = fault === "open" || fault === "read" ? injectFailure(t, path, fault) : undefined;
		try {
			await assert.rejects(output(w1, candidate), restore ? new RegExp(`injected ${fault}`) : /"ok":false/);
			await checkSiblings();
			const data = await status(w1);
			assert.equal(data.snapshot.navigation, "pending");
			assert.equal(data.lateNavigation.draftAction.args.receiptId, "late");
			// Never substitute an older report for a known, unreadable latest ID.
			if (fault === "absent file") assert.equal(data.latestOutput.outputId, older.outputId);
			else assert.equal(data.latestOutput, undefined);
		} finally { restore?.(); }
		if (fault === "absent file") assert.equal(fs.existsSync(path), false);
		else assert.equal(fs.readFileSync(path, "utf8"), bytes);
		if (restore) {
			assert.equal((await status(w1)).latestOutput.outputId, candidate);
			assert.equal((await output(w1, candidate)).workerOutput.text, "report");
		}
	});
}

test("an older broken report cannot poison a later publication or become readable on reopen", async t => {
	const { w1, file, store, output, status } = fixture(t);
	fs.writeFileSync(file(candidate), "broken", { flag: "wx" });
	const last = store.persist(w1, { text: "newest 🧪", completedAt: 1, modelTruncated: true });
	assert.equal((await status(w1)).latestOutput.outputId, last.outputId);
	assert.equal((await output(w1, last.outputId)).workerOutput.text, "newest 🧪");
	await assert.rejects(output(w1, candidate), /"ok":false/);
	assert.equal(fs.readFileSync(file(candidate), "utf8"), "broken");
});
