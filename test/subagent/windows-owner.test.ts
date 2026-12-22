import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import test, { type TestContext } from "node:test";
import { getSelfStartId, processStartIdsProveReuse, readProcessStartId } from "../../mpep/subagent/process-reaper.ts";
import { WindowsProcessJob } from "../../mpep/subagent/windows-process-job.ts";

// Adjacent ticks above Number.MAX_SAFE_INTEGER must remain distinguishable.
const created = "134123456789012341";
const reused = "134123456789012342";
const timeout = Object.assign(new Error("private fixture detail"), {
	code: "ETIMEDOUT", status: null, signal: "SIGTERM", stdout: created,
});

// Only the test process sees these substitutions. No PowerShell or Job is started.
function probe(t: TestContext, ...replies: (string | Error)[]) {
	const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
	Object.defineProperty(process, "platform", { ...platform, value: "win32" });
	const calls: { query?: string; timeout?: number }[] = [];
	const exec = t.mock.method(childProcess, "execFileSync", (
		_file: string, args: readonly string[], options: childProcess.ExecFileSyncOptions,
	) => {
		calls.push({ query: args.at(-1), timeout: options.timeout });
		const reply = replies.shift();
		if (reply instanceof Error) throw reply;
		return reply ?? "";
	});
	syncBuiltinESMExports();
	t.after(() => {
		exec.mock.restore();
		syncBuiltinESMExports();
		Object.defineProperty(process, "platform", platform);
	});
	return calls;
}

function invocation(owner: string | undefined) {
	return new WindowsProcessJob().invocation("fixture.exe", [], owner ?? "", {});
}

test("a timed-out Windows owner probe retries once and caches only the exact successful FILETIME", t => {
	const calls = probe(t, timeout, "", timeout, created + "\r\n");
	// A failed retry denies this launch but must not poison the next one.
	assert.throws(() => invocation(getSelfStartId()), /ETIMEDOUT.*invalid FILETIME/);
	assert.equal(calls.length, 2);
	const owner = getSelfStartId();
	assert.equal(owner, created);
	assert.equal(getSelfStartId(), created);
	assert.equal(calls.length, 4);
	for (const call of calls) {
		assert.equal(call.timeout, 2_000);
		assert.ok(call.query?.includes("Get-Process -Id " + process.pid + " "));
		assert.ok(call.query?.includes(".StartTime.ToFileTimeUtc()"));
	}
	const encoded = /-EncodedCommand ([\w+/=]+)/.exec(invocation(owner).args.at(-1)!)![1];
	assert.ok(Buffer.from(encoded, "base64").toString("utf16le").includes(created));
});

test("two Windows owner timeouts reject the Job even with valid-looking partial stdout", t => {
	const calls = probe(t, timeout, timeout, created);
	const owner = readProcessStartId(process.pid);
	assert.equal(owner, undefined);
	assert.equal(calls.length, 2);
	assert.throws(() => invocation(owner), /Cannot identify Windows subagent owner.*ETIMEDOUT/);
	assert.equal(calls.length, 2, "admission must not probe again");
});

test("Windows launch and exit failures are classified without retrying or copying private diagnostics", t => {
	const calls = probe(t,
		Object.assign(new Error("private fixture detail"), { code: "ENOENT" }),
		Object.assign(new Error("private fixture detail"), { status: 1, stdout: created }),
	);
	for (const category of [/ENOENT/, /exit.*1/i]) {
		assert.throws(() => invocation(readProcessStartId(process.pid)), (error: Error) => {
			assert.match(error.message, category);
			assert.doesNotMatch(error.message, /private fixture detail/);
			return true;
		});
	}
	assert.equal(calls.length, 2);
});

test("malformed or out-of-range Windows FILETIMEs cannot identify a Job owner", t => {
	const invalid = [
		"", "0", "42", "0" + created, "-" + created,
		created + "\n" + reused, "1.34e17", "2650467744000000000",
	];
	const calls = probe(t, ...invalid);
	for (const value of invalid) {
		const owner = readProcessStartId(process.pid);
		assert.equal(owner, undefined);
		assert.throws(() => invocation(owner), /invalid FILETIME/i);
		assert.throws(() => invocation(value), /Cannot identify Windows subagent owner/);
	}
	assert.equal(calls.length, invalid.length);
});

test("foreign PID reads stay single-shot and compare even a one-tick change without caching", t => {
	const pid = 0x7fffffff;
	const calls = probe(t, timeout, created, reused);
	assert.equal(readProcessStartId(pid), undefined);
	assert.equal(calls.length, 1);
	const first = readProcessStartId(pid);
	const next = readProcessStartId(pid);
	assert.equal(first, created);
	assert.equal(next, reused);
	assert.ok(processStartIdsProveReuse(first, next));
	assert.equal(calls.length, 3);
});
