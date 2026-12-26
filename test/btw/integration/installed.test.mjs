import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const suite = join(root, "test/btw/integration");
const readable = [
	suite, join(root, "package.json"), join(root, "node_modules"), join(root, "mpep"),
	join(root, "test/btw/binding/fixture.ts"), join(root, "test/btw/request/offline.ts"),
	join(root, "test/path-links/terminal.ts"),
];

// No inherited credentials, project, Node hooks, network, subprocesses or
// native addons. Only synthetic profile data is writable, including /m-mng.
for (const scenario of [
	"headless", "worker", "guard-child", "asset-override", "http", "ws",
	"bundle-http", "bundle-ws", "bundle-override", "bundle-dependency", "bundle-encoder", "bundle-main-drift",
]) {
	test(`BTW4: installed Pi, 28 factories, ${scenario}`, t => {
		const parent = join(root, "vb-test/btw-installed");
		mkdirSync(parent, { recursive: true });
		const cwd = mkdtempSync(join(parent, `${scenario}-`));
		t.after(() => rmSync(cwd, { recursive: true, force: true }));
		const output = execFileSync(process.execPath, [
			"--permission",
			...[...readable, cwd].map(path => `--allow-fs-read=${path}`),
			`--allow-fs-write=${cwd}`,
			join(suite, "installed.mjs"), scenario,
		], {
			cwd, encoding: "utf8", timeout: 75_000,
			env: {
				HOME: cwd, USERPROFILE: cwd, APPDATA: cwd, LOCALAPPDATA: cwd,
				TMP: cwd, TEMP: cwd, TMPDIR: cwd, LANGUAGE: "en", LC_ALL: "en_US.UTF-8",
				PI_CODING_AGENT_DIR: join(cwd, "agent"), PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1",
				JITI_FS_CACHE: "false",
				...(scenario === "worker" ? { MPEP_CHRISTINA_WORKER: "1" } : {}),
				...(scenario === "guard-child" ? { MPEP_DELETE_GUARD_CHILD: "1" } : {}),
			},
		});
		assert.equal(output.trim(), `verified ${scenario}`);
	});
}
