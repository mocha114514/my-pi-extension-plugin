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
