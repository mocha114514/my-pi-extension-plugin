import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { createJiti } from "jiti";
import {
	deferToRoot, installCacheDir, installDistribution, postinstall,
} from "../../../mpep/shared/media/ffmpeg/distribution/installer.mjs";
import {
	distributionFor, hasLocalPaths, isLocalExecutable, manualInstructions,
} from "../../../mpep/shared/media/ffmpeg/distribution/release.mjs";
import { resolvePair } from "../../../mpep/shared/media/ffmpeg/distribution/runtime.mjs";
import { requestRepair } from "../../../mpep/shared/media/ffmpeg/distribution/interactive.mjs";

// Native .mjs tests must load TypeScript exports through jiti, not ESM named imports.
const jiti = createJiti(import.meta.url);
const { resolveMediaBinaries } = await jiti.import("../../../mpep/shared/media/ffmpeg/distribution/index.ts");

async function sandbox(t) {
	const parent = resolve("vb-test", "ffmpeg-distribution");
	await mkdir(parent, { recursive: true });
	const root = await mkdtemp(join(parent, "case-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	return root;
}

// Exercise the real file and stream code with a few bytes per asset. No test
// needs a real binary, network connection or the user's Pi directory.
function tinyPair(root) {
	const distribution = distributionFor(root, process.platform === "win32" ? "win32" : "linux", "x64");
	for (const file of distribution.files) {
		file.size = file.tool.length;
		file.sha256 = createHash("sha256").update(file.tool).digest("hex");
	}
	return distribution;
}

test("the five pinned pairs use direct, platform-specific assets and standard local filenames", () => {
	const cache = resolve("test agent's cache");
	const hashes = new Set();
	for (const [target, suffix] of Object.entries({
		"win32-x64": "win-x64.exe",
		"linux-x64": "linux-x64",
		"linux-arm64": "linux-arm64",
		"darwin-x64": "osx-x64",
		"darwin-arm64": "osx-arm64",
	})) {
		const distribution = distributionFor(cache, ...target.split("-"));
		const message = manualInstructions(distribution);
		assert.deepEqual(distribution.files.map(file => file.tool), ["ffmpeg", "ffprobe"]);
		for (const { tool, url, path, size, sha256 } of distribution.files) {
			const name = target === "win32-x64" ? `${tool}.exe` : tool;
			assert.equal(path, join(cache, "dependencies", "ffmpeg", "n8.1.2-2", target, name));
			assert.equal(url, `https://github.com/shaka-project/static-ffmpeg-binaries/releases/download/n8.1.2-2/${tool}-${suffix}`);
			assert.ok(message.includes(url) && message.includes(path));
			assert.ok(size > 0);
			assert.match(sha256, /^[a-f0-9]{64}$/);
			hashes.add(sha256);
		}
		assert.equal(message.includes("chmod u+x"), target !== "win32-x64");
	}
	assert.equal(hashes.size, 10);
	assert.match(manualInstructions(distributionFor(cache, "win32", "arm64")), /unsupported/);
});

test("distribution and spawn reject the same non-local paths without probing a share", () => {
	for (const root of ["//host/share", "\\\\host\\share"]) {
		const pair = distributionFor(root, "win32", "x64");
		assert.equal(hasLocalPaths(pair), false);
		assert.equal(isLocalExecutable(root + "/ffmpeg.exe"), false);
		assert.match(manualInstructions(pair), /local cache/);
		assert.doesNotMatch(manualInstructions(pair), /https:|host\/share/);
	}
});

test("non-executable paths prevent readiness, installation and repair before cache access", async t => {
	const cache = await sandbox(t);
	const pair = tinyPair(cache);
	pair.files[0].path = "ffmpeg";
	assert.equal(hasLocalPaths(pair), false);
	const warn = [];
	const request = async () => assert.fail("unexpected download");
	await assert.rejects(resolvePair(pair), /\/m-ffmpeg/);
	await assert.rejects(installDistribution(pair, request), /local cache/);
	const result = await requestRepair({
		automatic: false, locale: "en", signal: new AbortController().signal,
		warn: message => warn.push(message),
		confirm: async () => assert.fail("unexpected dialog"),
	}, pair, request);
	assert.equal(result.state, "quiet");
	assert.match(warn[0], /local cache/);
	assert.deepEqual(await readdir(cache), []);
});

test("standalone and Git hooks resolve the Pi agent directory rather than the checkout", () => {
	const home = resolve("fake-home");
	const agent = join(home, "custom agent");
	assert.equal(installCacheDir({}, home), join(home, ".pi", "agent", "mpep-cache"));
	for (const value of [agent, "~/custom agent", pathToFileURL(agent).href]) {
		const env = { PI_CODING_AGENT_DIR: value, INIT_CWD: join(home, "checkout") };
		assert.equal(installCacheDir(env, home), join(agent, "mpep-cache"));
	}
});

test("a relative agent override never installs into npm's working directory", async t => {
	const home = await sandbox(t);
	const env = { PI_CODING_AGENT_DIR: "relative-agent", INIT_CWD: join(home, "checkout") };
	const warnings = [];
	assert.equal(installCacheDir(env, home), undefined);
	await postinstall({
		cwd: join(home, "package"), env, home,
		warn: message => warnings.push(message),
		request: async () => assert.fail("unexpected request"),
	});
	assert.deepEqual(await readdir(home), []);
	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /\/m-ffmpeg/);
});

test("a failed installation is nonfatal and the workspace hook never doubles the request", async t => {
	const home = await sandbox(t);
	const cwd = join(home, "checkout");
	const child = join(cwd, "mpep");
	const env = {
		npm_lifecycle_event: "postinstall",
		npm_package_name: "mpep-extensions",
		npm_config_local_prefix: cwd,
		INIT_CWD: cwd,
	};
	const warnings = [];
	let requests = 0;
	const options = {
		home,
		warn: message => warnings.push(message),
		request: async () => { requests++; throw new Error("proxy-private-token"); },
	};
	assert.equal(deferToRoot(child, { ...env, npm_config_local_prefix: child }), false);
	await postinstall({ ...options, cwd: child, env });
	assert.equal(warnings.length, 0);
	await postinstall({ ...options, cwd, env: { ...env, npm_package_name: "my-pi-extension-plugin" } });
	const pair = distributionFor(installCacheDir(env, home));
	assert.equal(requests, pair.files.length ? 1 : 0);
	assert.equal(warnings.length, 1);
	assert.ok(warnings[0].includes(manualInstructions(pair)));
	assert.doesNotMatch(warnings[0], /proxy-private-token/);
	if (!pair.files.length) return;
	assert.match(warnings[0], /^network\n/);

	for (const [fields, expected] of [[{ status: 503 }, "HTTP 503"], [{ code: "ENOSPC" }, "ENOSPC"]]) {
		await postinstall({
			...options, cwd, env: {},
			request: async () => { throw Object.assign(new Error("proxy-private-token"), fields); },
		});
		assert.equal(warnings.at(-1), `${expected}\n${manualInstructions(pair)}`);
	}
});

test("reject corrupt downloads before publication, reuse verified files and accept manual repair", async t => {
	const pair = tinyPair(await sandbox(t));
	const [encoder, probe] = pair.files;
	const requested = [];
	const request = async url => {
		requested.push(url);
		return new Response(url === encoder.url ? encoder.tool : "badbyte");
	};
	await assert.rejects(installDistribution(pair, request), /SHA-256/);
	assert.deepEqual(await readdir(pair.directory), [encoder.tool + (pair.windows ? ".exe" : "")]);
	await assert.rejects(resolvePair(pair), /ffprobe/);

	await writeFile(probe.path, probe.tool, { mode: 0o700 });
	const expected = { ffmpeg: encoder.path, ffprobe: probe.path };
	assert.deepEqual(await resolvePair(pair), expected);
	await installDistribution(pair, request);
	assert.deepEqual(requested, [encoder.url, probe.url]);

	// Keep the same byte count and the old receipt. Neither may authorize a
	// different file. A failed repair must not replace the existing file.
	await writeFile(probe.path, "altered");
	await utimes(probe.path, 1, 1);
	await assert.rejects(resolvePair(pair), /ffprobe/);
	await assert.rejects(installDistribution(pair, request), /SHA-256/);
	assert.equal(await readFile(probe.path, "utf8"), "altered");
	assert.deepEqual(requested, [encoder.url, probe.url, probe.url]);
	await installDistribution(pair, async url => {
		assert.equal(url, probe.url);
		return new Response(probe.tool);
	});
	assert.deepEqual(await resolvePair(pair), expected);
	if (!pair.windows) {
		await chmod(probe.path, 0o600);
		await assert.rejects(resolvePair(pair), /\/m-ffmpeg/);
		assert.match(manualInstructions(pair), /chmod u\+x/);
	}
});

test("cancelling verification aborts only that caller's stream and does not poison a sibling", async t => {
	const root = await sandbox(t);
	const pair = tinyPair(root);
	await mkdir(pair.directory, { recursive: true });
	for (const file of pair.files) await writeFile(file.path, file.tool, { mode: 0o700 });
	const first = new AbortController();
	const second = new AbortController();
	const openStream = fs.createReadStream;
	const observed = [];
	let sibling;
	const read = t.mock.method(fs, "createReadStream", (path, options) => {
		const stream = openStream(path, options);
		observed.push(options?.signal);
		if (observed.length === 1) {
			sibling = resolvePair(pair, second.signal);
			queueMicrotask(() => first.abort());
		}
		return stream;
	});
	// cache.mjs imports the named builtin, not the default namespace.
	syncBuiltinESMExports();
	t.after(() => { read.mock.restore(); syncBuiltinESMExports(); });
	await assert.rejects(resolvePair(pair, first.signal), { name: "AbortError" });
	assert.deepEqual(await sibling, { ffmpeg: pair.files[0].path, ffprobe: pair.files[1].path });
	assert.deepEqual(observed, [first.signal, second.signal, second.signal]);
	assert.equal(second.signal.aborted, false);
	// The public runtime lookup must also forward cancellation on a cold cache.
	await assert.rejects(resolveMediaBinaries(root, first.signal), { name: "AbortError" });
});

test("complete postinstall reuse does not require a writable lock path", async t => {
	const pair = tinyPair(await sandbox(t));
	await mkdir(pair.directory, { recursive: true });
	for (const file of pair.files) await writeFile(file.path, file.tool, { mode: 0o700 });
	// Simulate an unavailable lock path portably, even on Windows and as root.
	const lock = join(pair.directory, ".install-lock");
	await writeFile(lock, "unavailable");
	await installDistribution(pair, async () => assert.fail("Unexpected download"));
	assert.equal(await readFile(lock, "utf8"), "unavailable");
});

test("skipped scripts: lookup stays offline and concurrent notices share one persistent claim", async t => {
	const cache = await sandbox(t);
	const pair = distributionFor(cache);
	const instructions = manualInstructions(pair);
	await assert.rejects(resolveMediaBinaries(cache), error => {
		assert.match(error.message, /FFmpeg.*\/m-ffmpeg/);
		assert.ok(!error.message.includes(cache));
		assert.doesNotMatch(error.message, /https:|chmod|dependencies/);
		return true;
	});
	assert.deepEqual(await readdir(cache), []);
	const messages = [];
	let dialogs = 0;
	const show = () => requestRepair({
		cacheDir: cache, automatic: true, locale: "en", signal: new AbortController().signal,
		warn: message => messages.push(message),
		confirm: async () => { dialogs++; return false; },
	});
	await Promise.all([show(), show()]);
	await show();
	assert.deepEqual(messages, [instructions]);
	assert.equal(dialogs, pair.files.length ? 1 : 0);
});

// The real Pi extension starts a background operation. Observe its promise
// instead of sleeping or waiting on the (intentionally nonblocking) hook.
async function session(t, agent, pair, request) {
	const previous = process.env.PI_CODING_AGENT_DIR;
	if (previous !== agent) {
		process.env.PI_CODING_AGENT_DIR = agent;
		t.after(() => {
			if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previous;
		});
	}
	const { getCacheDir } = await jiti.import("../../../mpep/shared/paths.ts");
	const cacheDir = join(agent, "mpep-cache");
	assert.equal(getCacheDir(), cacheDir);
	const { default: register } = await jiti.import("../../../mpep/ffmpeg-notice/index.ts");
	const handlers = new Map();
	const pi = {
		on: (event, handler) => handlers.set(event, handler),
		registerCommand: (id, command) => handlers.set(id, command.handler),
	};
	const messages = [], dialogs = [], progress = [], jobs = [];
	const ui = {
		notify: (message, level) => messages.push({ message, level }),
		confirm: async (title, message) => { dialogs.push({ title, message }); return false; },
		setStatus: (_, value) => progress.push(value),
	};
	const context = { mode: "tui", hasUI: true, ui };
	const reload = () => register(pi, options => {
		const job = requestRepair(options, pair, request ?? (async () => { throw new Error("Unexpected network"); }));
		jobs.push(job);
		return job;
	});
	reload();
	return {
		messages, dialogs, progress, jobs, reload, ui,
		start: (mode = "tui", hasUI = true, reason = "startup") =>
			handlers.get("session_start")({ reason }, { mode, hasUI, ui }),
		command: (args = "", ctx = context) => handlers.get("m-ffmpeg")(args, ctx),
		shutdown: () => handlers.get("session_shutdown")({ reason: "reload" }, context),
		async finish() {
			assert.ok(jobs.length, "Expected a background check");
			const result = await jobs.at(-1);
			await new Promise(resolve => setImmediate(resolve));
			return result.state;
		},
	};
}

test("reload cannot strand an automatic dialog or take the next offer; manual setup still works", async t => {
	const agent = await sandbox(t);
	const pair = tinyPair(join(agent, "mpep-cache"));
	const s = await session(t, agent, pair);
	await s.start("tui", true, "reload");
	assert.equal(s.jobs.length, 0);
	assert.deepEqual(await readdir(agent), []);
	await s.command();
	assert.equal(await s.finish(), "quiet");
	assert.equal(s.dialogs.length, 1);
	assert.ok(s.messages[0].message.includes(pair.files[0].path));
	assert.ok(s.messages[0].message.includes(pair.files[0].url));
});

test("only an interactive Pi session consumes the warning, including across reloads", async t => {
	const agent = await sandbox(t);
	const pair = distributionFor(join(agent, "mpep-cache"));
	const s = await session(t, agent);
	await s.start("rpc", true);
	await s.start("print", false);
	await s.start("tui", false);
	await s.command("", { mode: "rpc", hasUI: true, ui: s.ui });
	for (const key of ["MPEP_CHRISTINA_WORKER", "MPEP_DELETE_GUARD_CHILD"]) {
		const old = process.env[key];
		try {
			process.env[key] = key === "MPEP_CHRISTINA_WORKER" ? "1" : "child-guard.ts";
			await s.start();
			await s.command();
		} finally {
			if (old === undefined) delete process.env[key];
			else process.env[key] = old;
		}
	}
	assert.equal(s.jobs.length, 0);
	assert.equal(s.messages.length, 0);
	assert.deepEqual(await readdir(agent), []);
	await mkdir(pair.directory, { recursive: true });
	await writeFile(join(pair.directory, ".notice-shown"), "");
	await s.start();
	await s.finish();
	s.reload();
	await s.start();
	await s.finish();
	assert.equal(s.messages.length, 1);
	assert.equal(s.messages[0].level, "warning");
	assert.equal(s.dialogs.length, pair.files.length ? 1 : 0);
	if (pair.files.length) {
		const size = pair.files.reduce((sum, file) => sum + file.size, 0) / 1048576;
		assert.ok(s.dialogs[0].message.includes(`${size.toFixed(1)} MiB`));
		assert.ok(s.messages[0].message.includes("/m-ffmpeg"));
	}
	for (const file of pair.files) {
		assert.ok(s.messages[0].message.includes(file.url) && s.messages[0].message.includes(file.path));
	}
});

test("decline, retry by command, verify immediately and never fetch an intact sibling", async t => {
	const agent = await sandbox(t);
	const pair = tinyPair(join(agent, "mpep-cache"));
	const [encoder, probe] = pair.files;
	await mkdir(pair.directory, { recursive: true });
	await writeFile(encoder.path, encoder.tool, { mode: 0o700 });
	const urls = [];
	const s = await session(t, agent, pair, async url => {
		urls.push(url);
		return new Response(probe.tool);
	});
	const resolveAgain = () => resolvePair(pair);
	await assert.rejects(resolveAgain(), /ffprobe/);
	await s.start();
	await s.finish();
	assert.ok(s.dialogs[0].title.includes(pair.target) && s.dialogs[0].title.includes("n8.1.2-2"));
	assert.match(s.dialogs[0].message, /ffprobe/);
	assert.doesNotMatch(s.dialogs[0].message, /ffmpeg \+ ffprobe/);
	await s.command(); // Declining a manual retry must not fetch either.
	await s.finish();
	assert.deepEqual(urls, []);
	s.ui.confirm = async () => true;
	await s.command();
	assert.equal(await s.finish(), "installed");
	assert.deepEqual(await resolveAgain(), { ffmpeg: encoder.path, ffprobe: probe.path });
	assert.deepEqual(urls, [probe.url]);
	assert.ok(s.progress.some(value => value?.includes("100%")));
	assert.equal(s.progress.at(-1), undefined);
	assert.equal(s.messages.at(-1).level, "info");
	s.ui.confirm = async () => { throw new Error("Already complete"); };
	const before = s.messages.length;
	await s.command();
	assert.equal(await s.finish(), "ready");
	assert.equal(s.messages.length, before + 1);
	assert.deepEqual(urls, [probe.url]);
});

test("failure is sanitized, does not re-prompt, and a corrupt single asset remains repairable", async t => {
	const agent = await sandbox(t);
	const pair = tinyPair(join(agent, "mpep-cache"));
	const [encoder, probe] = pair.files;
	await mkdir(pair.directory, { recursive: true });
	await writeFile(encoder.path, encoder.tool, { mode: 0o700 });
	await writeFile(probe.path, "altered", { mode: 0o700 });
	const urls = [];
	const s = await session(t, agent, pair, async url => {
		urls.push(url);
		if (urls.length === 1) throw new Error("proxy-private-token");
		return new Response(urls.length === 2 ? "badbyte" : probe.tool);
	});
	s.ui.confirm = async () => true;
	await s.start();
	assert.equal(await s.finish(), "network");
	const warning = s.messages.at(-1);
	assert.equal(warning.level, "warning");
	assert.doesNotMatch(warning.message, /proxy-private-token/);
	assert.ok(warning.message.includes(probe.path) && warning.message.includes(probe.url));
	assert.equal(s.progress.at(-1), undefined);
	await s.start();
	assert.equal(await s.finish(), "quiet");
	assert.equal(urls.length, 1);
	await s.command();
	assert.equal(await s.finish(), "integrity");
	assert.equal(await readFile(probe.path, "utf8"), "altered");
	await s.command();
	assert.equal(await s.finish(), "installed");
	assert.deepEqual(urls, [probe.url, probe.url, probe.url]);
});

test("parallel sessions share the install lock; shutdown aborts the transfer and frees it", async t => {
	const agent = await sandbox(t);
	const pair = tinyPair(join(agent, "mpep-cache"));
	const started = Promise.withResolvers();
	let calls = 0;
	const first = await session(t, agent, pair, async (_, { signal }) => {
		calls++;
		started.resolve(signal);
		return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
	});
	const second = await session(t, agent, pair, async url => {
		calls++;
		return new Response(pair.files.find(file => file.url === url).tool);
	});
	first.ui.confirm = second.ui.confirm = async () => true;
	await first.start();
	const signal = await Promise.race([started.promise, first.jobs[0].then(() => assert.fail("Transfer did not start"))]);
	await first.command();
	assert.equal(first.jobs.length, 1);
	await second.command();
	assert.equal(await second.finish(), "busy");
	assert.equal(calls, 1);
	await first.shutdown();
	assert.ok(signal.aborted);
	assert.equal(first.progress.at(-1), undefined);
	await second.command();
	assert.equal(await second.finish(), "installed");
	assert.equal(calls, 3);
});

test("a closed dialog leaves the offer available; command cancellation stops an active request", async t => {
	const agent = await sandbox(t);
	const pair = tinyPair(join(agent, "mpep-cache"));
	const prompt = Promise.withResolvers();
	const transfer = Promise.withResolvers();
	const s = await session(t, agent, pair, async (_, { signal }) => {
		transfer.resolve(signal);
		return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
	});
	s.ui.confirm = (_, __, { signal }) => {
		prompt.resolve();
		return new Promise(resolve => signal.addEventListener("abort", () => resolve(false), { once: true }));
	};
	await s.start();
	await Promise.race([prompt.promise, s.jobs[0].then(() => assert.fail("No confirmation"))]);
	await s.shutdown();
	s.reload();
	await s.start("tui", true, "reload");
	assert.equal(s.jobs.length, 1);
	s.ui.confirm = async () => true;
	await s.start();
	const signal = await Promise.race([transfer.promise, s.jobs[1].then(() => assert.fail("Offer was lost"))]);
	await s.command("cancel");
	assert.ok(signal.aborted);
	assert.equal(s.progress.at(-1), undefined);
	assert.deepEqual(await readdir(pair.directory), [".download-offered"]);
});

test("unsupported platforms never offer a download", async t => {
	const agent = await sandbox(t);
	const s = await session(t, agent, distributionFor(join(agent, "mpep-cache"), "win32", "arm64"));
	await s.start();
	await s.finish();
	await s.command();
	await s.finish();
	assert.equal(s.dialogs.length, 0);
	assert.equal(s.messages.length, 2);
	assert.ok(s.messages.every(({ message }) => message.includes("win32-arm64") && !message.includes("https://")));
});
