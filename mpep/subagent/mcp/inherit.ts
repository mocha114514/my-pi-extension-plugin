import { parseArgs, type ExtensionAPI, type SourceInfo } from "@earendil-works/pi-coding-agent";
import { realpathSync } from "node:fs";
import { relative, sep } from "node:path";
import { hostLaunchKind, hostPackageRoot } from "../startup/pi-sdk-host.ts";

type ParentPi = Pick<ExtensionAPI, "getCommands" | "getAllTools">;

const DISCOVERY_TOOLS = [
	["codemode", "builtin:codemode"],
	["tool_search", "builtin:tool-search"],
] as const;

const CLI_ENTRIES = new Set([
	"src/cli.ts",
	"src/rpc-entry.ts",
	"dist/cli.js",
	"dist/rpc-entry.js",
	"dist/bundle/cli.js",
	"dist/bundle/rpc-entry.js",
]);

/** An SDK embedding Pi may use the same flag names with unrelated meanings. */
function hostArgs(): string[] | undefined {
	const kind = hostLaunchKind();
	if (kind === "embedded-sdk") return undefined;
	if (kind === "pi-cli") return process.argv.slice(2);

	const bun = process.versions.bun;
	const entry = bun ? (globalThis as { Bun?: { main?: string } }).Bun?.main : process.argv[1];
	if (!entry) return undefined;
	try {
		const root = realpathSync.native(hostPackageRoot());
		const file = relative(root, realpathSync.native(entry)).split(sep).join("/");
		if (CLI_ENTRIES.has(file) || (bun && (file === "src/bun/cli.ts" || file === "dist/bun/cli.js"))) {
			return process.argv.slice(2);
		}
	} catch {
		// Missing entry or package: do not treat the embedding application's argv as Pi's.
	}
	return undefined;
}

/** Mirror Pi's pre-parser without applying --agent-dir again or mutating the environment. */
function withoutAgentDir(argv: readonly string[]): string[] {
	const args: string[] = [];
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--") return args.concat(argv.slice(i));
		if (arg === "--agent-dir") i++;
		else args.push(arg);
	}
	return args;
}

function toolList(names: string[]): string {
	const value = names.join(",");
	// Pi trims tool names. A single normalized name must not become an agent-dir
	// option in the child's pre-parser. A trailing empty member is ignored by Pi.
	return value === "--agent-dir" ? `${value},` : value;
}

function fromBuiltin(info: SourceInfo | undefined, path: string): boolean {
	return info?.source === "builtin" && info.path === path;
}

/**
 * Reviewer and Worker use native Pi MCP in their own cwd and trust context. The
 * caller disables extension discovery, so only re-add built-ins proven present
 * in the parent. Never forward an extension path, server list or configuration.
 * Explicit argv is the Pi argument tail (without executable and script).
 */
export function buildInheritedMcpPlan(
	pi?: ParentPi,
	argv: readonly string[] | undefined = hostArgs(),
): { args: string[]; extensions: string[] } {
	if (!argv) return { args: ["--no-mcp"], extensions: [] };
	const parsed = parseArgs(withoutAgentDir(argv));
	if (parsed.diagnostics.some(({ type }) => type === "error")) {
		// Pi itself rejects this launch. Never silently drop an invalid restriction.
		throw new Error("Cannot inherit invalid Pi startup options.");
	}

	// Let Pi apply its own allowlist, modifier and exclusion semantics, including
	// an explicitly empty --tools list. These restrictions survive --no-mcp.
	const args: string[] = [];
	if (parsed.noTools) args.push("--no-tools");
	if (parsed.noBuiltinTools) args.push("--no-builtin-tools");
	if (parsed.tools) args.push("--tools", toolList(parsed.tools));
	if (parsed.excludeTools) args.push("--exclude-tools", toolList(parsed.excludeTools));

	const allowed = (path: string) => !parsed.noExtensions || parsed.extensions?.includes(path);
	const disabled = { args: ["--no-mcp", ...args], extensions: [] };
	if (!pi || parsed.noMcp || !allowed("builtin:mcp")) return disabled;

	try {
		// A third-party /mcp command can replace the native extension. Likewise,
		// a tool named codemode or tool_search need not belong to Pi's factory.
		const native = pi.getCommands().some(command =>
			command.name === "mcp" && command.source === "extension" && fromBuiltin(command.sourceInfo, "builtin:mcp"),
		);
		if (!native) return disabled;

		const extensions: string[] = [];
		const tools = pi.getAllTools();
		for (const [name, path] of DISCOVERY_TOOLS) {
			if (allowed(path) && tools.some(tool => tool.name === name && fromBuiltin(tool.sourceInfo, path))) {
				extensions.push(path);
			}
		}
		extensions.push("builtin:mcp");
		return { args, extensions };
	} catch {
		// A stale extension runtime cannot attest the current built-ins.
		return disabled;
	}
}
