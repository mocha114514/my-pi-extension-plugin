import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	AgentSession, discoverAndLoadExtensions, getPackageDir, ModelRuntime, VERSION,
} from "@earendil-works/pi-coding-agent";
import { resolve } from "import-meta-resolve";

const agent = "@earendil-works/pi-coding-agent";
const ai = "@earendil-works/pi-ai";
const release = "1.11.0";

// Public files from the locked npm release. These pins identify the entry
// points we use, not every transitive dependency or the running process.
const rootDigest = "dae2e8973404eab96233f9c36a99f0981fbb14205f07fec1b0bcbc84f476fffe";
const bundleDigest = "f197b614f0fee6e147901f315cc2c4c4af39d3ec757377a62a7b1446bf622681";
const encoderDigest = "b3a84cba157b7284d56ecf1b32d5204076d93e41668a7f05a747d069bbff9e43";

function digest(file: string): string {
	return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function manifest(directory: string) {
	const file = join(directory, "package.json");
	if (realpathSync.native(file) !== file) throw new Error("Redirected package manifest");
	return JSON.parse(readFileSync(file, "utf8"));
}

/** Resolve from the loaded host, never the project or extension. An asset
 * override cannot select executable code. Only accept a private npm dependency
 * or its hoisted sibling in the host's own scope, not an ancestor fallback. */
export function responsesSource() {
	if (process.env.PI_PACKAGE_DIR) return;
	const directory = getPackageDir();
	if (!isAbsolute(directory)) return;
	const host = realpathSync.native(directory);
	const parent = pathToFileURL(join(host, "package.json"));
	const requireHost = createRequire(parent);
	const resolveExport = (name: string) => fileURLToPath(resolve(name, parent.href));
	const entry = resolveExport(ai);
	const sdk = dirname(dirname(entry));
	const modules = dirname(dirname(host));
	const sibling = basename(modules) === "node_modules" && host === join(modules, agent) && sdk === join(modules, ai);
	if (!sibling && sdk !== join(host, "node_modules", ai)) return;
	if (entry !== join(sdk, "dist/index.js") || realpathSync.native(entry) !== entry) return;

	// Establish the dependency boundary before requiring even the root
	// identity witnesses. A similarly named package outside it is not a peer.
	const owner = manifest(host);
	const dependency = manifest(sdk);
	if (owner.name !== agent || owner.version !== VERSION || dependency.name !== ai ||
		owner.dependencies?.[ai] !== dependency.version || resolveExport(agent) !== join(host, "dist/index.js")) return;
	if (VERSION === release && (dependency.version !== release || digest(entry) !== rootDigest)) return;

	function api(name: string) {
		const file = resolveExport(`${ai}/api/${name}`);
		if (file !== join(sdk, "dist/api", `${name}.js`) || realpathSync.native(file) !== file) {
			throw new Error("Unexpected Responses export");
		}
		return file;
	}

	function bundleEncoder() {
		if (process.versions.bun || VERSION !== release || owner.bin?.pi !== "dist/bundle/cli.js") return;
		const cli = join(host, owner.bin.pi);
		if (realpathSync.native(cli) !== cli) return;
		const index = join(host, dirname(owner.bin.pi), "index.js");
		if (realpathSync.native(index) !== index || digest(index) !== bundleDigest) return;
		// The CLI and this SDK entry share these public objects. Installed
		// files or matching versions alone cannot authorize an embedded host.
		const installed = requireHost(index);
		if (installed.AgentSession !== AgentSession || installed.ModelRuntime !== ModelRuntime ||
			installed.discoverAndLoadExtensions !== discoverAndLoadExtensions || installed.getPackageDir !== getPackageDir) return;
		const encoder = api("openai-responses-shared");
		if (digest(encoder) !== encoderDigest) return;
		return requireHost(encoder).prepareResponsesPrompt;
	}

	return {
		root: requireHost(entry),
		shared: () => requireHost(api("openai-responses-shared")),
		responses: () => requireHost(api("openai-responses")),
		bundleEncoder,
	};
}
