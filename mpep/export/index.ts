// /m-export — write the current session branch as a self-contained interactive HTML page
// that keeps the terminal's disclosure style: one-line runs, expandable details, and the
// pre-compaction history on the same timeline.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { isPluginEnabled } from "../manager/preferences.ts";
import { getLocale, t } from "../shared/i18n/index.ts";
import { readExportLibraries } from "./assets.ts";
import { collectSession, type ExportMode } from "./collect.ts";
import { openInBrowser } from "./open.ts";
import { readPalette } from "./palette.ts";
import { renderExport, type ExportLabels } from "./render.ts";

const COMMAND = "m-export";

interface CommandOptions {
	mode: ExportMode;
	path?: string;
	open: boolean;
}

/** Only a whole path may be quoted. This is not shell syntax: backslashes,
 * whitespace inside quotes and apostrophes in ordinary names stay literal. */
function* exportArguments(input: string): Generator<string> {
	let cursor = 0;
	while (cursor < input.length) {
		if (/\s/.test(input[cursor])) {
			cursor++;
			continue;
		}
		const first = input[cursor];
		if (first === '"' || first === "'") {
			const end = input.indexOf(first, cursor + 1);
			if (end < 0 || (end + 1 < input.length && !/\s/.test(input[end + 1]))) {
				throw new Error(t("export.invalidArgs"));
			}
			const path = input.slice(cursor + 1, end);
			// Quoted input must never select a mode or fall back to the default name.
			if (!path.trim() || path.startsWith("--")) throw new Error(t("export.invalidArgs"));
			yield path;
			cursor = end + 1;
		} else {
			const start = cursor;
			while (cursor < input.length && !/\s/.test(input[cursor])) cursor++;
			const token = input.slice(start, cursor);
			if (token.includes('"') || token.endsWith("'")) throw new Error(t("export.invalidArgs"));
			yield token;
		}
	}
}

/** Resolve consent before reading the branch, creating directories or launching a viewer. */
export async function resolveExportOptions(
	input: string,
	ctx: Pick<ExtensionCommandContext, "hasUI" | "ui">,
): Promise<CommandOptions | undefined> {
	let mode: ExportMode | undefined;
	let path: string | undefined;
	let open = true;
	for (const token of exportArguments(input)) {
		if (token === "--no-open") {
			open = false;
		} else if (token === "--share" || token === "--archive") {
			const requested = token === "--share" ? "share" : "archive";
			if (mode && mode !== requested) throw new Error(t("export.invalidArgs"));
			mode = requested;
		} else {
			if (path !== undefined || token.startsWith("--")) throw new Error(t("export.invalidArgs"));
			path = token;
		}
	}

	if (!mode) {
		if (!ctx.hasUI) {
			ctx.ui.notify(t("export.modeRequired"), "warning");
			return;
		}
		const share = t("export.share");
		const archive = t("export.archive");
		const selected = await ctx.ui.select(t("export.mode"), [share, archive]);
		if (selected === share) mode = "share";
		else if (selected === archive) mode = "archive";
		else return;
	}
	return { path, open, mode };
}

/** Let the filesystem decide who owns each name, including across Pi processes. */
export function writeDefaultExport(cwd: string, html: string, now = new Date()): string {
	const stamp = now.toISOString().replace(/[:.]/g, "-").slice(0, 19);
	mkdirSync(cwd, { recursive: true });
	for (let index = 0; ; index++) {
		const suffix = index ? `-${index}` : "";
		const target = join(cwd, `mpep-session-${stamp}${suffix}.html`);
		try {
			writeFileSync(target, html, { encoding: "utf8", flag: "wx" });
			return target;
		} catch (error) {
			// A collision belongs to someone else. Never truncate or unlink it.
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
}

/** Page labels. Terminal wording is reused so HTML and TUI read the same. */
export function pageLabels(): ExportLabels {
	return {
		toc: t("export.toc"),
		expandAll: t("export.expandAll"),
		collapseAll: t("export.collapseAll"),
		showHiddenMessages: t("export.showHiddenMessages"),
		hiddenInTerminal: t("export.hiddenInTerminal"),
		records: t("export.records"),
		nested: t("export.nested"),
		incomplete: t("export.incomplete"),
		omitted: t("export.omitted"),
		replaced: t("export.replaced"),
		unmatched: t("export.unmatched"),
		search: t("export.search"),
		matches: t("export.matches", { count: "{count}" }),
		noMatches: t("export.noMatches"),
		kbd: t("export.kbd"),
		cookingProcess: t("activity.cookingProcess"),
		keptTag: t("activity.retainedTail"),
		compaction: t("activity.compaction"),
		tokens: t("activity.tokens", { count: "{count}" }),
		thinking: t("activity.thinking"),
		user: t("export.user"),
		args: t("export.args"),
		output: t("export.output"),
		bashExitCode: t("export.bashExitCode", { code: "{code}" }),
		bashCancelled: t("export.bashCancelled"),
		bashTruncated: t("export.bashTruncated"),
		pending: t("export.pending"),
		empty: t("export.empty"),
		branchSummary: t("export.branchSummary"),
		custom: t("export.custom"),
		expandHint: t("export.expandHint"),
		collapseHint: t("export.collapseHint"),
		copy: t("export.copy"),
		copied: t("export.copied"),
		stats: t("export.stats", { messages: "{messages}", tools: "{tools}", tokens: "{tokens}", cost: "{cost}" }),
	};
}

export default function exportExtension(pi: ExtensionAPI): void {
	if (!isPluginEnabled("export")) return;
	pi.registerCommand(COMMAND, {
		description: t("export.description"),
		handler: async (args, ctx) => {
			try {
				const options = await resolveExportOptions(args, ctx);
				if (!options) return;
				const entries = ctx.sessionManager.getBranch();
				const model = collectSession(entries, options.mode);
				if (!entries.length || (!model.blocks.length && !model.archive)) {
					ctx.ui.notify(t("export.emptySession"), "warning");
					return;
				}
				const cwd = ctx.sessionManager.getCwd();
				const lang = getLocale();
				const html = renderExport({
					model,
					labels: pageLabels(),
					title: t("export.pageTitle", { name: ctx.sessionManager.getSessionName() ?? ctx.sessionManager.getSessionId() }),
					lang,
					palette: readPalette(ctx.ui.theme),
					...readExportLibraries(),
				});
				let target: string;
				if (options.path) {
					target = resolve(cwd, options.path);
					mkdirSync(dirname(target), { recursive: true });
					writeFileSync(target, html, "utf8");
				} else {
					target = writeDefaultExport(cwd, html);
				}
				ctx.ui.notify(t("export.done", { path: target }), "info");
				if (options.open && !(await openInBrowser(target))) {
					ctx.ui.notify(t("export.openFailed", { path: target }), "warning");
				}
			} catch (error) {
				ctx.ui.notify(t("export.failed", { error: error instanceof Error ? error.message : String(error) }), "error");
			}
		},
	});
}
