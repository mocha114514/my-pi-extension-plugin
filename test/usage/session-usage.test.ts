import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";

async function setup(t: TestContext) {
	const previous = process.env.PI_CODING_AGENT_DIR;
	const root = resolve("vb-test/usage", randomUUID());
	process.env.PI_CODING_AGENT_DIR = root;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
	});
	const { SessionManager } = await import("@earendil-works/pi-coding-agent");
	// Do not enumerate any Pi session directory, even under the isolated profile.
	t.mock.method(SessionManager, "listAll", async () => []);
	const { SessionUsageHistory, SessionUsageRecorder } = await import("../../mpep/usage/session-usage.ts");
	const recorder = new SessionUsageRecorder();
	const history = new SessionUsageHistory();
	const entries: unknown[] = [];
	const reader = (file?: string) => ({
		getSessionFile: () => file,
		getSessionDir: () => join(root, "sessions", "fixture"),
		getEntries: () => entries.slice(),
	}) as unknown as Parameters<typeof recorder.record>[0];
	type Append = Parameters<typeof recorder.record>[1];
	const saved: Parameters<Append>[0][] = [];
	const append: Append = async row => { saved.push(row); };
	const fixture = resolve("test/usage/fixtures/standalone.jsonl");
	const [, warm, tool] = (await readFile(fixture, "utf8")).trim().split("\n").map(line => JSON.parse(line));
	return { root, recorder, history, entries, reader, saved, append, fixture, warm, tool };
}

test("report adds standalone usage once, never active assistant, tool or summary rows twice", async t => {
	const { recorder, history, entries, reader, saved, append, fixture, warm, tool } = await setup(t);
	const { combine, rowBucket, dateFormatter } = await import("../../mpep/usage/data.ts");
	const manager = reader(fixture);
	recorder.observe(manager);
	entries.push(
		warm, tool,
		{ type: "message", id: "reply", timestamp: warm.timestamp, message: {
			role: "assistant", api: "openai-completions", provider: "p", model: "chat", usage: warm.usage,
		} },
		{ type: "compaction", id: "compact", timestamp: warm.timestamp, usage: warm.usage },
		{ type: "branch_summary", id: "summary", timestamp: warm.timestamp, usage: warm.usage },
	);
	await Promise.all([recorder.record(manager, append), recorder.record(manager, append)]);
	assert.equal(saved.length, 4);
	const daily = saved.map(row => rowBucket(row, dateFormatter("UTC")));
	for (let i = 0; i < 2; i++) {
		const supplemental = await history.collect(manager, "UTC");
		assert.deepEqual(supplemental.map(row => [row.kind, row.calls]), [["session:cache_warm", 1]]);
		const report = combine(daily, supplemental);
		assert.equal(report.reduce((sum, row) => sum + row.calls, 0), 5);
		assert.equal(report.reduce((sum, row) => sum + row.input, 0), 37);
	}
	assert.equal(daily.length, 4);
});

test("a path before first prompt is not a file: defer rescue until final retirement, not reload", async t => {
	const { recorder, history, entries, reader, saved, append, root, warm } = await setup(t);
	const manager = reader(join(root, "not-created.jsonl"));
	recorder.observe(manager);
	entries.push(warm);
	await recorder.record(manager, append);
	assert.equal(saved.length, 0);
	assert.equal((await history.collect(manager, "UTC"))[0].calls, 1);
	await recorder.record(manager, append, true);
	await recorder.record(manager, append, true);
	assert.deepEqual(saved.map(row => row.kind), ["session:cache_warm"]);
});

test("persisted or inherited standalone usage is never rescued into the ledger", async t => {
	const { recorder, entries, reader, saved, append, fixture, root, warm } = await setup(t);
	entries.push(warm);
	const persisted = reader(fixture);
	recorder.observe(persisted);
	await recorder.record(persisted, append, true);
	const fork = reader(join(root, "not-created.jsonl"));
	recorder.observe(fork, true);
	entries.push({ ...warm, id: "new" });
	await recorder.record(fork, append, true);
	assert.equal(saved.length, 1);
});

test("fork before the first user rescues only usage appended by an earlier session_start handler", async t => {
	const { root, recorder, history, saved, append } = await setup(t);
	const { SessionManager } = await import("@earendil-works/pi-coding-agent");
	const { SessionUsageRecorder } = await import("../../mpep/usage/session-usage.ts");
	// Keep inherited and newly appended entries in the same millisecond so
	// the test cannot accidentally pass by comparing their wall-clock times.
	t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-04-01T10:00:01.000Z") });
	const source = resolve("test/usage/fixtures/fork.jsonl");
	const openParent = () => SessionManager.open(source, join(root, "sessions"), root);
	const parent = openParent();
	recorder.observe(parent);

	// Match AgentSessionRuntime.fork(position: "before"): branch a separate
	// manager at the selected user's parent, then retire the outgoing runtime.
	const fork = openParent();
	const leaf = parent.getEntry("first")?.parentId;
	assert.ok(leaf);
	const destination = fork.createBranchedSession(leaf);
	assert.ok(destination);
	assert.equal(fork.getHeader()?.parentSession, parent.getSessionFile());
	recorder.handoffFork(parent, "first", destination);
	await recorder.record(parent, append, true);
	const inherited = fork.getEntry(leaf);
	assert.ok(inherited?.type === "usage");
	// pi.appendUsage delegates to this method. A preceding extension runs
	// before our startup snapshot, even though the child has not flushed.
	const early = fork.appendUsage("early", "p", "chat", inherited.usage);
	assert.equal(early.timestamp, inherited.timestamp);
	assert.notEqual(early.id, inherited.id);
	const child = new SessionUsageRecorder();
	child.observe(fork, true);
	await child.record(fork, append);
	assert.equal(saved.length, 0);
	assert.equal((await history.collect(fork, "UTC")).reduce((sum, row) => sum + row.calls, 0), 2);

	// A reload keeps the manager. A final shutdown must rescue the child
	// charge exactly once, without re-billing the copied parent entry.
	const reloaded = new SessionUsageRecorder();
	reloaded.observe(fork);
	await reloaded.record(fork, append, true);
	await reloaded.record(fork, append, true);
	assert.deepEqual(saved.map(row => row.kind), ["session:early"]);
});

test("a fork before a root user inherits nothing and rescues startup usage on immediate quit", async t => {
	const { root, recorder, saved, append, warm } = await setup(t);
	const { SessionManager } = await import("@earendil-works/pi-coding-agent");
	const { SessionUsageRecorder } = await import("../../mpep/usage/session-usage.ts");
	// Model the parent tree in memory. With no parentId Pi creates a fresh
	// file-backed manager instead of copying a branch into the destination.
	const tree = SessionManager.inMemory(root);
	const first = tree.appendMessage({ role: "user", content: "fixture", timestamp: Date.now() });
	const fork = SessionManager.create(root, join(root, "sessions"), { parentSession: join(root, "parent.jsonl") });
	const destination = fork.getSessionFile();
	assert.ok(destination);
	recorder.handoffFork(tree, first, destination);
	fork.appendUsage("early", "p", "chat", warm.usage);
	const child = new SessionUsageRecorder();
	child.observe(fork, true);
	await child.record(fork, append, true);
	assert.deepEqual(saved.map(row => row.kind), ["session:early"]);
});

test("in-memory charges survive a recorder reload without duplicate rows; failed writes retry", async t => {
	const { recorder, history, entries, reader, saved, append, warm, tool } = await setup(t);
	const { SessionUsageRecorder } = await import("../../mpep/usage/session-usage.ts");
	const manager = reader();
	entries.push(warm, tool);
	await assert.rejects(recorder.record(manager, async () => { throw new Error("offline"); }), /offline/);
	await recorder.record(manager, append);
	await new SessionUsageRecorder().record(manager, append, true);
	assert.deepEqual(saved.map(row => row.kind), ["session:cache_warm", "tool"]);
	assert.deepEqual(await history.collect(manager, "UTC"), []);
});
