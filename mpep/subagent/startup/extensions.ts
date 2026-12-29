import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { makeGuardEntryMatcher } from "../extension-guard.ts";
import { createStartupFile, matchesStartupFile, recordStartupFile } from "./artifacts.ts";

const MCP_FACTORIES = new Set(["builtin:mcp", "builtin:codemode", "builtin:tool-search"]);

interface ExtensionPlanOptions {
	instanceDir: string;
	guard: string;
	mailbox?: { readonly dir: string };
}

/** A distinct final entry lets Pi register the guard last, including after a reload. */
function writeFinalGuardEntry({ instanceDir, mailbox }: ExtensionPlanOptions, guard: string) {
	const entry = path.join(fs.realpathSync.native(instanceDir), `.delete-guard-${randomUUID()}.ts`);
	if (entry !== entry.trim()) {
		throw new Error(`Pi cannot pass "${entry}" unchanged as the final delete-guard entry.`);
	}
	const specifier = JSON.stringify(pathToFileURL(guard).href);
	const reloadModule = JSON.stringify(new URL("../extension-guard.ts", import.meta.url).href);
	const source = `import { installManagedDeleteGuard } from ${specifier};\n` +
		`import { installChildCapabilities, installGuardReloadResolution } from ${reloadModule};\n` +
		`export default (pi: Parameters<typeof installManagedDeleteGuard>[0]) => {\n` +
		`  installChildCapabilities(pi, ${JSON.stringify(entry)}, (api) => installManagedDeleteGuard(api, import.meta.url));\n` +
		`  installGuardReloadResolution(${JSON.stringify(entry)}, ${JSON.stringify(guard)});\n` +
		`};\n`;
	const record = createStartupFile(entry, source);
	recordStartupFile(mailbox, entry, record);
	return { entry, record };
}

/** Only concrete bundled files and Pi factories selected by the plugin. No package resolution. */
export function resolveSpawnExtensions(sources: readonly string[], options: ExtensionPlanOptions) {
	const watched = new Map<string, fs.BigIntStats>();
	const stat = (file: string) => fs.statSync(file, { bigint: true, throwIfNoEntry: false });
	const watch = (file: string) => {
		const current = watched.get(file) ?? stat(file);
		if (!current?.isFile()) throw new Error(`Expected a bundled extension file: "${file}".`);
		watched.set(file, current);
		return current;
	};

	const guard = fs.realpathSync.native(options.guard);
	if (guard !== guard.trim()) throw new Error(`Pi cannot load "${guard}" as a concrete delete-guard file.`);
	const isGuard = makeGuardEntryMatcher(guard, watch(guard), watch);
	const paths: string[] = [];
	for (const source of new Set(sources)) {
		// The inherited MCP plan can nominate Pi factories, which have no file to pin.
		if (MCP_FACTORIES.has(source)) {
			paths.push(source);
			continue;
		}
		if (!path.isAbsolute(source) || source !== source.trim()) {
			throw new Error(`Expected an absolute bundled extension path: "${source}".`);
		}
		// Skip aliases of the guard, including hard links. Its managed entry must be unique.
		if (!isGuard(source)) paths.push(source);
	}

	const { entry, record } = writeFinalGuardEntry(options, guard);
	paths.push(entry);
	return {
		paths,
		finalGuard: entry,
		assertUnchanged() {
			for (const [file, expected] of watched) {
				const current = stat(file);
				if (!current?.isFile() || current.dev !== expected.dev || current.ino !== expected.ino ||
					current.size !== expected.size || current.mtimeNs !== expected.mtimeNs || current.ctimeNs !== expected.ctimeNs) {
					throw new Error(`Subagent extension inputs changed before startup: "${file}".`);
				}
			}
			if (!matchesStartupFile(entry, record)) throw new Error(`Subagent delete-guard entry changed: "${entry}".`);
		},
	};
}
