import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const manifest = dir => JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
const root = manifest(repo);
const sdk = "@earendil-works/pi-coding-agent";
const pinnedVersion = root.devDependencies[sdk];

async function checkFactories() {
	const cwd = process.cwd();
	const agentDir = join(cwd, "agent");
	assert.equal(process.env.PI_CODING_AGENT_DIR, agentDir);
	const pi = await import(sdk);
	assert.equal(pi.getAgentDir(), agentDir);
	assert.equal(realpathSync(pi.getPackageDir()), realpathSync(join(repo, "node_modules", sdk)));
	assert.equal(pi.VERSION, pinnedVersion);

	// Give Pi the directory, not a pre-expanded file list. Its loader discovers the
	// manifest, evaluates each module and awaits each factory without starting a session.
	const paths = root.pi.extensions.map(entry => resolve(repo, entry));
	const bundle = join(repo, "mpep");
	assert.deepEqual(paths, [bundle]);
	const expected = manifest(bundle).pi.extensions.map(entry => realpathSync(resolve(bundle, entry)));
	assert.equal(expected.length, 29);
	const registry = JSON.parse(readFileSync(join(bundle, "manager/registry.json"), "utf8"));
	assert.equal(registry.length, 26);
	assert.equal(new Set(registry.map(item => item.id)).size, registry.length);
	for (const id of ["btw", "continue"]) {
		const path = realpathSync(join(bundle, id, "index.ts"));
		const item = registry.find(item => item.id === id);
		assert.equal(item?.enabled, true);
		assert.equal(realpathSync(resolve(bundle, item.path)), path);
		assert.ok(expected.includes(path));
	}
	assert.equal(new Set(expected).size, expected.length, "Duplicate manifest entry");

	const { extensions, errors } = await pi.discoverAndLoadExtensions(paths, cwd, agentDir);
	assert.deepEqual(errors, []);
	assert.deepEqual(extensions.map(ext => realpathSync(ext.resolvedPath)), expected);
	assert.equal(extensions.filter(ext => ext.commands.has("m-continue")).length, 1);
	for (const ext of extensions) {
		assert.ok(ext.handlers.size || ext.commands.size || ext.tools.size, `Inactive factory: ${ext.path}`);
	}
}

if (process.argv[2] === "--check-factories") {
	await checkFactories();
} else {
	test(`Pi ${pinnedVersion} loads every MPEP manifest factory once, in order, offline`, t => {
		// Check the workspace lock here, without granting the factory process access to it.
		const { packages } = JSON.parse(readFileSync(join(repo, "package-lock.json"), "utf8"));
		assert.match(pinnedVersion, /^\d+\.\d+\.\d+$/, "Pin the development SDK to an exact version");
		assert.equal(packages[""].devDependencies[sdk], pinnedVersion);
		assert.equal(packages[`node_modules/${sdk}`].version, pinnedVersion);

		// Factories patch host prototypes and seed local presets. Keep both in a fresh
		// process with no inherited Pi settings, credentials, preload hooks or user home.
		const parent = join(repo, "vb-test", "pi-manifest");
		mkdirSync(parent, { recursive: true });
		const cwd = mkdtempSync(join(parent, "run-"));
		t.after(() => rmSync(cwd, { recursive: true, force: true }));
		const file = fileURLToPath(import.meta.url);
		const readable = [file, join(repo, "package.json"), join(repo, "node_modules"), join(repo, "mpep"), cwd];
		execFileSync(process.execPath, [
			"--permission",
			...readable.map(path => `--allow-fs-read=${path}`),
			`--allow-fs-write=${cwd}`,
			file, "--check-factories",
		], {
			cwd,
			env: {
				HOME: cwd, USERPROFILE: cwd, APPDATA: cwd, LOCALAPPDATA: cwd,
				TMPDIR: cwd, TEMP: cwd, TMP: cwd,
				PI_CODING_AGENT_DIR: join(cwd, "agent"), PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1",
				JITI_FS_CACHE: "false",
			},
			timeout: 60_000,
		});
	});
}
