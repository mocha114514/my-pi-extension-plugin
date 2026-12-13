import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { createJiti } from "jiti";
import {
	deferToRoot, installCacheDir, installDistribution, postinstall,
} from "../../../mpep/shared/media/ffmpeg/distribution/installer.mjs";
import { distributionFor, manualInstructions } from "../../../mpep/shared/media/ffmpeg/distribution/release.mjs";
import { notifyIfMissing, resolvePair } from "../../../mpep/shared/media/ffmpeg/distribution/runtime.mjs";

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

test("standalone and Git hooks resolve the Pi agent directory rather than the checkout", () => {
	const home = resolve("fake-home");
	const cwd = join(home, "checkout");
	const agent = join(home, "custom agent");
	assert.equal(installCacheDir(cwd, {}, home), join(home, ".pi", "agent", "mpep-cache"));
	for (const value of [agent, "~/custom agent", pathToFileURL(agent).href, "custom agent"]) {
		const env = { PI_CODING_AGENT_DIR: value, INIT_CWD: home };
		assert.equal(installCacheDir(cwd, env, home), join(agent, "mpep-cache"));
	}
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
		request: async () => { requests++; throw new Error("offline"); },
	};
	assert.equal(deferToRoot(child, { ...env, npm_config_local_prefix: child }), false);
	await postinstall({ ...options, cwd: child, env });
	assert.equal(warnings.length, 0);
	await postinstall({ ...options, cwd, env: { ...env, npm_package_name: "my-pi-extension-plugin" } });
	const pair = distributionFor(installCacheDir(cwd, env, home));
	assert.equal(requests, pair.files.length ? 1 : 0);
	assert.equal(warnings.length, 1);
	assert.ok(warnings[0].includes(manualInstructions(pair)));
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
		await assert.rejects(resolvePair(pair), /chmod u\+x/);
	}
});

test("skipped scripts: lookup stays offline and concurrent notices share one persistent claim", async t => {
	const cache = await sandbox(t);
	const pair = distributionFor(cache);
	const instructions = manualInstructions(pair);
	await assert.rejects(resolveMediaBinaries(cache), { message: instructions });
	assert.deepEqual(await readdir(cache), []);
	const messages = [];
	const show = () => notifyIfMissing(cache, message => messages.push(message), "en");
	await Promise.all([show(), show()]);
	await show();
	assert.deepEqual(messages, [instructions]);
});

test("only an interactive Pi session consumes the warning, including across reloads", async t => {
	const agent = await sandbox(t);
	// Redirect the SDK before importing the extension. No real settings or
	// installed binaries should influence the session_start handler.
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agent;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
	});
	const { getCacheDir } = await jiti.import("../../../mpep/shared/paths.ts");
	assert.equal(getCacheDir(), join(agent, "mpep-cache"));
	const { default: register } = await jiti.import("../../../mpep/shared/media/ffmpeg/distribution/notice.ts");
	const handlers = new Map();
	const pi = { on: (event, handler) => handlers.set(event, handler) };
	const messages = [];
	const ui = { notify: (message, level) => messages.push({ message, level }) };
	const start = (mode, hasUI) => handlers.get("session_start")({}, { mode, hasUI, ui });

	register(pi);
	await start("rpc", true);
	await start("print", false);
	await start("tui", false);
	assert.equal(messages.length, 0);
	await start("tui", true);
	register(pi);
	await start("tui", true);
	assert.equal(messages.length, 1);
	assert.equal(messages[0].level, "warning");
	for (const file of distributionFor(join(agent, "mpep-cache")).files) {
		assert.ok(messages[0].message.includes(file.url) && messages[0].message.includes(file.path));
	}
});
