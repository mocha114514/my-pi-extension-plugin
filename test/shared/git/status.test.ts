import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { GitStatusTracker, parseGitStatus, type GitStatusSnapshot } from "../../../mpep/shared/git/status.ts";

const cwd = "/repo/nested";
const snapshot = parseGitStatus("# branch.head main\n");

test("a failed root probe is retried, and a manual refresh can discover a nested repository", async t => {
	const roots = [null, "/repo", cwd];
	const readStatus = t.mock.fn(async () => snapshot);
	const tracker = new GitStatusTracker({
		intervalMs: 60_000,
		getCwd: () => cwd,
		source: { resolveRoot: async () => roots.shift() ?? null, readStatus },
	});
	t.after(() => tracker.stop());
	tracker.start();
	await setImmediate();
	assert.equal(tracker.getSnapshot(), null);
	assert.equal(readStatus.mock.callCount(), 0, "no clickable paths without a known root");

	tracker.refresh();
	await setImmediate();
	assert.equal(tracker.getSnapshot(), snapshot);
	assert.equal(tracker.getProjectRoot(cwd), "/repo");
	tracker.refresh({ manual: true });
	await setImmediate();
	assert.equal(tracker.getProjectRoot("missing"), cwd);
	assert.ok(tracker.getLastManualRefreshAt() > 0);
});

test("stopping cancels the probe and a late result cannot repaint over a restarted tracker", async t => {
	const old = Promise.withResolvers<GitStatusSnapshot>();
	const signals: AbortSignal[] = [];
	const onUpdate = t.mock.fn();
	const tracker = new GitStatusTracker({
		intervalMs: 60_000,
		getCwd: () => cwd,
		onUpdate,
		source: {
			resolveRoot: async () => "/repo",
			readStatus: async (_, signal) => {
				assert.ok(signal);
				signals.push(signal);
				return signals.length === 1 ? old.promise : snapshot;
			},
		},
	});
	t.after(() => tracker.stop());
	tracker.start();
	await setImmediate();
	tracker.refresh({ manual: true });
	tracker.stop();
	assert.equal(signals[0]?.aborted, true);
	tracker.start();
	await setImmediate();
	assert.equal(signals[1]?.aborted, false);
	assert.equal(tracker.getSnapshot(), snapshot);

	// The source deliberately ignores cancellation and finishes out of order.
	old.resolve(parseGitStatus("# branch.head stale\n"));
	await setImmediate();
	assert.equal(tracker.getSnapshot(), snapshot);
	assert.equal(tracker.getLastManualRefreshAt(), 0);
	assert.equal(onUpdate.mock.callCount(), 1);
});
