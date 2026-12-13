import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, mkdir } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { matchesBinary, publish, recordInstallation } from "./cache.mjs";
import { distributionFor, manualInstructions } from "./release.mjs";

// npm runs the workspace lifecycle before the root lifecycle. Delegate even on
// a cold cache: a failed request must not start again in the second hook.
// In a standalone copy (including npm --prefix ./mpep), the prefix is cwd.
export function deferToRoot(cwd, env) {
	const prefix = env.npm_config_local_prefix || env.INIT_CWD;
	return env.npm_lifecycle_event === "postinstall"
		&& env.npm_package_name === "mpep-extensions"
		&& Boolean(prefix)
		&& relative(prefix, cwd) === "mpep";
}

// Pi's Git install omits the SDK and dev dependencies. Mirror Pi 1.10's
// getAgentDir()/normalizePath here only; --agent-dir is passed through the
// environment. At runtime the extension uses shared/paths.ts directly.
export function installCacheDir(cwd, env, home) {
	let agent = env.PI_CODING_AGENT_DIR;
	if (!agent) return resolve(home, ".pi", "agent", "mpep-cache");
	if (process.platform === "win32" && !agent.includes("\\")) {
		const drive = agent.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
		if (drive) agent = `${drive[1].toUpperCase()}:/${drive[2] ?? ""}`;
	}
	if (agent === "~" || agent.startsWith("~/") || (process.platform === "win32" && agent.startsWith("~\\"))) {
		agent = join(home, agent.slice(2));
	} else if (agent.startsWith("file://")) {
		agent = fileURLToPath(agent);
	}
	return resolve(env.INIT_CWD || cwd, agent, "mpep-cache");
}

// Hold at most one pinned asset (~51 MiB) at a time. Enforce the byte limit
// even on chunked responses, and never stage unverified bytes on disk.
async function download(file, windows, request) {
	const response = await request(file.url, { signal: AbortSignal.timeout(180_000) });
	if (!response.ok || !response.body) {
		await response.body?.cancel();
		throw new Error(`${file.tool}: HTTP ${response.status}`);
	}

	const data = Buffer.alloc(file.size);
	const hash = createHash("sha256");
	let size = 0;
	for await (const chunk of response.body) {
		if (size + chunk.byteLength > file.size) throw new Error(`${file.tool}: download exceeds pinned size`);
		data.set(chunk, size);
		hash.update(chunk);
		size += chunk.byteLength;
	}
	if (size !== file.size || hash.digest("hex") !== file.sha256) {
		throw new Error(`${file.tool}: size or SHA-256 mismatch`);
	}
	await publish(file.path, data, windows ? 0o600 : 0o700);
}

export async function installDistribution(distribution, request = fetch) {
	const { directory, files, windows, target } = distribution;
	if (!files.length) throw new Error(`Unsupported platform: ${target}`);
	await mkdir(directory, { recursive: true });
	for (const file of files) {
		if (!await matchesBinary(file)) {
			await download(file, windows, request);
		} else if (!windows) {
			// A manually copied binary may only be missing its execute bit.
			await access(file.path, constants.X_OK).catch(() => chmod(file.path, 0o700));
		}
	}
	await recordInstallation(distribution);
}

export async function postinstall({ cwd, env, home, request, warn }) {
	if (deferToRoot(cwd, env)) return;
	const distribution = distributionFor(installCacheDir(cwd, env, home));
	try {
		await installDistribution(distribution, request);
	} catch (error) {
		// This warning may be hidden. The TUI independently detects an incomplete
		// pair, even if the script never ran or the cache could not be written.
		warn(`${error.message}\n${manualInstructions(distribution)}`);
	}
}
