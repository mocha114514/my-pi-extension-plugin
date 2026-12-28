import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { t } from "../shared/i18n/index.ts";
import { setShortcutHintMode } from "../shared/interaction/hints.ts";
import { ManagerPanel } from "./panel.ts";
import {
	loadRegistry,
	readShortcutHintMode,
	writePluginStates,
	writeShortcutHintMode,
	type RegistryItem,
} from "./preferences.ts";

// Registry IDs and fallback metadata stay compatible with existing installations.
const builtinIds = [
	"turn-fold",
	"markdown-enhancer",
	"path-links",
	"terminal-interaction",
	"turn-navigator",
	"cooking-timer",
	"list",
	"ask",
	"btw",
	"continue",
	"delete-guard",
	"statusline",
	"tps",
	"turn-notify",
	"usage",
	"export",
	"compact-forewarn",
	"drop-useless-reasoning-item-before-compact",
	"stderr-guard",
	"user-bubble",
	"subagent",
	"responses-ws",
	"responses-openai-hosted-tools",
	"media-reader",
	"tips",
	"christina-mode",
] as const;

function display(item: RegistryItem): { name: string; desc: string } {
	const id = builtinIds.find(id => id === item.id);
	return id ? { name: t(`plugin.${id}.name`), desc: t(`plugin.${id}.desc`) } : item;
}

// Only failures at the preferences boundary should become Pi command errors.
// Do not forward filesystem paths or fragments from a JSON parser to RPC clients.
class ManagerConfigError extends Error {}

function accessConfig<Args extends unknown[], Result>(
	ctx: ExtensionCommandContext,
	operation: (...args: Args) => Result,
	...args: Args
): Result {
	try {
		return operation(...args);
	} catch (error) {
		if (ctx.mode === "rpc" || !ctx.hasUI) {
			throw new ManagerConfigError(`${t("manager.title")}: ${operation.name}`);
		}
		throw error;
	}
}

async function handleManagerCommand(args: string, ctx: ExtensionCommandContext): Promise<void> {
	const trimmedArgs = (args || "").trim();
	const subArgs = trimmedArgs ? trimmedArgs.split(/\s+/) : [];
	const subCommand = subArgs[0]?.toLowerCase();

	const items = accessConfig(ctx, loadRegistry);
	if (items.length === 0) {
		ctx.ui.notify(t("manager.missingRegistry"), "error");
		return;
	}

	// Command-line argument support: /m-mng list
	if (subCommand === "list") {
		const lines = items.map((item) => {
			const mark = item.enabled ? `[✓ ${t("manager.enabled")}]` : `[  ${t("manager.disabled")}]`;
			const label = display(item);
			return `${mark} ${item.id.padEnd(16)} - ${label.name} (${label.desc})`;
		});
		ctx.ui.notify(t("manager.status", { lines: lines.join("\n") }), "info");
		return;
	}

	// Command-line argument support: /m-mng enable|disable <id>
	if ((subCommand === "enable" || subCommand === "disable") && subArgs[1]) {
		const targetId = subArgs[1].toLowerCase();
		const target = items.find((i) => i.id.toLowerCase() === targetId);
		if (!target) {
			ctx.ui.notify(t("manager.unknownId", { id: targetId }), "warning");
			return;
		}
		target.enabled = subCommand === "enable";
		accessConfig(ctx, writePluginStates, { [target.id]: target.enabled });
		const state = t(target.enabled ? "manager.enabled" : "manager.disabled");
		const { name } = display(target);
		// Only the interactive editor handles /reload; RPC would submit it as a prompt.
		ctx.ui.notify(ctx.mode === "rpc" ? `[${name}] ${state}` : t("manager.toggled", { state, name }), "info");
		return;
	}

	// RPC can run the argument forms above, but cannot render a custom panel.
	if (ctx.mode !== "tui" || !ctx.hasUI) {
		ctx.ui.notify(t("manager.requiresUI"), "warning");
		return;
	}

	function save(write: () => void): boolean {
		try {
			write();
			return true;
		} catch (error) {
			ctx.ui.notify(t("manager.saveFailed", {
				error: error instanceof Error ? error.message : String(error),
			}), "error");
			return false;
		}
	}

	let pluginsChanged = false;
	const panelItems = items.map(item => ({ ...item, ...display(item) }));
	await ctx.ui.custom<void>(
		(tui, theme, keys, done) => new ManagerPanel({
			items: panelItems,
			tui,
			theme,
			rows: () => tui.terminal.rows,
			matches: (data, action) => keys.matches(data, action),
			close: () => done(),
			change: (changes) => {
				if (!save(() => writePluginStates(changes))) return;
				for (const item of panelItems) {
					if (Object.hasOwn(changes, item.id)) item.enabled = changes[item.id];
				}
				pluginsChanged = true;
			},
			changeHintMode: mode => {
				if (!save(() => writeShortcutHintMode(mode))) return;
				setShortcutHintMode(mode);
				tui.requestRender();
			},
		}),
		{
			overlay: true,
			overlayOptions: {
				anchor: "center",
				width: "100%",
				maxHeight: "100%",
				margin: { left: 1, right: 1 },
			},
		},
	);

	if (pluginsChanged) {
		ctx.ui.notify(t("manager.updated"), "info");
	}
}

export default function managerExtension(pi: ExtensionAPI) {
	// Pi also emits session_start when restoring a session or rebinding the UI.
	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui" || !ctx.hasUI) return;
		setShortcutHintMode(readShortcutHintMode());
	});

	pi.registerCommand("m-mng", {
		description: t("manager.description"),
		handler: async (args, ctx) => {
			try {
				await handleManagerCommand(args, ctx);
			} catch (error) {
				if (error instanceof ManagerConfigError) throw error;
				ctx.ui.notify(t("manager.saveFailed", { error: error instanceof Error ? error.message : String(error) }), "error");
			}
		},
	});
}
