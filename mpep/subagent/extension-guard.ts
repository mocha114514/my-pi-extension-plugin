import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { type AgentSession, DefaultPackageManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { installManagedRuntime } from "../delete-guard/managed-runtime.ts";
import { runnerEntries } from "../delete-guard/managed-proof.ts";
import { readAskChannel } from "../shared/ask.ts";
import { DELETE_GUARD_CHILD_ENV } from "../shared/delete-approval.ts";

import { verifyMcpBridge } from "./mcp/registry.ts";
import { radiusPublisher } from "./radius.ts";
import { observeCommandWork } from "./rpc/command-work.ts";
import { MCP_DIAGNOSTIC_NOTICE, MCP_SERVERS_ENV, mcpGenerations, readMcpNames, type McpDiagnostic, type McpGeneration } from "./mcp/policy.ts";

const requireFromHere = createRequire(import.meta.url);

export function makeGuardEntryMatcher(
	guardFile: string,
	guardStat: fs.BigIntStats,
	watch: (path: string) => fs.BigIntStats | undefined,
): (entry: string) => boolean {
	const isGuardFile = (file: string, info: fs.BigIntStats | undefined): boolean => {
		if (!info?.isFile()) return false;
		// Include hard links as well as symlinks; not every filesystem reports a usable inode.
		if (guardStat.ino !== 0n && info.ino !== 0n) return info.dev === guardStat.dev && info.ino === guardStat.ino;
		const real = fs.realpathSync.native(file);
		return process.platform === "win32" ? real.toLowerCase() === guardFile.toLowerCase() : real === guardFile;
	};
	// Pi 1.11 preserves interior spaces, including NBSP and narrow NBSP. A
	// visually similar ASCII path may identify a completely different inode.
	return (file: string): boolean => {
		const info = watch(file);
		if (!info?.isDirectory()) return isGuardFile(file, info);

		// A manifest-less directory can be loaded as a module by Pi/Jiti. Check its
		// main/index candidates without importing any extension code in the parent.
		const manifest = path.join(file, "package.json");
		let main: string | undefined;
		if (watch(manifest)?.isFile()) {
			try {
				const value = JSON.parse(fs.readFileSync(manifest, "utf8").replace(/^\uFEFF/, ""))?.main;
				if (typeof value === "string" && value) main = path.resolve(file, value);
			} catch (error) {
				if (!(error instanceof SyntaxError)) throw error;
			}
		}
		const candidates = new Set<string>();
		try { candidates.add(requireFromHere.resolve(file)); } catch { /* Jiti can also resolve TypeScript. */ }
		if (main) candidates.add(main);
		for (const stem of [path.join(file, "index"), ...(main ? [main, path.join(main, "index")] : [])]) {
			for (const suffix of [".ts", ".js", ".mts", ".mjs", ".cts", ".cjs", ".tsx", ".jsx"]) candidates.add(stem + suffix);
		}
		const files = [...candidates].flatMap((candidate) => {
			const info = watch(candidate);
			return info?.isFile() ? [isGuardFile(candidate, info)] : [];
		});
		if (!files.includes(true)) return false;
		if (files.includes(false)) throw new Error(`Ambiguous delete-guard entry in directory "${file}"; declare the entry file explicitly.`);
		return true;
	};
}

export const CHILD_CAPABILITY_ENV = "MPEP_SUBAGENT_CAPABILITY_TOKEN";
export const CHILD_CAPABILITY_NOTICE = "mpep:subagent-capability:";

export type ChildBashCapability = {
	tool: "managed-local" | "external" | "unavailable";
	user: "managed-local" | "external" | "extension-hook";
};

export type ChildCapabilities = {
	guard: "registered" | "disabled";
	bash: ChildBashCapability | null;
	mcp?: "filtered";
};

const CAPABILITIES_INSTALLED = Symbol.for("mpep.subagent.capability-lifecycle.v1");
const INSTALLED = Symbol.for("mpep.subagent.guard-reload.v1");
const MAC_ADAPTER_PATH = fileURLToPath(new URL("./macos-bash-extension.ts", import.meta.url));

type MacBashRegistration = (session: AgentSession, token: string) => ChildBashCapability;
type StartupObservations = WeakMap<ExtensionContext["sessionManager"], MacBashRegistration[]>;
const carrier = globalThis as typeof globalThis & { [CAPABILITIES_INSTALLED]?: StartupObservations };
const observations = carrier[CAPABILITIES_INSTALLED] ??= new WeakMap();

function isFinalEntry(finalGuard: string): boolean {
	const last = process.argv.lastIndexOf("--extension");
	return process.env[DELETE_GUARD_CHILD_ENV] === finalGuard && last >= 0 && process.argv[last + 1] === finalGuard;
}

export function registerMacBashCapability(pi: ExtensionAPI, prepare: MacBashRegistration): void {
	pi.on("session_start", (_event, ctx) => {
		observations.get(ctx.sessionManager)?.push(prepare);
	});
}

export function installChildCapabilities(pi: ExtensionAPI, finalGuard: string, installGuard: (api: ExtensionAPI) => void): void {
	if (!isFinalEntry(finalGuard)) throw new Error("The managed delete guard is not the final CLI entry");
	const token = process.env[CHILD_CAPABILITY_ENV];
	delete process.env[CHILD_CAPABILITY_ENV];
	const bindRadius = radiusPublisher(token);
	const requiresMac = token?.startsWith("mac:") === true;
	const requiresMcp = readMcpNames(process.env[MCP_SERVERS_ENV]).length > 0;
	const reported = new Set<McpDiagnostic>();
	let active: McpGeneration | undefined;
	let previous: McpGeneration | undefined;

	installManagedRuntime(pi, installGuard, {
		entry: finalGuard,
		worker: false,
		prefix: token && CHILD_CAPABILITY_NOTICE + token + ":",
		attach(session, notify) {
			bindRadius(session, notify);
			if (token) observeCommandWork(session, token, notify, readAskChannel(process.env));
		},
		begin(session, generation, notify) {
			observations.set(session.sessionManager, []);
			if (!requiresMcp) return;
			previous = active;
			const epoch: McpGeneration = {
				report(code) {
					if (!token || active !== epoch || reported.has(code)) return;
					reported.add(code);
					notify(MCP_DIAGNOSTIC_NOTICE + token + ":" + JSON.stringify([generation, code]));
				},
			};
			active = epoch;
			mcpGenerations.set(session.sessionManager, epoch);
		},
		verify(session) {
			const mac = observations.get(session.sessionManager) ?? [];
			observations.delete(session.sessionManager);
			if (requiresMac && (mac.length !== 1 || !runnerEntries(session).some(entry =>
				path.normalize(entry.path) === MAC_ADAPTER_PATH && entry.handlers.get("session_start")?.length))) {
				throw new Error("Pi did not start its supervised macOS Bash adapter");
			}
			if (requiresMcp && (!active || !verifyMcpBridge(session, active))) {
				throw new Error("Pi did not confirm the filtered MCP bridge for this extension generation");
			}
			return {
				bash: requiresMac && token ? mac[0](session, token) : null,
				...(requiresMcp && { mcp: "filtered" }),
			};
		},
		restore(session) {
			observations.delete(session.sessionManager);
			if (!requiresMcp) return;
			if (!previous || !verifyMcpBridge(session, previous)) throw new Error("Lost filtered MCP bridge");
			active = previous;
			mcpGenerations.set(session.sessionManager, active);
		},
		dispose(session) {
			active = previous = undefined;
			mcpGenerations.delete(session.sessionManager);
			observations.delete(session.sessionManager);
		},
	});
}

/**
 * Pi retains its original --extension arguments across reload. Translate only
 * this child's saved projections, then let the host resolve the original
 * manifests, globs and resource metadata in their original order.
 */
export function installGuardReloadResolution(finalGuard: string, guardFile: string, projections: [string, string][]): void {
	if (!isFinalEntry(finalGuard)) return;
	const proto = DefaultPackageManager.prototype;
	if ((proto as unknown as Record<symbol, boolean>)[INSTALLED]) return;
	const original = proto.resolveExtensionSources;
	const sourcesByProjection = new Map(projections);
	proto.resolveExtensionSources = async function (sources, options) {
		if (!options?.temporary || !sources.includes(finalGuard)) return original.call(this, sources, options);
		const resolved = await original.call(this, sources.map((source) => sourcesByProjection.get(source) ?? source), options);
		const stat = (file: string) => fs.statSync(file, { bigint: true, throwIfNoEntry: false });
		const currentGuard = stat(guardFile);
		if (!currentGuard?.isFile()) throw new Error(`Cannot reload without the managed delete guard: "${guardFile}".`);
		const isGuard = makeGuardEntryMatcher(guardFile, currentGuard, stat);
		const final = resolved.extensions.find((entry) => entry.enabled && entry.path === finalGuard);
		if (!final) throw new Error(`Cannot resolve the final managed delete-guard entry: "${finalGuard}".`);
		resolved.extensions = resolved.extensions.filter((entry) =>
			entry.path !== finalGuard && (entry.path.startsWith("builtin:") || !isGuard(entry.path)),
		);
		resolved.extensions.push(final);
		return resolved;
	};
	Object.defineProperty(proto, INSTALLED, { value: true });
}
